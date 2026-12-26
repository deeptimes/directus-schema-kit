import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { readCleanupSnapshot } from '../../src/cleanup-reader.js'
import { executeCleanup } from '../../src/cleanup.js'
import { bootstrapCommand, buildCommand, cleanupCommand, initCommand, resourcesAdoptCommand, resourcesApplyCommand, statusCommand } from '../../src/commands.js'
import { DirectusReader, DirectusWriter } from '../../src/directus.js'
import { collection, field } from '../../src/index.js'
import type { Manifest } from '../../src/types.js'

// 只在临时目录创建一次性实例；绝不使用已有开发实例的 URL、数据库或上传目录。
const project = process.env.DSK_CLEANUP_PROJECT

test('一次性 Directus 实例 clean/reset：授权保护、真实文件删除、重新登录及重复执行', { skip: !project, timeout: 120_000 }, async (t) => {
  const projectRequire = createRequire(path.resolve(project!, 'package.json'))
  const packagePath = projectRequire.resolve('directus/package.json')
  const cli = path.join(path.dirname(packagePath), 'cli.js')
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsk-cleanup-integration-'))
  const uploads = path.join(directory, 'uploads')
  mkdirSync(uploads)
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = (socket.address() as { port: number }).port
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  const url = `http://127.0.0.1:${port}`
  const environment = {
    ...process.env, DB_CLIENT: 'sqlite3', DB_FILENAME: path.join(directory, 'data.db'),
    SECRET: 'dsk-cleanup-isolated-test-secret-32-characters',
    ADMIN_EMAIL: 'cleanup@example.com', ADMIN_PASSWORD: 'dsk-cleanup-test-password',
    HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: url,
    STORAGE_LOCATIONS: 'local', STORAGE_LOCAL_DRIVER: 'local', STORAGE_LOCAL_ROOT: uploads,
    TELEMETRY: 'false', LOG_LEVEL: 'error', CACHE_ENABLED: 'false',
    EXTENSIONS_PATH: path.join(directory, 'extensions'),
  }
  let server: ReturnType<typeof spawn> | undefined
  let output = ''
  try {
    // bootstrap 仅用于建立隔离测试夹具，不属于 clean/reset 的实现或执行路径。
    execFileSync(process.execPath, [cli, 'bootstrap'], { cwd: directory, env: environment, stdio: 'pipe', timeout: 60_000 })
    server = spawn(process.execPath, [cli, 'start'], { cwd: directory, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
    server.stderr?.on('data', (data: Buffer) => { output += data.toString() })
    for (let attempt = 0; attempt < 200; attempt++) {
      if (server.exitCode !== null) throw new Error(`Directus 启动失败: ${output.slice(-1000)}`)
      try { if ((await fetch(`${url}/server/ping`, { signal: AbortSignal.timeout(500) })).ok) break } catch { /* 等待临时实例。 */ }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    const login = async (): Promise<string> => {
      const response = await fetch(`${url}/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: environment.ADMIN_EMAIL, password: environment.ADMIN_PASSWORD }),
      })
      assert.equal(response.ok, true, `login HTTP ${response.status}`)
      return ((await response.json()) as { data: { access_token: string } }).data.access_token
    }
    const token = await login()
    const reader = new DirectusReader(url, token)
    const writer = new DirectusWriter(url, token)
    const request = async (endpoint: string, method: string, body: unknown): Promise<Record<string, unknown>> => {
      const response = await fetch(`${url}/${endpoint}`, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      assert.equal(response.ok, true, `${method} ${endpoint} HTTP ${response.status}`)
      return ((await response.json()) as { data: Record<string, unknown> }).data
    }
    const definition = collection({ name: 'cleanup_articles', label: 'Articles', fields: [field.m2o('parent', { collection: 'cleanup_articles' })] })
    await writer.createCollection(definition, definition.fields[0])
    await writer.createField('cleanup_articles', definition.fields.find((row) => row.field === 'parent')!)
    await writer.createRelation({ collection: 'cleanup_articles', field: 'parent', related_collection: 'cleanup_articles', meta: { many_collection: 'cleanup_articles', many_field: 'parent', one_collection: 'cleanup_articles' }, schema: { on_delete: 'SET NULL' } })
    const legacy = collection({ name: 'cleanup_legacy', label: 'Legacy' })
    await writer.createCollection(legacy, legacy.fields[0])
    const a = await writer.createItem('cleanup_articles', {})
    const b = await writer.createItem('cleanup_articles', { parent: a.id })
    await writer.updateItem('cleanup_articles', a.id as string, { parent: b.id })
    await writer.createItem('cleanup_legacy', {})
    const role = await writer.createSystemResource('roles', { name: 'Cleanup Editor' })
    const policy = await writer.createSystemResource('policies', { name: 'Cleanup Editor', admin_access: false, app_access: false })
    await writer.createSystemResource('access', { role: role.id, policy: policy.id })
    await writer.createSystemResource('permissions', { policy: policy.id, collection: 'cleanup_articles', action: 'read', fields: ['*'], permissions: {} })
    const ordinary = await writer.createSystemResource('users', { email: 'ordinary@example.com', role: role.id, status: 'active' })
    const folder = await writer.createSystemResource('folders', { name: 'Cleanup uploads' })
    const form = new FormData()
    form.set('folder', String(folder.id))
    form.set('file', new Blob(['temporary file'], { type: 'text/plain' }), 'cleanup.txt')
    const upload = await fetch(`${url}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form })
    assert.equal(upload.ok, true)
    const file = ((await upload.json()) as { data: { id: string; filename_disk: string } }).data
    const diskPath = path.join(uploads, file.filename_disk)
    assert.equal(existsSync(diskPath), true)
    const manifest: Manifest = {
      manifestVersion: 1, generator: { name: 'test', version: '1' }, source: { algorithm: 'sha256', digest: 'a'.repeat(64), files: [] },
      collections: [{ ...definition, fields: [] }], fields: [], relations: [],
      resources: { roles: [], policies: [], access: [], permissions: [], presets: [], folders: [] },
    }
    const singleton = collection({ name: 'cleanup_singleton', label: 'Singleton', fields: [field.string('title')] })
    await writer.createCollection(singleton, singleton.fields[0])
    await writer.createField('cleanup_singleton', singleton.fields.find((row) => row.field === 'title')!)
    await writer.createItem('cleanup_singleton', { title: 'singleton content' })
    await writer.updateCollection('cleanup_singleton', { singleton: true })
    const readSnapshot = () => readCleanupSnapshot(reader)
    const before = await readSnapshot()
    const dryRun = await executeCleanup({ mode: 'full', manifest, readSnapshot, writer, dryRun: true })
    assert.equal(dryRun.status, 'planned', JSON.stringify(dryRun.blockers))
    assert.equal(existsSync(diskPath), true)
    const clean = await executeCleanup({ mode: 'data', manifest, readSnapshot, writer, confirm: true })
    assert.equal(clean.status, 'success', JSON.stringify(clean.failure ?? clean.blockers))
    assert.equal((await reader.listItems('cleanup_articles')).length, 0)
    assert.equal(existsSync(diskPath), true)
    const ownerField = field.m2o('user_owner', { collection: 'directus_users', required: true, onDelete: 'RESTRICT' })
    await writer.createField('cleanup_articles', ownerField)
    await writer.createRelation({ collection: 'cleanup_articles', field: 'user_owner', related_collection: 'directus_users', meta: { many_collection: 'cleanup_articles', many_field: 'user_owner', one_collection: 'directus_users' }, schema: { on_delete: 'RESTRICT' } })
    await writer.createItem('cleanup_articles', { user_owner: ordinary.id })
    await request('settings', 'PATCH', { project_logo: file.id })
    const blocked = await executeCleanup({ mode: 'full', manifest, readSnapshot, writer, confirm: true })
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.completed.length, 0)
    assert.equal(existsSync(diskPath), true)
    await request('settings', 'PATCH', { project_logo: null })
    const reset = await executeCleanup({ mode: 'full', manifest, readSnapshot, writer, confirm: true })
    assert.equal(reset.status, 'success', JSON.stringify(reset.failure ?? reset.blockers))
    assert.equal(reset.verified, true)
    assert.equal(existsSync(diskPath), false)
    assert.equal((await reader.listAll('users')).length, 1)
    assert.equal((await reader.readState()).collections.some((row) => row.collection === 'cleanup_legacy'), false)
    const admin = (await reader.listAll('users')).find((row) => row.id === before.currentUser)!
    assert.equal(admin.email, 'cleanup@example.com')
    await login()
    const repeated = await executeCleanup({ mode: 'full', manifest, readSnapshot, writer, confirm: true })
    assert.equal(repeated.status, 'success', JSON.stringify(repeated.failure ?? repeated.blockers))
    assert.equal(repeated.completed.length, 0)
    t.diagnostic('临时 SQLite 与 uploads 中验证文件删除、普通用户删除、管理员密码登录与 reset 幂等')

    await t.test('受管资源丢失登记可恢复，Studio 改名阻断，reset 后可重建', async (managed) => {
      const context = { cwd: directory, packageVersion: '1.0.0' }
      const statePath = path.join(directory, 'dsk/.managed-state.json')
      const configPath = path.join(directory, 'dsk/config.json')
      const directus = JSON.parse(readFileSync(packagePath, 'utf8')).version
      writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ dependencies: { directus } }))
      await initCommand(context, false)
      // 禁用 shell 覆盖，保证所有命令只连接本次测试创建的实例。
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      config.env.allowedVariables = []
      writeFileSync(configPath, JSON.stringify(config))
      writeFileSync(path.join(directory, '.env'), `PUBLIC_URL=${url}\nADMIN_TOKEN=${token}\nDB_CLIENT=sqlite3\n`, { mode: 0o600 })
      writeFileSync(path.join(directory, 'dsk/resources/roles.ts'), `export default [
        { type: 'roles', key: 'editor', data: { name: 'Managed Editor' } },
        { type: 'policies', key: 'read', data: { name: 'Managed Read', admin_access: false, app_access: false } },
        { type: 'access', key: 'binding', data: { role: { $ref: 'roles.editor' }, user: null, policy: { $ref: 'policies.read' } } },
        { type: 'permissions', key: 'files', data: { policy: { $ref: 'policies.read' }, collection: 'directus_files', action: 'read', fields: ['*'], permissions: {} } },
      ]`)
      const initial = await bootstrapCommand(context)
      assert.equal(initial.status, 'success', JSON.stringify(initial.resources?.failure))
      const registered = () => JSON.parse(readFileSync(statePath, 'utf8'))
      const { id } = registered().resources.roles.editor
      assert.equal(typeof id, 'string')
      assert.equal(registered().projectId, (await reader.readObject('settings', 'project_id')).project_id)
      assert.equal((await bootstrapCommand(context)).resources?.operations.every((op) => op.action === 'unchanged'), true)

      await managed.test('受管删除先核对实际业务外键，解除引用后才允许删除角色', async () => {
        const file = path.join(directory, 'dsk/resources/foreign.ts')
        const role = { type: 'roles', key: 'reviewer', data: { name: 'Managed Reviewer' } }
        const declare = async (items: object[]) => {
          writeFileSync(file, 'export default ' + JSON.stringify(items))
          await buildCommand(context, false)
        }
        await declare([role])
        assert.equal((await resourcesApplyCommand(context, {})).status, 'success')
        const reviewer = registered().resources.roles.reviewer.id
        const articles = collection({ name: 'managed_articles', label: 'Articles' })
        await writer.createCollection(articles, articles.fields[0])
        await writer.createField('managed_articles', field.m2o('editor_role', { collection: 'directus_roles' }))
        await writer.createRelation({
          collection: 'managed_articles', field: 'editor_role', related_collection: 'directus_roles',
          meta: { many_collection: 'managed_articles', many_field: 'editor_role', one_collection: 'directus_roles' },
          schema: { on_delete: 'CASCADE' },
        })
        const article = await writer.createItem('managed_articles', { editor_role: reviewer })
        await declare([{ ...role, delete: true }])
        const blocked = await resourcesApplyCommand(context, { confirmDestructive: true })
        assert.equal(blocked.status, 'blocked')
        assert.match(blocked.operations.find(op => op.key === role.key)?.reason ?? '', /managed_articles\.editor_role/)
        assert.deepEqual(blocked.completed, [])
        assert.equal((await reader.listItems('managed_articles'))[0]?.editor_role, reviewer)
        await writer.deleteItem('managed_articles', article.id as string)
        assert.equal((await resourcesApplyCommand(context, { confirmDestructive: true })).status, 'success')
        assert.equal(registered().resources.roles.reviewer, undefined)
        await writer.deleteCollection('managed_articles')
        await declare([])
      })

      await managed.test('确认预览保留授权差异，关闭已复核的 TFA 时阻断同步', async () => {
        const policy = registered().resources.policies.read.id
        await writer.updateSystemResource('policies', policy, { enforce_tfa: true })
        const review = await resourcesAdoptCommand(context, { confirm: true, dryRun: true })
        assert.deepEqual(review.resources.find(row => row.type === 'policies')?.fields, ['enforce_tfa'])
        assert.equal((await resourcesAdoptCommand(context, { confirm: true })).blocked, false)
        await writer.updateSystemResource('policies', policy, { enforce_tfa: false })
        assert.equal((await resourcesApplyCommand(context, {})).status, 'blocked')
        assert.equal((await resourcesAdoptCommand(context, { confirm: true })).blocked, false)
        assert.equal((await statusCommand(context)).blocked, false)
      })

      await managed.test('批量调整授权在第一次写入前阻断危险顺序，安全顺序中途失败也不授予 Guest 管理权限', async (t) => {
        const file = path.join(directory, 'dsk/resources/inheritance.ts')
        const declare = async (roles: object[]) => {
          const items = [
            { type: 'roles', key: 'root', data: { name: 'Root' } }, ...roles,
            { type: 'policies', key: 'owner', data: { name: 'Owner', admin_access: true, app_access: true } },
            { type: 'access', key: 'owner', data: { role: { $ref: 'roles.root' }, policy: { $ref: 'policies.owner' }, user: null } },
          ]
          writeFileSync(file, 'export default ' + JSON.stringify(items))
          await buildCommand(context, false)
        }
        const role = (key: string, parent: string | null) => ({ type: 'roles', key, data: { name: key, parent } })
        await declare([role('A', null), role('B', null)])
        assert.equal((await resourcesApplyCommand(context, {})).status, 'success')
        const { A, B, root } = registered().resources.roles
        await writer.updateSystemResource('roles', B.id, { parent: A.id })
        const guest = await request('roles', 'POST', { name: 'Guest', parent: B.id })
        const guestToken = randomUUID()
        await request('users', 'POST', { role: guest.id, token: guestToken, status: 'active', email: 'guest@example.com' })
        const guestReader = new DirectusReader(url, guestToken)
        const admin = async () => (await guestReader.readObject('policies/me/globals')).admin_access
        assert.equal(await admin(), false)
        const promote = role('A', root.id)
        const detach = role('B', null)
        await declare([promote, detach])
        const unsafe = await resourcesApplyCommand(context, {})
        assert.equal(unsafe.status, 'blocked')
        assert.deepEqual(unsafe.completed, [])
        assert.equal(await admin(), false)

        await declare([detach, promote])
        const update = DirectusWriter.prototype.updateSystemResource
        t.mock.method(DirectusWriter.prototype, 'updateSystemResource', async function (this: DirectusWriter, ...args: Parameters<typeof update>) {
          if (args[1] === A.id) throw new Error('模拟第二次 PATCH 失败')
          return update.apply(this, args)
        })
        const partial = await resourcesApplyCommand(context, {})
        assert.equal(partial.status, 'failed')
        assert.deepEqual(partial.completed.map(op => op.key), ['B'])
        assert.equal(await admin(), false)
        t.mock.restoreAll()
        assert.equal((await resourcesApplyCommand(context, {})).status, 'success')
        assert.equal(await admin(), false)
        writeFileSync(file, 'export default []')
        await buildCommand(context, false)
      })

      renameSync(statePath, `${statePath}.old`)
      const unclaimed = await statusCommand(context)
      assert.deepEqual(unclaimed.schema, [], '空库内置 Schema 不应被报告为额外变化')
      assert.equal(unclaimed.resources.find((row) => row.type === 'roles' && row.key === 'editor')?.status, 'auto-adoptable')
      assert.equal((await resourcesAdoptCommand(context, { dryRun: true })).blocked, false)
      assert.equal((await resourcesApplyCommand(context, { dryRun: true })).status, 'success')
      assert.equal(existsSync(statePath), false)
      const recovered = await resourcesApplyCommand(context, {})
      assert.equal(recovered.status, 'success')
      assert.equal(registered().resources.roles.editor.id, id)

      await writer.updateSystemResource('roles', id, { name: 'Studio Editor' })
      const drift = await statusCommand(context)
      assert.equal(drift.blocked, true)
      assert.equal(drift.resources.find((row) => row.type === 'roles' && row.key === 'editor')?.status, 'drift')
      const preview = await resourcesApplyCommand(context, { dryRun: true })
      assert.equal(preview.status, 'blocked')
      assert.equal((await bootstrapCommand(context)).status, 'blocked')
      assert.equal((await reader.listAll('roles')).some((row) => row.name === 'Managed Editor'), false)
      assert.equal(registered().resources.roles.editor.id, id)

      const cleared = await cleanupCommand(context, { mode: 'full', confirm: true })
      assert.equal(cleared.verified, true, JSON.stringify(cleared.failure ?? cleared.blockers))
      assert.equal(registered().resources.roles?.editor, undefined)
      assert.equal((await bootstrapCommand(context)).status, 'success')
      assert.notEqual(registered().resources.roles.editor.id, id)
      assert.equal((await reader.listAll('roles')).filter((row) => row.name === 'Managed Editor').length, 1)

      await managed.test('reset 只解除已删除的文件夹登记，缺失翻译经显式核对后可重建', async () => {
        writeFileSync(path.join(directory, 'dsk/resources/folders.ts'), `export default [
          { type: 'folders', key: 'media', data: { name: 'Managed Media', parent: null, type: 'files' } },
        ]`)
        assert.equal((await bootstrapCommand(context)).status, 'success')
        const { folders, translations } = registered().resources
        assert.ok(translations['hello-zh'].id)
        await writer.deleteSystemResource('folders', folders.media.id)
        await writer.deleteSystemResource('translations', translations['hello-zh'].id)
        const missing = await statusCommand(context)
        assert.equal(missing.resources.find((row) => row.type === 'folders' && row.key === 'media')?.status, 'missing-managed')

        const result = await cleanupCommand(context, { mode: 'full', confirm: true })
        assert.equal(result.status, 'success', JSON.stringify(result.failure ?? result.blockers))
        assert.equal(result.verified, true)
        assert.equal(registered().resources.folders?.media, undefined)
        assert.deepEqual(registered().resources.translations, translations)
        const after = await statusCommand(context)
        assert.equal(after.resources.find(row => row.key === 'hello-zh')?.status, 'missing-managed')
        assert.equal((await resourcesAdoptCommand(context, { confirm: true })).blocked, false)
        assert.equal(registered().resources.translations['hello-zh'], undefined)
        assert.equal((await bootstrapCommand(context)).status, 'success')
        assert.notEqual(registered().resources.translations['hello-zh'].id, translations['hello-zh'].id)
        assert.notEqual(registered().resources.folders.media.id, folders.media.id)
      })

      await managed.test('reset 中断时只释放已成功删除的登记', async (t) => {
        const initial = registered().resources
        const remove = DirectusWriter.prototype.deleteSystemResource
        t.mock.method(DirectusWriter.prototype, 'deleteSystemResource', async function (this: DirectusWriter, endpoint: string, id: string | number) {
          if (endpoint === 'roles') throw new Error('模拟角色删除失败')
          await remove.call(this, endpoint, id)
        })
        const partial = await cleanupCommand(context, { mode: 'full', confirm: true })
        assert.equal(partial.status, 'failed')
        assert.match(partial.failure?.message ?? '', /模拟角色删除失败/)
        assert.equal(registered().resources.access.binding, undefined)
        assert.deepEqual(registered().resources.roles, initial.roles)
        assert.deepEqual(registered().resources.folders, initial.folders)
      })

      await managed.test('reset 后登记保存失败时仍返回已完成的删除和验证结果', async () => {
        const extra = await writer.createSystemResource('folders', { name: 'Cleanup marker' })
        const ignore = path.join(directory, 'dsk/.gitignore')
        const result = await cleanupCommand(context, {
          mode: 'full',
          authorize: async () => {
            // 用临时目录模拟登记保存时 .gitignore 不可写，避免依赖系统权限。
            renameSync(ignore, `${ignore}.old`)
            mkdirSync(ignore)
            return true
          },
        })
        assert.equal(result.status, 'failed')
        assert.equal(result.verified, true)
        assert.ok(result.completed.some((op) => op.resource === 'folders' && op.id === extra.id))
        assert.match(result.failure?.message ?? '', /登记保存失败/)
      })
    })
  } finally {
    if (server && server.exitCode === null) {
      const exited = once(server, 'exit')
      server.kill('SIGTERM')
      await exited
    }
    rmSync(directory, { recursive: true, force: true })
  }
})
