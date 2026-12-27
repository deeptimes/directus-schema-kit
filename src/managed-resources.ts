import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { collectMarkers } from './dsl/references.js'
import { DskError } from './errors.js'
import { ensureManagedStateIgnored } from './init.js'
import {
  anonymousAccess, authorizationFields, builtin, completeIdentity, declarationIdentity, extraKey, identityFields, isResourceId, links, object, personal,
  pendingResourceId, reviewAuthorization, reviewPublicAccess, reviewPublicPolicy, roleChain,
} from './resource-match.js'
import type { ResourceDefinition, ResourceType } from './types.js'

type Id = string | number
type Row = Record<string, unknown>
type Snapshot = Record<ResourceType, Row[]>
type Binding = { id: Id; identity: Row; parent?: Id; reviewed?: string; reviewFields?: string[] }
type State = { version: 1; projectId: string; resources: Partial<Record<ResourceType, Record<string, Binding>>> }

export interface ResourceMatch {
  definition: ResourceDefinition
  resolved: Row
  found: Row | undefined
  changed: string[]
  conflict?: string
  review?: string
  unavailable?: boolean
  adopt?: boolean
  referencedBy?: string
}

export interface ResourceStatus {
  type: ResourceType
  key: string
  source?: string
  status: 'managed' | 'changed' | 'create' | 'delete' | 'absent' | 'auto-adoptable' | 'confirmed'
    | 'unmanaged' | 'orphaned' | 'drift' | 'missing-managed' | 'replaced' | 'ambiguous' | 'review' | 'unknown'
  fields?: string[]
  reason?: string
}

// 声明只会更新给出的字段。保留项即使未声明、属于个人或已经脱管，实际引用也不能被级联清理。
const incomingLinks = {
  ...links,
  settings: { public_registration_role: 'roles', storage_default_folder: 'folders', default_exports_folder: 'folders' },
}

function checkDeletion(match: ResourceMatch, current: Snapshot, matches: ResourceMatch[], unavailable: Set<string>) {
  const type = match.definition.type
  if (match.referencedBy) return { reference: match.referencedBy }
  for (const [source, fields] of Object.entries(incomingLinks)) {
    for (const [field, target] of Object.entries(fields)) {
      if (target !== type) continue
      if (unavailable.has(source)) return { missing: true }
      for (const row of current[source as ResourceType]) {
        const declaration = matches.find((entry) => entry.found === row)
        if (declaration?.definition.delete) continue
        const value = declaration && Object.hasOwn(declaration.resolved, field) ? declaration.resolved[field] : row[field]
        if (value === match.found!.id) return { reference: source + '.' + field }
        if (value !== null && !isResourceId(value)) return { missing: true }
      }
    }
  }
}

// Role 先于 Policy、Access 和 Permission 写入，删除最后执行。任一步失败时都不能留下临时扩大的权限。
export function checkPlannedAuthorization(matches: ResourceMatch[], current: Snapshot, managed: boolean) {
  const block = (match: ResourceMatch, reason: string, unknown = false) => {
    if (match.conflict || match.unavailable) return
    if (!managed) match.conflict = reason
    else {
      match.review = reason
      if (unknown) match.unavailable = true
    }
  }
  const changingPermissions = new Set(matches.filter(({ definition, found, changed }) =>
    definition.type === 'permissions' && found && (definition.delete || changed.length)).map(entry => entry.found!.policy))
  const revokedAccess = new Set(matches.filter(entry => entry.definition.type === 'access' && entry.definition.delete && entry.found)
    .map(entry => entry.found!))
  const revokingPolicies = new Set([...revokedAccess].map(row => row.policy))
  const changingPolicies = new Set<unknown>()
  const retained = matches.filter(entry => !entry.definition.delete && !entry.unavailable)
  for (const match of retained) {
    const { definition: { type }, found, resolved, changed } = match
    if (type === 'access' && !found && changingPermissions.has(resolved.policy)) {
      block(match, '请先单独修改或删除该策略已有的 Permission，再新增 Access')
    }
    if (type === 'policies' && found && changed.some(field => authorizationFields.policies!.includes(field))) {
      changingPolicies.add(found.id)
    }
    if ((type === 'permissions' && changed.length && revokingPolicies.has(resolved.policy))
      || (type === 'policies' && found && revokingPolicies.has(found.id) && changingPolicies.has(found.id))) {
      block(match, '请先单独撤销 Access，再变更该策略的授权')
    }
  }
  if (!managed && !changingPermissions.size && !changingPolicies.size && !revokedAccess.size) return
  const byId = (type: ResourceType) => new Map<unknown, ResourceMatch>(retained.filter(entry => entry.definition.type === type)
    .map(entry => [entry.found?.id ?? pendingResourceId(type + '.' + entry.definition.key), entry]))
  const parents = byId('roles')
  const policies = byId('policies')
  const grants = byId('access')
  const roles = [...current.roles]

  function inspect(cause: ResourceMatch, grant: Row, moved?: Id) {
    if (!isResourceId(grant.role)) return
    const rule = policies.get(grant.policy)
    if (moved !== undefined && (changingPermissions.has(grant.policy) || revokedAccess.has(grant) || changingPolicies.has(grant.policy))) {
      return block(cause, '请先完成父级角色的 Access、Policy 或 Permission 变更，再调整继承')
    }
    if (!managed) return
    const [policy, duplicate] = current.policies.filter(row => row.id === grant.policy)
    // 角色写入时策略仍是原值，新增绑定时策略已经写入。
    const admin = moved !== undefined ? policy?.admin_access : rule?.resolved.admin_access ?? policy?.admin_access
    if (admin === false && !duplicate) return
    for (const role of roles) {
      if (role.id === grant.role) continue
      const { path, problem } = roleChain(role.id, roles)
      if (problem) return block(cause, problem, true)
      if (!path.has(grant.role) || (moved !== undefined && !path.has(moved))) continue
      if (duplicate || (typeof admin !== 'boolean' && (!rule || rule.found))) {
        return block(cause, '未完整读取父级角色的授权策略', true)
      }
      if (admin !== true) continue
      for (const [id, child] of path) {
        if (id === grant.role) break
        if (!grants.has(grant.id) || rule?.resolved.admin_access !== true || parents.get(id)?.resolved.parent !== child.parent) {
          return block(cause, '继承管理员权限前须显式声明并核对策略、Access 和每个子角色的 parent，请先解除其他继承')
        }
      }
    }
  }

  for (const [id, match] of parents) {
    if (!isResourceId(id)) continue
    if (!match.found) roles.push({ id, parent: null })
    if (!match.changed.includes('parent')) continue
    const before = roleChain(id, roles)
    const index = roles.findIndex(row => row.id === id)
    roles[index] = { ...roles[index], parent: match.resolved.parent }
    const after = roleChain(id, roles)
    if (after.problem) {
      block(match, after.problem, true)
      continue
    }
    for (const grant of current.access) {
      if (isResourceId(grant.role) && after.path.has(grant.role) && !before.path.has(grant.role)) inspect(match, grant, id)
    }
  }
  if (!managed) return
  for (const [id, match] of policies) {
    if (match.resolved.admin_access !== true || !match.changed.includes('admin_access')) continue
    for (const grant of current.access) if (grant.policy === id) inspect(match, grant)
  }
  for (const [id, match] of grants) {
    if (!match.found) inspect(match, { ...match.resolved, id })
  }
}

function validState(state: State): boolean {
  if (state?.version !== 1 || typeof state.projectId !== 'string' || !state.projectId.trim() || !object(state.resources)) return false
  for (const [type, entries] of Object.entries(state.resources)) {
    if (!Object.hasOwn(identityFields, type) || !object(entries)) return false
    const ids = new Set<Id>()
    for (const entry of Object.values(entries)) {
      if (!object(entry) || !isResourceId(entry.id) || ids.has(entry.id) || !object(entry.identity)
        || (entry.parent !== undefined && (type !== 'roles' || !isResourceId(entry.parent)))
        || (entry.reviewed !== undefined && (typeof entry.reviewed !== 'string' || !/^[a-f0-9]{64}$/.test(entry.reviewed)))
        || (entry.reviewFields !== undefined && (!Array.isArray(entry.reviewFields) || !entry.reviewFields.every((key) => typeof key === 'string')))
        || !completeIdentity(type as ResourceType, entry.identity)) return false
      ids.add(entry.id)
    }
  }
  return true
}

export function readManagedState(directory: string): State | undefined {
  const file = path.join(directory, '.managed-state.json')
  if (!existsSync(file)) return undefined
  try {
    const state = JSON.parse(readFileSync(file, 'utf8')) as State
    if (validState(state)) return state
  } catch { /* 不能把不可读取的登记当作首次接入。 */ }
  throw new DskError('受管登记 .managed-state.json 无效或版本不支持，请检查文件或从备份恢复', 'CONFIG_ERROR')
}

export class ManagedResources {
  readonly resources: ResourceStatus[] = []
  readonly binding: 'missing' | 'active' | 'instance-mismatch'
  private readonly state: State
  // 只读诊断记录无法采集的端点，以及按依赖顺序受影响的 type.key。
  readonly unavailable = new Set<string>()
  private readonly checked = new Set<Row>()
  private readonly directory: string
  private readonly confirm: boolean

  constructor(directory: string, projectId: unknown, confirm = false) {
    if (typeof projectId !== 'string' || !projectId.trim()) throw new DskError('无法读取 Directus project_id，拒绝建立受管登记', 'CONNECTION_ERROR')
    this.directory = directory
    this.confirm = confirm
    const previous = readManagedState(directory)
    this.binding = !previous ? 'missing' : previous.projectId === projectId ? 'active' : 'instance-mismatch'
    this.state = previous?.projectId === projectId ? previous : { version: 1, projectId, resources: {} }
  }

  get mismatch(): boolean { return this.binding === 'instance-mismatch' && !this.confirm }

  cannotInspect(definition: ResourceDefinition): boolean {
    const { type, data } = definition
    if (this.unavailable.has(type)) return true
    if (this.unavailable.has('access') && ['roles', 'policies', 'permissions'].includes(type)) return true
    if (type === 'policies' && data.admin_access === true && this.unavailable.has('roles')) return true
    if (type === 'roles' && this.unavailable.has('policies')) return true
    if (Object.entries(links[type] ?? {}).some(([field, target]) => data[field] != null && this.unavailable.has(target))) return true
    const { refs, systems } = collectMarkers(data)
    return refs.some((key) => this.unavailable.has(key)) || systems.some((key) => this.unavailable.has('$system.' + key))
  }

  inspect(matches: ResourceMatch[], current: Snapshot): void {
    const claimed = new Set(matches.map((match) => match.found))
    const declared = new Set(matches.map(({ definition }) => definition.type + '.' + definition.key))
    const extras: ResourceStatus[] = []
    for (const type of Object.keys(current) as ResourceType[]) {
      if (this.unavailable.has(type) || matches.some((match) => match.unavailable && match.definition.type === type)) continue
      const ids = new Set<Id>()
      for (const [key, entry] of Object.entries(this.state.resources[type] ?? {})) {
        ids.add(entry.id)
        if (!declared.has(type + '.' + key)) extras.push({ type, key, status: 'orphaned' })
      }
      for (const row of current[type]) {
        if (claimed.has(row) || ids.has(row.id as Id) || type === 'settings' || personal(type, row) || builtin(type, row, current)) continue
        const key = extraKey(type, row, (target, id) => current[target].find(entry => entry.id === id))
        extras.push({ type, key, status: 'unmanaged' })
      }
    }

    // 先核对整条现有继承链。主动解除已登记的 parent 与 Studio 换成陌生父级要区分。
    for (const { definition, found, resolved } of matches) {
      if (definition.type !== 'roles' || definition.delete || !found || !Object.hasOwn(resolved, 'parent')) continue
      const previous = this.state.resources.roles?.[definition.key]
      if (found.parent === resolved.parent || (previous?.id === found.id && previous?.parent === found.parent)) this.checked.add(found)
    }
    // 先确认策略，再检查绑定和角色，报告仍按声明顺序输出。
    const items = matches.map((match) => {
      const { type, key, source } = match.definition
      const item: ResourceStatus = { type, key, status: 'managed', ...(source ? { source } : {}) }
      this.resources.push(item)
      return { match, item }
    })
    const priority = (type: ResourceType) => type === 'policies' ? 0 : type === 'access' ? 1 : 2
    for (const { match, item } of items.sort((a, b) => priority(a.item.type) - priority(b.item.type))) {
      this.check(match, item, current, extras, matches)
      // 已核对身份的待撤销绑定仍在实例中，直到 DELETE 成功才移除。
      if (match.found && !match.conflict && (item.type === 'access' || item.type === 'policies')) this.checked.add(match.found)
    }
    this.resources.push(...extras)
  }

  private check(match: ResourceMatch, item: ResourceStatus, current: Snapshot, extras: ResourceStatus[], matches: ResourceMatch[]): void {
    const { definition, resolved, found, changed } = match
    const { type, key } = definition
    const block = (status: ResourceStatus['status'], reason: string) => {
      item.status = status
      item.reason = reason
      match.conflict = status + '：' + reason
    }
    if (match.unavailable) {
      const missingPublic = this.unavailable.has('$system.policies.public') && collectMarkers(definition.data).systems.length
      return block('unknown', match.review ?? (missingPublic ? '无法唯一解析系统资源 policies.public' : '资源或依赖未完整读取，无法核对'))
    }
    if (match.conflict) return block('ambiguous', match.conflict)
    if (match.review) return block('review', match.review)
    if (this.mismatch) return block('review', '实例 project_id 已变化，请核对后执行 resources adopt --confirm')
    const wanted = declarationIdentity(type, resolved)
    if (identityFields[type].some((field) => {
      const value = definition.data[field]
      return object(value) && '$env' in value
    })) return block('unknown', '受管身份字段不能使用环境变量，请改用稳定引用')
    if (personal(type, wanted)) return block('review', '个人资源不参与受管认领')
    if (builtin(type, { ...found, ...resolved }, current) || (found && builtin(type, found, current))) {
      return block('review', '内置管理员和 Public 资源不能作为普通资源创建或认领')
    }
    let policy: Row | undefined
    if (!definition.delete) {
      for (const [field, target] of Object.entries(links[type] ?? {})) {
        const id = Object.hasOwn(resolved, field) ? resolved[field] : found?.[field]
        if (id == null) continue
        const raw = definition.data[field]
        // 只有真正的 ref 可以等待同批创建，不能信任形似未解析占位符的字符串。
        if (object(raw) && matches.some((entry) => entry.definition.type === target && raw.$ref === target + '.' + entry.definition.key
          && !entry.found && !entry.definition.delete && !entry.conflict && !entry.unavailable)) continue
        const [row, duplicate] = current[target].filter((entry) => entry.id === id)
        if (!row || !isResourceId(id) || !completeIdentity(target, row)) return block('unknown', '关联字段 ' + field + ' 未读取或无法解析')
        if (duplicate) return block('ambiguous', '关联字段 ' + field + ' 的 ID 不唯一')
        if (matches.some((entry) => entry.definition.delete && entry.found === row)) return block('review', '关联资源在同批声明中待删除')
        if (type === 'access' && target === 'roles') {
          const { problem } = roleChain(id, current.roles)
          if (problem) return block('unknown', problem)
        }
        if (target === 'policies') policy = row
      }
    }
    if (policy?.name === '$t:public_label') {
      if (this.unavailable.has('access')) return block('unknown', 'Public 授权链未完整读取')
      if (current.policies.some((row) => row !== policy && row.name === policy.name)) return block('ambiguous', 'Public 策略不唯一')
      const issue = reviewPublicPolicy(policy, current)
      if (issue) {
        item.fields = issue.fields
        return block(issue.problem === 'unknown' ? 'unknown' : 'review', issue.reason)
      }
      const access = reviewPublicAccess(current)
      if (access.problem) return block(access.problem === 'identity-conflict' ? 'review' : access.problem, access.reason)
    }
    const linkedPolicy = type === 'policies' ? found : policy
    if (!definition.delete && linkedPolicy) {
      if (this.unavailable.has('access')) return block('unknown', '无法核对策略的匿名 Access')
      const isPublic = linkedPolicy.name === '$t:public_label'
      if (current.access.some(row => anonymousAccess(row) && (isPublic ? row.policy !== linkedPolicy.id : row.policy === linkedPolicy.id)
        && !matches.some(entry => entry.found === row))) return block('review', '存在未声明的匿名 Access，请先核对或解除绑定')
    }
    if (!completeIdentity(type, wanted) || current[type].some((row) => !personal(type, row) && (!isResourceId(row.id) || !completeIdentity(type, row)))) {
      return block('unknown', '缺少完整的资源身份字段')
    }
    const entries = this.state.resources[type] ?? {}
    const previous = Object.hasOwn(entries, key) ? entries[key] : undefined
    const registered = previous && current[type].find((row) => row.id === previous.id)
    if (registered && registered !== found) return block('drift', '已登记 ID 对应的业务键与声明不同，请核对改名或移动')
    if (!found) {
      if (type === 'access' && policy) {
        if (typeof policy.admin_access !== 'boolean') return block('unknown', '未完整读取关联策略的管理员权限')
        if (policy.admin_access && !this.checked.has(policy)) return block('review', '新增管理员授权前须先声明并核对关联策略')
      }
      if (previous) {
        if (!this.confirm) return block('missing-managed', '已登记资源不存在，请核对后执行 resources adopt --confirm 解除失效登记')
        delete entries[key]
        item.reason = '解除失效登记，不修改实例'
      }
      if (!definition.delete && this.binding === 'missing' && extras.some((row) => row.type === type && row.status === 'unmanaged')) {
        item.reason = '未建立登记且存在未匹配的同类资源，请核对后执行 resources adopt --confirm'
        if (!this.confirm) return block('review', item.reason)
      }
      item.status = definition.delete ? 'absent' : 'create'
      return
    }
    const id = found.id as Id
    if (Object.entries(entries).some(([owner, entry]) => entry.id === id && owner !== key)) {
      return block('ambiguous', '同一 ID 已属于其他声明，请核对 DSL key')
    }
    if (changed.length) item.fields = changed
    const replaced = previous && !registered
    const drift = previous && !isDeepStrictEqual(previous.identity, wanted)
    const review = reviewAuthorization(type, found, resolved, current, this.checked)
    if (review.missing.length) {
      item.fields = review.missing
      return block('unknown', '未完整读取授权字段，无法安全核对')
    }
    if (definition.delete) {
      if (!previous || replaced || drift) return block('review', '禁止认领并删除未确认身份的资源')
      const issue = checkDeletion(match, current, matches, this.unavailable)
      if (issue?.missing) return block('unknown', '未完整读取待删除资源的反向引用')
      if (issue?.reference) return block('review', '保留项 ' + issue.reference + ' 仍引用待删除资源')
      item.status = 'delete'
      return
    }
    // Policy 更新早于 Access 删除，提权时每条现有绑定都必须在本批保留并参加复核。
    if (type === 'policies' && resolved.admin_access === true && found.admin_access === false
      && current.access.some((grant) => grant.policy === id && !matches.some((entry) =>
        entry.definition.type === 'access' && !entry.definition.delete && entry.found === grant))) {
      return block('review', '开启管理员权限前须先声明或解除已有 Access 绑定')
    }
    // 未声明的限制被取消时，摘要从有值变为无值，同样需要重新确认。
    const authChanged = previous?.reviewed !== review.digest
    const admin = type === 'policies' && found.admin_access === true
    if (type === 'settings' || (previous && !replaced && !drift && !authChanged)) {
      if (type === 'roles' && previous && found.parent === resolved.parent) {
        if (isResourceId(found.parent)) previous.parent = found.parent
        else delete previous.parent
      }
      item.status = changed.length ? 'changed' : 'managed'
      return
    }
    if (authChanged || admin) {
      item.fields = [...new Set([...changed, ...(previous?.reviewFields ?? []), ...review.fields, ...(admin ? ['admin_access'] : [])])]
    }
    let reason: string | undefined
    if (replaced) reason = '同名资源 ID 已改变'
    else if (drift) reason = '业务键与上次登记不同'
    else if (authChanged || admin) reason = '授权属性需要复核'
    else if (changed.length) reason = '已有资源与声明不同'
    if (reason) {
      item.reason = reason + '，核对后执行 resources adopt --confirm'
      if (!this.confirm) return block(replaced ? 'replaced' : drift ? 'drift' : 'review', item.reason)
    }
    this.register(type, key, id, type === 'roles' && this.checked.has(found) ? found : wanted, review)
    item.status = this.confirm ? 'confirmed' : 'auto-adoptable'
    match.adopt = true
  }

  // 解除继承、关闭管理员权限或撤销绑定会改变已确认的隐式授权。仅按成功的写入更新摘要。
  refreshAuthorization(matches: ResourceMatch[], current: Snapshot, type: ResourceType, id: Id, data: Row, deleted: boolean): boolean {
    if (type === 'access' && deleted) {
      current.access = current.access.filter(row => row.id !== id)
    } else if ((type === 'roles' && !deleted) || (type === 'policies' && data.admin_access === false)) {
      const previous = current[type].find(row => row.id === id)
      if (previous && type === 'roles' && !Object.hasOwn(data, 'parent')) return false
      const row = { ...(previous ?? { parent: null }), ...data, id }
      current[type] = previous ? current[type].map(item => item === previous ? row : item) : [...current[type], row]
      this.checked.add(row)
    } else return false
    let changed = false
    for (const { definition, found, resolved } of matches) {
      if (definition.type !== 'roles' || !found || definition.delete) continue
      const entry = this.state.resources.roles?.[definition.key]
      const updated = type === 'roles' && entry?.id === id
      if (!entry || (!updated && !entry.reviewFields?.includes('adminPolicies'))) continue
      const row = current.roles.find(role => role.id === entry.id)!
      const review = reviewAuthorization('roles', row, resolved, current, this.checked)
      if (review.missing.length || (!updated && entry.reviewed === review.digest)) continue
      this.register('roles', definition.key, entry.id, this.checked.has(row) ? row : entry.identity, review)
      changed = true
    }
    return changed
  }

  register(type: ResourceType, key: string, id: Id, data: Row, review?: ReturnType<typeof reviewAuthorization>): void {
    const entries = this.state.resources[type] ??= {}
    const value: Binding = { id, identity: declarationIdentity(type, data) }
    if (type === 'roles' && isResourceId(data.parent)) value.parent = data.parent
    if (review?.digest) {
      value.reviewed = review.digest
      value.reviewFields = review.fields
    }
    Object.defineProperty(entries, key, { enumerable: true, writable: true, configurable: true, value })
  }

  remove(type: string, id: Id): void {
    if (!Object.hasOwn(identityFields, type)) return
    const entries = this.state.resources[type as ResourceType] ?? {}
    for (const [key, entry] of Object.entries(entries)) if (entry.id === id) delete entries[key]
  }

  reconcile(snapshot: Partial<Snapshot>): void {
    for (const type of Object.keys(this.state.resources) as ResourceType[]) {
      const rows = snapshot[type]
      if (!rows) continue // reset 不枚举 Settings 和 Translations。
      const surviving = new Set(rows.map((row) => row.id))
      const entries = this.state.resources[type]!
      for (const [key, entry] of Object.entries(entries)) if (!surviving.has(entry.id)) delete entries[key]
    }
  }

  save(): void {
    if (this.mismatch || !validState(this.state)) throw new DskError('实例身份变化或受管登记无效，拒绝保存', 'CONFIG_ERROR')
    const file = path.join(this.directory, '.managed-state.json')
    const content = JSON.stringify(this.state, null, 2) + '\n'
    ensureManagedStateIgnored(this.directory)
    if (existsSync(file) && readFileSync(file, 'utf8') === content) return
    const temporary = file + '.' + randomUUID() + '.tmp'
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, file)
  }
}
