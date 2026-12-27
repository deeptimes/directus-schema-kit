import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collection, compareSnapshot, createPlan, env, field, preset, ref, resource, settings, systemRef,
  type CompareSnapshotOptions, type DirectusSnapshot, type Manifest, type ResourceType,
} from '../src/index.js'
import { DskError } from '../src/errors.js'
import { resolveResourceData } from '../src/resource-match.js'

function fixture() {
  const articles = collection({ name: 'articles', label: '文章', fields: [field.string('title', { label: '标题' })] })
  const view = preset.tabular({ collection: 'articles', fields: ['status', 'title'], widths: { status: 32 } })
  const manifest: Manifest = {
    manifestVersion: 1, generator: { name: 'test', version: '1' },
    source: { algorithm: 'sha256', digest: 'a'.repeat(64), files: [] },
    collections: [{ ...articles, fields: [], source: 'dsk/article.ts' }],
    fields: articles.fields.map((row) => ({ ...row, collection: 'articles', source: 'dsk/article.ts' })),
    relations: [],
    resources: { roles: [], policies: [], access: [], permissions: [], folders: [], presets: [{ ...view, source: 'dsk/view.ts' }] },
  }
  const types: ResourceType[] = ['roles', 'policies', 'access', 'permissions', 'folders', 'translations', 'presets']
  const remote: DirectusSnapshot = {
    schema: {
      collections: [{ collection: 'articles', meta: structuredClone(articles.meta), schema: { name: 'articles' } }],
      fields: articles.fields.map((row) => ({ ...structuredClone(row), collection: 'articles' })), relations: [],
    },
    resources: {
      roles: [], policies: [], access: [], permissions: [], folders: [], translations: [],
      presets: [{ id: 10, ...structuredClone(view.data), filter: null, search: null, refresh_interval: null, icon: 'bookmark' }],
    },
    metadata: { source: 'http://target', directus: '12.8.0', vendor: 'postgres', snapshotVersion: 1, coverage: { schema: 'all', resources: types } },
    diagnostics: [],
  }
  return { manifest, remote }
}

test('公开 SDK 在无联网、无写入条件下保持确定性，忽略正常自动属性和个人视图', (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('离线检查禁止联网'))
  const input = fixture()
  const { remote } = input
  Object.assign(remote.schema!.fields[1]!.meta!, { conditions: [], note: null, validation: null, searchable: true, sort: 7 })
  remote.resources.presets!.push({ id: 18, user: 'private', collection: 'articles', bookmark: 'private', role: null })
  const before = structuredClone(input)
  const report = compareSnapshot(input)
  assert.equal(report.complete, true)
  assert.equal(report.blocked, false)
  assert.equal(report.summary.unchanged, 4)
  assert.equal(report.scope.resources.length, 7)
  assert.ok(!report.scope.resources.includes('settings'))
  assert.deepEqual(input, before)
  assert.deepEqual(JSON.parse(JSON.stringify(report)), compareSnapshot(input))
  assert.doesNotMatch(JSON.stringify(report), /private/)
})

test('原 plan 声明全部一致时仍发现目标独有字段和最后一条声明移除后残留的资源', () => {
  const { manifest, remote } = fixture()
  remote.schema!.fields.push({ collection: 'articles', field: 'studio_only', type: 'string' })
  remote.resources.folders = [{ id: '1', parent: null, type: 'files', name: 'Covers' }]
  manifest.resources.presets = []
  assert.equal(createPlan(manifest, remote.schema!, 'http://localhost').summary.unchanged, 3)
  const report = compareSnapshot({ manifest, remote })
  assert.equal(report.complete, true)
  assert.equal(report.blocked, true)
  assert.equal(report.summary.remoteOnly, 3)
  assert.deepEqual(report.issues.map((i) => i.resourceType), ['field', 'folders', 'presets'])
  assert.equal(report.issues[0]?.key, 'articles.studio_only')
  const subset = compareSnapshot({ manifest, remote, scope: { schema: false, excludeResources: ['folders', 'presets'] } })
  assert.equal(subset.blocked, false)
})

test('缺失与未采集分开，范围不能静默缩小或变成空检查', () => {
  const input = fixture()
  const { remote } = input
  remote.schema!.fields.pop()
  assert.equal(compareSnapshot(input).summary.localOnly, 1)
  delete remote.resources.folders
  delete remote.schema
  const report = compareSnapshot(input)
  assert.equal(report.complete, false)
  assert.equal(report.blocked, true)
  assert.equal(report.summary.localOnly, 0)
  assert.ok(report.diagnostics.some((d) => d.resource === 'folders'))
  assert.equal(compareSnapshot({ ...input, scope: { schema: false, resources: ['translations'] } }).blocked, false)
  for (const scope of [{ schema: false, resources: [] }, { resources: [], excludeResources: [] }, { resources: ['flows'] }, { schema: [] }]) {
    assert.throws(() => compareSnapshot({ ...input, scope } as CompareSnapshotOptions), DskError)
  }
})

test('从 JSON 调用时拒绝无效的实例约束、采集范围和缺少阻断标志的诊断', () => {
  const input = fixture()
  const check = (options: object) => compareSnapshot({ ...input, scope: { schema: ['articles'], resources: [] }, ...options })
  for (const expected of [null, [], { projectID: 'target' }, { vendor: '' }, { directus: 12 }]) {
    assert.throws(() => check({ expected }), DskError)
  }
  const { remote } = input
  const { coverage } = remote.metadata
  for (const patch of [{ schema: 'otherarticles' }, { schema: ['articles', null] }, { excludeCollections: 'other' },
    { resources: ['roles', 'typo'] }]) {
    const snapshot = { ...remote, metadata: { ...remote.metadata, coverage: { ...coverage, ...patch } } }
    assert.throws(() => check({ remote: snapshot }), DskError)
    assert.throws(() => check({ source: { snapshot } }), DskError)
  }
  const diagnostics = [{ resource: 'schema', code: 'INVALID_SCHEMA_FILE', message: '采集失败' }]
  assert.throws(() => check({ remote: { ...remote, diagnostics } }), DskError)
  for (const patch of [{ fields: [null] }, { relations: [{}] }, { systemFields: [{}] }]) {
    const schema = { ...remote.schema, ...patch }
    assert.throws(() => check({ remote: { ...remote, schema } }), DskError)
  }
})

test('声明中的无效字段 schema 不能被当作空对象忽略', () => {
  const input = fixture()
  Object.assign(input.manifest.fields[1]!, { schema: 'unreadable' })
  assert.throws(() => compareSnapshot(input), DskError)
})

test('只检查要求的集合和配置，缺少权限依赖、部分范围、排除项不会计入完整覆盖', () => {
  const input = fixture()
  const { remote } = input
  remote.metadata.coverage.schema = ['articles']
  assert.equal(compareSnapshot(input).complete, false)
  const scope = { schema: ['articles'], resources: [] }
  assert.equal(compareSnapshot({ ...input, scope }).blocked, false)
  remote.metadata.coverage.schema = 'all'
  remote.metadata.coverage.excludeCollections = ['articles']
  assert.equal(compareSnapshot({ ...input, scope }).complete, false)
  assert.equal(compareSnapshot({ ...input, scope: { schema: false, resources: ['permissions'] } }).complete, false)
  remote.diagnostics.push({ code: 'RECORD_COUNT', resource: 'data', message: '数量不符', blocking: true })
  remote.metadata.coverage.excludeCollections = []
  assert.equal(compareSnapshot({ ...input, scope }).blocked, false)
  assert.equal(compareSnapshot(input).complete, false)
})

test('显式选择两端都不存在的集合不能通过，单端存在仍按普通差异报告', () => {
  const input = fixture()
  const report = compareSnapshot({ ...input, scope: { schema: ['articles', 'artilces'], resources: [] } })
  assert.equal(report.complete, false)
  assert.ok(report.diagnostics.some((d) => d.code === 'SCOPE_MISMATCH'))
  input.remote.schema!.collections.push({ collection: 'extra', schema: {} })
  const extra = compareSnapshot({ ...input, scope: { schema: ['extra'], resources: [] } })
  assert.equal(extra.complete, true)
  assert.equal(extra.summary.remoteOnly, 1)
})

test('全量 Schema 下 Permission 和共享 Preset 不得引用缺失集合，部分范围不推断缺失', () => {
  const input = fixture()
  const { manifest, remote } = input
  const data = { collection: 'absent', action: 'read', fields: ['*'] }
  manifest.resources.permissions.push(resource('permissions', { key: 'read', data: { ...data, policy: systemRef('policies.public') } }))
  remote.resources.policies = [{ id: 'p', name: '$t:public_label', admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }]
  remote.resources.access = [{ id: 'a', policy: 'p', role: null, user: null }]
  remote.resources.permissions = [{ ...data, id: 1, policy: 'p', permissions: null, validation: null, presets: null }]
  manifest.resources.presets[0]!.data.collection = remote.resources.presets![0]!.collection = 'absent'
  const report = compareSnapshot(input)
  assert.equal(report.complete, false)
  assert.deepEqual(report.issues.map((i) => [i.resourceType, i.status]), [['permissions', 'unknown'], ['presets', 'unknown']])
  assert.equal(compareSnapshot({ ...input, scope: { schema: false } }).blocked, false)
  assert.equal(compareSnapshot({ ...input, scope: { schema: ['articles'] } }).blocked, false)
  manifest.resources.presets[0]!.data.collection = remote.resources.presets![0]!.collection = 'directus_users'
  manifest.resources.permissions[0]!.data.collection = remote.resources.permissions[0]!.collection = 'articles'
  remote.resources.presets!.push({ id: 88, user: 'local', collection: 'absent' })
  assert.equal(compareSnapshot(input).blocked, false)
  const snapshot = structuredClone(remote)
  snapshot.resources.access = []
  assert.equal(compareSnapshot({ ...input, source: { snapshot } }).blocked, true)
})

test('仅来源端存在的权限和共享视图也检查集合，范围外、个人和有效的来源额外项不参与比较', () => {
  const input = fixture()
  const snapshot = structuredClone(input.remote)
  const options = { ...input, source: { snapshot } }
  snapshot.resources.policies = [{ id: 'p', name: 'Read', admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }]
  snapshot.resources.permissions = [{ id: 1, policy: 'p', collection: 'absent', action: 'read', fields: ['*'] }]
  snapshot.resources.presets!.push({ id: 11, collection: 'absent', user: null, role: null, bookmark: null },
    { id: 12, collection: 'missing', user: 'private', role: null, bookmark: null })
  const report = compareSnapshot(options)
  assert.equal(report.complete, false)
  assert.deepEqual(report.issues.map((i) => [i.resourceType, i.status]), [['permissions', 'unknown'], ['presets', 'unknown']])
  assert.ok(report.issues.every((issue) => issue.reason?.includes('来源')))
  assert.equal(compareSnapshot({ ...options, scope: { schema: false } }).blocked, false)
  assert.equal(compareSnapshot({ ...options, scope: { schema: ['articles'] } }).blocked, false)
  assert.equal(compareSnapshot({ ...options, scope: { excludeResources: ['permissions', 'presets'] } }).blocked, false)
  snapshot.resources.permissions[0]!.collection = 'articles'
  snapshot.resources.presets![1]!.collection = 'directus_users'
  assert.equal(compareSnapshot(options).blocked, false)
})

test('字面 ID 在两端分别指向业务策略和 Public，权限自身映射一致仍须阻断', () => {
  const { manifest, remote } = fixture()
  const data = { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] }
  manifest.resources.policies.push(resource('policies', { key: 'editor', data: { name: 'Editor' } }))
  manifest.resources.permissions.push(resource('permissions', { key: 'read', data }))
  const defaults = { admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }
  remote.resources.policies = [{ id: 'q', name: 'Editor', ...defaults }, { id: 'p', name: '$t:public_label', ...defaults }]
  remote.resources.access = [{ id: 'a', policy: 'p', role: null, user: null }]
  remote.resources.permissions = [{ id: 1, ...data, permissions: null, validation: null, presets: null }]
  const snapshot = structuredClone(remote)
  snapshot.metadata.source = 'http://dev'
  snapshot.resources.policies![0]!.id = 'p'
  snapshot.resources.policies![1]!.id = snapshot.resources.access![0]!.policy = 's'
  const idMap = { formatVersion: 1, maps: { 'http://dev': { 'http://target': {
    directus_policies: { p: 'q', s: 'p' }, directus_permissions: { 1: '1' },
  } } } }
  for (const source of [{ snapshot }, { snapshot, idMap }]) {
    const report = compareSnapshot({ manifest, remote, source })
    assert.equal(report.blocked, true)
    assert.deepEqual(report.issues.map((i) => [i.resourceType, i.status]), [['permissions', 'identity-conflict']])
  }
  manifest.resources.permissions[0]!.data.policy = ref('policies.editor')
  remote.resources.permissions[0]!.policy = 'q'
  assert.equal(compareSnapshot({ manifest, remote, source: { snapshot, idMap } }).blocked, false)
})

test('旧版 ip_access 逗号分隔的声明按 Directus 的数组格式离线核对，不改写 Manifest', () => {
  const input = fixture()
  const ip_access = '192.0.2.1, 192.0.2.2'
  input.manifest.resources.policies.push(resource('policies', { key: 'read', data: { name: 'Read', ip_access } }))
  input.remote.resources.policies = [{
    id: 'p', name: 'Read', admin_access: false, app_access: false, enforce_tfa: false, ip_access: ip_access.split(', '),
  }]
  const source = { snapshot: structuredClone(input.remote) }
  assert.equal(compareSnapshot({ ...input, source }).blocked, false)
  assert.equal(input.manifest.resources.policies[0]!.data.ip_access, ip_access)
  input.remote.resources.policies[0]!.ip_access = ['192.0.2.3']
  const report = compareSnapshot({ ...input, source })
  assert.equal(report.summary.changed, 1)
  assert.doesNotMatch(JSON.stringify(report), /192\.0\.2/)
})

test('离线比较拒绝保留的声明引用已删除的资源', () => {
  const input = fixture()
  input.manifest.resources.roles.push({ type: 'roles', key: 'viewer', data: { name: 'Viewer' }, delete: true })
  input.manifest.resources.presets[0]!.data.role = ref('roles.viewer')
  assert.throws(() => compareSnapshot(input), DskError)
})

test('嵌套请求头和凭证的短值脱敏并保留定位路径', () => {
  const { manifest, remote } = fixture()
  const options = (value: string) => ({
    headers: [{ key: 'X-API-Key', value }], auth: { value }, credentials: { value }, cookie: value,
    passphrase: value, private_key: value, accessKey: value, arguments: [{ name: 'privateKey', value }],
  })
  manifest.fields[1]!.meta.options = options('local-private')
  const meta = remote.schema!.fields[1]!.meta as Record<string, unknown>
  meta.options = options('target-private')
  const report = compareSnapshot({ manifest, remote })
  assert.doesNotMatch(JSON.stringify(report), /local-private|target-private/)
  assert.ok(report.issues.some((i) => i.path?.join('.') === 'meta.options.headers.0.value'))
  assert.ok(report.issues.every((i) => i.local?.state === 'redacted' && i.remote?.state === 'redacted'))
})

test('任一端 key 或 name 表明凭证时隐藏同级 value 及其子项，保留普通参数', () => {
  const { manifest, remote } = fixture()
  const options = (secret: string, local: boolean) => ({
    params: [{ key: local ? 'api_key' : 'param', value: secret }, { key: 'limit', value: local ? 10 : 20 }],
    fields: [{ name: local ? 'label' : 'password', value: [{ text: secret }] }],
  })
  manifest.fields[1]!.meta.options = options('abc123', true)
  const meta = remote.schema!.fields[1]!.meta as Record<string, unknown>
  meta.options = options('xyz789', false)
  const report = compareSnapshot({ manifest, remote })
  assert.doesNotMatch(JSON.stringify(report), /abc123|xyz789/)
  const issue = (suffix: string) => report.issues.find(i => i.path?.join('.') === 'meta.options.' + suffix)
  for (const path of ['params.0.value', 'fields.0.value.0.text']) {
    assert.equal(issue(path)?.local?.state, 'redacted')
    assert.equal(issue(path)?.remote?.state, 'redacted')
  }
  assert.deepEqual(issue('params.1.value')?.remote, { state: 'value', value: 20 })
})

test('Translation 顶层 key 决定同级 value 是否脱敏', () => {
  const input = fixture()
  input.manifest.resources.translations = ['api_key', 'hello'].map((key, id) => {
    const data = { key, language: 'en-US', value: 'abc123' }
    input.remote.resources.translations!.push({ id, ...data, value: 'xyz789' })
    return resource('translations', { key, data })
  })
  const report = compareSnapshot(input)
  const hidden = report.issues.find(i => i.key === 'api_key')
  assert.equal(hidden?.local?.state, 'redacted')
  assert.equal(hidden?.remote?.state, 'redacted')
  assert.doesNotMatch(JSON.stringify(hidden), /abc123|xyz789/)
  assert.deepEqual(report.issues.find(i => i.key === 'hello')?.remote, { state: 'value', value: 'xyz789' })
})

test('相对 URL、备注和 JSON 文本中的短凭证赋值不出现在报告，普通参数仍可定位', () => {
  const input = fixture()
  const options = (value: string, width: number) => ({
    preview: `/assets/preview?width=${width}&access_token=${value}`,
    params: JSON.stringify({ api_key: value }), thumbnail: `/assets/view?width=${width}`,
  })
  input.manifest.fields[1]!.meta.options = options('left-short', 100)
  Object.assign(input.remote.schema!.fields[1]!.meta!, { options: options('right-short', 200), note: 'license_key=abc123' })
  const report = compareSnapshot(input)
  assert.doesNotMatch(JSON.stringify(report), /left-short|right-short|abc123/)
  for (const issue of report.issues) {
    if (issue.path?.at(-1) === 'thumbnail') assert.deepEqual(issue.remote, { state: 'value', value: '/assets/view?width=200' })
    else assert.equal(issue.remote?.state, 'redacted')
  }
  assert.equal(report.issues.length, 4)
})

test('报告隐藏 Basic 凭证和编码后的 API Key 参数', () => {
  const input = fixture()
  input.manifest.fields[1]!.meta.options = {}
  Object.assign(input.remote.schema!.fields[1]!.meta!, { options: {
    note: 'Basic dXNlcjpwYXNz', preview: '/foo?api%5Fkey=short_secret',
  } })
  const report = compareSnapshot(input)
  assert.equal(report.issues.length, 2)
  assert.ok(report.issues.every(issue => issue.remote?.state === 'redacted'))
  assert.doesNotMatch(JSON.stringify(report), /dXNlcjpwYXNz|short_secret/)
})

test('共享视图中含空格的敏感标签和嵌套查询参数也隐藏短值', () => {
  const input = fixture()
  const options = (value: string) => ({
    params: [{ name: 'API Key', value }], note: 'API Key: ' + value,
    preview: '/assets/download?auth[password]=' + value, encoded: '/assets/download?auth%5Bpassword%5D=' + value,
    values: '/assets/download?api_key%5B%5D=' + value,
  })
  input.manifest.resources.presets[0]!.data.layout_options = options('abc123')
  input.remote.resources.presets![0]!.layout_options = options('xyz789')
  const report = compareSnapshot(input)
  assert.equal(report.issues.length, 5)
  assert.ok(report.issues.every(issue => issue.local?.state === 'redacted' && issue.remote?.state === 'redacted'))
  assert.doesNotMatch(JSON.stringify(report), /abc123|xyz789/)
})

test('集合仅允许补充实体或分组标记，业务扩展字段不能用 system 标志隐藏', () => {
  const input = fixture()
  const check = (collection: string, schema: Record<string, string> | null) =>
    compareSnapshot({ ...input, supplements: { collections: [{ collection, schema }] } })
  for (const name of ['articles', 'new_table']) assert.throws(() => check(name, { name: 'other' }), DskError)
  assert.equal(check('articles', {}).blocked, false)
  assert.equal(check('group', null).summary.localOnly, 1)
  input.remote.schema!.fields.push({ collection: 'articles', field: 'unexpected', type: 'string', meta: { system: true } })
  assert.equal(compareSnapshot(input).summary.remoteOnly, 1)
  delete input.remote.schema!.collections[0]!.schema
  assert.equal(compareSnapshot(input).complete, false)
})

test('双向递归定位共享列宽、额外叶子及列表换序，同一对象仅统计一次', () => {
  const input = fixture()
  const view = input.remote.resources.presets![0]!
  view.layout_options = { tabular: { widths: { title: 220, status: 32 } } }
  assert.equal(compareSnapshot(input).blocked, false)
  view.layout_options = { tabular: { widths: { status: 171, title: 220, slug: 44 } } }
  view.layout_query = { tabular: { fields: ['title', 'status'], page: 1 } }
  const report = compareSnapshot(input)
  assert.equal(report.summary.changed, 1)
  assert.equal(report.issues.length, 4)
  assert.equal(report.complete, true)
  assert.equal(report.blocked, true)
  const width = report.issues.find((issue) => issue.path?.at(-1) === 'status')!
  assert.deepEqual(width.path, ['layout_options', 'tabular', 'widths', 'status'])
  assert.deepEqual(width.local, { state: 'value', value: 32 })
  assert.deepEqual(width.remote, { state: 'value', value: 171 })
  assert.equal(width.source, 'dsk/view.ts')
  assert.equal(width.basis, 'declared')
  assert.deepEqual(report.issues.find((issue) => issue.path?.at(-1) === 'slug')?.local, { state: 'missing' })
})

test('安全复核、空值、缺失、未声明属性与脱敏标记互不混淆', () => {
  const input = fixture()
  const { manifest, remote } = input
  manifest.fields[1]!.meta.note = null
  const meta = remote.schema!.fields[1]!.meta as Record<string, unknown>
  delete meta.note
  meta.conditions = [{ hidden: true, clear_hidden_value_on_save: true, rule: { email: 'hidden@example.org' } }]
  remote.resources.presets![0]!.filter = { status: { _eq: 'unpublished' } }
  const report = compareSnapshot(input)
  const note = report.issues.find((i) => i.path?.at(-1) === 'note')!
  assert.deepEqual(note.local, { state: 'value', value: null })
  assert.deepEqual(note.remote, { state: 'missing' })
  const condition = report.issues.find((i) => i.path?.at(-1) === 'conditions')!
  assert.equal(condition.risk, 'high')
  assert.deepEqual(condition.local, { state: 'undeclared' })
  assert.equal(report.issues.find((i) => i.path?.at(-1) === 'filter')?.basis, 'implicit')
  assert.doesNotMatch(JSON.stringify(report), /hidden@example|unpublished/)
})

test('dev 快照补充排序与系统索引标记，来源与声明不一致时无法通过', () => {
  const input = fixture()
  const snapshot = structuredClone(input.remote)
  const source = { snapshot }
  const meta = (s: DirectusSnapshot) => s.schema!.fields[1]!.meta as Record<string, unknown>
  meta(input.remote).sort = 8
  meta(snapshot).sort = 2
  snapshot.schema!.systemFields = [{ collection: 'directus_users', field: 'status', schema: { is_indexed: true } }]
  assert.equal(compareSnapshot(input).blocked, false)
  const checked = compareSnapshot({ ...input, source })
  assert.deepEqual(checked.issues.map((i) => i.basis), ['source', 'source'])
  meta(snapshot).width = 'full'
  assert.ok(compareSnapshot({ ...input, source }).diagnostics.some((d) => d.code === 'SOURCE_MISMATCH'))
})

test('额外系统 alias 及已有关系的补充属性参与检查，冲突或引用缺失时拒绝输入', () => {
  const input = fixture()
  const { manifest, remote } = input
  const owner = { collection: 'articles', field: 'user_owner', type: 'uuid' as const, schema: {}, meta: {}, source: 'articles.ts' }
  const relation = { collection: 'articles', field: 'user_owner', related_collection: 'directus_users',
    meta: { many_collection: 'articles', many_field: 'user_owner', one_collection: 'directus_users' }, schema: { on_delete: 'CASCADE' as const } }
  manifest.fields.push(owner)
  manifest.relations.push(relation)
  const alias = { collection: 'directus_users', field: 'member', type: 'alias' as const, meta: { interface: 'list-o2m' }, source: 'native.ts' }
  const supplement = { collection: 'articles', field: 'user_owner', meta: { one_field: 'member' }, source: 'native.ts' }
  remote.schema!.fields.push(owner, alias)
  const current = { ...relation, meta: { ...relation.meta, ...supplement.meta } }
  remote.schema!.relations.push(current)
  const supplements = { fields: [alias], relations: [supplement] }
  assert.equal(compareSnapshot({ ...input, supplements }).blocked, false)
  const inconsistent = structuredClone(remote)
  inconsistent.schema!.fields.find((row) => row.field === 'user_owner')!.schema = { foreign_key_table: 'other' }
  assert.throws(() => compareSnapshot({ manifest, remote: inconsistent, supplements }), DskError)
  assert.equal(Object.hasOwn(relation.meta, 'one_field'), false)
  const other = { manifest, remote: structuredClone(remote) }
  other.remote.schema!.fields.find((row) => row.field === 'user_owner')!.type = 'string'
  assert.equal(compareSnapshot({ ...other, supplements }).issues[0]?.risk, 'high')
  other.remote.metadata.vendor = 'sqlite'
  assert.equal(compareSnapshot({ ...other, supplements }).blocked, false)
  current.meta.one_field = 'changed'
  const issue = compareSnapshot({ ...input, supplements }).issues[0]!
  assert.equal(issue.basis, 'supplement')
  assert.equal(issue.source, 'native.ts')
  assert.equal(issue.risk, 'high')
  assert.throws(() => compareSnapshot({ ...input, supplements: { relations: [supplement] } }), DskError)
  assert.throws(() => compareSnapshot({ ...input, supplements: { fields: [{ collection: 'articles', field: 'title', type: 'text' }] } }), DskError)
})

test('系统集合上的项目字段和来源关系可以一起补充，普通声明和缺失引用仍被拒绝', () => {
  const input = fixture()
  const extension = { collection: 'directus_users', field: 'article', type: 'uuid' as const, meta: {}, schema: {}, source: 'native.ts' }
  const relation = { collection: 'directus_users', field: 'article', related_collection: 'articles', schema: { on_delete: 'SET NULL' as const },
    meta: { many_collection: 'directus_users', many_field: 'article', one_collection: 'articles' } }
  input.remote.schema!.fields.push(extension)
  input.remote.schema!.relations.push(relation)
  const supplements = { fields: [extension], relations: [relation] }
  assert.equal(compareSnapshot({ ...input, supplements }).blocked, false)
  assert.throws(() => compareSnapshot({ ...input, supplements: { relations: [relation] } }), DskError)
  assert.throws(() => compareSnapshot({ ...input, supplements: { ...supplements, relations: [{ ...relation,
    related_collection: 'missing', meta: { ...relation.meta, one_collection: 'missing' } }] } }), DskError)
  input.manifest.fields.push(extension)
  input.manifest.relations.push(relation)
  assert.throws(() => compareSnapshot(input), DskError)
})

test('关系显式声明外键或仅元数据时双向核对物理外键，省略 schema 时保留原行为', () => {
  const input = fixture()
  const owner = { collection: 'articles', field: 'user_owner', type: 'uuid' as const, meta: {} }
  const relation = { collection: 'articles', field: 'user_owner', related_collection: 'directus_users',
    meta: { many_collection: 'articles', many_field: 'user_owner', one_collection: 'directus_users' } }
  const state = input.remote.schema!
  state.fields.push(owner)
  state.relations.push({ ...relation, schema: { on_delete: 'CASCADE' } })
  const check = (schema?: Manifest['relations'][number]['schema'], source?: CompareSnapshotOptions['source']) => compareSnapshot({
    ...input, ...(source ? { source } : {}), supplements: {
      fields: [owner], relations: [{ ...relation, ...(schema === undefined ? {} : { schema }) }],
    },
  })
  assert.equal(check().blocked, false)
  assert.equal(check({}).blocked, false)
  const unexpected = check(null)
  assert.equal(unexpected.blocked, true)
  assert.deepEqual(unexpected.issues.map(i => [i.path, i.risk, i.basis]), [[['schema'], 'high', 'supplement']])
  const source = { snapshot: structuredClone(input.remote) }
  state.relations = [relation]
  assert.equal(check().blocked, false)
  assert.equal(check(null).blocked, false)
  assert.equal(check({}).blocked, true)
  assert.ok(check(null, source).diagnostics.some(d => d.code === 'SOURCE_MISMATCH'))
  const inconsistent = structuredClone(input.remote)
  inconsistent.schema!.fields.find(row => row.field === 'user_owner')!.schema = { foreign_key_table: 'directus_users', foreign_key_column: 'id' }
  assert.throws(() => compareSnapshot({ ...input, remote: inconsistent, supplements: {
    fields: [owner], relations: [{ ...relation, schema: null }],
  } }), DskError)
  state.relations = [{ ...relation, schema: null }]
  assert.equal(check(null).blocked, false)
  assert.equal(check({}).blocked, true)
  const supplement = { collection: 'articles', field: 'user_owner', schema: {}, source: 'native.ts' }
  const result = compareSnapshot({ ...input, supplements: { fields: [owner], relations: [{ ...relation, source: 'articles.ts' }, supplement] } })
  assert.deepEqual(result.issues.map(i => [i.path, i.basis, i.source]), [[['schema'], 'supplement', 'native.ts']])
})

test('补充声明不能改变已有资源的删除意图，也不能引入无效字段定义', () => {
  const input = fixture()
  const view = input.manifest.resources.presets[0]!
  assert.throws(() => compareSnapshot({ ...input, supplements: { resources: { presets: [{ ...view, delete: true }] } } }), DskError)
  assert.throws(() => compareSnapshot({ ...input, supplements: {
    fields: [{ collection: 'articles', field: 'invalid', type: 'string', schema: null }],
  } }), DskError)
})

test('同一 DSL key 的补充定义不能改变省略的业务键默认值', () => {
  const input = fixture()
  const { manifest, remote } = input
  const key = 'view'
  manifest.resources.presets = [resource('presets', { key, data: { collection: 'articles' } })]
  manifest.resources.policies = [resource('policies', { key: 'reader', data: { name: 'Reader' } })]
  manifest.resources.access = [resource('access', { key, data: { policy: ref('policies.reader') } })]
  manifest.resources.folders = [resource('folders', { key, data: { name: 'Docs', parent: null } })]
  remote.resources.policies = [{ id: 'p', name: 'Reader', admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }]
  remote.resources.access = [{ id: 'a', policy: 'p', user: null, role: null }]
  remote.resources.folders = [{ id: 'f', name: 'Docs', parent: null, type: 'files' }]
  const check = (type: ResourceType, data: Parameters<typeof resource>[1]['data']) => compareSnapshot({
    ...input, supplements: { resources: { [type]: [resource(type, { key, data })] } },
  })
  for (const type of ['presets', 'access'] as const) {
    for (const data of [{ user: 'u' }, { role: 'r' }]) assert.throws(() => check(type, data), /业务键/)
    assert.equal(check(type, { user: null, role: null }).blocked, false)
  }
  assert.throws(() => check('presets', { bookmark: 'other' }), /业务键/)
  assert.throws(() => check('folders', { type: 'flows' }), /业务键/)
  assert.equal(check('folders', { type: 'files' }).blocked, false)
  remote.resources.presets = []
  assert.equal(check('presets', { bookmark: null, icon: 'menu' }).issues.find(i => i.resourceType === 'presets')?.status, 'local-only')
  assert.deepEqual(manifest.resources.presets[0]!.data, { collection: 'articles' })
})

test('Settings 只比较受控属性，环境变量与私有配置不出现在报告中', () => {
  const input = fixture()
  input.remote.metadata.coverage.resources.push('settings')
  input.remote.resources.settings = [{ id: 1, project_name: 'demo', custom_css: 'private', license: 'private' }]
  const supplements = { resources: { settings: [settings({ project_name: 'demo' })] } }
  assert.equal(compareSnapshot({ ...input, supplements }).blocked, false)
  input.manifest.resources.settings = [settings({ project_name: 'demo', custom_css: env('TEST_SECRET') })]
  const report = compareSnapshot({ ...input, supplements })
  assert.equal(report.complete, false)
  assert.doesNotMatch(JSON.stringify(report), /private|TEST_SECRET/)
  assert.throws(() => compareSnapshot({ ...input, supplements: { resources: { settings: [settings({ license: 'other' })] } } }), DskError)
})

test('许可或采集缺项时不推导权限删除，能继续展示其他域差异', () => {
  const input = fixture()
  const { remote, manifest } = input
  for (let n = 0; n < 40; n++) {
    const data = { collection: 'articles_' + n, action: 'read', fields: n < 9 ? ['*'] : ['title'] }
    manifest.resources.permissions.push(resource('permissions', { key: 'public-' + n, data: {
      ...data, policy: systemRef('policies.public'),
    } }))
    if (n < 9) remote.resources.permissions!.push({ ...data, policy: 'p', id: n + 1, permissions: null, validation: null, presets: null })
  }
  remote.resources.policies = [{ id: 'p', name: '$t:public_label', admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }]
  assert.equal(compareSnapshot(input).complete, false)
  remote.metadata.customPermissionRulesEnabled = true
  remote.schema!.fields.push({ collection: 'articles', field: 'studio_only', type: 'string' })
  remote.diagnostics.push({ resource: 'permissions', code: 'INCOMPLETE_EXPORT', blocking: true, message: '9/40' })
  const report = compareSnapshot({ ...input, source: { snapshot: structuredClone(remote) } })
  assert.equal(report.complete, false)
  assert.equal(report.summary.localOnly, 0)
  assert.equal(report.summary.remoteOnly, 1)
  assert.equal(report.summary.unknown, 40)
  assert.equal(report.diagnostics.filter((item) => item.code === 'INCOMPLETE_EXPORT').length, 2)
})

test('目标缺失也要先核对来源声明，尤其是策略的管理员授权', () => {
  const input = fixture()
  const data = { name: 'Reader', admin_access: false }
  input.manifest.resources.policies.push(resource('policies', { key: 'reader', data }))
  const snapshot = structuredClone(input.remote)
  const row = { ...data, id: 'p', app_access: false, enforce_tfa: false, ip_access: null }
  snapshot.resources.policies!.push(row)
  const compare = () => compareSnapshot({ ...input, source: { snapshot } })
  assert.equal(compare().summary.localOnly, 1)
  row.admin_access = true
  const result = compare()
  assert.equal(result.complete, false)
  assert.equal(result.summary.localOnly, 0)
  assert.equal(result.issues[0]?.status, 'unknown')
  assert.match(result.issues[0]!.reason!, /来源/)
})

test('来源端独有的隐式管理员授权不能被目标端默认值或资源缺失掩盖', () => {
  const { manifest, remote } = fixture()
  manifest.resources.policies.push(resource('policies', { key: 'reader', data: { name: 'Reader' } }))
  const snapshot = structuredClone(remote)
  const policy = { name: 'Reader', id: 'p', app_access: false, enforce_tfa: false, ip_access: null, admin_access: true }
  snapshot.resources.policies!.push(policy)
  for (const target of [[], [{ ...policy, admin_access: false }]]) {
    remote.resources.policies = target
    const result = compareSnapshot({ manifest, remote, source: { snapshot } })
    assert.equal(result.blocked, true)
    assert.equal(result.summary.localOnly, 0)
    assert.equal(result.issues[0]?.status, 'unknown')
    assert.match(result.issues[0]!.reason!, /来源.*admin_access/)
  }
})

test('匿名 Access 不能作为普通来源额外项忽略，显式声明和缩小范围仍能使用', () => {
  const input = fixture()
  const { remote, manifest } = input
  const defaults = { admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }
  manifest.resources.policies.push(resource('policies', { key: 'special', data: { name: 'Special' } }))
  remote.resources.policies = [{ ...defaults, id: 'p', name: '$t:public_label' }, { ...defaults, id: 's', name: 'Special' }]
  remote.resources.access = [{ id: 'g', role: null, user: null, policy: 'p' }]
  const data = { collection: 'articles', action: 'read', fields: '*' }
  manifest.resources.permissions.push(resource('permissions', { key: 'read', data: { ...data, policy: systemRef('policies.public') } }))
  remote.resources.permissions = [{ ...data, policy: 'p', id: 1, fields: ['*'], permissions: null, validation: null, presets: null }]
  remote.metadata.customPermissionRulesEnabled = false
  const snapshot = structuredClone(remote)
  const compare = () => compareSnapshot({ ...input, source: { snapshot } })
  assert.equal(compare().blocked, false)
  const extra = { id: 'other', role: null, user: null, policy: 's' }
  snapshot.resources.access!.push(extra)
  assert.equal(compare().summary.identityConflicts, 1)
  assert.match(compare().issues[0]!.reason!, /匿名/)
  assert.equal(compareSnapshot({ ...input, source: { snapshot }, scope: { excludeResources: ['access'] } }).blocked, false)
  remote.resources.access.push(extra)
  assert.equal(compareSnapshot(input).summary.remoteOnly, 1)
  manifest.resources.access.push(resource('access', { key: 'extra', data: { policy: ref('policies.special'), role: null, user: null } }))
  assert.equal(compare().blocked, false)
})

test('删除声明不能借目标端已不存在而掩盖来源端残留', () => {
  const input = fixture()
  input.manifest.resources.presets[0]!.delete = true
  const snapshot = structuredClone(input.remote)
  input.remote.resources.presets = []
  assert.equal(compareSnapshot(input).blocked, false)
  const report = compareSnapshot({ ...input, source: { snapshot } })
  assert.equal(report.summary.unknown, 1)
  assert.equal(report.complete, false)
  assert.equal(report.blocked, true)
})

test('嵌套路径脱敏，不合并不同对象的脱敏展示键', () => {
  const input = fixture()
  input.remote.resources.presets![0]!.layout_options = { tabular: { widths: { 'hidden@example.org': 20 } } }
  input.remote.resources.folders = ['one@example.org', 'two@example.org'].map((name, id) => ({ name, id, parent: null, type: 'files' }))
  const report = compareSnapshot(input)
  assert.doesNotMatch(JSON.stringify(report), /example.org/)
  assert.equal(report.summary.remoteOnly, 2)
})

test('同一字段有已确认的修改与无法解析的属性时，完整性仍被阻断', () => {
  const input = fixture()
  input.manifest.fields[1]!.meta.options = { template: env('FIELD_TEMPLATE') }
  input.manifest.fields[1]!.meta.note = 'edited'
  const report = compareSnapshot(input)
  assert.equal(report.summary.changed, 1)
  assert.equal(report.summary.unknown, 1)
  assert.equal(report.complete, false)
  assert.doesNotMatch(JSON.stringify(report), /FIELD_TEMPLATE/)
})

test('目标与声明保留相同的 env 标记时也无法离线确认相应属性', () => {
  const input = fixture()
  const field = input.manifest.fields[1]!
  field.meta.options = { template: env('FIELD_TEMPLATE') }
  field.schema!.default_value = env('FIELD_DEFAULT')
  input.remote.schema!.fields[1] = { ...structuredClone(field) }
  const report = compareSnapshot(input)
  assert.equal(report.complete, false)
  assert.equal(report.blocked, true)
  assert.equal(report.summary.unknown, 1)
  assert.equal(report.summary.changed, 0)
  assert.deepEqual(report.issues.map(i => i.path), [['meta', 'options'], ['schema', 'default_value']])
  assert.doesNotMatch(JSON.stringify(report), /FIELD_TEMPLATE|FIELD_DEFAULT/)
  const patch = { collection: field.collection, field: field.field, meta: { options: field.meta.options }, source: 'native.ts' }
  delete field.meta.options
  const supplemented = compareSnapshot({ ...input, supplements: { fields: [patch] } })
  assert.equal(supplemented.issues.find(i => i.path?.[1] === 'options')?.source, 'native.ts')
})

test('含 $ref 或 $system 的普通 JSON 仍递归检查同级属性内的 env，不回显实际值', () => {
  for (const key of ['$ref', '$system']) {
    const input = fixture()
    const options = { [key]: '#/$defs/record', metadata: { template: env('SOME_KEY') } }
    input.manifest.fields[1]!.meta.options = options
    for (const template of [env('SOME_KEY'), 'secret-short']) {
      Object.assign(input.remote.schema!.fields[1]!.meta!, { options: { ...options, metadata: { template } } })
      const report = compareSnapshot(input)
      assert.equal(report.complete, false)
      assert.deepEqual(report.issues.map(i => [i.status, i.path]), [['unknown', ['meta', 'options']]])
      assert.doesNotMatch(JSON.stringify(report), /SOME_KEY|secret-short/)
    }
    const preset = input.manifest.resources.presets[0]!
    preset.data.layout_options = options
    const result = compareSnapshot({ ...input, scope: { schema: false, resources: ['presets'] } })
    assert.equal(result.summary.unknown, 1)
    const resolved = resolveResourceData(preset, new Map(), new Map(), { SOME_KEY: 'resolved' })
    assert.deepEqual(resolved.layout_options, { ...options, metadata: { template: 'resolved' } })
  }
})

test('同名分组和实体集合不能视作相同', () => {
  const input = fixture()
  input.remote.schema!.collections[0]!.schema = null
  const report = compareSnapshot(input)
  assert.equal(report.blocked, true)
  assert.equal(report.issues[0]?.risk, 'high')
  assert.deepEqual(report.issues[0]?.path, ['schema'])
})

test('官方映射严格按两个 URL 配对，数字 ID 以字符串查表，不能降级到同名匹配', () => {
  const input = fixture()
  const snapshot = structuredClone(input.remote)
  snapshot.metadata.source = 'http://dev'
  snapshot.resources.presets![0]!.id = 1
  const idMap = { formatVersion: 1, maps: { 'http://dev': {
    'http://stage': { directus_presets: { 1: '5' } },
    'http://target': { directus_presets: { 1: '10' } },
  } } }
  const source = { snapshot, idMap }
  assert.equal(compareSnapshot({ ...input, source }).blocked, false)
  input.remote.metadata.source = 'http://stage'
  assert.equal(compareSnapshot({ ...input, source }).summary.identityConflicts, 1)
  for (const bad of [null, { ...idMap, formatVersion: 5 }, { formatVersion: 1, maps: {} }]) {
    const report = compareSnapshot({ ...input, source: { snapshot, idMap: bad } })
    assert.equal(report.complete, false)
    assert.equal(report.diagnostics[0]?.code, 'INVALID_ID_MAP')
  }
})

test('预览 changes=false 不能替代完整性、版本、实例或范围校验', () => {
  const input = fixture()
  const data = { incomplete: [], reconciliation: { ambiguous: 0 }, skipped: 0, source: 'http://dev' }
  const diffReport = { target: 'http://target', changes: false, schemaSkipped: false, data }
  assert.equal(compareSnapshot({ ...input, diffReport }).blocked, false)
  for (const opts of [
    { diffReport: {} }, { diffReport: { ...diffReport, schemaSkipped: true } },
    { diffReport: { ...diffReport, error: { code: 'STATE' } } },
    { diffReport: { ...diffReport, data: { ...data, source: null } } },
    ...[{ skipped: 1 }, { incomplete: ['directus_permissions'] }, { reconciliation: { ambiguous: 2 } }]
      .map((patch) => ({ diffReport: { ...diffReport, data: { ...data, ...patch } } })),
    { expected: { directus: '12.8.1' } }, { expected: { vendor: 'sqlite' } }, { expected: { projectId: 'elsewhere' } },
  ]) {
    const report = compareSnapshot({ ...input, ...opts })
    assert.equal(report.blocked, true)
    assert.equal(report.complete, false)
  }
})

test('从 JSON 恢复的快照不能绕过集合身份校验', () => {
  const input = fixture()
  const snapshot = structuredClone(input.remote)
  snapshot.schema!.collections[0]!.schema = { name: 'other' }
  assert.throws(() => compareSnapshot({ ...input, remote: snapshot }), DskError)
  assert.throws(() => compareSnapshot({ ...input, source: { snapshot } }), DskError)
})

test('显式提供过旧的 Directus 版本时，缩小比较范围不能绕过版本检查', () => {
  const input = fixture()
  input.remote.metadata.directus = '12.7.0'
  const report = compareSnapshot({ ...input, scope: { schema: false, resources: ['roles'] } })
  assert.equal(report.complete, false)
  assert.equal(report.blocked, true)
})

test('从 JSON 恢复的快照提供不支持的 d6s CLI 版本时，不能证明一致', () => {
  const input = fixture()
  const snapshot = structuredClone(input.remote)
  snapshot.metadata.cliVersion = '14.0.0'
  for (const options of [{ ...input, remote: snapshot }, { ...input, source: { snapshot } }]) {
    const report = compareSnapshot(options)
    assert.equal(report.complete, false)
    assert.equal(report.blocked, true)
    assert.ok(report.diagnostics.some(d => d.code === 'UNSUPPORTED_FORMAT' && d.blocking))
  }
})

test('快照元数据失效或采集跳过 Schema 时，不得证明版本或数据库一致', () => {
  const input = fixture()
  const { remote } = input
  const scope = { schema: false as const, resources: ['roles' as const] }
  const expected = { directus: '12.8.0', vendor: 'postgres' }
  for (const patch of [{ directus: {} }, { vendor: 'invalid' }, { snapshotVersion: 0 }]) {
    const target = { ...remote, metadata: { ...remote.metadata, ...patch } } as DirectusSnapshot
    const report = compareSnapshot({ ...input, remote: target })
    assert.equal(report.complete, false)
    assert.equal(report.blocked, true)
  }
  remote.metadata.coverage.schema = false
  assert.equal(compareSnapshot({ ...input, scope }).blocked, false)
  assert.equal(compareSnapshot({ ...input, scope, expected }).complete, false)
  remote.metadata.coverage.schema = 'all'
  remote.diagnostics.push({ resource: 'schema', code: 'INVALID_SCHEMA_FILE', message: '文件无效', blocking: true })
  assert.equal(compareSnapshot({ ...input, scope, expected }).blocked, true)
})

test('Access 未读取 role 时不能推断为纯个人授权，受影响的范围必须阻断', () => {
  const input = fixture()
  const incomplete = structuredClone(input.remote)
  incomplete.resources.access = [{ id: 'a', user: 'private-user', policy: 'p' }]
  for (const options of [{ ...input, remote: incomplete }, { ...input, source: { snapshot: incomplete } }]) {
    const report = compareSnapshot(options)
    assert.equal(report.complete, false)
    assert.equal(report.blocked, true)
    assert.doesNotMatch(JSON.stringify(report), /private-user/)
    assert.equal(compareSnapshot({ ...options, scope: { resources: [] } }).blocked, false)
  }
})
