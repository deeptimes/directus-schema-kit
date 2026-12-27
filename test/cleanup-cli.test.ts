import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { buildCommand, initCommand } from '../src/commands.js'
import { collection } from '../src/index.js'

test('清理 CLI 支持只读预览、JSON、确认与受保护管理员，真实执行调用 Files API', async (t) => {
  const writes: string[] = []
  const rows: Record<string, Array<Record<string, unknown>>> = {
    '/users': [{ id: 'admin', email: 'admin@example.com', status: 'active', role: 'admin-role' }, { id: 'normal', email: 'user@example.com', status: 'active', role: 'editor-role' }],
    '/roles': [{ id: 'admin-role', name: 'Administrator', parent: null }, { id: 'editor-role', name: 'Editor', parent: null }],
    '/policies': [{ id: 'admin-policy', name: 'Administrator', admin_access: true }, { id: 'public', name: '$t:public_label' }, { id: 'editor-policy', name: 'Editor' }],
    '/access': [{ id: 'admin-access', role: 'admin-role', user: null, policy: 'admin-policy' }, { id: 'editor-access', role: 'editor-role', user: null, policy: 'editor-policy' }],
    '/permissions': [{ id: 1, policy: 'editor-policy', collection: 'old', action: 'read' }],
    '/presets': [], '/files': [{ id: 'file', filename_disk: 'file.png' }], '/folders': [],
    '/items/old': [{ id: 'one' }],
    '/collections': [{ collection: 'old', schema: {} }],
    '/fields': [{ collection: 'old', field: 'id', type: 'uuid', schema: { is_primary_key: true } }], '/relations': [],
  }
  const disk = new Set(['file.png'])
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    url.pathname = url.pathname.replace(/^\/private-prefix\//, '/')
    if (request.method !== 'GET') {
      writes.push(`${request.method} ${url.pathname}`)
      const parts = url.pathname.split('/')
      const id = decodeURIComponent(parts.pop()!)
      const endpoint = parts.join('/')
      if (endpoint === '/files') disk.delete('file.png')
      if (endpoint === '/collections') {
        rows['/fields'] = []
        rows['/items/old'] = []
      }
      rows[endpoint] = (rows[endpoint] ?? []).filter((row) => String(row.id ?? row.collection) !== id)
      response.writeHead(204).end()
      return
    }
    response.setHeader('content-type', 'application/json')
    const value = url.pathname === '/users/me' ? { id: 'admin' } : url.pathname === '/settings' ? { id: 1, project_name: 'Keep' } : Number(url.searchParams.get('offset')) > 0 ? [] : rows[url.pathname]
    if (value === undefined) { response.writeHead(404).end(JSON.stringify({ errors: [{ message: 'not found' }] })); return }
    response.end(JSON.stringify({ data: value, ...(url.pathname === '/permissions' ? { meta: { filter_count: rows['/permissions']!.length } } : {}) }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'dsk-cleanup-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const context = { cwd, packageVersion: '2.1.1' }
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ dependencies: { directus: '12.8.0' } }))
  await initCommand(context, false)
  writeFileSync(path.join(cwd, '.env'), `PUBLIC_URL=${origin}/private-prefix\nADMIN_TOKEN=test-secret\nADMIN_EMAIL=admin@example.com\n`)
  const cli = (format: 'json' | 'text', ...args: string[]): Promise<{ code: number | null; output: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), '--cwd', cwd, '--format', format, ...args], { env: { ...process.env, PUBLIC_URL: '', ADMIN_TOKEN: '' } })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', (data: string) => { output += data })
    if (format === 'text') child.stderr.setEncoding('utf8').on('data', (data: string) => { output += data })
    child.on('close', (code) => resolve({ code, output }))
  })
  const run = (...args: string[]) => cli('json', ...args)
  const text = async (...args: string[]) => {
    const { code, output } = await cli('text', ...args)
    assert.equal(code, 0, output)
    assert.ok(output.split('\n').some((line) => line.includes('目标实例') && line.includes(origin)), output)
    assert.doesNotMatch(output, /private-prefix|test-secret|admin@example.com/)
    return output
  }
  // shell 中不覆盖 .env 中的连接配置。
  const configPath = path.join(cwd, 'dsk/config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as { env: { allowedVariables: string[] } }
  config.env.allowedVariables = []
  writeFileSync(configPath, JSON.stringify(config))
  for (const command of ['clean', 'reset']) {
    await text(command, '--dry-run')
    const preview = await run(command, '--dry-run')
    assert.equal(preview.code, 0, preview.output)
    const result = JSON.parse(preview.output) as { status: string; dryRun: boolean; operations: unknown[] }
    assert.equal(result.status, 'planned')
    assert.equal(result.dryRun, true)
    assert.ok(result.operations.length > 0)
    assert.equal(writes.length, 0)
  }
  const unconfirmed = await run('reset')
  assert.equal(JSON.parse(unconfirmed.output).status, 'planned')
  assert.equal(writes.length, 0)
  const invalid = await run('reset', '--dry-run', '--confirm')
  assert.equal(invalid.code, 5)
  assert.equal(writes.length, 0)
  const cleaned = await run('clean', '--confirm')
  assert.equal(cleaned.code, 0, cleaned.output)
  assert.equal(JSON.parse(cleaned.output).verified, true)
  assert.deepEqual(writes, ['DELETE /items/old/one'])
  assert.equal(rows['/collections']?.length, 1)
  const reset = await run('reset', '--confirm')
  assert.equal(reset.code, 0, reset.output)
  assert.equal(JSON.parse(reset.output).verified, true)
  assert.ok(writes.includes('DELETE /files/file'))
  assert.equal(disk.size, 0)
  assert.equal(writes.some((item) => /users\/admin|settings|license|bootstrap/.test(item)), false)
  assert.equal(rows['/users']?.length, 1)
  const repeated = await run('reset', '--confirm')
  assert.equal(repeated.code, 0, repeated.output)
  assert.deepEqual(JSON.parse(repeated.output).completed, [])

  await t.test('clear 文本提示未声明集合的关系字段与数据损失，JSON 和实际删除范围不变', async () => {
    writes.length = 0
    const schema = ['parents', 'children'].map((name) => collection({ name, label: name }))
    writeFileSync(path.join(cwd, 'dsk/schemas/family.ts'), 'export default ' + JSON.stringify(schema))
    await buildCommand(context, false)
    rows['/collections'] = ['parents', 'children', 'outside', 'directus_users'].map((collection) => ({ collection, schema: {} }))
    rows['/relations'] = ['children', 'directus_users'].map((collection) => ({ collection, field: 'parent', related_collection: 'parents' }))
    assert.doesNotMatch(await text('clear', '--dry-run'), /外部关系字段|directus_users\.parent/)
    rows['/relations'].push({ collection: 'outside', field: 'parent', related_collection: 'parents' })
    const preview = await run('clear', '--dry-run')
    assert.equal(preview.code, 0, preview.output)
    assert.deepEqual(JSON.parse(preview.output), {
      command: 'clear', ok: true, clearVersion: 1, dryRun: true, status: 'planned', completed: [], failures: [],
      operations: [
        { resourceType: 'field', resource: 'children.parent' }, { resourceType: 'field', resource: 'outside.parent' },
        { resourceType: 'collection', resource: 'children' }, { resourceType: 'collection', resource: 'parents' },
      ],
    })
    for (const flag of ['--dry-run', '--confirm']) {
      const output = await text('clear', flag)
      assert.match(output, /外部关系字段/)
      assert.match(output, /outside\.parent\s*(?:→|->)\s*parents/)
      assert.match(output, /字段(?:及其)?数据/)
      assert.doesNotMatch(output, /directus_users\.parent|children\.parent\s*(?:→|->)/)
      if (flag === '--dry-run') assert.deepEqual(writes, [])
    }
    assert.deepEqual(writes, ['DELETE /fields/children/parent', 'DELETE /fields/outside/parent', 'DELETE /collections/children', 'DELETE /collections/parents'])
  })
})
