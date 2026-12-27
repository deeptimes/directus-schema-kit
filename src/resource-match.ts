import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { collectMarkers, isMarker } from './dsl/references.js'
import { DskError } from './errors.js'
import type { DeclarativeValue, ResourceDefinition, ResourceDefinitions, ResourceRecord as Row, ResourceType, SystemResourceKey } from './types.js'

type Id = string | number
type Snapshot = Partial<Record<ResourceType, Row[]>>

export const resourceOrder: ResourceType[] = ['settings', 'folders', 'roles', 'policies', 'access', 'permissions', 'presets', 'translations']

export const identityFields: Record<ResourceType, string[]> = {
  settings: [], folders: ['name', 'parent', 'type'], roles: ['name'], policies: ['name'],
  access: ['role', 'policy', 'user'], permissions: ['policy', 'collection', 'action'],
  presets: ['bookmark', 'collection', 'role', 'user'], translations: ['key', 'language'],
}

export function isResourceId(id: unknown): id is Id {
  return (typeof id === 'string' && id.trim().length > 0) || Number.isSafeInteger(id)
}

export function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function declarationIdentity(type: ResourceType, data: Row): Row {
  return identity(type, { role: null, user: null, bookmark: null, type: 'files', ...data })
}

function identity(type: ResourceType, row: Row): Row {
  return Object.fromEntries(identityFields[type].map((key) => [key, row[key]]))
}

export function completeIdentity(type: ResourceType, row: Row): boolean {
  return identityFields[type].every((key) => isResourceId(row[key]) || (row[key] === null && ['parent', 'bookmark', 'role', 'user'].includes(key)))
}

export function findByIdentity(type: ResourceType, resolved: Row, rows: Row[], legacy = false): Row[] {
  const wanted = declarationIdentity(type, resolved)
  // 旧项目可以显式指定个人身份，旧目录缺省 type 按 files 处理。省略的声明维度始终按默认值匹配。
  return rows.filter((row) => (legacy || !personal(type, row)) && identityFields[type].every((key) => {
    const actual = legacy && type === 'folders' && key === 'type' ? row.type ?? 'files' : row[key]
    return actual === wanted[key]
  }))
}

function csv(value: string): string[] {
  return value.split(',').map(item => item.trim())
}

export function requiresCustomPermissionRules(definitions: ResourceDefinitions): boolean {
  return definitions.permissions.some((definition) => {
    if (definition.delete) return false
    const { permissions, validation, presets } = definition.data
    const fields = typeof definition.data.fields === 'string' ? csv(definition.data.fields) : definition.data.fields
    return !Array.isArray(fields) || !fields.includes('*')
      || [permissions, validation, presets].some((value) => value !== null && typeof value === 'object' && Object.keys(value).length > 0)
  })
}

export function orderedDefinitions(definitions: ResourceDefinitions): ResourceDefinition[] {
  const all = resourceOrder.flatMap((type) => definitions[type] ?? [])
  const byKey = new Map(all.map((item) => [`${item.type}.${item.key}`, item]))
  if (byKey.size !== all.length) throw new DskError('同一类型的系统资源 key 重复', 'VALIDATION_ERROR')
  const result: ResourceDefinition[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (definition: ResourceDefinition): void => {
    const key = `${definition.type}.${definition.key}`
    if (visited.has(key)) return
    if (visiting.has(key)) throw new DskError(`系统资源存在循环引用: ${key}`, 'VALIDATION_ERROR')
    visiting.add(key)
    for (const reference of collectMarkers(definition.data).refs) {
      const dependency = byKey.get(reference)
      if (dependency) visit(dependency)
    }
    visiting.delete(key)
    visited.add(key)
    result.push(definition)
  }
  for (const definition of all) visit(definition)
  return result
}

export function pendingResourceId(reference: string): string {
  return '__dsk_unresolved__:' + reference
}

function resolveValue(value: DeclarativeValue | Record<string, DeclarativeValue>, ids: Map<string, Id>, systemIds: Map<SystemResourceKey, Id>, environment: Record<string, string>, allowUnresolved = false): unknown {
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, ids, systemIds, environment, allowUnresolved))
  if (value && typeof value === 'object') {
    if (!isMarker(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveValue(item as DeclarativeValue, ids, systemIds, environment, allowUnresolved)]))
    }
    if ('$ref' in value) {
      const id = ids.get(value.$ref)
      if (id === undefined) {
        if (allowUnresolved) return pendingResourceId(value.$ref)
        throw new DskError(`资源引用尚未解析: ${value.$ref}`, 'VALIDATION_ERROR')
      }
      return id
    }
    if ('$env' in value) {
      const result = Object.hasOwn(environment, value.$env) ? environment[value.$env] : undefined
      if (typeof result !== 'string') throw new DskError(`环境变量不存在: ${value.$env}`, 'VALIDATION_ERROR')
      return result
    }
    const id = systemIds.get(value.$system as SystemResourceKey)
    if (id === undefined) throw new DskError(`系统资源引用尚未解析: ${value.$system}`, 'VALIDATION_ERROR')
    return id
  }
  return value
}

export function resolveResourceData(definition: ResourceDefinition, ids: Map<string, Id>, systems: Map<SystemResourceKey, Id>,
  environment: Record<string, string>, allowUnresolved = false): Row {
  const resolved = resolveValue(definition.data, ids, systems, environment, allowUnresolved) as Row
  for (const [field, value] of Object.entries(definition.data)) {
    if (!object(value) || !isMarker(value) || !('$env' in value)) continue
    if ((identityFields[definition.type].includes(field) || links[definition.type]?.[field]) && !isResourceId(resolved[field])) {
      throw new DskError(`${definition.type}.${definition.key}.${field} 的环境变量不能是空值`, 'VALIDATION_ERROR')
    }
  }
  // 兼容旧声明的 CSV，按 Directus API 的数组形式读写和比较。
  if (definition.type === 'policies' && typeof resolved.ip_access === 'string') resolved.ip_access = csv(resolved.ip_access)
  if (definition.type === 'permissions' && typeof resolved.fields === 'string') resolved.fields = csv(resolved.fields)
  return resolved
}

export function resolveSystemReferences(definitions: ResourceDefinitions, current: Snapshot, unavailable?: Set<string>): Map<SystemResourceKey, Id> {
  const requested = new Set(Object.values(definitions).flatMap((items) => items.flatMap((item) => collectMarkers(item.data).systems)))
  const result = new Map<SystemResourceKey, string | number>()
  for (const key of requested) {
    if (key !== 'policies.public') throw new DskError(`不支持的系统资源引用: ${key}`, 'VALIDATION_ERROR')
    const matches = (current.policies ?? []).filter((item) => item.name === '$t:public_label')
    if (matches.length !== 1 || !isResourceId(matches[0]?.id)) {
      if (unavailable) {
        unavailable.add('$system.' + key)
        continue
      }
      throw new DskError(`无法唯一解析系统资源 ${key}`, 'VALIDATION_ERROR', [`匹配到 ${matches.length} 个 Directus Public policy`])
    }
    result.set(key, matches[0].id)
  }
  return result
}

export function personal(type: ResourceType, row: Row): boolean {
  return (type === 'presets' || type === 'access') && row.user != null
}

// 同时指向角色和用户的绑定会对角色生效。只报告存在性，不导入账号信息。
export function mixedAccess(row: Row): boolean {
  return row.role != null && row.user != null
}

export const mixedAccessReason = 'Access 同时指定 role 和 user，可能影响整个角色，请先单独核对'

export function builtin(type: ResourceType, row: Row, current: Snapshot): boolean {
  if (type === 'roles') return row.name === 'Administrator'
  if (type === 'policies') return row.name === '$t:public_label' || (row.name === 'Administrator' && row.admin_access === true)
  if (type !== 'access' || row.user !== null) return false
  const policy = current.policies?.find((entry) => entry.id === row.policy)
  if (policy?.name === '$t:public_label') return row.role === null
  return policy?.admin_access === true && policy.name === 'Administrator'
    && !!current.roles?.some((role) => role.id === row.role && role.name === 'Administrator')
}

export const authorizationFields: Partial<Record<ResourceType, string[]>> = {
  roles: ['parent'],
  policies: ['admin_access', 'app_access', 'enforce_tfa', 'ip_access'],
  permissions: ['fields', 'permissions', 'validation', 'presets'],
}

// Directus 按角色自身及全部祖先的 Access 合并管理员权限，只有显式 null 表示到达根节点。
export function roleChain(start: unknown, roles: Row[]) {
  const path = new Map<Id, Row>()
  let id = start
  while (id !== null) {
    if (!isResourceId(id)) return { path, problem: '角色继承字段未完整读取' }
    if (path.has(id)) return { path, problem: '角色继承存在循环' }
    const [row, duplicate] = roles.filter((role) => role.id === id)
    if (!row || duplicate) return { path, problem: '角色不存在或 ID 不唯一' }
    path.set(id, row)
    id = row.parent
  }
  return { path }
}

// 只记录未声明的非默认授权。摘要和字段名可用于复核，原始 IP 和过滤条件不落盘。
export function reviewAuthorization(type: ResourceType, row: Row, target: Row, current: Snapshot, checked: Set<Row>) {
  const fields = authorizationFields[type] ?? []
  const missing = fields.filter((key) => type === 'policies' && key !== 'ip_access'
    ? typeof row[key] !== 'boolean' : row[key] === undefined)
  const extra: Row = {}
  for (const key of fields) {
    const value = row[key]
    if (Object.hasOwn(target, key) || value === null || value === false) continue
    if (type === 'permissions' && key !== 'fields' && isDeepStrictEqual(value, {})) continue
    extra[key] = value
  }

  // 只信任本轮已核对的授权链，移除声明后留下的登记不具有授权效力。
  if (type === 'roles' || type === 'access') {
    const chain = type === 'roles' ? roleChain(row.id, current.roles ?? []) : undefined
    if (chain?.problem && !missing.includes('parent')) missing.push('parent')
    const path = chain ? [...chain.path.values()] : []
    const grants = chain ? (current.access ?? []).filter((grant) => isResourceId(grant.role) && chain.path.has(grant.role)) : [row]
    const adminPolicies: unknown[] = []
    for (const grant of grants) {
      const [policy, duplicate] = current.policies?.filter((entry) => entry.id === grant.policy) ?? []
      if (duplicate || typeof policy?.admin_access !== 'boolean') {
        missing.push('policy.admin_access')
        break
      }
      if (!policy.admin_access) continue
      const inherited = chain ? path.slice(0, path.findIndex(role => role.id === grant.role)) : []
      if (checked.has(policy) && (!chain || (checked.has(grant) && inherited.every(role => checked.has(role))))) continue
      adminPolicies.push(inherited.length ? [policy.id, ...inherited.map(role => role.parent)] : policy.id)
    }
    if (adminPolicies.length) extra.adminPolicies = adminPolicies.sort()
  }
  const names = Object.keys(extra)
  if (!names.length) return { fields: names, missing, digest: undefined }
  const canonical = JSON.stringify(extra, (_, value: unknown) =>
    object(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)
  const digest = createHash('sha256').update(canonical).digest('hex')
  return { digest, fields: names, missing }
}

export function usesPublicPolicy({ type, data, delete: remove }: ResourceDefinition, publicId?: Id, resolved: Row = data): boolean {
  return !remove && (type === 'access' || type === 'permissions') && (
    (object(data.policy) && data.policy.$system === 'policies.public') || (publicId !== undefined && resolved.policy === publicId))
}

export function reviewPublicPolicy(policy: Row, current: Snapshot) {
  const { missing, fields } = reviewAuthorization('policies', policy, {}, current, new Set())
  if (missing.length) return { problem: 'unknown' as const, reason: 'Public 策略未完整读取授权字段 ' + missing.join(', '), fields: missing }
  if (fields.length) return { problem: 'identity-conflict' as const, reason: 'Public 策略存在非默认授权 ' + fields.join(', '), fields }
}

export function anonymousAccess(row: Row): boolean {
  return row.role === null && row.user === null
}

export function reviewPublicAccess(current: Snapshot) {
  const policy = current.policies?.find((row) => row.name === '$t:public_label')
  if (!isResourceId(policy?.id) || !current.access) return { problem: 'unknown' as const, reason: 'Public 授权链未完整读取' }
  const [grant, duplicate] = findByIdentity('access', { policy: policy.id }, current.access)
  if (!grant) return { problem: 'identity-conflict' as const, reason: 'Public 策略缺少匿名 Access' }
  if (!isResourceId(grant.id)) return { problem: 'unknown' as const, reason: 'Public 匿名 Access 未读取 ID' }
  if (duplicate || current.access.some((row) => row !== grant && !personal('access', row) && row.id === grant.id)) {
    return { problem: 'ambiguous' as const, reason: 'Public 策略的匿名 Access 身份不唯一' }
  }
  return { grant }
}

interface SnapshotMatch {
  type: ResourceType
  key: string
  definition?: ResourceDefinition
  resolved?: Row
  remote?: Row
  source?: Row
  problem?: 'identity-conflict' | 'ambiguous' | 'unknown'
  reason?: string
  implicit?: string[]
}

interface SnapshotOptions {
  definitions: ResourceDefinitions
  types: ResourceType[]
  remote: Snapshot
  source?: Snapshot
  idMap?: Record<string, Record<string, string>>
  unavailable: Set<string>
  missingCollection?: (name: string, side: 'source' | 'remote') => boolean
}

export const links: Partial<Record<ResourceType, Record<string, ResourceType>>> = {
  roles: { parent: 'roles' }, folders: { parent: 'folders' },
  access: { role: 'roles', policy: 'policies' }, permissions: { policy: 'policies' }, presets: { role: 'roles' },
}

function signature(type: ResourceType, row: Row): string {
  return JSON.stringify([type, identity(type, row)])
}

// 包含未声明项的整份清单都要校验，避免仅在声明命中的行上发现重复或断链。
function indexSnapshot(options: SnapshotOptions, side: 'source' | 'remote') {
  const { types, unavailable, missingCollection } = options
  const input = options[side]!
  // 关联查询和授权复核只能访问已选择、已完整采集的非个人记录。
  const snapshot: Snapshot = {}
  const ids = new Map<ResourceType, Map<Id, Row>>()
  const rows = new Map<string, Row>()
  const errors = new Map<Row, Pick<SnapshotMatch, 'problem' | 'reason'>>()
  const incomplete = new Set<ResourceType>()
  for (const type of types) {
    if (unavailable.has(type)) continue
    const table = new Map<Id, Row>()
    ids.set(type, table)
    snapshot[type] = (input[type] ?? []).filter((row) => !personal(type, row))
    for (const row of snapshot[type]) {
      if (!isResourceId(row.id) || !completeIdentity(type, row)) {
        incomplete.add(type)
        errors.set(row, { problem: 'unknown', reason: '资源 ID 或业务键未完整读取' })
        continue
      }
      const key = signature(type, row)
      for (const other of [table.get(row.id), rows.get(key)]) {
        if (!other) continue
        const issue = { problem: 'ambiguous' as const, reason: '同一资源类型的 ID 或业务键重复' }
        errors.set(other, issue)
        errors.set(row, issue)
      }
      rows.set(key, row)
      table.set(row.id, row)
    }
  }
  for (const [type, table] of ids) {
    for (const row of table.values()) {
      if (errors.has(row)) continue
      if (type === 'policies' && row.name === '$t:public_label') {
        const issue = reviewPublicPolicy(row, snapshot)
        if (issue) errors.set(row, { problem: issue.problem, reason: issue.reason })
      }
      if ((type === 'permissions' || type === 'presets') && typeof row.collection === 'string' && missingCollection?.(row.collection, side)) {
        const origin = side === 'remote' ? '目标' : '来源'
        errors.set(row, { problem: 'unknown', reason: origin + '配置引用的业务集合在所选 Schema 中不存在' })
      }
      for (const [field, target] of Object.entries(links[type] ?? {})) {
        const value = row[field]
        if (value === null) continue
        if (!isResourceId(value) || !ids.get(target)?.has(value)) {
          errors.set(row, { problem: 'unknown', reason: `关联字段 ${field} 未读取或无法解析` })
        }
      }
    }
  }
  const publicPolicy = rows.get(signature('policies', { name: '$t:public_label' }))
  // 授权异常由策略本身报告，仍可用唯一的 Public 身份核对项目声明的权限。
  const publicId = publicPolicy && errors.get(publicPolicy)?.problem !== 'ambiguous' && isResourceId(publicPolicy.id)
    ? publicPolicy.id : undefined
  return { snapshot, rows, ids, errors, incomplete, publicId, refs: new Map<string, Id>(), absent: new Set<string>(), checked: new Set<Row>(), claimed: new Set<string>() }
}

type ResourceIndex = ReturnType<typeof indexSnapshot>

// 仅在查询 d6s 映射时字符串化 ID。快照内部的数字主键及其引用保持原类型。
function mappingConflict(map: Record<string, string> | undefined, source: Row | undefined, remote: Row | undefined): boolean {
  if (!map || !source) return false
  const from = String(source.id)
  if (Object.hasOwn(map, from) && (!remote || map[from] !== String(remote.id))) return true
  return !!remote && Object.entries(map).some(([id, target]) => id !== from && target === String(remote.id))
}

// 本地和离线报告均使用业务键，关联字段只展示业务名称，不回退到原始 ID。
export function extraKey(type: ResourceType, row: Row, lookup: (type: ResourceType, id: Id) => Row | undefined): string {
  if (type === 'settings') return 'settings'
  return identityFields[type].map((field) => {
    const link = links[type]?.[field]
    const value = link && row[field] != null ? lookup(link, row[field] as Id)?.name : row[field]
    if (value == null) return '-'
    if (value === '$t:public_label') return value
    if (typeof value !== 'string' || !/^[\p{L}\p{N} ._-]+$/u.test(value)
      || /bearer\s|[\da-f]{8}-[\da-f]{4}-|[\w-]{32,}|\d{8,}|(?:\d+\.){3}\d+/i.test(value)) return '[redacted]'
    return value
  }).join('/')
}

function locate(definition: ResourceDefinition, index: ResourceIndex) {
  const { data, type } = definition
  const markers = collectMarkers(data)
  const unresolved = markers.refs.filter((ref) => !index.refs.has(ref))
  if (markers.env.length || unresolved.some((ref) => !definition.delete || !index.absent.has(ref))) return undefined
  const systems = new Map<SystemResourceKey, Id>()
  if (markers.systems.length) {
    if (index.publicId === undefined) return undefined
    systems.set('policies.public', index.publicId)
  }
  const resolved = resolveResourceData(definition, index.refs, systems, {}, definition.delete)
  const wanted = declarationIdentity(type, resolved)
  if (!completeIdentity(type, wanted)) return undefined
  // 关联项已删，只有断链或身份不明的行仍可能是残留。指向其他有效策略等对象的同名行不影响收敛。
  if (unresolved.length) {
    const known = identityFields[type].filter((field) => !collectMarkers(data[field]).refs.some((ref) => index.absent.has(ref)))
    if (index.snapshot[type]?.some((row) => index.errors.has(row) && known.every((field) => row[field] === wanted[field]))) return undefined
  }
  const key = signature(type, wanted)
  return { resolved, key, row: index.rows.get(key), publicId: systems.get('policies.public') }
}

export function matchSnapshotResources(options: SnapshotOptions): SnapshotMatch[] {
  const { types, definitions, unavailable, idMap } = options
  const remote = indexSnapshot(options, 'remote')
  const source = options.source && indexSnapshot(options, 'source')
  const results: SnapshotMatch[] = []
  const declarations = new Set<string>()
  const matched = new Map<SnapshotMatch, Row | undefined>()
  const paired = new Map<Row, Row>()
  if (types.includes('access') && !unavailable.has('access')) {
    for (const [origin, rows] of [['目标', options.remote.access], ['来源', options.source?.access], ['声明', definitions.access.map(item => item.data)]] as const) {
      if (rows?.some(mixedAccess)) results.push({ type: 'access', key: 'mixed', problem: 'identity-conflict', reason: origin + '的 ' + mixedAccessReason })
    }
  }
  let publicRequired = false
  for (const definition of orderedDefinitions(definitions)) {
    const { type, key, data } = definition
    if (!types.includes(type) || personal(type, data)) continue
    const item: SnapshotMatch = { type, key, definition }
    results.push(item)
    const target = locate(definition, remote)
    const dev = source && locate(definition, source)
    publicRequired ||= !unavailable.has(type) && (usesPublicPolicy(definition, remote.publicId, target?.resolved)
      || usesPublicPolicy(definition, source?.publicId, dev?.resolved))
    if (unavailable.has(type) || !target || (source && !dev)) {
      // 依赖异常时不可把仍可能对应同一声明的对象再报为目标独有。
      const identity = declarationIdentity(type, data)
      for (const row of remote.snapshot[type] ?? []) {
        if (Object.entries(identity).every(([field, value]) => object(value) || row[field] === value)) {
          remote.claimed.add(signature(type, row))
        }
      }
      item.problem = 'unknown'
      item.reason = '资源或引用未完整读取，离线检查不解析环境变量'
      continue
    }
    if (declarations.has(target.key)) {
      item.problem = 'ambiguous'
      item.reason = '多个声明指向同一业务键'
      continue
    }
    declarations.add(target.key)
    remote.claimed.add(target.key)
    if (dev) source?.claimed.add(dev.key)
    const found = target.row
    const original = dev?.row
    const error = (found && remote.errors.get(found)) ?? (original && source?.errors.get(original))
    if (error) {
      Object.assign(item, error)
      continue
    }
    if ((!found && remote.incomplete.has(type)) || (source && !original && (!definition.delete || source.incomplete.has(type)))) {
      item.problem = 'unknown'
      item.reason = !found && remote.incomplete.has(type) ? '目标业务键不完整，无法判定资源缺失' : '来源快照未匹配到声明'
      continue
    }
    const map = idMap?.['directus_' + type]
    if (mappingConflict(map, original, found) || (dev?.publicId !== undefined
      && mappingConflict(idMap?.directus_policies, { id: dev.publicId }, { id: target.publicId }))) {
      item.problem = 'identity-conflict'
      item.reason = 'd6s ID 映射与业务键冲突，请核对改名、替换或失效映射'
      if (map && original) {
        const mapped = remote.snapshot[type]?.find((row) => String(row.id) === map[String(original.id)])
        if (mapped) remote.claimed.add(signature(type, mapped))
      }
      continue
    }
    item.resolved = target.resolved
    const ref = type + '.' + key
    if (found) {
      item.remote = found
      remote.refs.set(ref, found.id as Id)
      if (!definition.delete && (type !== 'roles' || found.parent === target.resolved.parent)) remote.checked.add(found)
    } else if (definition.delete) remote.absent.add(ref)
    if (source && dev && original) {
      // 只替换来源端与声明相符的引用，保留其他属性供调用方核对。
      item.source = { ...original }
      for (const field of Object.keys(data)) {
        if (isDeepStrictEqual(original[field], dev.resolved[field])) item.source[field] = target.resolved[field]
        else if (!isDeepStrictEqual(dev.resolved[field], target.resolved[field])) {
          item.problem = 'unknown'
          item.reason = `来源快照字段 ${field} 的资源引用与声明不一致`
        }
      }
      if (item.problem) continue
      source.refs.set(ref, original.id as Id)
      if (found) paired.set(original, found)
      if (!definition.delete && (type !== 'roles' || original.parent === dev.resolved.parent)) source.checked.add(original)
    } else if (source && definition.delete) source.absent.add(ref)
    matched.set(item, original)
  }

  if (remote.snapshot.access && publicRequired) {
    const target = reviewPublicAccess(remote.snapshot)
    const dev = source && reviewPublicAccess(source.snapshot)
    // 缺列和重复身份已由索引报告，内置项缺失或映射冲突需要单独报告一次。
    const missing = [target, dev].find((entry) => entry?.problem === 'identity-conflict')
    if (missing?.problem) results.push({ type: 'access', key: 'public', problem: missing.problem, reason: missing.reason })
    else if (target.grant && dev?.grant && mappingConflict(idMap?.directus_access, dev.grant, target.grant)) {
      results.push({ type: 'access', key: 'public', problem: 'identity-conflict', reason: 'Public 匿名 Access 与 d6s ID 映射冲突' })
    }
  }

  // 权限链依赖已经配对的策略、授权和角色，需在所有身份核对完成后再复核。
  for (const [item, original] of matched) {
    // 字面 ID 不经过 ref()。即使 ID 相同，也要核对两端指向的资源以及对应的官方映射。
    if (source && original && item.remote) {
      for (const [field, type] of Object.entries(links[item.type] ?? {})) {
        const id = item.definition?.data[field]
        if (!isResourceId(id) || original[field] !== id || item.remote[field] !== id) continue
        const from = source.ids.get(type)?.get(id)
        const to = remote.ids.get(type)?.get(id)
        if (!from || !to) continue // 断链由索引报告。
        const same = paired.has(from) ? paired.get(from) === to : signature(type, from) === signature(type, to)
        if (!same || mappingConflict(idMap?.['directus_' + type], from, to)) {
          item.problem = 'identity-conflict'
          item.reason = `关联字段 ${field} 的 ID 在两端指向不同资源或与 d6s 映射冲突`
          break
        }
      }
    }
    for (const [index, row] of [[remote, item.remote], [source, original]] as const) {
      if (!index || !row) continue
      const { fields, missing } = reviewAuthorization(item.type, row, item.resolved!, index.snapshot, index.checked)
      if (missing.length) {
        item.problem = 'unknown'
        item.reason = '未完整读取授权字段 ' + missing.join(', ')
      }
      if (index === source && !item.problem) {
        const onlySource = fields.filter(field => !item.implicit?.includes(field))
        if (onlySource.length) {
          item.problem = 'unknown'
          item.reason = '来源快照存在未声明的授权属性 ' + onlySource.join(', ')
        }
      }
      if (fields.length) item.implicit = [...new Set([...(item.implicit ?? []), ...fields])]
    }
  }
  for (const index of [remote, source]) {
    if (!index) continue
    for (const type of types) {
      if (unavailable.has(type)) continue
      for (const row of index.snapshot[type] ?? []) {
        const key = signature(type, row)
        if (index.claimed.has(key)) continue
        // 额外匿名绑定会改变所有访客的权限，不能作为普通开发数据忽略。
        const issue = index.errors.get(row) ?? (index === source && type === 'access' && anonymousAccess(row) && row.policy !== index.publicId
          ? { problem: 'identity-conflict' as const, reason: '来源存在未声明的匿名 Access' } : undefined)
        if (!issue && (index === source || type === 'settings' || builtin(type, row, index.snapshot))) continue
        index.claimed.add(key)
        const label = extraKey(type, row, (target, id) => index.ids.get(target)?.get(id))
        results.push({ type, key: label, ...(issue ?? { remote: row }) })
      }
    }
  }
  return results
}
