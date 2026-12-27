import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { compareSnapshot, readD6sSnapshot, resource, systemRef, type Manifest } from '../src/index.js'
import { DskError } from '../src/errors.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'dsk-d6s-'))
after(() => rmSync(root, { recursive: true, force: true }))

// 沿用官方 CLI 12.5.x 的命名和清单格式。计数只包含本次 pull 的文件，含各自的 metadata.json。
const articlesFile = 'articles_906c7ff47cd7c682.json'
const usersFile = 'directus-users_0291a19bdc2fad4e.json'
const rolesFile = 'directus-roles_1cd12eaefc4c5d2a.json'
const permissionsFile = 'directus-permissions_0b260eeb2c129ffe.json'
const source = 'http://localhost:8055'
const roleManifest: Manifest = {
  manifestVersion: 1, generator: { name: 'test', version: '1' },
  source: { algorithm: 'sha256', digest: 'a'.repeat(64), files: [] },
  collections: [], fields: [], relations: [],
  resources: {
    folders: [], policies: [], access: [], presets: [], permissions: [],
    roles: [resource('roles', { key: 'editor', data: { name: 'Editor' } })],
  },
}

function fixture() {
  const directory = mkdtempSync(path.join(root, 'default-'))
  for (const part of ['data', 'schema']) mkdirSync(path.join(directory, part))
  function write(file: string, value: unknown) {
    writeFileSync(path.join(directory, file), JSON.stringify(value))
  }
  const schema = { files: [articlesFile, usersFile], snapshot: { directus: '12.8.0', vendor: 'postgres', version: 1 } }
  const data = { files: [rolesFile, permissionsFile], source, incomplete: [] as string[] }
  const articles = {
    collection: 'articles', definition: { collection: 'articles', schema: { name: 'articles' } },
    fields: [{ collection: 'articles', field: 'id', type: 'uuid' }], relations: [], systemFields: [],
  }
  const users = {
    collection: 'directus_users', definition: null,
    fields: [{ collection: 'directus_users', field: 'member', type: 'alias' }], relations: [],
    systemFields: [{ collection: 'directus_users', field: 'email', schema: { is_indexed: true } }],
  }
  const roles = { collection: 'directus_roles', primaryKey: 'id', records: [{ id: 'role', name: 'Editor', parent: null }] }
  const permissions = {
    collection: 'directus_permissions', primaryKey: 'id',
    records: [{ id: 1, policy: 'policy', collection: 'articles', action: 'read' }],
  }
  write('schema/metadata.json', schema)
  write('data/metadata.json', data)
  write('schema/' + articlesFile, articles)
  write('schema/' + usersFile, users)
  write('data/' + rolesFile, roles)
  write('data/' + permissionsFile, permissions)
  const pullReport = {
    source: source + '/', profile: 'lab', project: 'default', schemaSkipped: false, scope: null, dir: 'directus/default/schema',
    collections: 1, fields: 2, relations: 0, systemFields: 1, files: 3, removed: [],
    data: {
      resources: ['roles', 'permissions'], collections: ['directus_roles', 'directus_permissions'],
      recordCount: 2, collectionCount: 2, fileCount: 3, removed: [], incomplete: [] as string[],
    },
  }
  const read = (report: unknown = pullReport) => readD6sSnapshot({ directory, pullReport: report })
  return { directory, write, read, schema, data, articles, users, roles, permissions, pullReport }
}

test('读取 d6s 文件保留自定义系统字段与独立的 systemFields，核对 pull 范围和来源', async () => {
  const { directory, pullReport, users, roles } = fixture()
  const metadata = { cliVersion: '12.5.2', projectId: 'dev', customPermissionRulesEnabled: true }
  const remote = await readD6sSnapshot({ directory, pullReport, metadata })
  assert.deepEqual(remote.diagnostics, [])
  assert.deepEqual(remote.metadata, {
    ...metadata, directus: '12.8.0', vendor: 'postgres', snapshotVersion: 1, source, project: 'default',
    coverage: { schema: 'all', resources: ['roles', 'permissions'] },
  })
  assert.equal(remote.schema?.collections.length, 1)
  assert.deepEqual(remote.schema?.fields.find((item) => item.collection === 'directus_users'), users.fields[0])
  assert.deepEqual(remote.schema?.systemFields, users.systemFields)
  assert.deepEqual(remote.resources.roles, roles.records)
})

test('只检查 Schema 也必须阻断 pull 与 data 中明确冲突的来源', async () => {
  const { write, read, data } = fixture()
  for (const files of [data.files, ['../invalid.json']]) {
    write('data/metadata.json', { ...data, files, source: 'https://other.example' })
    const report = compareSnapshot({ manifest: roleManifest, remote: await read(), scope: { resources: [] } })
    assert.equal(report.complete, false)
    assert.ok(report.diagnostics.some((item) => item.code === 'INVALID_SOURCE' && item.resource === 'snapshot'))
    assert.deepEqual(report.issues, [])
  }
})

test('无效 Schema 不能为纯资源检查提供版本或 vendor 证明，未指定版本时仍可检查资源', async () => {
  const { read, pullReport, write, articles } = fixture()
  const expected = { directus: '12.8.0', vendor: 'postgres' }
  const check = async (report: unknown, valid: boolean) => {
    const remote = await read(report)
    const options = { manifest: roleManifest, remote, scope: { schema: false as const, resources: ['roles' as const] } }
    assert.equal(compareSnapshot(options).blocked, false)
    assert.equal(compareSnapshot({ ...options, expected }).complete, valid)
    assert.equal(remote.metadata.directus, valid ? expected.directus : undefined)
    assert.equal(remote.metadata.vendor, valid ? expected.vendor : undefined)
    assert.equal(remote.metadata.snapshotVersion, valid ? 1 : undefined)
  }
  await check(pullReport, true)
  await check({ ...pullReport, files: pullReport.files + 1 }, false)
  await check({ ...pullReport, scope: { include: [] } }, false)
  write('schema/' + articlesFile, { ...articles, relations: [{ collection: 'articles', field: 'id', related_collection: 'absent' }] })
  await check({ ...pullReport, relations: 1 }, false)
})

test('纯资源比较允许一端跳过 Schema，已知版本冲突或缺少显式要求的目标证据仍阻断', async () => {
  const { read, pullReport } = fixture()
  const full = await read()
  const partial = await read({ ...pullReport, schemaSkipped: true })
  const check = (snapshot: typeof full, remote: typeof full, expected = {}) => compareSnapshot({
    manifest: roleManifest, remote, source: { snapshot }, scope: { schema: false, resources: ['roles'] }, expected,
  })
  const expected = { directus: '12.8.0', vendor: 'postgres' }
  assert.equal(check(partial, full, expected).blocked, false)
  assert.equal(check(full, partial).blocked, false)
  assert.equal(check(full, partial, expected).complete, false)
  const other = structuredClone(full)
  other.metadata.vendor = 'sqlite'
  assert.equal(check(full, other).complete, false)
})

test('官方省略的属性可缺省，已提供的集合、字段和关系身份必须一致', async () => {
  const { write, read, articles, pullReport } = fixture()
  const collection = 'articles'
  const field = 'id'
  const related_collection = 'directus_users'
  const definition = { ...articles.definition, meta: { collection } }
  const id = { ...articles.fields[0], meta: { collection, field }, schema: { name: field, table: collection } }
  const relation = { collection, field, related_collection,
    meta: { many_collection: collection, many_field: field, one_collection: related_collection },
    schema: { table: collection, column: field, foreign_key_table: related_collection } }
  const valid = { ...articles, definition, fields: [id], relations: [relation] }
  const check = async (change: object) => {
    write('schema/' + articlesFile, { ...valid, ...change })
    return read({ ...pullReport, relations: 1 })
  }
  assert.deepEqual((await check({})).diagnostics, [])
  for (const change of [
    { definition: { ...definition, schema: { name: 'other' } } },
    { definition: { ...definition, meta: { collection: 'other' } } },
    ...[{ name: 'other' }, { table: 'other' }].map(schema => ({ fields: [{ ...id, schema }] })),
    { fields: [{ ...id, meta: { field: 'other' } }] },
    ...[{ table: 'other' }, { column: 'other' }, { foreign_key_table: 'other' }].map(schema => ({ relations: [{ ...relation, schema }] })),
    ...[{ many_field: 'other' }, { many_collection: 'other' }, { one_collection: 'other' }].map(meta => ({ relations: [{ ...relation, meta }] })),
  ]) {
    const remote = await check(change)
    assert.ok(remote.diagnostics.some(d => d.code === 'INVALID_SCHEMA_FILE' && d.blocking), JSON.stringify(change))
    assert.equal(remote.metadata.directus, undefined)
  }
  for (const attribute of ['junction_field', 'one_collection_field', 'sort_field']) {
    const remote = await check({ relations: [{ ...relation, meta: { [attribute]: 'member' } }] })
    assert.ok(remote.diagnostics.some(d => d.code === 'UNRESOLVED_REFERENCE' && d.blocking), attribute)
  }
})

test('字段与关系重复提供的外键目标必须一致，冲突时不能用文件头证明版本', async () => {
  const { write, read, articles, pullReport } = fixture()
  const collection = 'articles'
  const target = { foreign_key_table: 'directus_users', foreign_key_column: 'id' }
  const relation = { collection, field: 'id', related_collection: target.foreign_key_table, schema: target }
  const check = async (schema: object) => {
    write('schema/' + articlesFile, { ...articles, fields: [{ ...articles.fields[0], schema }], relations: [relation] })
    return read({ ...pullReport, relations: 1 })
  }
  for (const schema of [{}, target]) assert.deepEqual((await check(schema)).diagnostics, [])
  for (const schema of [{ foreign_key_table: 'other' }, { foreign_key_column: 'other' }, { foreign_key_table: null }]) {
    const remote = await check(schema)
    assert.ok(remote.diagnostics.some(item => item.code === 'INVALID_SCHEMA_FILE' && item.blocking))
    assert.equal(remote.metadata.directus, undefined)
    const report = compareSnapshot({ manifest: roleManifest, remote, scope: { schema: false, resources: ['roles'] },
      expected: { directus: '12.8.0' } })
    assert.equal(report.complete, false)
    assert.equal(report.blocked, true)
  }
})

test('字段指明物理外键而关系缺少 schema 时，不能当成仅元数据关系', async () => {
  const { write, read, articles, pullReport } = fixture()
  const schema = { foreign_key_table: 'directus_users', foreign_key_column: 'id' }
  const relation = { collection: 'articles', field: 'id', related_collection: 'directus_users' }
  for (const row of [relation, { ...relation, schema: null }]) {
    write('schema/' + articlesFile, { ...articles, fields: [{ ...articles.fields[0], schema }], relations: [row] })
    const remote = await read({ ...pullReport, relations: 1 })
    assert.ok(remote.diagnostics.some(item => item.code === 'INVALID_SCHEMA_FILE' && item.blocking))
    assert.equal(remote.metadata.coverage.schema, false)
  }
})

test('官方快照省略分组 schema，按空分组读取并保留自定义图标', async () => {
  const { write, read, articles, pullReport } = fixture()
  const definition = { collection: 'articles', meta: { collection: 'articles', icon: 'rss_feed' } }
  write('schema/' + articlesFile, { ...articles, definition, fields: [] })
  const remote = await read({ ...pullReport, fields: 1 })
  assert.deepEqual(remote.diagnostics, [])
  assert.deepEqual(remote.schema?.collections, [{ ...definition, schema: null }])
  const supplements = { collections: [{ ...definition, schema: null }] }
  const scope = { schema: ['articles'], resources: [] }
  assert.equal(compareSnapshot({ manifest: roleManifest, remote, supplements, scope }).blocked, false)
})

test('缺少 schema 的实体表或缺少分组证据的文件不可用', async () => {
  const { write, read, articles, users } = fixture()
  const definition = { collection: 'articles', meta: { collection: 'articles' } }
  for (const file of [
    { ...articles, definition },
    { ...articles, definition, fields: [], systemFields: [{ ...users.systemFields[0], collection: 'articles' }] },
    { ...articles, definition: { collection: 'articles' }, fields: [] },
    { ...articles, definition: { collection: 'articles', meta: { collection: 'other' } }, fields: [] },
  ]) {
    write('schema/' + articlesFile, file)
    const snapshot = await read()
    assert.ok(snapshot.diagnostics.some(d => d.code === 'INVALID_SCHEMA_FILE' && d.blocking))
    assert.equal(compareSnapshot({ manifest: roleManifest, remote: snapshot, scope: { resources: [] } }).complete, false)
  }
})

test('diff 的项目对应来源发布目录，独立目标采集目录名可不同', async () => {
  const { write, read, schema, pullReport } = fixture()
  write('schema/metadata.json', { ...schema, files: [] })
  const remote = await read({ ...pullReport, project: 'audit', fields: 0, collections: 0, systemFields: 0, files: 1 })
  const snapshot = structuredClone(remote)
  Object.assign(snapshot.metadata, { project: 'release', source: 'http://dev' })
  const check = (project: string, schemaOnly: boolean, url = 'http://dev') => compareSnapshot({
    manifest: roleManifest, remote, source: { snapshot },
    scope: schemaOnly ? { resources: [] } : { schema: false, resources: ['roles'] },
    diffReport: { target: source, project, changes: false, schemaSkipped: false,
      data: schemaOnly ? null : { source: url, incomplete: [], reconciliation: { ambiguous: 0 }, skipped: 0 } },
  })
  for (const schemaOnly of [false, true]) {
    assert.equal(check('release', schemaOnly).blocked, false)
    assert.ok(check('audit', schemaOnly).diagnostics.some(d => d.code === 'INSTANCE_MISMATCH'))
  }
  assert.equal(check('release', false, 'http://other').complete, false)
})

test('范围外的配置文件缺失时不能核实 pull 总数，范围内的空列表不能推断删除', async () => {
  const { directory, write, read, roles } = fixture()
  rmSync(path.join(directory, 'data', permissionsFile))
  write('data/' + rolesFile, { ...roles, records: [] })
  const remote = await read()
  const report = compareSnapshot({ manifest: roleManifest, remote, scope: { schema: false, resources: ['roles'] } })
  assert.ok(report.diagnostics.some((item) => item.code === 'RECORD_COUNT_UNVERIFIED' && item.resource === 'data'))
  assert.equal(report.complete, false)
  assert.equal(report.summary.localOnly, 0)
  assert.equal(compareSnapshot({ manifest: roleManifest, remote, scope: { resources: [] } }).complete, true)
})

test('官方 diff 规范化实例 URL，data 为 null 只适用于纯 Schema 检查', async () => {
  const { write, read, schema, pullReport } = fixture()
  write('schema/metadata.json', { ...schema, files: [] })
  const remote = await read({ ...pullReport, fields: 0, collections: 0, systemFields: 0, files: 1 })
  const diff = { target: source + '/', project: 'default', changes: false, schemaSkipped: false, data: null }
  const check = (diffReport: unknown) => compareSnapshot({ manifest: roleManifest, remote, scope: { resources: [] }, diffReport })
  assert.equal(check(diff).blocked, false)
  for (const change of [{ target: 'http://other' }, { project: 'other' }, { schemaSkipped: true }, { data: {} }, { data: undefined }]) {
    assert.equal(check({ ...diff, ...change }).complete, false)
  }
  const checkRoles = (data: unknown) => compareSnapshot({
    manifest: roleManifest, remote, scope: { schema: false, resources: ['roles'] }, diffReport: { ...diff, data },
  })
  assert.equal(checkRoles(null).complete, false)
  const data = { source: 'http://dev', incomplete: [], reconciliation: { ambiguous: 0 }, skipped: 1 }
  assert.equal(checkRoles(data).blocked, false)
  for (const change of [{ source: 'bad' }, { skipped: -1 }, { reconciliation: { ambiguous: -1 } }]) {
    assert.equal(checkRoles({ ...data, ...change }).complete, false)
  }
  remote.metadata.coverage.resources.push('presets')
  remote.resources.presets = []
  const skipped = compareSnapshot({
    manifest: roleManifest, remote, scope: { schema: false, resources: ['roles', 'presets'] }, diffReport: { ...diff, data },
  })
  assert.equal(skipped.complete, false)
  assert.ok(skipped.diagnostics.some((item) => item.resource === 'presets' && item.code === 'RESOURCE_SKIPPED'))
  assert.equal(skipped.summary.unchanged, 1)
})

test('官方 id_map 按实例对和集合核对一对一映射，包括本轮没有出现的旧 ID', async () => {
  const remote = await fixture().read()
  const snapshot = structuredClone(remote)
  snapshot.metadata.source = 'http://dev/'
  const check = (roles: Record<string, string>) => {
    const idMap = { formatVersion: 1, maps: { 'http://dev': {
      [source]: { directus_roles: roles, directus_policies: { shared: 'role' } },
      'http://other': { directus_roles: { shared: 'role' } },
    } } }
    return compareSnapshot({ manifest: roleManifest, remote, source: { snapshot, idMap }, scope: { schema: false, resources: ['roles'] } })
  }
  assert.equal(check({ role: 'role' }).blocked, false)
  const invalid = check({ role: 'role', one: 'old', two: 'old' })
  assert.equal(invalid.complete, false)
  assert.ok(invalid.diagnostics.some((item) => item.code === 'INVALID_ID_MAP'))
})

test('官方多目标文件经包入口读取后独立解析 Public 与数字 ID，定位授权变化和受限导出', async () => {
  const policiesFile = 'directus-policies_25c808a79616cd60.json'
  const capture = async (url: string, policy: string, id: number, incomplete = false) => {
    const { write, read, pullReport } = fixture()
    const partial = incomplete ? ['directus_permissions'] : []
    write('data/metadata.json', { source: url, files: [policiesFile, permissionsFile], incomplete: partial })
    write('data/' + policiesFile, { collection: 'directus_policies', primaryKey: 'id', records: [{
      id: policy, name: '$t:public_label', admin_access: false, app_access: false, enforce_tfa: false, ip_access: null,
    }] })
    write('data/' + permissionsFile, { collection: 'directus_permissions', primaryKey: 'id', records: incomplete ? [] : [{
      id, policy, collection: 'articles', action: 'read', fields: ['*'], permissions: {}, presets: null, validation: null,
    }] })
    return read({ ...pullReport, source: url, schemaSkipped: true, data: {
      ...pullReport.data, resources: ['policies', 'permissions'], collections: ['directus_policies', 'directus_permissions'],
      recordCount: incomplete ? 1 : 2, incomplete: partial,
    } })
  }
  const manifest: Manifest = {
    manifestVersion: 1, generator: { name: 'test', version: '1' },
    source: { algorithm: 'sha256', digest: 'a'.repeat(64), files: [] },
    collections: [], fields: [], relations: [],
    resources: { folders: [], roles: [], policies: [], access: [], presets: [], permissions: [
      resource('permissions', { key: 'public', data: {
        policy: systemRef('policies.public'), collection: 'articles', action: 'read', fields: ['*'], permissions: {},
      } }),
    ] },
  }
  const dev = await capture(source, 'public', 1)
  const idMap = { formatVersion: 1, maps: { [source]: {
    'http://a': { directus_policies: { public: 'a' }, directus_permissions: { 1: '2' } },
    'http://b': { directus_policies: { public: 'b' }, directus_permissions: { 1: '3' } },
  } } }
  const compare = (remote: typeof dev) => compareSnapshot({
    remote, manifest, source: { snapshot: dev, idMap }, scope: { schema: false, resources: ['policies', 'permissions'] },
  })
  const a = await capture('http://a', 'a', 2)
  const b = await capture('http://b', 'b', 3)
  assert.equal(compare(a).blocked, false)
  assert.equal(compare(b).blocked, false)
  b.resources.permissions![0]!.fields = ['private_value']
  const changed = compare(b)
  assert.deepEqual(changed.issues[0]?.path, ['fields', 0])
  assert.equal(changed.issues[0]?.risk, 'high')
  assert.doesNotMatch(JSON.stringify(changed), /private_value/)
  assert.equal(compare(a).blocked, false)
  assert.equal(compare(await capture('http://a', 'a', 3)).summary.identityConflicts, 1)
  const partial = compare(await capture('http://b', 'b', 3, true))
  assert.equal(partial.complete, false)
  assert.equal(partial.summary.localOnly, 0)
  assert.equal(partial.summary.unknown, 1)
})

test('scope include / exclude 和 --no-schema 不采信前一轮保留的文件或 incomplete', async () => {
  const { data, read, write, pullReport } = fixture()
  write('data/metadata.json', { ...data, incomplete: ['directus_permissions'] })
  const report = {
    ...pullReport, fields: 1, systemFields: 0, files: 2,
    data: {
      ...pullReport.data, resources: ['roles'], collections: ['directus_roles'],
      recordCount: 1, collectionCount: 1, fileCount: 2, incomplete: ['directus_permissions'],
    },
  }
  for (const scope of [{ include: ['articles'] }, { exclude: ['directus_users'] }]) {
    const remote = await read({ ...report, scope })
    assert.equal(remote.diagnostics.some((item) => item.blocking), false)
    assert.deepEqual(remote.metadata.coverage, {
      ...(scope.include ? { schema: scope.include } : { schema: 'all', excludeCollections: scope.exclude }), resources: ['roles'],
    })
    assert.equal(remote.schema?.fields.length, 1)
    assert.equal(remote.resources.permissions, undefined)
  }
  const skipped = await read({
    ...report, schemaSkipped: true, dir: null, collections: null, fields: null, relations: null, systemFields: null, files: null, removed: null,
  })
  assert.equal(skipped.schema, undefined)
  assert.equal(skipped.metadata.directus, undefined)
  assert.deepEqual(skipped.metadata.coverage, { schema: false, resources: ['roles'] })
})

test('局部快照仅覆盖本轮集合，缺少依赖时保留可读内容并阻断 Schema', async () => {
  const { schema, articles, read, write, pullReport } = fixture()
  write('schema/metadata.json', { ...schema, files: [articlesFile], snapshot: { directus: '12.8.0', version: 2, vendor: 'sqlite' } })
  write('schema/' + articlesFile, {
    ...articles, relations: [{ collection: 'articles', field: 'id', related_collection: 'categories' }],
  })
  const remote = await read({ ...pullReport, files: 2, fields: 1, relations: 1, systemFields: 0, scope: { include: ['articles'] } })
  assert.deepEqual(remote.metadata.coverage.schema, ['articles'])
  assert.equal(remote.schema?.relations.length, 1)
  assert.ok(remote.diagnostics.some((item) => item.blocking && item.code === 'UNRESOLVED_REFERENCE' && item.resource === 'schema'))
  assert.ok(remote.diagnostics.some((item) => !item.blocking && item.code === 'UNLISTED_FILES'))
})

test('检查反向 alias 和 M2A 引用，系统集合自定义字段也需要对应的关系', async () => {
  const { articles, users, pullReport, read, write } = fixture()
  const relation = { collection: 'articles', field: 'id', related_collection: 'directus_users', meta: { one_field: 'member' } }
  write('schema/' + usersFile, { ...users, fields: [{ ...users.fields[0], meta: { special: ['o2m'] } }] })
  assert.ok((await read()).diagnostics.some((item) => item.code === 'UNRESOLVED_REFERENCE'))
  write('schema/' + articlesFile, { ...articles, relations: [relation] })
  const report = { ...pullReport, relations: 1 }
  assert.deepEqual((await read(report)).diagnostics, [])
  write('schema/' + usersFile, users)
  for (const change of [
    { meta: { one_field: 'missing' } },
    { related_collection: 'articles', meta: { one_field: 'id' } },
    { related_collection: null, meta: null },
    { related_collection: null, meta: { one_allowed_collections: ['articles'] } },
    { related_collection: null, meta: { one_collection_field: 'id', one_allowed_collections: ['articles', 'missing'] } },
  ]) {
    write('schema/' + articlesFile, { ...articles, relations: [{ ...relation, ...change }] })
    const remote = await read(report)
    assert.ok(remote.diagnostics.some((item) => item.code === 'UNRESOLVED_REFERENCE' && item.blocking))
    assert.equal(remote.metadata.directus, undefined)
  }
})

test('保留超过 100 条的 translations，范围外的 flows 仅计数，不携带原始内容', async () => {
  const { data, read, write, pullReport } = fixture()
  const translations = 'directus-translations_278a02bf12b242cf.json'
  const flows = 'directus-flows_3353475ea0a3148b.json'
  write('data/metadata.json', { ...data, files: [...data.files, translations, flows] })
  const records = Array.from({ length: 125 }, (_, id) => ({ id, key: 'k.' + id, language: 'en', value: 'V' }))
  write('data/' + translations, { collection: 'directus_translations', primaryKey: 'id', records })
  write('data/' + flows, { collection: 'directus_flows', primaryKey: 'id', records: [{ id: 'flow', name: 'private' }] })
  const remote = await read({ ...pullReport, data: {
    ...pullReport.data, resources: ['translations', 'flows'], collections: ['directus_translations', 'directus_flows'], recordCount: 126,
  } })
  assert.deepEqual(remote.diagnostics, [])
  assert.deepEqual(remote.metadata.coverage.resources, ['translations'])
  assert.deepEqual(remote.resources, { translations: records })
})

test('缺少 pull 报告仅供诊断；拒绝未知 CLI、未知快照格式和伪造全量范围', async () => {
  const { directory, write, read, schema, pullReport } = fixture()
  const filesOnly = await readD6sSnapshot({ directory })
  assert.equal(filesOnly.resources.roles?.length, 1)
  assert.deepEqual(filesOnly.metadata.coverage, { schema: false, resources: [] })
  assert.ok(filesOnly.diagnostics.some((item) => item.blocking))
  for (const remote of [
    await read(null), await read({ error: { code: 'STATE' } }), await read({ ...pullReport, scope: { include: [] } }),
    await readD6sSnapshot({ directory, pullReport, metadata: { cliVersion: '99.0.0' } }),
  ]) assert.ok(remote.diagnostics.some((item) => item.blocking))
  for (const version of [2, 99]) {
    write('schema/metadata.json', { ...schema, snapshot: { ...schema.snapshot, version } })
    const remote = await read()
    assert.ok(remote.diagnostics.some((item) => item.blocking && item.resource === 'schema'))
    assert.equal(remote.metadata.coverage.schema, false)
  }
})

test('不支持的 Directus 版本无法证明 Schema 或同批资源一致', async () => {
  const { write, schema, read } = fixture()
  for (const directus of ['12.7.0', '13.0.0']) {
    write('schema/metadata.json', { ...schema, snapshot: { ...schema.snapshot, directus } })
    const remote = await read()
    assert.ok(remote.diagnostics.some(item => item.blocking && item.code === 'UNSUPPORTED_FORMAT'))
    assert.equal(remote.metadata.coverage.schema, false)
    const report = compareSnapshot({ manifest: roleManifest, remote, scope: { schema: false, resources: ['roles'] } })
    assert.equal(report.complete, false)
    assert.equal(report.blocked, true)
  }
})

test('任一来源的 incomplete 均阻断 permissions，保留已返回的行和其它类型', async () => {
  for (const origin of ['report', 'metadata']) {
    const { data, pullReport, write, read } = fixture()
    if (origin === 'report') pullReport.data.incomplete.push('directus_permissions')
    else write('data/metadata.json', { ...data, incomplete: ['directus_permissions'] })
    const remote = await read()
    assert.equal(remote.resources.permissions?.length, 1)
    assert.deepEqual(remote.diagnostics.filter((item) => item.blocking).map((item) => item.resource), ['permissions'])
  }
})

test('逐项校验 pull 清单、来源、记录及文件计数，失败时不回显敏感值', async () => {
  const { pullReport, read, write, data } = fixture()
  for (const change of [
    { source: 'https://different.example' }, { source: 'https://user:private@example.com' },
    { source: source + '?token=private' }, { schemaSkipped: undefined }, { collections: 0 }, { fields: 0 },
    { systemFields: 0 }, { relations: 1 }, { files: 4 }, { scope: { include: ['articles', 'missing'] } },
    ...[{ collectionCount: 3 }, { recordCount: 3 }, { fileCount: 2 }, { incomplete: undefined }, { incomplete: ['unknown'] }, { skipped: 1 },
      { resources: ['roles', 'roles'] }, { collections: ['directus_roles', 'directus_folders'] },
    ].map((change) => ({ data: { ...pullReport.data, ...change } })),
  ]) {
    const remote = await read({ ...pullReport, ...change })
    assert.ok(remote.diagnostics.some((item) => item.blocking), JSON.stringify(change))
    assert.doesNotMatch(JSON.stringify(remote), /private/)
  }
  write('data/metadata.json', { ...data, incomplete: undefined })
  const remote = await read()
  assert.deepEqual(remote.diagnostics.filter((item) => item.blocking).map((item) => item.resource), ['data'])
  assert.equal(remote.metadata.coverage.schema, 'all')
})

test('损坏的字段、关系、主键和记录不能伪装成空列表或成功的局部读取', async () => {
  const { roles, users, read, write, data } = fixture()
  for (const row of [null, [], {}, { id: 'x' }, { id: 'role', name: 'Duplicate' }]) {
    write('data/' + rolesFile, { ...roles, records: [...roles.records, row] })
    const remote = await read()
    assert.ok(remote.diagnostics.some((item) => item.blocking && item.resource === 'roles'))
    assert.equal(remote.resources.roles, undefined)
  }
  for (const change of [{ primaryKey: 'other' }, { collection: 'directus_presets' }, { records: null }]) {
    write('data/' + rolesFile, { ...roles, ...change })
    assert.ok((await read()).diagnostics.some((item) => item.blocking && item.resource === 'roles'))
  }
  write('data/' + rolesFile, roles)
  for (const change of [
    { fields: [null] }, { fields: [...users.fields, ...users.fields] }, { fields: [{ collection: 'other', field: 'id', type: 'uuid' }] },
    { systemFields: [{ collection: 'directus_users', field: 'id' }] }, { systemFields: undefined },
    { relations: [{ collection: 'directus_users', field: 'missing', related_collection: 'articles' }] },
  ]) {
    write('schema/' + usersFile, { ...users, ...change })
    assert.ok((await read()).diagnostics.some((item) => item.blocking && item.resource === 'schema'))
  }
  write('schema/' + usersFile, users)
  for (const files of [[rolesFile], [...data.files, rolesFile], [...data.files, '../private.json']]) {
    write('data/metadata.json', { ...data, files })
    const remote = await read()
    assert.ok(remote.diagnostics.some((item) => item.blocking))
    assert.doesNotMatch(JSON.stringify(remote), /private/)
  }
})

test('根目录不可读抛 DskError，清单或文件缺失、非法 JSON、符号链接在对应范围阻断', async () => {
  const { directory, read } = fixture()
  await assert.rejects(readD6sSnapshot({ directory: path.join(root, 'private') }), DskError)
  const roles = path.join(directory, 'data', rolesFile)
  rmSync(roles)
  assert.ok((await read()).diagnostics.some((item) => item.blocking && item.resource === 'roles'))
  writeFileSync(roles, 'private')
  const malformed = await read()
  assert.doesNotMatch(JSON.stringify(malformed), /private/)
  assert.ok(malformed.diagnostics.some((item) => item.blocking && item.resource === 'roles'))
  rmSync(roles)
  const other = fixture()
  symlinkSync(path.join(other.directory, 'data', rolesFile), roles)
  rmSync(path.join(directory, 'schema'), { recursive: true })
  symlinkSync(path.join(other.directory, 'schema'), path.join(directory, 'schema'))
  const linked = await read()
  assert.ok(linked.diagnostics.some((item) => item.blocking && item.resource === 'roles'))
  assert.ok(linked.diagnostics.some((item) => item.blocking && item.resource === 'schema'))
  rmSync(path.join(directory, 'data', 'metadata.json'))
  assert.ok((await read()).diagnostics.some((item) => item.blocking))
})
