import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { buildCommand, initCommand, resourcesApplyCommand } from '../src/commands.js'

test('受管 CLI：旧项目一次认领、只读检查、显式更换实例、完整性和日志保护', async (t) => {
  const writes: string[] = []
  const roleQueries: URL[] = []
  const folderQueries: URL[] = []
  const permissionQueries: URL[] = []
  const itemQueries: URL[] = []
  let projectId = 'dev'
  let permissionCount = 0
  let deny = false
  let unavailable = ''
  const editor = { id: 'a', name: 'Editor', parent: null, description: 'private-value' }
  const rows: Record<string, object[]> = {
    '/roles': [editor], '/permissions': [], '/policies': [], '/access': [], '/translations': [], '/folders': [],
    '/presets': [{ id: 1, collection: 'articles', bookmark: 'private-bookmark', user: 'private-user', role: null }],
    '/collections': [{ collection: 'articles' }], '/relations': [],
    '/fields': [
      { collection: 'articles', field: 'studio_only', type: 'string' },
      { collection: 'directus_users', field: 'member', type: 'alias' },
      { collection: 'directus_users', field: 'email', meta: { system: true } },
    ],
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    if (url.pathname === '/users' || url.pathname === '/shares') roleQueries.push(url)
    if (url.pathname === '/files' || url.pathname === '/flows') folderQueries.push(url)
    if (url.pathname === '/permissions') permissionQueries.push(url)
    if (url.pathname.startsWith('/items/')) itemQueries.push(url)
    if (req.method !== 'GET') writes.push(req.method + ' ' + url.pathname)
    if (deny || url.pathname === unavailable) {
      res.statusCode = 403
      res.end(JSON.stringify({ errors: [{ message: 'denied private-token' }] }))
      return
    }
    const data = url.pathname === '/server/info' ? { version: '12.8.0' }
      : url.pathname === '/license' ? { entitlements: { custom_permission_rules_enabled: { default: false } } }
      : url.pathname === '/settings' ? { id: 1, project_id: projectId, public_registration_role: null, storage_default_folder: null, default_exports_folder: null }
      : url.pathname === '/users' && url.searchParams.get('fields') === 'secondary_role' ? [{ secondary_role: 'a' }]
      : Number(url.searchParams.get('offset')) > 0 ? [] : rows[url.pathname]
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data, meta: { filter_count: url.pathname.startsWith('/items/') && Array.isArray(data) ? data.length : permissionCount } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const port = (server.address() as { port: number }).port
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'dsk-managed-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const context = { cwd, packageVersion: '3.1.0' }
  const file = (name: string) => path.join(cwd, 'dsk', name)
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ dependencies: { directus: '12.7.0' } }))
  await initCommand(context, false)
  const config = JSON.parse(readFileSync(file('config.json'), 'utf8'))
  delete config.managedResources
  config.env.allowedVariables = []
  writeFileSync(file('config.json'), JSON.stringify(config))
  writeFileSync(path.join(cwd, '.env'), 'PUBLIC_URL=http://127.0.0.1:' + port + '\nADMIN_TOKEN=private-token\n')
  for (const type of ['settings', 'translations', 'presets']) writeFileSync(file('resources/' + type + '.ts'), 'export default []')
  writeFileSync(file('resources/roles.ts'), "export default [{type:'roles',key:'editor',data:{name:'Editor',description:'new description'}}]")
  await buildCommand(context, false)
  const run = (...args: string[]): Promise<{ code: number | null; stdout: string }> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), '--cwd', cwd, ...args])
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.on('error', reject)
    child.on('close', (code) => {
      if (/private-/.test(stdout + stderr)) return reject(new Error('输出包含敏感信息'))
      resolve({ code, stdout })
    })
  })
  const json = async (expectedCode: number, ...args: string[]) => {
    const { code, stdout } = await run('--format', 'json', ...args)
    assert.equal(code, expectedCode, stdout)
    return JSON.parse(stdout)
  }

  assert.equal((await json(0, 'resources', 'apply', '--dry-run')).operations[0].action, 'update')
  assert.equal(permissionQueries.length, 0)
  // 旧项目未启用受管登记，仍须在任何写入前发现被 API 过滤的历史权限。
  permissionCount = 1
  for (const remove of [false, true]) {
    writeFileSync(file('resources/permissions.ts'), 'export default ' + JSON.stringify([{
      type: 'permissions', key: 'read', delete: remove, data: { policy: 'p', collection: 'articles', action: 'read', fields: '*' },
    }]))
    await buildCommand(context, false)
    await assert.rejects(resourcesApplyCommand(context, { confirmDestructive: true }), /权限记录未完整/)
  }
  assert.equal(permissionQueries.length, 2)
  assert.equal((await json(4, 'resources', 'apply', '--dry-run')).code, 'CONNECTION_ERROR')
  assert.ok(permissionQueries.every(query => query.searchParams.get('meta') === 'filter_count'))
  permissionCount = 0
  writeFileSync(file('resources/permissions.ts'), 'export default []')
  assert.equal(folderQueries.length, 0)
  const folder = { type: 'folders', key: 'media', data: { name: 'Media', parent: null } }
  rows['/folders'] = [{ id: 'media', ...folder.data, type: 'files' }]
  rows['/files'] = [{ folder: 'media', id: 'private-file' }]
  writeFileSync(file('resources/folders.ts'), 'export default ' + JSON.stringify([{ ...folder, delete: true }]))
  await buildCommand(context, false)
  const legacy = await json(3, 'resources', 'apply', '--confirm-destructive')
  assert.match(legacy.operations[0].reason, /files\.folder/)
  assert.deepEqual(writes, [])
  const flow = { type: 'folders', key: 'flow', data: { name: 'Media', parent: null, type: 'flows' } }
  rows['/folders'].push({ id: 'flow', ...flow.data })
  writeFileSync(file('resources/folders.ts'), 'export default ' + JSON.stringify([folder, flow]))
  await buildCommand(context, false)
  const preview = await json(3, 'resources', 'adopt', '--dry-run')
  assert.equal(preview.resources.find((row: { key: string }) => row.key === 'editor').status, 'review')
  assert.equal(existsSync(file('.managed-state.json')), false)
  assert.equal(JSON.parse(readFileSync(file('config.json'), 'utf8')).managedResources, undefined)
  await json(0, 'resources', 'adopt', '--confirm')
  assert.equal(JSON.parse(readFileSync(file('config.json'), 'utf8')).managedResources.enabled, true)
  const state = () => readFileSync(file('.managed-state.json'), 'utf8')
  const before = state()
  assert.doesNotMatch(before, /private-|description/)
  assert.equal(folderQueries.length, 1)
  rows['/files'] = []
  rows['/flows'] = []
  for (const target of [folder, flow]) {
    writeFileSync(file('resources/folders.ts'), 'export default ' + JSON.stringify([{ ...target, delete: true }]))
    await buildCommand(context, false)
    const start: number = folderQueries.length
    // Directus API 允许跨类型引用，两个端点都可能保留关联。
    for (const endpoint of ['files', 'flows']) {
      rows['/' + endpoint] = [{ folder: target.key, id: 'private-' + endpoint }]
      const result = await resourcesApplyCommand(context, { confirmDestructive: true })
      assert.equal(result.status, 'blocked')
      assert.ok(result.operations[0]?.reason?.includes(endpoint + '.folder'))
      assert.doesNotMatch(JSON.stringify(result), /private-/)
      rows['/' + endpoint] = []
      unavailable = '/' + endpoint
      const unreadable = await json(4, 'status')
      assert.equal(unreadable.resources[0].status, 'unknown')
      assert.equal(unreadable.diagnostics[0].resource, endpoint)
      await assert.rejects(resourcesApplyCommand(context, { confirmDestructive: true }), /无法核对/)
      unavailable = ''
    }
    const empty = await resourcesApplyCommand(context, { dryRun: true, confirmDestructive: true })
    assert.equal(empty.status, 'success')
    assert.equal(empty.operations.at(-1)?.action, 'delete')
    for (const query of folderQueries.slice(start)) {
      assert.deepEqual(Object.fromEntries(query.searchParams), {
        'filter[folder][_eq]': target.key, fields: 'folder', limit: '1',
      })
    }
  }
  assert.equal(state(), before)
  writeFileSync(file('resources/folders.ts'), 'export default []')
  rows['/folders'] = []
  await buildCommand(context, false)
  const status = await json(0, 'status')
  assert.equal(status.manifestFresh, true)
  assert.equal(status.complete, true)
  assert.equal(status.resources[0].status, 'changed')
  assert.ok(status.schema.some((row: { key: string }) => row.key === 'directus_users.member'))
  assert.ok(!status.schema.some((row: { key: string }) => row.key === 'directus_users.email'))
  assert.deepEqual(status.resources[0].fields, ['description'])
  assert.ok(status.schema.some((row: { key: string }) => row.key === 'articles.studio_only'))
  assert.match((await run('status')).stdout, /articles.studio_only/)
  assert.equal(roleQueries.length, 0)
  const roleSource = readFileSync(file('resources/roles.ts'), 'utf8')
  writeFileSync(file('resources/roles.ts'), "export default [{type:'roles',key:'editor',delete:true,data:{name:'Editor'}}]")
  await buildCommand(context, false)
  rows['/users'] = [{ role: 'a', id: 'private-user' }]
  rows['/shares'] = []
  const busy = await json(3, 'resources', 'apply', '--confirm-destructive')
  assert.match(busy.operations[0].reason, /users.role/)
  rows['/users'] = []
  rows['/shares'] = [{ role: 'a', id: 'private-share' }]
  assert.match((await json(3, 'resources', 'adopt', '--confirm')).resources[0].reason, /shares.role/)
  rows['/shares'] = []
  assert.equal((await json(0, 'resources', 'apply', '--dry-run', '--confirm-destructive')).operations[0].action, 'delete')
  assert.equal(itemQueries.length, 0)
  for (const on_delete of ['CASCADE', 'SET NULL', 'RESTRICT']) {
    rows['/relations'] = [{ collection: 'articles', field: 'editor_role', related_collection: 'directus_roles', schema: { on_delete } }]
    rows['/items/articles'] = [{ editor_role: 'a' }]
    const result = await resourcesApplyCommand(context, { confirmDestructive: true })
    assert.equal(result.status, 'blocked')
    assert.match(result.operations[0]!.reason!, /articles\.editor_role/)
  }
  assert.equal(itemQueries.length, 3)
  assert.equal(itemQueries[0]!.searchParams.get('filter[editor_role][_eq]'), 'a')
  assert.equal(itemQueries[0]!.searchParams.get('fields'), 'editor_role')
  assert.equal(itemQueries[0]!.searchParams.get('limit'), '1')
  assert.match((await json(3, 'resources', 'adopt', '--confirm')).resources[0].reason, /articles\.editor_role/)
  for (unavailable of ['/items/articles', '/relations']) {
    assert.equal((await json(4, 'resources', 'apply', '--confirm-destructive')).code, 'CONNECTION_ERROR')
    assert.equal((await json(4, 'status')).resources[0].status, 'unknown')
  }
  unavailable = ''
  rows['/items/articles'] = []
  assert.equal((await json(0, 'resources', 'apply', '--dry-run', '--confirm-destructive')).operations[0].action, 'delete')
  rows['/relations'] = [{ collection: 'articles', field: 'editor_role' }]
  assert.equal((await json(4, 'resources', 'apply', '--confirm-destructive')).code, 'CONNECTION_ERROR')
  rows['/relations'] = [{ collection: 'directus_users', field: 'secondary_role', related_collection: 'directus_roles' }]
  assert.match((await json(3, 'resources', 'apply', '--dry-run', '--confirm-destructive')).operations[0].reason, /directus_users\.secondary_role/)
  assert.deepEqual(Object.fromEntries(roleQueries.pop()!.searchParams), { 'filter[secondary_role][_eq]': 'a', fields: 'secondary_role', limit: '1' })
  rows['/relations'] = []
  assert.deepEqual(writes, [])
  unavailable = '/users'
  const unreadable = await json(4, 'status')
  assert.equal(unreadable.resources[0].status, 'unknown')
  assert.equal(unreadable.diagnostics[0].resource, 'users')
  unavailable = ''
  assert.ok(roleQueries.length >= 5)
  for (const query of roleQueries) {
    assert.deepEqual(Object.fromEntries(query.searchParams), { 'filter[role][_eq]': 'a', fields: 'role', limit: '1' })
  }
  assert.equal(state(), before)
  writeFileSync(file('resources/roles.ts'), roleSource)
  await buildCommand(context, false)
  editor.id = 'b'
  assert.equal((await json(3, 'status')).resources[0].status, 'replaced')
  await json(3, 'resources', 'apply')
  assert.equal(state(), before)
  await json(0, 'resources', 'adopt', '--confirm')
  assert.equal(JSON.parse(state()).resources.roles.editor.id, 'b')
  projectId = 'new-instance'
  assert.equal((await json(3, 'status')).binding, 'instance-mismatch')
  await json(3, 'resources', 'apply')
  await json(0, 'resources', 'adopt', '--confirm', '--dry-run')
  assert.equal(JSON.parse(state()).projectId, 'dev')
  await json(0, 'resources', 'adopt', '--confirm')
  assert.equal(JSON.parse(state()).projectId, 'new-instance')
  rows['/roles'] = []
  assert.equal((await json(3, 'status')).resources[0].status, 'missing-managed')
  await json(0, 'resources', 'adopt', '--confirm')
  assert.equal(JSON.parse(state()).resources.roles.editor, undefined)
  assert.equal((await json(0, 'status')).resources[0].status, 'create')
  deny = true
  assert.match((await json(4, 'status')).details[0], /REDACTED/)
  deny = false
  permissionCount = 3
  const incomplete = await json(4, 'status')
  assert.equal(incomplete.complete, false)
  assert.equal(incomplete.blocked, true)
  assert.equal(incomplete.command, 'status')
  assert.ok(incomplete.schema.some((row: { key: string }) => row.key === 'articles.studio_only'))
  assert.deepEqual(incomplete.diagnostics.map((d: { resource: string; expected: number; received: number }) =>
    [d.resource, d.expected, d.received]), [['permissions', 3, 0]])
  await json(4, 'resources', 'adopt', '--confirm')
  const saved = state()
  writeFileSync(file('resources/permissions.ts'), `export default [{
    type:'permissions',key:'read',data:{policy:'p',collection:'articles',action:'read',fields:['title']}
  }]`)
  await buildCommand(context, false)
  const partial = await json(4, 'status')
  assert.equal(partial.complete, false)
  assert.equal(partial.blocked, true)
  assert.ok(partial.diagnostics.some((d: { code: string }) => d.code === 'INCOMPLETE_READ'))
  assert.ok(partial.diagnostics.some((d: { code: string }) => d.code === 'CUSTOM_RULES_DISABLED'))
  assert.equal(partial.resources.find((x: { type: string }) => x.type === 'permissions').status, 'unknown')
  assert.match((await run('status')).stdout, /articles.studio_only/)
  await json(5, 'resources', 'adopt', '--confirm')
  await json(5, 'resources', 'apply', '--dry-run')
  permissionCount = 0
  rows['/policies'] = [{ id: 'p', name: 'Read', admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }]
  const limited = await json(3, 'status')
  assert.equal(limited.blocked, true)
  assert.equal(limited.complete, true)
  unavailable = '/folders'
  const unavailableReport = await json(4, 'status')
  assert.equal(unavailableReport.complete, false)
  assert.ok(unavailableReport.diagnostics.some((d: { resource: string }) => d.resource === 'folders'))
  // 依赖链中的角色无法核对时，不应把引用它的 Preset 误报为新增。
  writeFileSync(file('resources/presets.ts'), `export default [{
    type:'presets',key:'view',data:{collection:'articles',role:{$ref:'roles.editor'}}
  }]`)
  await buildCommand(context, false)
  unavailable = '/access'
  const dependent = await json(4, 'status')
  assert.equal(dependent.resources.find((x: { type: string }) => x.type === 'presets').status, 'unknown')
  unavailable = '/collections'
  const withoutSchema = await json(4, 'status')
  assert.equal(withoutSchema.schema.length, 0)
  assert.ok(withoutSchema.resources.length)
  assert.ok(withoutSchema.diagnostics.some((d: { resource: string }) => d.resource === 'schema'))
  unavailable = '/settings'
  const withoutResources = await json(4, 'status')
  assert.equal(withoutResources.resources.length, 0)
  assert.ok(withoutResources.schema.length)
  unavailable = ''
  writeFileSync(file('resources/permissions.ts'), `export default [{
    type:'permissions',key:'public',data:{policy:{$system:'policies.public'},collection:'articles',action:'read',fields:['*']}
  }]`)
  await buildCommand(context, false)
  for (const policies of [[], [{ id: 'p', name: '$t:public_label' }, { id: 'q', name: '$t:public_label' }]]) {
    rows['/policies'] = policies
    const report = await json(4, 'status')
    assert.ok(!report.complete && report.blocked)
    assert.ok(report.schema.some((row: { key: string }) => row.key === 'articles.studio_only'))
    const permission = report.resources.find((row: { key: string }) => row.key === 'public')
    assert.equal(permission.status, 'unknown')
    assert.match(permission.reason, /policies\.public/)
    assert.equal(report.resources.find((row: { key: string }) => row.key === 'editor').status, 'create')
    await json(3, 'resources', 'adopt', '--confirm')
    await json(3, 'resources', 'apply')
  }
  assert.equal(state(), saved)
  writeFileSync(file('resources/roles.ts'), 'export default []')
  await json(2, 'status')
  assert.deepEqual(writes, [])
})
