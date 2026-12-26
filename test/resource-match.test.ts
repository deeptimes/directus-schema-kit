import assert from 'node:assert/strict'
import test from 'node:test'
import { env, ref, systemRef } from '../src/dsl/references.js'
import { resource } from '../src/dsl/schema.js'
import { matchSnapshotResources, resourceOrder } from '../src/resource-match.js'
import type { ResourceDefinitions, ResourceRecord, ResourceType } from '../src/types.js'

type Snapshot = Partial<Record<ResourceType, ResourceRecord[]>>
function compare(definitions: Partial<ResourceDefinitions>, remote: Snapshot, source?: Snapshot, idMap?: Record<string, Record<string, string>>) {
  return matchSnapshotResources({
    definitions: { roles: [], policies: [], access: [], permissions: [], folders: [], presets: [], ...definitions },
    types: resourceOrder, remote, unavailable: new Set(), ...(source ? { source } : {}), ...(idMap ? { idMap } : {}),
  })
}

const declarations = {
  roles: [
    resource('roles', { key: 'editor', data: { name: 'Editor', parent: ref('roles.member') } }),
    resource('roles', { key: 'member', data: { name: 'Member' } }),
  ],
  policies: [resource('policies', { key: 'read', data: { name: 'Read' } })],
  access: [resource('access', { key: 'grant', data: { role: ref('roles.member'), policy: ref('policies.read') } })],
  permissions: [resource('permissions', { key: 'public', data: {
    policy: systemRef('policies.public'), collection: 'articles', action: 'read', fields: ['title'],
  } })],
  presets: [resource('presets', { key: 'default', data: { collection: 'articles', role: ref('roles.member') } })],
}
const defaults = { admin_access: false, app_access: false, ip_access: null, enforce_tfa: false }
function snapshot(prefix: string, id: number) {
  return {
    roles: [
      { id: prefix + 'root', name: 'Member', parent: null },
      { id: prefix + 'sub', name: 'Editor', parent: prefix + 'root' },
    ],
    policies: [
      { id: prefix + 'read', name: 'Read', ...defaults },
      { id: prefix + 'public', name: '$t:public_label', ...defaults },
    ],
    access: [
      { id: prefix + 'grant', role: prefix + 'root', policy: prefix + 'read', user: null },
      { id: prefix + 'default', role: null, policy: prefix + 'public', user: null },
    ],
    permissions: [{
      id, collection: 'articles', policy: prefix + 'public', action: 'read', fields: ['title'],
      permissions: null, validation: {}, presets: null,
    }],
    presets: [{ id, role: prefix + 'root', user: null, bookmark: null, collection: 'articles' }],
  }
}

test('逐端按引用顺序解析角色、Public 和数字主键，外部选择不同目标的映射互不影响', () => {
  const source = snapshot('dev', 1)
  for (const [prefix, id] of [['stage', 22], ['prod', 33]] as const) {
    const remote = snapshot(prefix, id)
    const result = compare(declarations, remote, source, {
      directus_roles: { devroot: prefix + 'root' },
      directus_policies: { devpublic: prefix + 'public' },
      directus_permissions: { 1: String(id) },
    })
    assert.equal(result.length, 6)
    for (const item of result) {
      assert.equal(item.problem, undefined)
      assert.equal(item.implicit, undefined)
      assert.ok(item.definition && item.resolved && item.remote && item.source)
      for (const [key, value] of Object.entries(item.resolved)) {
        assert.deepEqual(item.remote[key], value)
        assert.deepEqual(item.source[key], value)
      }
    }
    assert.equal(result.find((item) => item.type === 'permissions')?.remote?.id, id)
    assert.equal(compare(declarations, remote, source).some((item) => item.problem), false)
  }
  assert.equal(source.roles[1]?.parent, 'devroot')
})

test('同名替换、ID 复用、改名、反向映射争用和失效 Public 映射均不可回退', () => {
  const source = snapshot('dev', 1)
  for (const map of [{ devroot: 'missing' }, { devroot: 'livesub' }, { devroot: 'liveroot', another: 'liveroot' }]) {
    const result = compare(declarations, snapshot('live', 2), source, { directus_roles: map })
    assert.equal(result.find((item) => item.key === 'member')?.problem, 'identity-conflict')
    assert.equal(result.find((item) => item.key === 'grant')?.problem, 'unknown')
  }
  const remote = snapshot('live', 2)
  remote.roles[0]!.name = 'Changed'
  const changed = compare(declarations, remote, source, { directus_roles: { devroot: 'liveroot' } })
  assert.equal(changed.find((item) => item.key === 'member')?.problem, 'identity-conflict')
  assert.equal(changed.filter((item) => item.type === 'roles' && !item.definition).length, 0)
  const wrongPublic = compare(declarations, snapshot('live', 2), source, { directus_policies: { devpublic: 'liveread' } })
  assert.equal(wrongPublic.find((item) => item.key === 'public')?.problem, 'identity-conflict')
})

test('额外资源枚举排除个人、内置授权和未声明 Settings，保留共享书签、Public 权限与额外管理员绑定', () => {
  const remote = snapshot('live', 2)
  remote.roles.push({ id: 'admin', name: 'Administrator', parent: null })
  remote.policies.push({ ...defaults, id: 'manager', name: 'Administrator', admin_access: true })
  const result = compare(declarations, {
    ...remote,
    access: [...remote.access, { id: 'internal', role: 'admin', user: null, policy: 'manager' },
      { id: 'extra', role: 'liveroot', user: null, policy: 'manager' }, { id: 'private', user: 'private-user', policy: 'manager' }],
    presets: [...remote.presets, { id: 3, collection: 'articles', bookmark: 'Shared', role: null, user: null },
      { id: 4, collection: 'articles', bookmark: 'private-bookmark', role: null, user: 'private-user' }],
    settings: [{ id: 1, project_name: 'private-setting' }],
    permissions: [...remote.permissions, { ...remote.permissions[0], id: 3, collection: 'categories' }],
  })
  assert.deepEqual(result.filter((row) => !row.definition).map((row) => row.type).sort(), ['access', 'permissions', 'presets'])
  assert.deepEqual(result.find((row) => row.key === 'member')?.implicit, ['adminPolicies'])
  assert.doesNotMatch(JSON.stringify(result), /private-/)
  assert.doesNotMatch(JSON.stringify(result.map((row) => row.key)), /liveroot|livepublic/)
})

test('声明项和额外项都验证重复业务键、重复 ID、外键完整性与授权字段', () => {
  const roles = [{ id: 'a', name: 'Member', parent: null }, { id: 'b', name: 'Member', parent: null }]
  const ambiguous = compare({ roles: [declarations.roles[1]!] }, { roles })
  assert.equal(ambiguous.length, 1)
  assert.equal(ambiguous[0]?.problem, 'ambiguous')
  assert.ok(compare({}, { roles: [roles[0]!, { ...roles[0], name: 'Another' }] }).every((row) => row.problem === 'ambiguous'))
  const invalid = compare({}, { access: [{ id: 1, role: 'missing', policy: 'missing', user: null }] })
  assert.equal(invalid[0]?.problem, 'unknown')
  const remote = snapshot('live', 2)
  const incomplete = compare(declarations, { ...remote, permissions: [{ ...remote.permissions[0], fields: undefined }] })
  assert.equal(incomplete.find((row) => row.key === 'public')?.problem, 'unknown')
  const changed = { ...remote, policies: [{ ...remote.policies[0], ip_access: 'private-ip' }, remote.policies[1]!] }
  assert.deepEqual(compare(declarations, changed).find((row) => row.key === 'read')?.implicit, ['ip_access'])
  assert.deepEqual(compare(declarations, snapshot('prod', 3), changed).find((row) => row.key === 'read')?.implicit, ['ip_access'])
})

test('只比较声明类型，文件夹按层级和 type 区分，环境变量与无法解析的引用不可判为缺失', () => {
  const items = compare({
    folders: [
      resource('folders', { key: 'child', data: { name: 'Shared', parent: ref('folders.root') } }),
      resource('folders', { key: 'root', data: { name: 'Root', parent: null } }),
    ],
    settings: [resource('settings', { key: 'settings', data: { project_name: env('TITLE') } })],
    access: declarations.access,
  }, { folders: [
    { id: 'one', name: 'Root', type: 'files', parent: null }, { id: 'two', name: 'Shared', type: 'files', parent: 'one' },
    { id: 'three', name: 'Shared', type: 'flows', parent: null },
  ] })
  assert.equal(items.find((item) => item.key === 'child')?.remote?.id, 'two')
  assert.equal(items.filter((item) => !item.definition).length, 1)
  assert.equal(items.find((item) => item.key === 'settings')?.problem, 'unknown')
  assert.equal(items.find((item) => item.key === 'grant')?.problem, 'unknown')
})

test('来源引用不能借用目标端恰好相同的 ID，未声明的来源对象也必须有唯一身份', () => {
  const remote = snapshot('live', 2)
  const source = snapshot('dev', 1)
  source.roles.push({ name: 'Other', id: 'liveroot', parent: null })
  source.roles[1]!.parent = 'liveroot'
  const wrong = compare(declarations, remote, source)
  assert.equal(wrong.find((row) => row.key === 'editor')?.problem, 'unknown')
  const duplicate = compare({}, { roles: [source.roles[0]!] }, { roles: [source.roles[0]!, { ...source.roles[0], id: 'another' }] })
  assert.ok(duplicate.some((row) => row.problem === 'ambiguous'))
})

test('不完整域不能被当成空集合；未声明个人配置、未选域及额外来源对象不进入发布意图', () => {
  const remote = snapshot('live', 2)
  const partial = matchSnapshotResources({
    types: ['presets', 'roles'],
    definitions: { ...declarations, folders: [] },
    remote, unavailable: new Set(['roles']),
  })
  assert.ok(partial.every((row) => row.problem === 'unknown'))
  assert.deepEqual(partial.map((row) => row.type), ['roles', 'roles', 'presets'])
  const personal = resource('presets', { key: 'private', data: { collection: 'articles', user: 'private' } })
  assert.deepEqual(compare({ presets: [personal] }, {}, remote), [])
  assert.deepEqual(compare({}, { roles: [{ id: 'private-id', name: 'user@example.com', parent: null }] }).map((row) => row.key), ['[redacted]'])
})

test('Public 默认策略也要逐端复核核心授权，异常不掩盖项目声明的 Public 权限', () => {
  for (const change of [{ admin_access: true }, { app_access: true }, { enforce_tfa: true }, { ip_access: ['private-value'] }]) {
    const data = snapshot('dev', 1)
    const changed = { ...data, policies: [data.policies[0]!, { ...data.policies[1], ...change }] }
    for (const items of [compare(declarations, changed), compare(declarations, snapshot('live', 2), changed)]) {
      const issues = items.filter((item) => item.problem)
      assert.equal(issues.length, 1)
      assert.equal(issues[0]?.type, 'policies')
      assert.equal(issues[0]?.problem, 'identity-conflict')
      assert.match(issues[0]?.reason ?? '', new RegExp(Object.keys(change)[0]!))
      assert.doesNotMatch(JSON.stringify(issues), /private-value/)
      assert.ok(items.find((item) => item.key === 'public')?.remote)
    }
  }
  const incomplete = compare({}, { policies: [{ id: 'p', name: '$t:public_label', admin_access: false }] })
  assert.equal(incomplete[0]?.problem, 'unknown')
  assert.match(incomplete[0]?.reason ?? '', /app_access/)
})

test('Public 权限依赖唯一匿名 Access，逐端检查身份和映射，不扩大显式范围', () => {
  const remote = snapshot('live', 2)
  const source = snapshot('dev', 1)
  const missing = { ...remote, access: [remote.access[0]!, { ...remote.access[1]!, user: 'private' }] }
  for (const items of [
    compare(declarations, missing), compare(declarations, source, missing),
    compare(declarations, remote, source, { directus_access: { devdefault: 'other' } }),
    compare(declarations, remote, source, { directus_access: { other: 'livedefault' } }),
  ]) {
    const issues = items.filter((item) => item.problem)
    assert.deepEqual(issues.map((item) => [item.type, item.problem]), [['access', 'identity-conflict']])
    assert.match(issues[0]!.reason!, /Public/)
    assert.doesNotMatch(JSON.stringify(issues), /livedefault|devdefault|private/)
  }
  const duplicate = { ...remote, access: [...remote.access, { ...remote.access[1]!, id: 'again' }] }
  assert.deepEqual(compare(declarations, duplicate).flatMap((item) => item.problem ?? []), ['ambiguous'])
  assert.ok(!compare(declarations, remote, source, { directus_access: { devdefault: 'livedefault' } }).some((item) => item.problem))
  const scoped = matchSnapshotResources({
    definitions: { ...declarations, folders: [] }, types: ['policies', 'permissions'], remote: missing, unavailable: new Set(),
  })
  assert.ok(!scoped.some((item) => item.problem))
  assert.ok(!compare({ ...declarations, permissions: [] }, { ...missing, permissions: [] }).some((item) => item.problem))
})

test('字面 ID 引用 Public 时逐端复核匿名 Access、授权字段与映射', () => {
  const remote = snapshot('live', 1)
  const permission = resource('permissions', { key: 'public', data: { ...declarations.permissions[0]!.data, policy: 'livepublic' } })
  const definitions = { ...declarations, permissions: [permission] }
  const missing = { ...remote, access: [remote.access[0]!] }
  assert.ok(!compare(definitions, remote, remote).some((item) => item.problem))
  for (const result of [compare(definitions, missing), compare(definitions, remote, missing),
    compare(definitions, remote, remote, { directus_access: { livedefault: 'other' } })]) {
    assert.deepEqual(result.filter((i) => i.problem).map((i) => [i.type, i.problem]), [['access', 'identity-conflict']])
  }
  assert.equal(compare(definitions, remote, remote, { directus_policies: { other: 'livepublic' } })
    .find((item) => item.key === 'public')?.problem, 'identity-conflict')
  remote.policies[1]!.app_access = true
  assert.equal(compare(definitions, remote).find((item) => item.type === 'policies' && item.problem)?.problem, 'identity-conflict')
})

test('字面 ID 关联角色与文件夹按两端业务身份核对，已正确配对的文件夹允许祖先 ID 不同', () => {
  const source = snapshot('dev', 1)
  const remote = snapshot('live', 2)
  source.roles[0]!.id = source.roles[1]!.parent = source.access[0]!.role = source.presets[0]!.role = 'same'
  remote.roles[1]!.id = remote.access[0]!.role = remote.presets[0]!.role = 'same'
  const wrong = compare({
    ...declarations,
    access: [resource('access', { key: 'grant', data: { role: 'same', policy: ref('policies.read') } })],
    presets: [resource('presets', { key: 'default', data: { collection: 'articles', role: 'same' } })],
  }, remote, source)
  assert.deepEqual(wrong.filter((i) => i.problem).map((i) => [i.type, i.problem]), [
    ['access', 'identity-conflict'], ['presets', 'identity-conflict'],
  ])
  const folders = [
    resource('folders', { key: 'child', data: { name: 'Child', parent: 'middle' } }),
    resource('folders', { key: 'parent', data: { name: 'Parent', parent: ref('folders.root') } }),
    resource('folders', { key: 'root', data: { name: 'Root', parent: null } }),
  ]
  const tree = (root: string) => ({ folders: [
    { id: root, name: 'Root', parent: null, type: 'files' }, { id: 'middle', name: 'Parent', parent: root, type: 'files' },
    { id: 'child', name: 'Child', parent: 'middle', type: 'files' },
  ] })
  assert.ok(!compare({ folders }, tree('live'), tree('dev')).some((item) => item.problem))
  const changed = tree('live')
  changed.folders[1]!.name = 'Other'
  assert.equal(compare({ folders }, changed, tree('dev')).find((i) => i.key === 'child')?.problem, 'identity-conflict')
})

test('关联删除仅在依赖已明确删除且无残留时收敛，缺项或断链仍阻断', () => {
  const policies = [{ ...declarations.policies[0]!, delete: true }]
  const permissions = [resource('permissions', { key: 'read', delete: true, data: {
    policy: ref('policies.read'), collection: 'articles', action: 'read',
  } })]
  const definitions = { policies, permissions }
  const absent = { policies: [], permissions: [] }
  for (const items of [compare(definitions, absent), compare(definitions, absent, absent)]) {
    assert.equal(items.length, 2)
    assert.ok(items.every((item) => !item.problem && !item.remote && !item.source))
  }
  const remaining = { policies: [{ ...defaults, id: 'p', name: 'Read' }], permissions: [{
    ...permissions[0]!.data, id: 1, policy: 'p', fields: ['*'], validation: null, permissions: null, presets: null,
  }] }
  assert.ok(compare(definitions, remaining, absent).every((item) => item.remote))
  assert.ok(compare(definitions, absent, remaining).every((item) => item.source))
  const other = { ...remaining, policies: [{ ...remaining.policies[0]!, name: 'Other' }] }
  const mixed = {
    policies: [...policies, resource('policies', { key: 'other', data: { name: 'Other' } })],
    permissions: [...permissions, resource('permissions', { key: 'other', data: {
      ...permissions[0]!.data, policy: ref('policies.other'), fields: ['*'],
    } })],
  }
  assert.ok(compare(mixed, other, other).every((item) => !item.problem))
  for (const invalid of [{ ...remaining, policies: [] }, { ...absent, policies: [{ id: 'p' }] }, { ...absent, permissions: [{ id: 1 }] }]) {
    assert.ok(compare(definitions, invalid).some((item) => item.problem === 'unknown'))
    assert.ok(compare(definitions, absent, invalid).some((item) => item.problem === 'unknown'))
  }
  assert.equal(compare({ permissions }, absent)[0]?.problem, 'unknown')
  assert.equal(compare({ ...definitions, policies: declarations.policies }, absent)[1]?.problem, 'unknown')
  const partial = matchSnapshotResources({
    definitions: { ...definitions, folders: [], roles: [], access: [], presets: [] },
    types: resourceOrder, remote: absent, unavailable: new Set(['policies']),
  })
  assert.ok(partial.every((item) => item.problem === 'unknown'))
})

test('未选、不可读和个人 Access 不参与角色的授权复核', () => {
  const roles = [{ id: 'one', name: 'Member', parent: null }]
  const access = [{ id: 'binding', policy: 'p', role: 'one', user: null }]
  const policies = [{ id: 'p', name: 'Administrator', ...defaults, admin_access: true }]
  const definitions = { roles: [declarations.roles[1]!], policies: [], access: [], permissions: [], folders: [], presets: [] }
  const inspect = (remote: Snapshot, types: ResourceType[] = ['roles'], unavailable = new Set<string>()) =>
    matchSnapshotResources({ definitions, types, remote, unavailable })
  const expected = inspect({ roles })
  assert.deepEqual(inspect({ roles, access }), expected)
  assert.deepEqual(inspect({ roles, access, policies }), expected)
  assert.deepEqual(inspect({ roles, access, policies }, resourceOrder, new Set(['access'])), expected)
  assert.deepEqual(inspect({ roles, policies, access: [{ ...access[0], role: null, user: 'private-user' }] }, resourceOrder), expected)
})

test('角色和用户混合绑定会授权整个角色，来源、目标和声明都阻断且不暴露用户', () => {
  const data = { role: 'member', user: 'private-user', policy: 'p' }
  const mixed = { access: [{ id: 'private-id', ...data }] }
  const access = [resource('access', { key: 'grant', data })]
  for (const result of [compare({}, mixed), compare({}, {}, mixed), compare({ access }, {})]) {
    assert.equal(result[0]?.problem, 'identity-conflict')
    assert.match(result[0]!.reason!, /role.*user/)
    assert.doesNotMatch(JSON.stringify(result), /private-/)
  }
})

test('逐端核对父角色继承的管理员权限，不能忽略只在来源出现的额外授权', () => {
  for (const side of ['dev', 'live']) {
    const source = snapshot('dev', 1)
    const remote = snapshot('live', 2)
    const changed = side === 'dev' ? source : remote
    changed.policies.push({ id: 'admin', name: 'Extra', ...defaults, admin_access: true })
    changed.access.push({ id: 'inherited', role: changed.roles[0]!.id, user: null, policy: 'admin' })
    const matches = compare(declarations, remote, source)
    assert.deepEqual(matches.find(item => item.key === 'editor')?.implicit, ['adminPolicies'])
  }
})

test('额外项的展示键不暴露凭据、账号标识、控制字符或外键对应的敏感名称', () => {
  const privateNames = [
    'user@example.com', '97d8a750-6365-4ce0-b888-b84297ebbbbb', 'https://example.com/path?secret=abc',
    'Bearer private-key', 'token=private', 'Authorization: private', 'x'.repeat(48), '12.34.56.78', 'abc\u001b[0m',
  ]
  const roles = privateNames.map((name, i) => ({ id: 'role' + i, name, parent: null }))
  const items = compare({}, { roles, presets: [
    { id: 1, bookmark: '共享书签', role: 'role0', user: null, collection: 'articles' },
  ] })
  assert.deepEqual(items.map((item) => item.key), [...privateNames.map(() => '[redacted]'), '共享书签/articles/[redacted]/-'])
})
