import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { runResourceSync, syncResources, type ResourceReader, type ResourceWriter } from '../src/resources.js'
import { env, ref, resource, systemRef } from '../src/index.js'
import { ManagedResources } from '../src/managed-resources.js'
import { DirectusWriter } from '../src/directus.js'
import { validateManifest } from '../src/validate.js'
import type { Manifest, ResourceDefinition, ResourceType } from '../src/types.js'

class MemoryResources implements ResourceReader, ResourceWriter {
  data = new Map<string, Array<Record<string, unknown>>>()
  writes: string[] = []

  async listSystemResource(endpoint: string): Promise<Array<Record<string, unknown>>> {
    return [...(this.data.get(endpoint) ?? [])]
  }

  async createSystemResource(endpoint: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rows = this.data.get(endpoint) ?? []
    const saved = { ...data, id: `${endpoint}-${rows.length + 1}` }
    rows.push(saved)
    this.data.set(endpoint, rows)
    this.writes.push(`create:${endpoint}`)
    return saved
  }

  async updateSystemResource(endpoint: string, id: string | number, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.writes.push(`update:${endpoint}.${id}`)
    const saved = { ...data, id }
    const rows = this.data.get(endpoint) ?? []
    const index = rows.findIndex((row) => row.id === id)
    if (index >= 0) rows[index] = { ...rows[index], ...saved }
    return saved
  }

  async deleteSystemResource(endpoint: string, id: string | number): Promise<void> {
    this.writes.push(`delete:${endpoint}.${id}`)
    this.data.set(endpoint, (this.data.get(endpoint) ?? []).filter((row) => row.id !== id))
  }
}

function definitions(overrides: Partial<Record<ResourceType, ResourceDefinition[]>> = {}): Record<ResourceType, ResourceDefinition[]> {
  return { settings: [], folders: [], roles: [], policies: [], access: [], permissions: [], presets: [], translations: [], ...overrides }
}

test('folders 按 name + parent + type 区分文件库与流程库', async () => {
  const store = new MemoryResources()
  store.data.set('folders', [
    { id: 'files', name: 'Shared', parent: null, type: 'files' },
    { id: 'flows', name: 'Shared', parent: null, type: 'flows' },
  ])
  const result = await syncResources({
    definitions: definitions({ folders: [
      { type: 'folders', key: 'files', data: { name: 'Shared', parent: null } },
      { type: 'folders', key: 'flows', data: { name: 'Shared', parent: null, type: 'flows' } },
    ] }),
    reader: store,
    dryRun: true,
  })
  assert.equal(result.operations.find((operation) => operation.key === 'files')?.action, 'unchanged')
  assert.equal(result.operations.find((operation) => operation.key === 'files')?.id, 'files')
  assert.equal(result.operations.find((operation) => operation.key === 'flows')?.action, 'unchanged')
  assert.equal(result.operations.find((operation) => operation.key === 'flows')?.id, 'flows')
})

test('folder 改名被视为新资源，旧资源保留', async () => {
  const store = new MemoryResources()
  store.data.set('folders', [{ id: 'old', name: 'Old', parent: null, type: 'files' }])
  const result = await syncResources({
    definitions: definitions({ folders: [{ type: 'folders', key: 'renamed', data: { name: 'New', parent: null } }] }),
    reader: store,
    writer: store,
    dryRun: true,
  })
  assert.equal(result.operations[0]?.action, 'create')
  assert.equal(store.data.get('folders')?.length, 1)
})

test('旧 SDK reader 在删除目录时不隐式枚举文件或流程，受管删除必须能核对引用', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsk-folder-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new MemoryResources()
  const data = { name: 'Media', parent: null, type: 'files' }
  store.data.set('folders', [{ id: 'media', ...data }])
  const options = {
    definitions: definitions({ folders: [{ type: 'folders', key: 'media', delete: true, data }] }),
    reader: { listSystemResource: async (endpoint: string) => {
      assert.ok(!['files', 'flows'].includes(endpoint))
      return store.listSystemResource(endpoint)
    } },
    dryRun: true, confirmDestructive: true,
  }
  assert.equal((await syncResources(options)).operations[0]?.action, 'delete')
  await assert.rejects(runResourceSync(options, new ManagedResources(directory, 'dev')), /反向引用读取能力/)
})

test('创建响应丢失后停止写入，下一次按唯一业务键认领，不重复 POST', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsk-lost-response-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new MemoryResources()
  const data = { name: 'Media', parent: null, type: 'files' }
  const writer = new DirectusWriter('http://localhost', undefined, 1000, 3, async () => {
    await store.createSystemResource('folders', data)
    throw new TypeError('network failure')
  }, async () => {})
  const run = () => runResourceSync({
    definitions: definitions({ folders: [resource('folders', { key: 'media', data })] }),
    reader: store, writer,
  }, new ManagedResources(directory, 'dev'))
  const first = await run()
  assert.equal(first.status, 'failed')
  assert.match(first.failure!.message, /创建结果不确定/)
  assert.deepEqual(first.completed, [])
  assert.deepEqual(store.writes, ['create:folders'])
  assert.equal((await run()).operations[0]?.adopt, true)
  assert.equal((await run()).operations[0]?.action, 'unchanged')
  assert.deepEqual(store.writes, ['create:folders'])
})

test('folders 非法字段或 type 在写入前失败', async () => {
  const store = new MemoryResources()
  await assert.rejects(
    () => syncResources({
      definitions: definitions({ folders: [{ type: 'folders', key: 'bad', data: { name: 'X', type: 'invalid' } }] }),
      reader: store,
    }),
    /Folders 校验失败/,
  )
  await assert.rejects(
    () => syncResources({
      definitions: definitions({ folders: [{ type: 'folders', key: 'bad', data: { name: 'X', extra: true } }] }),
      reader: store,
    }),
    /Folders 校验失败/,
  )
})

test('presets 按 collection + bookmark + role + user 匹配 global / role / personal', async () => {
  const store = new MemoryResources()
  store.data.set('presets', [
    { id: 'global', collection: 'articles', bookmark: null, role: null, user: null },
    { id: 'role', collection: 'articles', bookmark: 'Editor view', role: 'editor', user: null },
    { id: 'personal', collection: 'articles', bookmark: 'My view', role: null, user: 'writer' },
  ])
  const result = await syncResources({
    definitions: definitions({ presets: [
      { type: 'presets', key: 'global', data: { collection: 'articles', bookmark: null, role: null, user: null } },
      { type: 'presets', key: 'role', data: { collection: 'articles', bookmark: 'Editor view', role: 'editor', user: null } },
    ] }),
    reader: store,
    dryRun: true,
  })
  assert.equal(result.operations.find((operation) => operation.key === 'global')?.id, 'global')
  assert.equal(result.operations.find((operation) => operation.key === 'global')?.action, 'unchanged')
  assert.equal(result.operations.find((operation) => operation.key === 'role')?.id, 'role')
  assert.equal(result.operations.find((operation) => operation.key === 'role')?.action, 'unchanged')
  assert.equal(result.operations.some((operation) => operation.id === 'personal'), false)
})

test('旧模式省略的身份维度按默认值匹配，保留显式个人资源支持', async () => {
  const store = new MemoryResources()
  const access = { policy: 'p' }
  const preset = { collection: 'articles' }
  const personal = { role: null, user: 'user' }
  store.data.set('access', [{ id: 1, ...access, ...personal }])
  store.data.set('presets', [{ id: 2, ...preset, ...personal, bookmark: null }])
  const sync = (identity: Record<string, string | null>, remove: boolean) => syncResources({
    definitions: definitions({
      access: [resource('access', { key: 'grant', data: { ...access, ...identity }, delete: remove })],
      presets: [resource('presets', { key: 'layout', data: { ...preset, ...identity }, delete: remove })],
    }), reader: store, writer: store, dryRun: !remove, confirmDestructive: true,
  })
  assert.deepEqual((await sync({}, false)).operations.map(op => op.action), ['create', 'create'])
  assert.deepEqual((await sync({}, true)).operations.map(op => op.action), ['unchanged', 'unchanged'])
  assert.deepEqual(store.writes, [])
  assert.deepEqual((await sync(personal, false)).operations.map(op => op.id), [1, 2])
  store.data.set('presets', [{ id: 3, ...preset, user: null, role: null, bookmark: 'Other' }])
  await sync({}, true)
  assert.deepEqual(store.writes, [])
})

test('旧项目同样阻止在撤销旧 Permission 前绑定 Access，其他策略不受影响', async () => {
  const store = new MemoryResources()
  const data = { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] }
  store.data.set('permissions', [{ id: 1, ...data }])
  const sync = (policy: string) => syncResources({
    definitions: definitions({
      access: [resource('access', { key: 'new', data: { policy, role: null, user: null } })],
      permissions: [resource('permissions', { key: 'old', data, delete: true })],
    }), reader: store, writer: store, confirmDestructive: true,
  })
  assert.equal((await sync('p')).status, 'blocked')
  assert.deepEqual(store.writes, [])
  assert.equal((await sync('other')).status, 'success')
  assert.deepEqual(store.writes, ['create:access', 'delete:permissions.1'])
})

test('SDK 拒绝重复 DSL key 和解析引用后重复的权限身份，不反复覆盖字段范围', async () => {
  const store = new MemoryResources()
  const policy = resource('policies', { key: 'read', data: { name: 'Read' } })
  const data = { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] }
  const read = resource('permissions', { key: 'read', data })
  store.data.set('policies', [{ id: 'p', ...policy.data }])
  store.data.set('permissions', [{ id: 1, ...data }])
  const sync = (second: ResourceDefinition) => syncResources({
    definitions: definitions({ policies: [policy], permissions: [read, second] }), reader: store, writer: store,
  })
  await assert.rejects(sync({ ...read, data: { ...data, collection: 'reviews' } }), /重复/)
  const limited = { ...read, key: 'limited', data: { ...data, policy: ref('policies.read'), fields: ['title'] } }
  assert.equal((await sync(limited)).status, 'blocked')
  assert.deepEqual(store.writes, [])
})

test('SDK 的角色 ID 不能来自继承属性或空白环境变量，避免写成匿名授权', async () => {
  const store = new MemoryResources()
  const sync = (name: string) => syncResources({
    definitions: definitions({ access: [resource('access', { key: 'editor', data: { policy: 'p', role: { $env: name } } })] }),
    environment: { EMPTY: '  ', ROLE: 'editor' }, reader: store, writer: store,
  })
  for (const name of ['constructor', '__proto__', 'EMPTY']) await assert.rejects(sync(name), /环境变量/)
  assert.deepEqual(store.writes, [])
  assert.equal((await sync('ROLE')).status, 'success')
  assert.equal(store.data.get('access')![0]!.role, 'editor')
})

test('旧项目不能在撤销角色 Access 前扩权或在旧权限收紧前挂接子角色', async () => {
  const store = new MemoryResources()
  const grant = { role: 'parent', user: null, policy: 'p' }
  const read = { policy: 'p', collection: 'articles', action: 'read', fields: ['title'] }
  store.data.set('roles', [{ id: 'parent', name: 'Parent', parent: null }, { id: 'child', name: 'Child', parent: null }])
  store.data.set('access', [{ id: 1, ...grant }])
  const sync = (changes: Partial<Record<ResourceType, ResourceDefinition[]>>) => syncResources({
    definitions: definitions({ ...changes, permissions: [resource('permissions', { key: 'read', data: read })] }),
    reader: store, writer: store, confirmDestructive: true,
  })
  assert.equal((await sync({ access: [resource('access', { key: 'revoke', data: grant, delete: true })] })).status, 'blocked')
  const roles = [resource('roles', { key: 'child', data: { name: 'Child', parent: 'parent' } })]
  store.data.set('policies', [{ id: 'p', name: 'Read', admin_access: true }])
  const policies = [resource('policies', { key: 'read', data: { name: 'Read', admin_access: false } })]
  assert.equal((await syncResources({ definitions: definitions({ roles, policies }), reader: store, writer: store })).status, 'blocked')
  store.data.set('permissions', [{ id: 1, ...read, fields: ['*'] }])
  assert.equal((await sync({ roles })).status, 'blocked')
  assert.deepEqual(store.writes, [])
})

test('写入失败的服务器回显与 SDK writer 异常不暴露环境变量或凭据', async () => {
  const store = new MemoryResources()
  store.data.set('settings', [{ id: 1, project_name: 'Old' }])
  const remote = new DirectusWriter('http://localhost', undefined, 1000, 1, async () =>
    Response.json({ errors: [{ message: 'Invalid value: synthetic-private-title' }] }, { status: 400 }))
  store.updateSystemResource = async () => { throw new Error('api_key=synthetic-private-key') }
  for (const writer of [remote, store]) {
    const result = await syncResources({
      definitions: definitions({ settings: [resource('settings', { key: 'settings', data: { project_name: writer === remote ? env('TITLE') : 'New' } })] }),
      environment: { TITLE: 'synthetic-private-title' }, reader: store, writer,
    })
    assert.equal(result.status, 'failed')
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private/)
  }
})

test('presets 自然键重复或 user + role 同时非 null 在写入前失败', async () => {
  const store = new MemoryResources()
  await assert.rejects(
    () => syncResources({
      definitions: definitions({ presets: [
        { type: 'presets', key: 'one', data: { collection: 'articles', bookmark: 'X', role: null, user: null } },
        { type: 'presets', key: 'two', data: { collection: 'articles', bookmark: 'X', role: null, user: null } },
      ] }),
      reader: store,
    }),
    /Presets 校验失败/,
  )
  await assert.rejects(
    () => syncResources({
      definitions: definitions({ presets: [{ type: 'presets', key: 'bad', data: { collection: 'articles', bookmark: 'X', role: 'editor', user: 'writer' } }] }),
      reader: store,
    }),
    /Presets 校验失败/,
  )
})

test('settings singleton 只更新声明字段并收敛', async () => {
  const store = new MemoryResources()
  store.data.set('settings', [{ id: 1, project_name: 'Old', project_color: '#000000', default_language: 'en-US' }])
  const settingsDefinitions = definitions({
    settings: [{ type: 'settings', key: 'settings', data: { project_name: 'New', default_language: 'zh-CN' } }],
  })
  const result = await syncResources({ definitions: settingsDefinitions, reader: store, writer: store })
  assert.equal(result.status, 'success')
  assert.deepEqual(store.writes, ['update:settings.1'])
  assert.deepEqual(result.operations[0]?.changes?.map((change) => change.path).sort(), ['default_language', 'project_name'])
  assert.equal(store.data.get('settings')?.[0]?.project_color, '#000000')

  const converged = await syncResources({ definitions: settingsDefinitions, reader: store, dryRun: true })
  assert.equal(converged.operations[0]?.action, 'unchanged')
})

for (const mode of ['SDK', 'managed']) {
  test(`${mode} settings 整体脱敏包含嵌套 env 的变更字段，写入时仍使用真实值`, async (t) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'dsk-redact-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const store = new MemoryResources()
    store.data.set('settings', [{ id: 1, project_name: 'Old', theme_light_overrides: { colors: ['old-private'] } }])
    const data = { project_name: 'New', theme_light_overrides: { colors: ['blue', { primary: env('PRIMARY') }] } }
    const options = {
      definitions: definitions({ settings: [{ type: 'settings', key: 'settings', data }] }),
      reader: store, writer: store, environment: { PRIMARY: 'new-private' },
    }
    for (const dryRun of [true, false]) {
      const result = mode === 'SDK'
        ? await syncResources({ ...options, dryRun })
        : await runResourceSync({ ...options, dryRun }, new ManagedResources(directory, 'dev'))
      assert.equal(result.status, 'success')
      assert.deepEqual(result.operations[0]?.changes, [
        { path: 'project_name', current: 'Old', target: 'New' },
        { path: 'theme_light_overrides', current: '[REDACTED]', target: '[REDACTED]' },
      ])
      assert.doesNotMatch(JSON.stringify(result), /old-private|new-private/)
    }
    assert.deepEqual(store.writes, ['update:settings.1'])
    assert.deepEqual(store.data.get('settings')?.[0]?.theme_light_overrides, { colors: ['blue', { primary: 'new-private' }] })
  })
}

test('旧模式和受管同步均隐藏当前或目标中的嵌套凭证，实际 PATCH 使用原值', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsk-sensitive-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new MemoryResources()
  const old = { id: 1, theme_light_overrides: { api_key: 'fixture-theme' }, project_url: 'https://example.test/?access_token=fixture-url' }
  const data = { key: 'welcome', language: 'en-US', value: 'Hello' }
  const target = { theme_light_overrides: null, project_url: 'https://example.test/', theme_dark_overrides: { args: [{ name: 'API Key', value: 'fixture-arg' }] } }
  const options = {
    definitions: definitions({
      settings: [resource('settings', { key: 'settings', data: target })],
      translations: [resource('translations', { key: 'welcome', data })],
    }), reader: store, writer: store,
  }
  for (const managed of [undefined, new ManagedResources(directory, 'dev')]) {
    store.data.set('settings', [old])
    store.data.set('translations', [{ id: 2, ...data, value: 'Authorization: Bearer fixture-old' }])
    managed?.register('translations', 'welcome', 2, data)
    const result = await runResourceSync(options, managed)
    assert.equal(result.status, 'success')
    assert.doesNotMatch(JSON.stringify(result), /fixture-/)
    assert.deepEqual(store.data.get('settings')![0], { id: 1, ...target })
    assert.equal(store.data.get('translations')![0]!.value, 'Hello')
  }
})

test('settings 支持 custom_css、module_bar 与 theme overrides', async () => {
  const store = new MemoryResources()
  store.data.set('settings', [{ id: 1, custom_css: null, module_bar: null, theme_light_overrides: null, theme_dark_overrides: null }])
  const result = await syncResources({
    definitions: definitions({ settings: [{
      type: 'settings',
      key: 'settings',
      data: {
        custom_css: '.site-badge { color: red; }',
        module_bar: [
          { type: 'module', id: 'content', enabled: true },
          { type: 'link', id: 'docs', name: 'Docs', icon: 'book', url: 'https://example.com/docs', enabled: false },
        ],
        theme_light_overrides: { '--primary': '#000000' },
        theme_dark_overrides: { '--primary': '#ffffff' },
      },
    }] }),
    reader: store,
    writer: store,
  })
  assert.equal(result.status, 'success')
  assert.deepEqual(result.operations[0]?.changes?.map((change) => change.path).sort(), [
    'custom_css',
    'module_bar',
    'theme_dark_overrides',
    'theme_light_overrides',
  ])
  const saved = store.data.get('settings')?.[0]
  assert.equal(saved?.custom_css, '.site-badge { color: red; }')
  assert.deepEqual(saved?.module_bar, [
    { type: 'module', id: 'content', enabled: true },
    { type: 'link', id: 'docs', name: 'Docs', icon: 'book', url: 'https://example.com/docs', enabled: false },
  ])
  const converged = await syncResources({ definitions: definitions({ settings: [{
    type: 'settings', key: 'settings',
    data: {
      custom_css: '.site-badge { color: red; }',
      module_bar: [
        { type: 'module', id: 'content', enabled: true },
        { type: 'link', id: 'docs', name: 'Docs', icon: 'book', url: 'https://example.com/docs', enabled: false },
      ],
      theme_light_overrides: { '--primary': '#000000' },
      theme_dark_overrides: { '--primary': '#ffffff' },
    },
  }] }), reader: store, dryRun: true })
  assert.equal(converged.operations[0]?.action, 'unchanged')
})

test('settings 校验 module_bar 结构和 theme overrides 类型', async () => {
  const store = new MemoryResources()
  for (const data of [
    { module_bar: [{ type: 'module', id: 'content', enabled: 'yes' }] },
    { module_bar: [{ type: 'link', id: 'docs', enabled: true }] },
    { module_bar: [{ type: 'module', id: 'content', enabled: true, extra: true }] },
    { theme_light_overrides: [] },
    { custom_css: 1 },
  ]) {
    await assert.rejects(
      () => syncResources({ definitions: definitions({ settings: [{ type: 'settings', key: 'settings', data }] }), reader: store }),
      /Settings 校验失败/,
    )
  }
})

test('settings 记录缺失、重复声明或非法字段在写入前失败', async () => {
  const store = new MemoryResources()
  await assert.rejects(
    () => syncResources({ definitions: definitions({ settings: [{ type: 'settings', key: 'settings', data: { project_name: 'X' } }] }), reader: store }),
    /settings 记录缺失/,
  )
  await assert.rejects(
    () => syncResources({
      definitions: definitions({ settings: [
        { type: 'settings', key: 'settings', data: { project_name: 'A' } },
        { type: 'settings', key: 'settings', data: { project_name: 'B' } },
      ] }),
      reader: store,
    }),
    /Settings 校验失败/,
  )
  await assert.rejects(
    () => syncResources({ definitions: definitions({ settings: [{ type: 'settings', key: 'settings', data: { license: 'secret' } }] }), reader: store }),
    /Settings 校验失败/,
  )
  await assert.rejects(
    () => syncResources({ definitions: definitions({ settings: [{ type: 'settings', key: 'settings', delete: true, data: { project_name: 'X' } }] }), reader: store }),
    /Settings 校验失败/,
  )
})

test('权限链校验名称、引用、动作和 admin_access 审查提示', async () => {
  await assert.rejects(
    () => syncResources({
      definitions: definitions({ policies: [
        { type: 'policies', key: 'one', data: { name: 'Duplicate Policy' } },
        { type: 'policies', key: 'two', data: { name: 'Duplicate Policy' } },
      ] }),
      reader: new MemoryResources(),
    }),
    /权限链校验失败/,
  )
  await assert.rejects(
    () => syncResources({
      definitions: definitions({ permissions: [{ type: 'permissions', key: 'bad', data: { policy: ref('policies.editor'), collection: 'articles', action: 'write' } }] }),
      reader: new MemoryResources(),
    }),
    /权限链校验失败/,
  )
  const store = new MemoryResources()
  const result = await syncResources({
    definitions: definitions({ policies: [{ type: 'policies', key: 'admin', data: { name: 'Admin Policy', admin_access: true } }] }),
    reader: store,
    writer: store,
  })
  assert.equal(result.status, 'success')
  const operation = result.operations.find((item) => item.key === 'admin')
  assert.equal(operation?.dangerous, true)
  assert.match(operation?.reason ?? '', /admin_access=true/)
})

test('policies.ip_access 支持数组、null 和旧字符串，写入后按 Directus 数组收敛', async () => {
  const store = new MemoryResources()
  const addresses = ['192.0.2.5', '198.51.100.0/24']
  const sync = (ip_access: ResourceDefinition['data'][string]) => syncResources({
    definitions: definitions({ policies: [resource('policies', { key: 'read', data: { name: 'Read', ip_access } })] }),
    reader: store, writer: store,
  })
  await sync(addresses.join(', '))
  assert.deepEqual(store.data.get('policies')?.[0]?.ip_access, addresses)
  for (const input of [addresses, addresses.join(',')]) assert.equal((await sync(input)).operations[0]?.action, 'unchanged')
  await sync(addresses[0]!)
  assert.deepEqual(store.data.get('policies')?.[0]?.ip_access, [addresses[0]])
  for (const input of [[], null]) {
    await sync(input)
    assert.deepEqual(store.data.get('policies')?.[0]?.ip_access, input)
  }
  store.writes.length = 0
  for (const input of [false, ' ', '192.0.2.5,', [''], [42]]) await assert.rejects(sync(input), /权限链校验失败/)
  assert.deepEqual(store.writes, [])
})

test('系统资源按依赖顺序创建并解析稳定引用', async () => {
  const store = new MemoryResources()
  const result = await syncResources({
    definitions: definitions({
      folders: [
        { type: 'folders', key: 'child', data: { name: 'Child', parent: ref('folders.root') } },
        { type: 'folders', key: 'root', data: { name: 'Root', parent: null } },
      ],
      roles: [{ type: 'roles', key: 'editor', data: { name: 'Editor', icon: 'edit' } }],
      policies: [{ type: 'policies', key: 'editor', data: { name: 'Editor Policy' } }],
      access: [{ type: 'access', key: 'editor', data: { role: ref('roles.editor'), policy: ref('policies.editor'), user: null } }],
      permissions: [{ type: 'permissions', key: 'editor-read', data: { policy: ref('policies.editor'), collection: 'articles', action: 'read' } }],
    }),
    reader: store,
    writer: store,
  })
  assert.equal(result.status, 'success')
  assert.deepEqual(store.writes, ['create:folders', 'create:folders', 'create:roles', 'create:policies', 'create:access', 'create:permissions'])
  assert.equal(store.data.get('folders')?.[1]?.parent, 'folders-1')
  assert.equal(store.data.get('permissions')?.[0]?.policy, 'policies-1')
})

test('系统 Public policy 引用解析现有资源且不创建或更新 policy', async () => {
  const store = new MemoryResources()
  store.data.set('policies', [{ id: 'public-policy', name: '$t:public_label' }])
  const result = await syncResources({
    definitions: definitions({
      permissions: [{
        type: 'permissions', key: 'public-articles-read',
        data: { policy: systemRef('policies.public'), collection: 'articles', action: 'read', permissions: {}, fields: ['*'] },
      }],
    }),
    reader: store,
    writer: store,
  })
  assert.equal(result.status, 'success')
  assert.deepEqual(store.writes, ['create:permissions'])
  assert.equal(store.data.get('permissions')?.[0]?.policy, 'public-policy')
})

test('系统 Public policy 缺失时在写入前失败', async () => {
  const store = new MemoryResources()
  await assert.rejects(
    () => syncResources({
      definitions: definitions({
        permissions: [{ type: 'permissions', key: 'public-read', data: { policy: systemRef('policies.public'), collection: 'articles', action: 'read' } }],
      }),
      reader: store,
      writer: store,
    }),
    /无法唯一解析系统资源 policies\.public/,
  )
  assert.deepEqual(store.writes, [])
})

test('DSL、Manifest V1 和已确认的 SDK 同步都拒绝非布尔 delete', async () => {
  const store = new MemoryResources()
  store.listSystemResource = async () => assert.fail('删除意图应在读取前校验')
  const schema = new Ajv2020({ strict: false }).compile(JSON.parse(readFileSync('schemas/manifest.schema.json', 'utf8')))
  const manifest: Manifest = {
    manifestVersion: 1, generator: { name: 'dsk', version: '3.1.0' },
    source: { algorithm: 'sha256', digest: '0'.repeat(64), files: [] },
    collections: [], fields: [], relations: [],
    resources: { folders: [], roles: [], policies: [], access: [], permissions: [], presets: [] },
  }
  const rows: ResourceDefinition[] = [
    { type: 'folders', key: 'folder', data: { name: 'Folder', parent: null } },
    { type: 'roles', key: 'role', data: { name: 'Role' } },
    { type: 'policies', key: 'policy', data: { name: 'Policy' } },
    { type: 'access', key: 'grant', data: { policy: 'p', role: 'r' } },
    { type: 'permissions', key: 'read', data: { policy: 'p', collection: 'articles', action: 'read' } },
    { type: 'presets', key: 'preset', data: { collection: 'articles' } },
  ]
  for (const row of rows) {
    const list = manifest.resources[row.type]!
    list.push({ ...row, delete: false })
    assert.equal(schema(manifest), true)
    assert.deepEqual(validateManifest(manifest, {}), [])
    for (const invalid of ['false', 1, null]) {
      const item = { ...row, delete: invalid as unknown as boolean }
      assert.throws(() => resource(row.type, item), /delete/)
      list[0] = item
      assert.equal(schema(manifest), false)
      assert.ok(validateManifest(manifest, {}).some(message => message.includes('delete')))
      await assert.rejects(syncResources({ definitions: manifest.resources, reader: store, writer: store, confirmDestructive: true }), /delete/)
    }
    list.pop()
  }
  assert.deepEqual(store.writes, [])
})

test('显式删除没有确认时整体阻断', async () => {
  const store = new MemoryResources()
  store.data.set('roles', [{ id: 'role-1', name: 'Legacy' }])
  const result = await syncResources({
    definitions: definitions({ roles: [{ type: 'roles', key: 'legacy', data: { name: 'Legacy' }, delete: true }] }),
    reader: store,
    writer: store,
  })
  assert.equal(result.status, 'blocked')
  assert.deepEqual(store.writes, [])
})

test('重复业务键产生 conflict 且不写入', async () => {
  const store = new MemoryResources()
  store.data.set('roles', [{ id: '1', name: 'Duplicate' }, { id: '2', name: 'Duplicate' }])
  const result = await syncResources({
    definitions: definitions({ roles: [{ type: 'roles', key: 'duplicate', data: { name: 'Duplicate' } }] }),
    reader: store,
    writer: store,
  })
  assert.equal(result.status, 'blocked')
  assert.equal(result.operations[0]?.action, 'conflict')
})

test('保留项不能引用待删或未声明的依赖，预览和确认执行都在读取前拒绝', async () => {
  const store = new MemoryResources()
  store.listSystemResource = async () => assert.fail('依赖校验应在读取前完成')
  for (const dryRun of [true, false]) {
    for (const policy of ['policies.legacy', 'policies.absent']) {
      await assert.rejects(syncResources({
        definitions: definitions({
          policies: [{ type: 'policies', key: 'legacy', data: { name: 'Legacy Policy' }, delete: true }],
          permissions: [{ type: 'permissions', key: 'read', data: { policy: ref(policy), collection: 'articles', action: 'read', fields: ['*'] } }],
        }),
        reader: store, writer: store, dryRun, confirmDestructive: true,
      }), /permissions\.read.*policies\.(legacy|absent)/)
    }
  }
  assert.deepEqual(store.writes, [])
})

test('关联字段拒绝指向错误类型的 ref 和 systemRef，即使目标资源已声明', async () => {
  const store = new MemoryResources()
  store.listSystemResource = async () => assert.fail('关联类型应在读取前校验')
  const rows: ResourceDefinition[] = [
    { type: 'folders', key: 'bad', data: { name: 'Child', parent: ref('roles.editor') } },
    { type: 'roles', key: 'bad', data: { name: 'Child', parent: ref('policies.read') } },
    { type: 'access', key: 'bad', data: { role: ref('policies.read'), policy: ref('policies.read') } },
    { type: 'access', key: 'bad', data: { user: ref('roles.editor'), policy: ref('policies.read') } },
    { type: 'access', key: 'bad', data: { policy: ref('roles.editor') } },
    { type: 'access', key: 'bad', data: { policy: { $system: 'policies.other' } } },
    { type: 'permissions', key: 'bad', data: { policy: ref('roles.editor'), collection: 'articles', action: 'read' } },
    { type: 'presets', key: 'bad', data: { collection: 'articles', role: ref('policies.read') } },
    { type: 'presets', key: 'bad', data: { collection: 'articles', user: ref('roles.editor') } },
    { type: 'presets', key: 'bad', data: { collection: 'articles', role: systemRef('policies.public') } },
  ]
  for (const row of rows) {
    const target = definitions({
      roles: [{ type: 'roles', key: 'editor', data: { name: 'Editor' } }],
      policies: [{ type: 'policies', key: 'read', data: { name: 'Read' } }],
    })
    target[row.type].push(row)
    await assert.rejects(syncResources({ definitions: target, reader: store, writer: store }), /bad.*引用/)
  }
  for (const policy of ['', '  ', { $system: false }, { $ref: 'policies.read', $system: 'policies.public' }]) {
    const target = definitions({
      policies: [{ type: 'policies', key: 'read', data: { name: 'Read' } }],
      access: [{ type: 'access', key: 'bad', data: { policy } }],
    })
    await assert.rejects(syncResources({ definitions: target, reader: store, writer: store }), /权限链校验失败/)
  }
  const invalidAction = resource('permissions', { key: 'bad', data: { policy: 'p', collection: 'articles', action: ['read'] } })
  await assert.rejects(syncResources({ definitions: definitions({ permissions: [invalidAction] }), reader: store }), /权限链校验失败/)
})

test('关联资源删除按依赖逆序且不会重复执行', async () => {
  const store = new MemoryResources()
  store.data.set('policies', [{ id: 'policy-1', name: 'Legacy Policy' }])
  store.data.set('permissions', [{ id: 'permission-1', policy: 'policy-1', collection: 'articles', action: 'read' }])
  const result = await syncResources({
    definitions: definitions({
      policies: [{ type: 'policies', key: 'legacy', data: { name: 'Legacy Policy' }, delete: true }],
      permissions: [{ type: 'permissions', key: 'legacy-read', data: { policy: ref('policies.legacy'), collection: 'articles', action: 'read' }, delete: true }],
    }),
    reader: store, writer: store, confirmDestructive: true,
  })
  assert.equal(result.status, 'success')
  assert.deepEqual(store.writes, ['delete:permissions.permission-1', 'delete:policies.policy-1'])
})

test('未启用 Directus 自定义权限规则时，在任何资源写入前拒绝同步', async () => {
  for (const data of [
    { fields: ['*'], permissions: { status: { _eq: 'published' } } },
    { fields: ['id', 'title'] },
    { fields: ['*'], validation: { user_created: { _eq: '$CURRENT_USER' } } },
    { fields: ['*'], presets: { user_created: '$CURRENT_USER' } },
    {},
  ]) {
    const store = Object.assign(new MemoryResources(), { getCustomPermissionRulesEnabled: async () => false })
    await assert.rejects(
      () => syncResources({
        definitions: definitions({
          folders: [{ type: 'folders', key: 'media', data: { name: 'Media', parent: null } }],
          permissions: [{ type: 'permissions', key: 'read', data: { policy: 'policy-1', collection: 'articles', action: 'read', ...data } }],
        }),
        reader: store, writer: store,
      }),
      /custom_permission_rules_enabled/,
    )
    assert.deepEqual(store.writes, [])
  }
})

test('已启用自定义规则时保留原始权限过滤条件', async () => {
  const store = Object.assign(new MemoryResources(), { getCustomPermissionRulesEnabled: async () => true })
  const result = await syncResources({
    definitions: definitions({ permissions: [{
      type: 'permissions', key: 'read',
      data: { policy: 'policy-1', collection: 'articles', action: 'read', fields: ['*'], permissions: { status: { _eq: 'published' } } },
    }] }),
    reader: store, writer: store,
  })
  assert.equal(result.status, 'success')
  assert.deepEqual(store.data.get('permissions')?.[0]?.permissions, { status: { _eq: 'published' } })
})

test('无自定义规则的权限和删除操作无需许可预检', async () => {
  const store = Object.assign(new MemoryResources(), {
    getCustomPermissionRulesEnabled: async (): Promise<boolean> => { throw new Error('不应请求许可') },
  })
  store.data.set('permissions', [{ id: 'permission-1', policy: 'policy-1', collection: 'legacy', action: 'read' }])
  const result = await syncResources({
    definitions: definitions({ permissions: [
      { type: 'permissions', key: 'read', data: { policy: 'policy-1', collection: 'articles', action: 'read', fields: ['*'], permissions: {} } },
      { type: 'permissions', key: 'legacy', delete: true, data: { policy: 'policy-1', collection: 'legacy', action: 'read' } },
    ] }),
    reader: store, writer: store, confirmDestructive: true,
  })
  assert.equal(result.status, 'success')
  assert.deepEqual(store.writes, ['create:permissions', 'delete:permissions.permission-1'])
})

test('旧版 permissions.fields 字符串统一按 Directus 数组预检、写入和比对', async () => {
  const store = Object.assign(new MemoryResources(), { getCustomPermissionRulesEnabled: async () => false })
  const run = (fields: string) => syncResources({ reader: store, writer: store, definitions: definitions({
    permissions: [resource('permissions', { key: 'read', data: { policy: 'p', collection: 'articles', action: 'read', fields } })],
  }) })
  assert.equal((await run('*')).status, 'success')
  assert.deepEqual(store.data.get('permissions')?.[0]?.fields, ['*'])
  assert.equal((await run('*')).operations[0]?.action, 'unchanged')
  await assert.rejects(() => run('title, id'), /custom_permission_rules_enabled/)
  store.getCustomPermissionRulesEnabled = async () => true
  await run('title, id')
  assert.deepEqual(store.data.get('permissions')?.[0]?.fields, ['title', 'id'])
  assert.equal((await run('title, id')).operations[0]?.action, 'unchanged')
})

test('权限能力查询失败时 dry-run 也不报告可同步', async () => {
  const store = Object.assign(new MemoryResources(), {
    getCustomPermissionRulesEnabled: async (): Promise<boolean> => { throw new Error('许可查询失败') },
  })
  await assert.rejects(() => syncResources({
    definitions: definitions({ permissions: [{
      type: 'permissions', key: 'read', data: { policy: 'policy-1', collection: 'articles', action: 'read', fields: ['title'] },
    }] }),
    reader: store, writer: store, dryRun: true,
  }), /许可查询失败/)
  assert.deepEqual(store.writes, [])
})

test('translations 按 key + language 认领、预览差异、原位更新及幂等', async () => {
  const store = new MemoryResources()
  store.data.set('translations', [
    { id: 'existing-zh', key: 'context.sun', language: 'zh-CN', value: '旧值' },
    { id: 'foreign', key: 'other.project', language: 'zh-CN', value: '保留' },
  ])
  const target = definitions({ translations: [
    { type: 'translations', key: 'sun-zh', data: { key: 'context.sun', language: 'zh-CN', value: '太阳\n☀️' } },
    { type: 'translations', key: 'sun-en', data: { key: 'context.sun', language: 'en-US', value: 'Sun' } },
  ] })
  const preview = await syncResources({ definitions: target, reader: store, writer: store, dryRun: true })
  assert.deepEqual(preview.operations.map((item) => item.action), ['update', 'create'])
  assert.deepEqual(preview.operations[0]?.changes, [{ path: 'value', current: '旧值', target: '太阳\n☀️' }])
  assert.deepEqual(store.writes, [])
  const applied = await syncResources({ definitions: target, reader: store, writer: store })
  assert.equal(applied.status, 'success')
  assert.equal(applied.operations[0]?.id, 'existing-zh')
  assert.equal(store.data.get('translations')?.find((row) => row.id === 'existing-zh')?.value, '太阳\n☀️')
  const repeated = await syncResources({ definitions: target, reader: store, writer: store })
  assert.equal(repeated.operations.every((item) => item.action === 'unchanged'), true)
  assert.deepEqual(store.writes, ['update:translations.existing-zh', 'create:translations'])
  assert.equal(store.data.get('translations')?.find((row) => row.id === 'foreign')?.value, '保留')
})

test('translations 敏感同级值只在报告中隐藏，不改变实际更新', async () => {
  const store = new MemoryResources()
  const data = { key: 'api_key', language: 'en-US', value: 'abc123' }
  store.data.set('translations', [{ ...data, value: 'xyz789', id: 'one' }])
  const result = await syncResources({ reader: store, writer: store, definitions: definitions({
    translations: [resource('translations', { key: 'api', data })],
  }) })
  assert.doesNotMatch(JSON.stringify(result), /abc123|xyz789/)
  assert.equal(store.data.get('translations')![0]?.value, data.value)
})

test('translations 重复实例自然键全量阻断，移除声明无隐式删除，显式删除需确认', async () => {
  const store = new MemoryResources()
  const data = { key: 'context.sun', language: 'zh-CN', value: '太阳' }
  const target = definitions({ translations: [{ type: 'translations', key: 'sun', data }] })
  store.data.set('translations', [{ ...data, id: 'one' }, { ...data, id: 'two' }])
  assert.equal((await syncResources({ definitions: target, reader: store, writer: store })).status, 'blocked')
  assert.deepEqual(store.writes, [])
  store.data.set('translations', [{ ...data, id: 'one' }])
  assert.equal((await syncResources({ definitions: definitions(), reader: store, writer: store })).completed.length, 0)
  target.translations[0]!.delete = true
  delete target.translations[0]!.data.value
  assert.equal((await syncResources({ definitions: target, reader: store, writer: store })).status, 'blocked')
  assert.deepEqual(store.writes, [])
  assert.equal((await syncResources({ definitions: target, reader: store, writer: store, confirmDestructive: true })).status, 'success')
  assert.deepEqual(store.writes, ['delete:translations.one'])
  const repeated = await syncResources({ definitions: target, reader: store, writer: store })
  assert.equal(repeated.operations[0]?.action, 'unchanged')
})

test('translations 部分失败保留完成项，停止后续写入，可重新同步恢复', async () => {
  const store = new MemoryResources()
  const target = definitions({ translations: ['one', 'two', 'three'].map((key) => ({
    type: 'translations', key, data: { key, language: 'en-US', value: key },
  })) })
  const create = store.createSystemResource.bind(store)
  store.createSystemResource = async (endpoint, data) => {
    if (data.key === 'two') throw new Error('permission denied')
    return create(endpoint, data)
  }
  const result = await syncResources({ definitions: target, reader: store, writer: store })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.completed.map((item) => item.key), ['one'])
  assert.equal(result.failure?.key, 'two')
  assert.equal(result.failure?.message, 'permission denied')
  assert.deepEqual(result.notExecuted?.map((item) => item.key), ['three'])
  assert.deepEqual(store.writes, ['create:translations'])
  store.createSystemResource = create
  const recovered = await syncResources({ definitions: target, reader: store, writer: store })
  assert.equal(recovered.status, 'success')
  assert.deepEqual(recovered.operations.map((item) => item.action), ['unchanged', 'create', 'create'])
})

test('translations 无效声明在读取及任何写入前拒绝', async () => {
  const store = new MemoryResources()
  store.listSystemResource = async () => { throw new Error('不应读取') }
  for (const translations of [
    [{ type: 'translations', key: 'invalid', data: { key: 'x', value: 'x' } }],
    ['a', 'b'].map((key) => ({ type: 'translations', key, data: { key: 'x', language: 'en-US', value: 'x' } })),
  ] as ResourceDefinition[][]) {
    await assert.rejects(() => syncResources({ definitions: definitions({ translations }), reader: store, writer: store }), /Translation Strings 校验失败/)
  }
  assert.deepEqual(store.writes, [])
})

test('SDK 传入字符串 false 不能授权删除系统资源', async () => {
  const store = new MemoryResources()
  store.data.set('roles', [{ id: 'role-1', name: 'Legacy' }])
  const result = await syncResources({
    definitions: definitions({ roles: [{ type: 'roles', key: 'legacy', data: { name: 'Legacy' }, delete: true }] }),
    reader: store, writer: store, confirmDestructive: 'false' as never,
  })
  assert.equal(result.status, 'blocked')
  assert.deepEqual(store.writes, [])
})

test('旧项目不能把不完整的 Access 或 Permission 当成缺失并重复创建', async () => {
  const store = new MemoryResources()
  const grant = { policy: 'p', role: 'r', user: null }
  const rule = { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] }
  for (const missing of ['access', 'permissions'] as const) {
    store.data.set('access', [missing === 'access' ? { id: 1, policy: 'p', role: 'r' } : { id: 1, ...grant }])
    store.data.set('permissions', [missing === 'permissions' ? { id: 2, policy: 'p', collection: 'articles' } : { id: 2, ...rule }])
    const result = await syncResources({
      definitions: definitions({
        access: [resource('access', { key: 'grant', data: grant })],
        permissions: [resource('permissions', { key: 'read', data: rule })],
      }), reader: store, writer: store,
    })
    assert.equal(result.status, 'blocked')
    assert.deepEqual(store.writes, [])
  }
})

test('旧项目不会因嵌套 JSON 键顺序不同反复更新权限', async () => {
  const store = new MemoryResources()
  const data = { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] }
  const filters = { status: { _eq: 'published' }, title: { _nnull: true } }
  store.data.set('permissions', [{ id: 1, ...data, permissions: { title: filters.title, status: filters.status } }])
  const result = await syncResources({
    definitions: definitions({ permissions: [resource('permissions', { key: 'read', data: { ...data, permissions: filters } })] }),
    reader: store, writer: store,
  })
  assert.equal(result.operations[0]?.action, 'unchanged')
  assert.deepEqual(store.writes, [])
})
