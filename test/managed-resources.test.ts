import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { resource, ref, systemRef } from '../src/index.js'
import { ManagedResources } from '../src/managed-resources.js'
import { runResourceSync } from '../src/resources.js'
import type { ResourceDefinition, ResourceDefinitions, ResourceType } from '../src/types.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'dsk-managed-'))
after(() => rmSync(root, { recursive: true, force: true }))

const editor = resource('roles', { key: 'editor', data: { name: 'Editor' } })
const role = { id: 'one', name: 'Editor', parent: null }
const translation = resource('translations', { key: 'hello', data: { key: 'hello', language: 'en', value: 'Hello' } })

function workspace() {
  const directory = mkdtempSync(path.join(root, 'workspace-'))
  const file = path.join(directory, '.managed-state.json')
  const rows: Partial<Record<ResourceType | 'users' | 'shares', Record<string, unknown>[]>> = {}
  const writes: string[] = []
  const writer = {
    async createSystemResource(type: string, data: Record<string, unknown>) {
      writes.push('create ' + type)
      const saved = { id: type + '-id', ...data }
      rows[type as ResourceType] = [saved]
      return saved
    },
    async updateSystemResource(type: string) { writes.push('update ' + type); return {} },
    async deleteSystemResource(type: string) { writes.push('delete ' + type) },
  }
  const run = async (items: ResourceDefinition[], dryRun = false, confirmDestructive = false, confirm = false) => {
    const definitions: ResourceDefinitions = { roles: [], policies: [], permissions: [], access: [], folders: [], presets: [], settings: [], translations: [] }
    for (const item of items) definitions[item.type]!.push(item)
    const managed = new ManagedResources(directory, 'dev', confirm)
    const result = await runResourceSync({
      definitions, writer, dryRun: dryRun || confirm, confirmDestructive, environment: { TITLE: 'private-title' },
      reader: {
        listSystemResource: async (type) => rows[type as ResourceType] ?? [],
        hasReference: async (type, field, id) => (rows[type as keyof typeof rows] ?? []).some(row => row[field] === id),
      },
    }, managed)
    if (confirm && !dryRun && !result.operations.some(op => op.action === 'conflict')) managed.save()
    return { ...result, resources: managed.resources }
  }
  const adopt = (items: ResourceDefinition[], preview = false) => run(items, preview, false, true)
  return { run, adopt, rows, writes, writer, directory, file, state: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test('唯一匹配仅在真实 apply 自动认领，改名、删除、同名重建均不创建副本', async () => {
  const { rows, run, file, writes, state } = workspace()
  rows.roles = [role]
  assert.equal((await run([editor], true)).resources[0]?.status, 'auto-adoptable')
  assert.equal(existsSync(file), false)
  assert.equal((await run([editor])).operations[0]?.adopt, true)
  assert.equal(state().resources.roles.editor.id, 'one')
  assert.equal((await run([editor])).resources[0]?.status, 'managed')
  for (const [current, status] of [
    [[{ ...role, name: 'Author' }], 'drift'], [[], 'missing-managed'],
    [[{ ...role, id: 'two' }], 'replaced'], [[role, { ...role, id: 'two' }], 'ambiguous'],
  ] as const) {
    rows.roles = [...current]
    const result = await run([editor, translation])
    assert.equal(result.status, 'blocked')
    assert.equal(result.resources[0]?.status, status)
    assert.equal(state().resources.roles.editor.id, 'one')
    assert.deepEqual(writes, [])
  }
})

test('不同属性、父级或未声明的管理员能力需要确认，冲突不落盘', async () => {
  const { rows, run, file, writes } = workspace()
  rows.roles = [role]
  rows.policies = [{ id: 'policy', name: 'Reader', admin_access: true, app_access: false }]
  const policy = resource('policies', { key: 'reader', data: { name: 'Reader' } })
  assert.equal((await run([editor, policy])).status, 'blocked')
  rows.roles = [{ ...role, parent: 'other' }]
  assert.equal((await run([editor])).status, 'blocked')
  rows.translations = [{ id: 1, ...translation.data, value: 'Different' }]
  assert.equal((await run([translation])).status, 'blocked')
  assert.equal(existsSync(file), false)
  assert.deepEqual(writes, [])
})

test('个人资源不认领，省略的 Preset 和 Access 身份维度不是通配符', async () => {
  const { rows, run } = workspace()
  const preset = resource('presets', { key: 'articles', data: { collection: 'articles' } })
  const access = resource('access', { key: 'editor', data: { policy: 'read' } })
  rows.presets = [
    { id: 1, collection: 'articles', role: null, user: 'private', bookmark: null },
    { id: 2, collection: null, role: null, user: 'private', bookmark: null },
  ]
  rows.access = [{ id: 2, role: null, user: 'private', policy: 'read' }]
  rows.policies = [{ ...readPolicy, id: 'read' }]
  const preview = await run([preset, access], true)
  assert.deepEqual(preview.operations.map((op) => op.action), ['create', 'create'])
  assert.doesNotMatch(JSON.stringify(preview), /private/)
  rows.presets = [{ id: 3, collection: 'articles', role: null, bookmark: null }]
  assert.equal((await run([preset])).status, 'blocked')
})

test('嵌套对象键序不影响认领，数组顺序保留；删除需已确认身份', async () => {
  const { rows, run, writes, state } = workspace()
  const data = { collection: 'articles', layout_options: { widths: { title: 80, status: 40 }, fields: ['title', 'status'] } }
  const preset = resource('presets', { key: 'articles', data })
  rows.presets = [{ id: 1, collection: 'articles', role: null, user: null, bookmark: null,
    layout_options: { fields: ['title', 'status'], widths: { status: 40, title: 80 } } }]
  assert.equal((await run([{ ...preset, delete: true }], false, true)).status, 'blocked')
  assert.equal((await run([preset])).operations[0]?.adopt, true)
  assert.deepEqual(writes, [])
  data.layout_options.fields.reverse()
  assert.equal((await run([preset], true)).operations[0]?.action, 'update')
  assert.equal((await run([{ ...preset, delete: true }])).status, 'blocked')
  assert.equal((await run([{ ...preset, delete: true }], false, true)).status, 'success')
  assert.equal(state().resources.presets?.articles, undefined)
})

test('按引用顺序登记真实 ID，失败后仅保留成功项；移除声明不释放或复用 ID', async () => {
  const { writer, state, run, writes } = workspace()
  const child = resource('folders', { key: 'child', data: { name: 'Child', parent: ref('folders.parent') } })
  const parent = resource('folders', { key: 'parent', data: { name: 'Parent', parent: null } })
  const save = writer.createSystemResource
  writer.createSystemResource = async (type, data) => {
    if (data.name === 'Child') {
      assert.equal(data.parent, 'folders-id')
      throw new Error('故障')
    }
    return save(type, data)
  }
  assert.equal((await run([child, parent])).status, 'failed')
  assert.equal(state().resources.folders.parent.id, 'folders-id')
  assert.equal(state().resources.folders.child, undefined)
  assert.equal((await run([])).resources[0]?.status, 'orphaned')
  assert.equal((await run([{ ...parent, key: 'another' }])).status, 'blocked')
  assert.deepEqual(writes, ['create folders'])
})

test('实例变化与损坏的登记文件不会被自动覆盖', async () => {
  const { file, run, rows, writes } = workspace()
  rows.roles = [role]
  for (const text of ['{', '{"version":2}', '{"version":1,"projectId":"dev","resources":{"roles":{"editor":{}}}}']) {
    writeFileSync(file, text)
    await assert.rejects(run([editor]), /登记/)
    assert.equal(readFileSync(file, 'utf8'), text)
  }
  writeFileSync(file, JSON.stringify({ version: 1, projectId: 'other', resources: {} }))
  assert.equal((await run([editor])).status, 'blocked')
  assert.deepEqual(writes, [])
})

test('同批两个声明指向相同 Folder 时在创建前阻断', async () => {
  const { run, writes, file } = workspace()
  const folder = resource('folders', { key: 'a', data: { name: 'Shared', parent: null } })
  const second = resource('folders', { key: 'b', data: { name: 'Shared', parent: null, type: 'files' } })
  assert.equal((await run([folder, second])).status, 'blocked')
  assert.equal(existsSync(file), false)
  assert.deepEqual(writes, [])
})

test('已登记的 Policy 被意外开启管理员权限后，新增授权也会阻断', async () => {
  const { run, rows, writes } = workspace()
  const policy = resource('policies', { key: 'read', data: { name: 'Read' } })
  rows.policies = [{ id: 'p', name: 'Read', admin_access: false, app_access: false, ip_access: null, enforce_tfa: false }]
  assert.equal((await run([policy])).status, 'success')
  rows.policies[0]!.admin_access = true
  const access = resource('access', { key: 'member', data: { policy: ref('policies.read'), user: null, role: 'member' } })
  assert.equal((await run([policy, access])).status, 'blocked')
  assert.deepEqual(writes, [])
})

test('只排除管理员和 Public 默认绑定，其他角色的额外管理员授权必须可见', async () => {
  const { run, rows } = workspace()
  rows.policies = [{ id: 'admin', name: 'Administrator', admin_access: true }]
  rows.roles = [{ id: 'a', name: 'Administrator' }, role]
  rows.access = [
    { id: 1, policy: 'admin', role: 'a', user: null },
    { id: 2, policy: 'admin', role: 'one', user: null },
  ]
  const report = await run([editor], true)
  assert.equal(report.status, 'blocked')
  assert.equal(report.resources.filter((item) => item.type === 'access' && item.status === 'unmanaged').length, 1)
})

test('登记缺失时不把疑似改名认作新增，登记建立后未受管项不影响日常新增', async () => {
  const { rows, run, writes, file } = workspace()
  rows.roles = [{ id: 'other', name: 'Another', parent: null }]
  assert.equal((await run([editor])).status, 'blocked')
  assert.equal(existsSync(file), false)
  assert.equal((await run([])).resources[0]?.status, 'unmanaged')
  assert.equal((await run([editor])).status, 'success')
  assert.deepEqual(writes, ['create roles'])
})

test('settings 的环境变量只用于写入，不出现在差异和登记中', async () => {
  const { rows, run, state, writer } = workspace()
  rows.settings = [{ id: 1, project_name: 'private-original' }]
  const setting = resource('settings', { key: 'settings', data: { project_name: { $env: 'TITLE' } } })
  let written: unknown
  writer.updateSystemResource = async (...args: unknown[]) => { written = args[2]; return {} }
  const result = await run([setting])
  assert.equal(result.status, 'success')
  assert.deepEqual(written, { project_name: 'private-title' })
  assert.doesNotMatch(JSON.stringify([result, state()]), /private-/)
})

test('显式声明并由 DSK 创建的管理员策略和授权重复执行可收敛', async () => {
  const { rows, run } = workspace()
  const policy = resource('policies', { key: 'owner', data: { name: 'Owner', admin_access: true, app_access: true } })
  const grant = resource('access', { key: 'grant', data: { role: ref('roles.editor'), policy: ref('policies.owner'), user: null } })
  const items = [editor, policy, grant]
  assert.equal((await run(items)).status, 'success')
  rows.roles![0]!.parent = null
  Object.assign(rows.policies![0]!, { enforce_tfa: false, ip_access: null })
  const repeat = await run(items)
  assert.equal(repeat.status, 'success')
  assert.ok(repeat.operations.every((op) => op.action === 'unchanged'))
})


const policy = resource('policies', { key: 'read', data: { name: 'Read' } })
const readPolicy = { id: 'p', name: 'Read', admin_access: false, app_access: false, enforce_tfa: false, ip_access: null }
const grant = resource('access', { key: 'grant', data: { role: ref('roles.editor'), user: null, policy: ref('policies.read') } })

test('复核摘要消失仍需确认，确认预览保留原因和字段，不保存原值', async () => {
  const { run, adopt, rows, writes, state, file } = workspace()
  rows.policies = [{ ...readPolicy, enforce_tfa: true, ip_access: ['private-ip'] }]
  const ordinary = await run([policy], true)
  const preview = await adopt([policy], true)
  assert.deepEqual(preview.resources[0]?.fields, ['enforce_tfa', 'ip_access'])
  assert.match(preview.resources[0]?.reason ?? '', /授权/)
  assert.equal(preview.resources[0]?.reason, ordinary.resources[0]?.reason)
  assert.equal(existsSync(file), false)
  assert.equal((await adopt([policy])).status, 'success')
  assert.equal((await run([policy])).status, 'success')
  const before = state()
  assert.doesNotMatch(JSON.stringify(before), /private-ip/)
  rows.policies = [readPolicy]
  const blocked = await run([policy, editor, grant])
  assert.equal(blocked.status, 'blocked')
  assert.deepEqual(blocked.resources.find(x => x.type === 'policies')?.fields, ['enforce_tfa', 'ip_access'])
  assert.deepEqual(writes, [])
  assert.deepEqual(state(), before)
  assert.equal((await adopt([policy])).status, 'success')
  assert.equal((await run([policy])).status, 'success')
})

test('已确认的 Permission 过滤条件清空时不能静默通过', async () => {
  const { run, adopt, rows } = workspace()
  rows.policies = [readPolicy]
  const permission = resource('permissions', { key: 'articles', data: { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] } })
  rows.permissions = [{ ...permission.data, id: 1, permissions: { author: { _eq: '$CURRENT_USER' } }, validation: null, presets: null }]
  assert.equal((await adopt([permission])).status, 'success')
  rows.permissions[0]!.permissions = {}
  const report = await run([permission])
  assert.equal(report.status, 'blocked')
  assert.deepEqual(report.resources[0]?.fields, ['permissions'])
})

test('历史 Access 和 Policy 不能掩盖仍受管角色的管理员授权', async () => {
  const { run, rows, writes } = workspace()
  rows.roles = [role]
  rows.policies = [readPolicy]
  rows.access = [{ id: 'g', role: 'one', policy: 'p', user: null }]
  assert.equal((await run([editor, policy, grant])).status, 'success')
  rows.policies = [{ ...readPolicy, admin_access: true }]
  const result = await run([editor, translation])
  assert.equal(result.status, 'blocked')
  assert.deepEqual(result.resources[0]?.fields, ['adminPolicies'])
  assert.equal(result.resources.filter(x => x.status === 'orphaned').length, 2)
  assert.deepEqual(writes, [])
})

test('授权关键字段不可读时即使显式确认也不能登记', async () => {
  const { adopt, rows, file } = workspace()
  rows.policies = [{ id: 'p', name: 'Read', app_access: false, admin_access: false }]
  rows.roles = [{ id: 'one', name: 'Editor' }]
  const result = await adopt([policy, editor])
  assert.equal(result.status, 'blocked')
  assert.deepEqual(result.resources.map(x => x.status), ['unknown', 'unknown'])
  rows.policies = [{ ...readPolicy, admin_access: null }]
  assert.equal((await adopt([policy])).resources[0]?.status, 'unknown')
  assert.equal(existsSync(file), false)
})

test('Access 维度读取不完整时无法排除匿名授权，阻止新增 Permission 和认领', async () => {
  const { rows, run, adopt, writes, file } = workspace()
  const read = resource('permissions', { key: 'read', data: { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] } })
  rows.policies = [readPolicy]
  for (const partial of [{ role: null, policy: 'p' }, { user: null, policy: 'p' }, { role: null, user: null }]) {
    rows.access = [{ id: 'g', ...partial }]
    for (const result of [await run([read]), await adopt([read])]) {
      assert.equal(result.status, 'blocked')
      assert.equal(result.resources[0]?.status, 'unknown')
    }
  }
  assert.equal(existsSync(file), false)
  assert.deepEqual(writes, [])
})

test('直接引用未声明的管理员 Policy 的现存 Access 不得自动认领', async () => {
  const { run, adopt, rows } = workspace()
  rows.roles = [role]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  rows.access = [{ id: 'g', role: 'one', policy: 'p', user: null }]
  const access = resource('access', { key: 'direct', data: { role: 'one', policy: 'p', user: null } })
  assert.equal((await run([access])).status, 'blocked')
  assert.equal((await adopt([access])).status, 'success')
  assert.equal((await run([access])).status, 'success')
})

test('新增 Access 不能直接授予未核对的管理员策略', async () => {
  const { run, rows, writes } = workspace()
  rows.roles = [role]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  const access = resource('access', { key: 'direct', data: { role: 'one', policy: 'p', user: null } })
  assert.equal((await run([access])).status, 'blocked')
  assert.deepEqual(writes, [])
})

test('新增 Access 的实际 Policy ID 必须已存在，同批待建的 Policy 引用允许解析后写入', async () => {
  const { run, adopt, writes, file, rows } = workspace()
  rows.roles = [role]
  for (const id of ['missing', '__dsk_unresolved__:policies.read']) {
    const access = resource('access', { key: 'direct', data: { policy: id, role: 'one', user: null } })
    assert.equal((await run([policy, access])).resources[1]?.status, 'unknown')
    assert.equal((await adopt([policy, access])).status, 'blocked')
    assert.deepEqual(writes, [])
    assert.equal(existsSync(file), false)
  }
  rows.policies = [readPolicy, { ...readPolicy, name: 'Owner', admin_access: true }]
  const direct = resource('access', { key: 'direct', data: { policy: 'p', role: 'one', user: null } })
  assert.equal((await run([direct])).resources[0]?.status, 'ambiguous')
  assert.deepEqual(writes, [])
  rows.policies = []
  rows.roles = []
  assert.equal((await run([editor, policy, grant])).status, 'success')
  assert.deepEqual(writes, ['create roles', 'create policies', 'create access'])
})

test('已登记资源的实际 ID 被引用时不能同批删除', async () => {
  const { rows, run, writes } = workspace()
  rows.roles = [role]
  rows.policies = [readPolicy]
  rows.access = [{ id: 'g', role: 'one', policy: 'p', user: null }]
  const direct = resource('access', { key: 'direct', data: { role: 'one', policy: 'p', user: null } })
  assert.equal((await run([editor, policy, direct])).status, 'success')
  for (const remove of [editor, policy]) {
    const result = await run([{ ...remove, delete: true }, direct], false, true)
    assert.equal(result.status, 'blocked')
    assert.match(result.resources[1]?.reason ?? '', /删除/)
    assert.deepEqual(writes, [])
  }
})

test('Public 之外未声明的匿名授权需要单独核对，个人绑定不参与', async () => {
  const { rows, run, adopt, writes } = workspace()
  rows.policies = [readPolicy, { ...readPolicy, name: '$t:public_label', id: 'pub' }]
  rows.access = [{ id: 'default', role: null, user: null, policy: 'pub' }, { id: 'u', role: null, user: 'private', policy: 'p' }]
  const permission = resource('permissions', { key: 'public', data: {
    policy: systemRef('policies.public'), collection: 'articles', action: 'read', fields: ['*'],
  } })
  assert.equal((await run([permission], true)).status, 'success')
  rows.access.push({ id: 'extra', role: null, user: null, policy: 'p' })
  for (const result of [await run([permission]), await adopt([permission]), await run([policy])]) {
    assert.equal(result.status, 'blocked')
    assert.match(result.resources[0]!.reason!, /匿名/)
  }
  const extra = resource('access', { key: 'extra', data: { policy: ref('policies.read'), role: null, user: null } })
  assert.equal((await run([policy, extra, permission], true)).status, 'success')
  assert.deepEqual(writes, [])
})

test('Public 权限要求默认策略和唯一匿名绑定，首次、已登记和显式认领均不能绕过', async () => {
  const permission = resource('permissions', { key: 'public', data: {
    policy: systemRef('policies.public'), collection: 'articles', action: 'read', fields: ['*'],
  } })
  const policy = { ...readPolicy, name: '$t:public_label' }
  const anonymous = { id: 'g', role: null, user: null, policy: policy.id }
  const { rows, run, adopt, writes, file, state, directory } = workspace()
  const managed = new ManagedResources(directory, 'dev')
  managed.unavailable.add('access')
  assert.equal(managed.cannotInspect(permission), true)
  assert.equal(managed.cannotInspect(translation), false)
  rows.policies = [policy]
  rows.access = [anonymous]
  rows.permissions = [{ ...permission.data, policy: policy.id, id: 1, validation: null, permissions: null, presets: null }]
  for (const registered of [false, true]) {
    const before = registered && state()
    for (const change of [{ admin_access: true }, { app_access: true }, { ip_access: ['private-ip'] }, { enforce_tfa: true }, { ip_access: undefined }]) {
      rows.policies = [{ ...policy, ...change }]
      for (const result of [await run([permission, translation]), await adopt([permission])]) {
        assert.equal(result.status, 'blocked')
        assert.deepEqual(result.resources[0]?.fields, Object.keys(change))
        assert.doesNotMatch(JSON.stringify(result), /private-ip/)
      }
    }
    rows.policies = [policy]
    for (const grants of [
      [], [{ ...anonymous, user: 'private' }], [anonymous, { ...anonymous, id: 'other' }],
      [anonymous, { ...anonymous, role: 'one' }], [{ ...anonymous, id: null }],
    ]) {
      rows.access = grants
      assert.equal((await run([permission, translation])).status, 'blocked')
      assert.equal((await adopt([permission])).status, 'blocked')
    }
    assert.deepEqual(writes, [])
    assert.equal(existsSync(file), registered)
    if (registered) assert.deepEqual(state(), before)
    rows.access = [anonymous]
    assert.equal((await run([permission])).status, 'success')
  }
})

test('策略提升为管理员前必须覆盖已有授权，认领、历史登记和同批删除都不能绕过', async () => {
  const { rows, run, adopt, writes, state } = workspace()
  rows.roles = [role]
  rows.policies = [readPolicy]
  rows.access = [{ id: 'g', role: role.id, policy: readPolicy.id, user: null }]
  const promote = resource('policies', { key: 'read', data: { name: 'Read', admin_access: true } })
  assert.equal((await run([editor, policy])).status, 'success')
  const before = state()
  for (const result of [await run([editor, promote], true), await run([promote, translation]), await adopt([editor, promote])]) {
    assert.equal(result.status, 'blocked')
    assert.match(result.resources.find(item => item.type === 'policies')?.reason ?? '', /Access/)
  }
  assert.deepEqual(state(), before)
  assert.equal((await run([editor, policy, grant])).status, 'success')
  assert.equal((await run([editor, promote])).status, 'blocked')
  assert.equal((await run([editor, promote, { ...grant, delete: true }], false, true)).status, 'blocked')
  rows.access.push({ id: 'u', role: null, policy: readPolicy.id, user: 'private-user' })
  const personal = await run([editor, promote, grant])
  assert.equal(personal.status, 'blocked')
  assert.doesNotMatch(JSON.stringify(personal), /private-user/)
  rows.access.pop()
  assert.deepEqual(writes, [])
  assert.equal((await run([editor, promote, grant])).status, 'success')
  assert.deepEqual(writes, ['update policies'])
})

test('受管预检核对每个实际关联 ID，缺失、占位字符串和重复 ID 均不能写入或确认', async () => {
  const { rows, run, adopt, file, writes } = workspace()
  rows.policies = [readPolicy]
  for (const id of ['missing', '__dsk_unresolved__:roles.editor']) {
    const items = [
      resource('roles', { key: 'sub', data: { name: 'Sub', parent: id } }),
      resource('folders', { key: 'sub', data: { name: 'Sub', parent: id } }),
      resource('presets', { key: 'view', data: { collection: 'articles', role: id } }),
      resource('access', { key: 'access', data: { policy: 'p', role: id } }),
      resource('permissions', { key: 'read', data: { policy: id, collection: 'articles', action: 'read', fields: ['*'] } }),
    ]
    const result = await run([editor, ...items])
    assert.equal(result.status, 'blocked')
    assert.equal(result.resources.filter(x => x.status === 'unknown').length, items.length)
    assert.equal((await adopt(items)).status, 'blocked')
  }
  rows.roles = [role, { ...role, name: 'Other' }]
  const preset = resource('presets', { key: 'view', data: { collection: 'articles', role: role.id } })
  assert.equal((await adopt([preset])).resources[0]?.status, 'ambiguous')
  assert.deepEqual(writes, [])
  assert.equal(existsSync(file), false)
})

test('直接 ID 指向 Public 时同样核对策略和匿名 Access，未受管名称与 ID 脱敏', async () => {
  const { rows, run, adopt, writes } = workspace()
  const permission = resource('permissions', { key: 'public', data: { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] } })
  rows.permissions = [{ ...permission.data, id: 1, validation: null, permissions: null, presets: null }]
  rows.policies = [{ ...readPolicy, name: '$t:public_label' }]
  rows.roles = [{ id: '01234567-89ab-4321-8123-abcd12345678', name: 'user@example.org' }]
  const missing = await run([permission])
  assert.equal(missing.status, 'blocked')
  assert.doesNotMatch(JSON.stringify(missing), /user@example|01234567/)
  assert.equal(missing.resources.find(r => r.type === 'roles')?.key, '[redacted]')
  rows.policies = [{ id: 'p' }]
  assert.equal((await adopt([permission])).resources[0]?.status, 'unknown')
  rows.policies = [{ ...readPolicy, name: '$t:public_label' }]
  rows.access = [{ id: 'g', role: null, user: null, policy: 'p' }]
  rows.policies[0]!.app_access = true
  assert.equal((await adopt([permission])).status, 'blocked')
  rows.policies[0]!.app_access = false
  assert.equal((await run([permission])).resources[0]?.status, 'auto-adoptable')
  assert.deepEqual(writes, [])
})

test('旧版 ip_access 在写入和再次匹配时统一为数组，声明保持原样', async () => {
  const { rows, run } = workspace()
  const owner = resource('policies', { key: 'owner', data: { name: 'Owner', ip_access: '127.0.0.1, ::1' } })
  assert.equal((await run([owner])).status, 'success')
  const saved = rows.policies![0]!
  assert.deepEqual(saved.ip_access, ['127.0.0.1', '::1'])
  Object.assign(saved, { admin_access: false, app_access: false, enforce_tfa: false })
  assert.equal((await run([owner])).operations[0]?.action, 'unchanged')
  assert.equal(owner.data.ip_access, '127.0.0.1, ::1')
})

test('受管删除阻断未声明、已移出声明及个人资源的实际反向引用', async () => {
  const { rows, run, adopt, writes, state } = workspace()
  rows.roles = [role]
  rows.policies = [readPolicy]
  const folder = resource('folders', { key: 'media', data: { name: 'Media', parent: null } })
  rows.folders = [{ id: 'media', ...folder.data, type: 'files' }]
  assert.equal((await run([editor, policy, folder])).status, 'success')
  const before = state()
  for (const [target, type, row] of [
    [policy, 'access', { id: 1, role: null, policy: 'p', user: 'private-user' }],
    [policy, 'access', { id: 2, role: 'one', policy: 'p', user: null }],
    [policy, 'permissions', { id: 3, collection: 'articles', action: 'read', policy: 'p' }],
    [editor, 'access', { id: 4, role: 'one', policy: 'p', user: null }],
    [editor, 'presets', { id: 5, role: 'one', collection: 'articles', bookmark: null, user: null }],
    [editor, 'users', { id: 'private-user', role: 'one' }],
    [editor, 'shares', { id: 'private-share', role: 'one' }],
    [editor, 'settings', { id: 1, public_registration_role: 'one' }],
    [folder, 'folders', { id: 'child', name: 'Child', parent: 'media', type: 'files' }],
    [folder, 'settings', { id: 1, storage_default_folder: 'media', default_exports_folder: null }],
    [folder, 'settings', { id: 1, storage_default_folder: null, default_exports_folder: 'media' }],
  ] as const) {
    const previous = rows[type] ?? []
    rows[type] = [...previous, row]
    const remove = [{ ...target, delete: true }, translation]
    for (const report of [await run(remove, false, true), await adopt(remove, true)]) {
      assert.equal(report.status, 'blocked', type)
      assert.match(report.resources[0]?.reason ?? '', /引用/, type)
      assert.doesNotMatch(JSON.stringify(report), /private-user|private-share/)
    }
    rows[type] = previous
  }
  assert.deepEqual(state(), before)
  assert.deepEqual(writes, [])
  rows.access = [{ id: 'g', role: 'one', policy: 'p', user: null }]
  assert.equal((await run([editor, policy, grant])).status, 'success')
  assert.equal((await run([{ ...policy, delete: true }], false, true)).status, 'blocked')
  assert.deepEqual(writes, [])
})

test('受管删除按实际父子关系排序，允许先显式解除继承或删除全部关联', async () => {
  const { rows, run, writes, writer } = workspace()
  const child = resource('roles', { key: 'writer', data: { name: 'Writer', parent: 'one' } })
  rows.roles = [role, { id: 'two', ...child.data }]
  rows.policies = [readPolicy]
  rows.access = [{ id: 'g', role: 'one', policy: 'p', user: null }]
  const items = [child, editor, policy, grant]
  assert.equal((await run(items)).status, 'success')
  assert.equal((await run([{ ...editor, delete: true }, { ...grant, delete: true }, policy], false, true)).status, 'blocked')
  const remove = items.map((item) => ({ ...item, delete: true }))
  const detached = { ...child, data: { name: 'Writer', parent: null } }
  const preview = await run([detached, ...remove.slice(1)], true, true)
  assert.equal(preview.status, 'success')
  assert.equal(preview.operations[0]?.action, 'update')
  writer.deleteSystemResource = async (type: string, id?: string | number) => { writes.push(type + '/' + id) }
  assert.equal((await run(remove, false, true)).status, 'success')
  assert.deepEqual(writes, ['access/g', 'policies/p', 'roles/two', 'roles/one'])
})

test('受管角色复核多级继承的管理员授权，缺失、重复和循环父级无法确认', async () => {
  const { rows, run, adopt, state, writes } = workspace()
  const base = { id: 'root', name: 'Base', parent: null }
  rows.roles = [{ ...role, parent: 'middle' }, { id: 'middle', name: 'Middle', parent: 'root' }, base]
  rows.policies = [readPolicy]
  rows.access = [{ id: 'g', role: 'root', policy: 'p', user: null }]
  assert.equal((await adopt([editor])).status, 'success')
  const before = state()
  rows.policies = [{ ...readPolicy, admin_access: true }]
  const report = await run([editor, translation])
  assert.equal(report.status, 'blocked')
  assert.ok(report.resources[0]?.fields?.includes('adminPolicies'))
  for (const replacement of [[], [base, base], [{ ...base, parent: 'one' }], [{ ...base, parent: undefined }]]) {
    rows.roles.splice(2, rows.roles.length, ...replacement)
    assert.equal((await adopt([editor])).status, 'blocked')
  }
  assert.deepEqual(writes, [])
  assert.deepEqual(state(), before)
})

test('新增或调整父级不能继承未核对的管理员授权，按计划核对多级继承和循环', async () => {
  const { rows, run, adopt, writes } = workspace()
  rows.roles = [role, { id: 'root', name: 'Administrator', parent: null }]
  rows.policies = [{ ...readPolicy, name: 'Administrator', admin_access: true }]
  rows.access = [{ id: 'g', role: 'root', policy: 'p', user: null }]
  assert.equal((await run([editor])).status, 'success')
  const child = resource('roles', { key: 'child', data: { name: 'Child', parent: 'one' } })
  const move = { ...editor, data: { name: 'Editor', parent: 'root' } }
  const create = { ...child, data: { name: 'Child', parent: 'root' } }
  for (const items of [[move], [create], [move, child], [{ ...editor, data: { name: 'Editor', parent: ref('roles.child') } }, child]]) {
    assert.equal((await run(items)).status, 'blocked')
    assert.equal((await adopt(items, true)).status, 'blocked')
  }
  assert.deepEqual(writes, [])
})

test('策略提权或新增管理员绑定须覆盖会继承权限的全部子角色，合法显式链可收敛', async () => {
  const { rows, run, adopt, writes } = workspace()
  const child = resource('roles', { key: 'child', data: { name: 'Child', parent: ref('roles.editor') } })
  const leaf = resource('roles', { key: 'leaf', data: { name: 'Leaf', parent: ref('roles.child') } })
  const promoted = { ...policy, data: { name: 'Read', admin_access: true } }
  rows.roles = [role, { id: 'two', name: 'Child', parent: 'one' }, { id: 'three', name: 'Leaf', parent: 'two' }]
  rows.policies = [readPolicy]
  assert.equal((await run([editor, policy, child, leaf])).status, 'success')
  for (const access of [[], [{ id: 'g', role: 'one', policy: 'p', user: null }]]) {
    rows.access = access
    const items = [editor, promoted, grant, child]
    assert.equal((await run(items)).status, 'blocked')
    assert.equal((await adopt(items, true)).status, 'blocked')
    assert.equal((await run([...items, leaf], true)).status, 'success')
    const detached = { ...child, data: { name: 'Child', parent: null } }
    assert.equal((await run([editor, promoted, grant, detached], true)).status, 'success')
  }
  assert.deepEqual(writes, [])
  assert.equal((await run([editor, promoted, grant, child, leaf])).status, 'success')
  rows.policies = [{ ...readPolicy, admin_access: true }]
  const repeat = await run([editor, promoted, grant, child, leaf])
  assert.ok(repeat.operations.every((op) => op.action === 'unchanged'))
})

const owner = { ...policy, data: { name: 'Read', admin_access: true } }
const adminGrant = { id: 'g', role: 'one', user: null, policy: 'p' }

test('其他角色的继承链不可读时不能排除下游提权', async () => {
  const { rows, run, adopt, writes } = workspace()
  rows.roles = [role, { id: 'other', name: 'Other', parent: null }]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  assert.equal((await adopt([editor, owner])).status, 'success')
  for (const parent of [undefined, 'missing', 'other']) {
    rows.roles[1]!.parent = parent
    for (const plan of [await run([editor, owner, grant]), await adopt([editor, owner, grant])]) {
      assert.equal(plan.status, 'blocked')
      assert.equal(plan.resources.find(item => item.key === 'grant')?.status, 'unknown')
    }
  }
  assert.deepEqual(writes, [])
  rows.roles[1]!.parent = null
  assert.equal((await run([editor, owner, grant], true)).status, 'success')
})

test('先撤销旧绑定或收紧 Permission，再通过父级继承同一策略', async () => {
  const { rows, run, adopt, writes, state } = workspace()
  const child = resource('roles', { key: 'child', data: { name: 'Child', parent: null } })
  const attach = { ...child, data: { ...child.data, parent: ref('roles.editor') } }
  const read = resource('permissions', { key: 'read', data: { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] } })
  const limited = { ...read, data: { ...read.data, fields: ['title'] } }
  rows.roles = [role, { id: 'child', ...child.data }]
  rows.policies = [readPolicy]
  rows.access = [adminGrant]
  rows.permissions = [{ id: 1, ...read.data, permissions: {}, validation: null, presets: null }]
  assert.equal((await run([editor, child, policy, grant, read])).status, 'success')
  const before = state()
  for (const change of [limited, { ...read, delete: true }, { ...grant, delete: true }]) {
    const items = [editor, attach, policy, change]
    for (const result of [await run(items, false, true), await adopt(items)]) {
      assert.equal(result.status, 'blocked')
      assert.equal(result.resources.find(row => row.key === 'child')?.status, 'review')
    }
  }
  assert.deepEqual(writes, [])
  assert.deepEqual(state(), before)
  rows.permissions[0]!.fields = ['title']
  assert.equal((await run([editor, attach, limited], true)).status, 'success')
})

test('撤销角色 Access 时不提前扩展原策略的权限，整条授权链删除仍可执行', async () => {
  const { rows, run, adopt, writes } = workspace()
  const read = resource('permissions', { key: 'read', data: { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] } })
  rows.roles = [role]
  rows.policies = [readPolicy]
  rows.access = [adminGrant]
  const revoke = { ...grant, delete: true }
  assert.equal((await run([editor, policy, grant])).status, 'success')
  const studio = { ...policy, data: { name: 'Read', app_access: true } }
  for (const items of [[editor, policy, revoke, read], [editor, studio, revoke]]) {
    assert.equal((await run(items, false, true)).status, 'blocked')
    assert.equal((await adopt(items)).status, 'blocked')
  }
  rows.permissions = [{ id: 1, ...read.data, permissions: {}, validation: null, presets: null }]
  assert.equal((await run([editor, policy, grant, read])).status, 'success')
  const all = [editor, policy, grant, read].map(item => ({ ...item, delete: true }))
  assert.equal((await run(all, true, true)).status, 'success')
  assert.deepEqual(writes, [])
})

test('已核对的管理员授权不能覆盖未声明的中间继承，手动复核后再次检查应收敛', async () => {
  const { rows, run, adopt, writes } = workspace()
  const child = resource('roles', { key: 'child', data: { name: 'Child', parent: 'middle' } })
  const middle = { id: 'middle', name: 'Middle', parent: null as string | null }
  rows.roles = [role, middle, { id: 'child', ...child.data }]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  rows.access = [adminGrant]
  const items = [child, editor, owner, grant]
  assert.equal((await adopt(items)).status, 'success')
  middle.parent = role.id
  const drift = await run([...items, translation])
  assert.equal(drift.status, 'blocked')
  assert.deepEqual(drift.resources.find(item => item.key === 'child')?.fields, ['adminPolicies'])
  assert.deepEqual(writes, [])
  assert.equal((await adopt(items)).status, 'success')
  assert.equal((await run(items)).status, 'success')
})

test('先挂接管理员再断开子角色会短暂提权，写入前阻断，先断开时中断也不提权', async () => {
  const { rows, run, adopt, writer, writes } = workspace()
  const a = resource('roles', { key: 'a', data: { name: 'A', parent: null } })
  const b = resource('roles', { key: 'b', data: { name: 'B', parent: 'a' } })
  const base = [editor, owner, grant]
  rows.roles = [role, { id: 'a', ...a.data }, { id: 'b', ...b.data }, { id: 'guest', name: 'Guest', parent: 'b' }]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  rows.access = [adminGrant]
  assert.equal((await adopt([...base, a, b])).status, 'success')
  const promote = { ...a, data: { ...a.data, parent: 'one' } }
  const detach = { ...b, data: { ...b.data, parent: null } }
  assert.equal((await run([...base, promote, detach])).status, 'blocked')
  assert.equal((await adopt([...base, promote, detach])).status, 'blocked')
  assert.deepEqual(writes, [])
  writer.updateSystemResource = async (_, id?: string | number) => {
    if (id === 'a') throw Error('模拟第二次 PATCH 失败')
    rows.roles![2]!.parent = null
    return {}
  }
  const interrupted = await run([...base, detach, promote])
  assert.equal(interrupted.status, 'failed')
  assert.deepEqual(interrupted.completed.map(op => op.key), ['b'])
  assert.equal(rows.roles[1]!.parent, null)
  assert.equal((await run([...base, promote, detach], true)).status, 'success')
})

test('撤销已登记的匿名 Access 和新增或修改 Permission 不能混批，删除失败后可安全重试', async () => {
  const { rows, run, adopt, writer, writes, state } = workspace()
  const anon = resource('access', { key: 'anon', data: { role: null, user: null, policy: 'p' } })
  const revoke = { ...anon, delete: true }
  const read = resource('permissions', { key: 'read', data: { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] } })
  rows.policies = [readPolicy]
  rows.access = [{ id: 'anon', ...anon.data }]
  assert.equal((await adopt([policy, anon])).status, 'success')
  assert.equal((await run([policy, revoke, read], false, true)).status, 'blocked')
  rows.permissions = [{ id: 1, ...read.data, fields: ['title'], permissions: {}, presets: null, validation: null }]
  assert.equal((await adopt([policy, revoke, read])).status, 'blocked')
  assert.deepEqual(writes, [])
  rows.permissions = []
  writer.deleteSystemResource = async () => { throw Error('模拟 DELETE 失败') }
  assert.equal((await run([policy, revoke], false, true)).status, 'failed')
  assert.equal(state().resources.access.anon.id, 'anon')
  writer.deleteSystemResource = async () => { rows.access = [] }
  assert.equal((await run([policy, revoke], false, true)).status, 'success')
  assert.equal((await run([policy, revoke, read], true)).status, 'success')
})

test('先调整已有 Permission，再新增匿名或角色 Access，中断和重试均不提前授权', async () => {
  for (const target of [null, role.id]) {
    const { rows, run, adopt, writes, writer, state } = workspace()
    const access = resource('access', { key: 'new', data: { role: target, user: null, policy: ref('policies.read') } })
    const read = resource('permissions', { key: 'read', data: { policy: 'p', collection: 'articles', action: 'read', fields: ['*'] } })
    const limited = { ...read, data: { ...read.data, fields: ['title'] } }
    rows.roles = [role]
    rows.policies = [readPolicy]
    rows.permissions = [{ id: 1, ...read.data, permissions: {}, validation: null, presets: null }]
    assert.equal((await run([policy, read])).status, 'success')
    const before = state()
    for (const change of [limited, { ...read, delete: true }]) {
      const items = [policy, access, change]
      assert.equal((await run(items, true, true)).status, 'blocked')
      assert.equal((await run(items, false, true)).status, 'blocked')
      assert.equal((await adopt(items)).status, 'blocked')
    }
    assert.deepEqual(writes, [])
    assert.deepEqual(state(), before)
    writer.updateSystemResource = async () => { throw Error('模拟 PATCH 中断') }
    assert.equal((await run([policy, limited])).status, 'failed')
    assert.equal((await run([policy, limited, access])).status, 'blocked')
    assert.deepEqual(writes, [])
    writer.updateSystemResource = async () => Object.assign(rows.permissions![0]!, limited.data)
    assert.equal((await run([policy, limited])).status, 'success')
    assert.equal((await run([policy, limited, access])).status, 'success')
    assert.deepEqual(writes, ['create access'])
    assert.equal((await run([policy, limited, access], true)).status, 'success')
  }
})

test('撤销已核对的管理员绑定不反复认领，失败不提前解除登记', async () => {
  const { rows, run, adopt, writer, state } = workspace()
  rows.roles = [role]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  rows.access = [adminGrant]
  assert.equal((await adopt([editor, owner, grant])).status, 'success')
  const remove = [editor, owner, { ...grant, delete: true }]
  assert.equal((await run(remove, true)).status, 'blocked')
  assert.equal((await run(remove, true, true)).status, 'success')
  writer.deleteSystemResource = async () => { throw Error('模拟 DELETE 失败') }
  assert.equal((await run(remove, false, true)).status, 'failed')
  assert.equal(state().resources.access.grant.id, 'g')
  writer.deleteSystemResource = async () => { rows.access = [] }
  assert.equal((await run(remove, false, true)).status, 'success')
  assert.equal(state().resources.access.grant, undefined)
  assert.equal((await run(remove)).status, 'success')
})

test('解除隐式继承后按已成功的写入刷新授权摘要，后续失败不要求重复认领', async () => {
  const { rows, run, adopt, writer, state } = workspace()
  const detach = { ...editor, data: { name: 'Editor', parent: null } }
  rows.roles = [{ ...role, parent: 'root' }, { id: 'root', name: 'Root', parent: null }]
  rows.access = [{ ...adminGrant, role: 'root' }]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  assert.equal((await adopt([detach])).status, 'success')
  const before = state()
  assert.deepEqual(before.resources.roles.editor.reviewFields, ['adminPolicies'])
  writer.updateSystemResource = async () => { throw Error('模拟 PATCH 失败') }
  assert.equal((await run([detach])).status, 'failed')
  assert.deepEqual(state(), before)
  writer.updateSystemResource = async () => { rows.roles![0]!.parent = null; return {} }
  writer.createSystemResource = async () => { throw Error('模拟后续创建失败') }
  const interrupted = await run([detach, translation])
  assert.equal(interrupted.status, 'failed')
  assert.deepEqual(interrupted.completed.map(op => op.key), ['editor'])
  assert.equal(state().resources.roles.editor.reviewed, undefined)
  assert.equal((await run([detach])).status, 'success')
})

test('向已确认的隐式管理员策略新增绑定标记危险，缺失的保留身份不能创建', async () => {
  const { rows, run, adopt, writes } = workspace()
  rows.roles = [role]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  assert.equal((await adopt([editor, policy])).status, 'success')
  const plan = await run([editor, policy, grant], true)
  assert.equal(plan.status, 'success')
  assert.equal(plan.operations.find(op => op.key === 'grant')?.dangerous, true)
  for (const reserved of [
    { ...policy, data: { name: '$t:public_label' } },
    { ...owner, data: { name: 'Administrator', admin_access: true } },
    { ...editor, data: { name: 'Administrator' } },
  ]) {
    const item = { ...reserved, key: 'reserved' }
    assert.equal((await run([item])).status, 'blocked')
    assert.equal((await adopt([item])).status, 'blocked')
  }
  assert.deepEqual(writes, [])
})

test('混合角色和用户的 Access 不能按个人绑定忽略或认领，不输出用户标识', async () => {
  const { rows, run, adopt, writes } = workspace()
  rows.roles = [role]
  rows.policies = [readPolicy]
  rows.access = [{ ...adminGrant, user: 'private-user' }]
  for (const plan of [await run([editor, policy, grant]), await adopt([editor, policy, grant])]) {
    assert.equal(plan.status, 'blocked')
    assert.match(JSON.stringify(plan), /role.*user/)
    assert.doesNotMatch(JSON.stringify(plan), /private-user/)
  }
  assert.deepEqual(writes, [])
})

test('可以直接解除已核对的显式继承，Studio 将父级换为另一管理员时仍需复核', async () => {
  const { rows, run, adopt, writer, state } = workspace()
  const child = resource('roles', { key: 'child', data: { name: 'Child', parent: ref('roles.editor') } })
  const other = resource('roles', { key: 'other', data: { name: 'Other' } })
  const second = { ...grant, key: 'second', data: { ...grant.data, role: 'two' } }
  const base = [editor, owner, grant, other, second]
  rows.roles = [role, { id: 'two', name: 'Other', parent: null }, { id: 'child', name: 'Child', parent: 'one' }]
  rows.policies = [{ ...readPolicy, admin_access: true }]
  rows.access = [adminGrant, { ...adminGrant, id: 'second', role: 'two' }]
  assert.equal((await adopt([...base, child])).status, 'success')
  const detach = [...base, { ...child, data: { ...child.data, parent: null } }]
  assert.equal((await run(detach, true)).status, 'success')
  rows.roles[2]!.parent = 'two'
  assert.equal((await run(detach, true)).status, 'blocked')
  rows.roles[2]!.parent = 'one'
  writer.updateSystemResource = async () => { throw Error('模拟解除失败') }
  assert.equal((await run(detach)).status, 'failed')
  assert.equal(state().resources.roles.child.parent, 'one')
  writer.updateSystemResource = async () => { rows.roles![2]!.parent = null; return {} }
  assert.equal((await run(detach)).status, 'success')
  assert.equal(state().resources.roles.child.parent, undefined)
  assert.equal((await run(detach)).status, 'success')
  rows.roles[2]!.parent = 'one'
  assert.equal((await run(detach)).status, 'blocked')
})
