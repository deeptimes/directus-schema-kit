import { isDeepStrictEqual } from 'node:util'
import { collectMarkers } from './dsl/references.js'
import { systemEndpoints } from './directus.js'
import { containsCredential, sensitiveValue } from './redaction.js'
import type { ManagedResources, ResourceMatch } from './managed-resources.js'
import {
  findByIdentity, isResourceId, object, orderedDefinitions, requiresCustomPermissionRules, resolveResourceData, resolveSystemReferences, resourceOrder,
  mixedAccess, mixedAccessReason, pendingResourceId,
} from './resource-match.js'
import { validateFolders, validatePermissionChain, validatePresets, validateResourceReferences, validateSettings, validateTranslations } from './resource-validation.js'
import { DskError } from './errors.js'
import type { ResourceDefinitions, ResourceSyncOperation, ResourceSyncResult, ResourceType } from './types.js'

export { requiresCustomPermissionRules } from './resource-match.js'

const endpoints: Record<ResourceType, string> = {
  settings: 'settings', folders: 'folders', roles: 'roles', policies: 'policies', access: 'access', permissions: 'permissions', presets: 'presets', translations: 'translations',
}

export interface ResourceReader {
  listSystemResource(endpoint: string): Promise<Array<Record<string, unknown>>>
  hasReference?(endpoint: string, field: string, id: string | number): Promise<boolean>
  getCustomPermissionRulesEnabled?(): Promise<boolean>
}
export interface ResourceWriter {
  createSystemResource(endpoint: string, data: Record<string, unknown>): Promise<Record<string, unknown>>
  updateSystemResource(endpoint: string, id: string | number, data: Record<string, unknown>): Promise<Record<string, unknown>>
  deleteSystemResource(endpoint: string, id: string | number): Promise<void>
}

interface SyncOptions {
  definitions: ResourceDefinitions
  reader: ResourceReader
  writer?: ResourceWriter
  environment?: Record<string, string>
  dryRun?: boolean
  confirmDestructive?: boolean
}

export function syncResources(options: SyncOptions): Promise<ResourceSyncResult> {
  return runResourceSync(options)
}

export async function runResourceSync(options: SyncOptions, managed?: ManagedResources): Promise<ResourceSyncResult> {
  const folderErrors = validateFolders(options.definitions.folders)
  if (folderErrors.length) throw new DskError('Folders 校验失败', 'VALIDATION_ERROR', folderErrors)
  const presetErrors = validatePresets(options.definitions.presets)
  if (presetErrors.length) throw new DskError('Presets 校验失败', 'VALIDATION_ERROR', presetErrors)
  const permissionErrors = validatePermissionChain(options.definitions)
  if (permissionErrors.length) throw new DskError('权限链校验失败', 'VALIDATION_ERROR', permissionErrors)
  const settingsErrors = validateSettings(options.definitions.settings)
  if (settingsErrors.length) throw new DskError('Settings 校验失败', 'VALIDATION_ERROR', settingsErrors)
  const translationErrors = validateTranslations(options.definitions.translations === undefined ? [] : options.definitions.translations)
  if (translationErrors.length) throw new DskError('Translation Strings 校验失败', 'VALIDATION_ERROR', translationErrors)
  const referenceErrors = validateResourceReferences(options.definitions)
  if (referenceErrors.length) throw new DskError(referenceErrors[0]!, 'VALIDATION_ERROR', referenceErrors.slice(1))
  const ordered = orderedDefinitions(options.definitions)
  const dryRun = options.dryRun ?? false
  if (requiresCustomPermissionRules(options.definitions) && options.reader.getCustomPermissionRulesEnabled && !await options.reader.getCustomPermissionRulesEnabled()) {
    throw new DskError('Directus 未启用 custom_permission_rules_enabled，无法同步自定义权限规则', 'CONFIG_ERROR', [
      '请配置包含该能力的有效 Directus license；DSK 不会移除过滤条件、字段限制、validation 或 presets 来绕过限制',
    ])
  }
  const current = Object.fromEntries(await Promise.all(resourceOrder.map(async (type) => {
    // 未启用登记的项目不因无关资源的权限或许可限制而阻断。
    const unused = !options.definitions[type]?.length && ['translations', 'settings', 'permissions'].includes(type)
    const rows = unused && !managed ? [] : await options.reader.listSystemResource(endpoints[type])
    return [type, rows]
  }))) as Record<ResourceType, Array<Record<string, unknown>>>
  if (options.definitions.settings?.length && current.settings.length !== 1) {
    throw new DskError('Directus settings 记录缺失或不唯一，无法安全同步', 'CONNECTION_ERROR', [
      `当前匹配到 ${current.settings.length} 条 settings 记录`,
      'settings 是 Directus 内置 singleton，应存在且只有一条；DSK 不会尝试创建或删除它',
    ])
  }
  const idByRef = new Map<string, string | number>()
  const systemIds = resolveSystemReferences(options.definitions, current, managed?.unavailable)
  const equal = managed ? isDeepStrictEqual : same
  const matches = ordered.map((definition): ResourceMatch => {
    const { type, key } = definition
    if (managed?.unavailable.size && managed.cannotInspect(definition)) {
      managed.unavailable.add(`${type}.${key}`)
      return { definition, resolved: {}, found: undefined, changed: [], unavailable: true }
    }
    const resolved = resolveResourceData(definition, idByRef, systemIds, options.environment ?? {}, true)
    const rows = findByIdentity(type, resolved, current[type], !managed)
    const found = rows.length === 1 ? rows[0] : undefined
    if (isResourceId(found?.id)) idByRef.set(`${type}.${key}`, found.id)
    const changed = Object.keys(resolved).filter((field) => !found || !equal(found[field], resolved[field]))
    return { definition, resolved, found, changed, ...(rows.length > 1 ? { conflict: '稳定业务键匹配到多条记录' } : {}) }
  })
  // Access 早于 Permission 写入。先完成旧规则的变更，避免新绑定在中断时保留旧权限。
  const changing = new Set(matches.filter(({ definition, found, changed }) =>
    definition.type === 'permissions' && found && (definition.delete || changed.length)).map(entry => entry.found!.policy))
  for (const match of matches) {
    if (match.definition.type === 'access' && !match.definition.delete && !match.found && changing.has(match.resolved.policy)) {
      match.review = '请先单独修改或删除该策略已有的 Permission，再新增 Access'
      if (!managed) match.conflict = match.review
    }
  }
  await checkReferences(matches, options.reader, managed)
  managed?.inspect(matches, current)
  const operations: ResourceSyncOperation[] = []
  if (managed && current.access.some(mixedAccess)) {
    managed.resources.push({ type: 'access', key: 'mixed', status: 'review', reason: mixedAccessReason })
    operations.push({ type: 'access', key: 'mixed', action: 'conflict', dangerous: true, reason: mixedAccessReason })
  }
  const admins = new Set(current.policies.filter(row => row.admin_access === true).map(row => row.id))
  for (const { definition, resolved, found } of matches) {
    if (definition.type !== 'policies' || definition.delete) continue
    const id = found?.id ?? pendingResourceId('policies.' + definition.key)
    if (resolved.admin_access === true) admins.add(id)
    else if (resolved.admin_access === false) admins.delete(id)
  }
  for (const { definition, resolved, found, changed, conflict, adopt } of matches) {
    const { type, key } = definition
    if (conflict) {
      operations.push({ type, key, action: 'conflict', dangerous: false, reason: conflict })
      continue
    }
    const id = found?.id
    const base = { type, key, ...(isResourceId(id) ? { id } : {}) }
    if (definition.delete === true) {
      operations.push({ ...base, action: found ? 'delete' : 'unchanged', dangerous: Boolean(found) })
      continue
    }
    const adminPolicy = (type === 'policies' && resolved.admin_access === true)
      || (type === 'access' && !found && admins.has(resolved.policy))
    const operation: ResourceSyncOperation = {
      ...base, action: !found ? 'create' : changed.length ? 'update' : 'unchanged',
      dangerous: adminPolicy,
      ...(adminPolicy ? { reason: 'admin_access=true；发布前必须审查' } : {}),
      ...(adopt ? { adopt: true } : {}),
    }
    if (type === 'translations' || type === 'settings') {
      operation.changes = changed.map((path) => {
        if (collectMarkers(definition.data[path]).env.length || sensitiveValue(path, resolved, found)
          || containsCredential(found?.[path]) || containsCredential(resolved[path])) {
          return { path, current: '[REDACTED]', target: '[REDACTED]' }
        }
        return { path, current: found?.[path], target: resolved[path] }
      })
    }
    operations.push(operation)
  }
  let deletes = operations.filter((item) => item.action === 'delete').reverse()
  // 同类型的父子关系可能来自实际 ID 或省略的 parent，不能只依赖 ref() 的声明顺序。
  if (managed) {
    for (const type of ['roles', 'folders'] as const) {
      const rows = deletes.filter((op) => op.type === type).map((op) => ({
        id: op.id, parent: current[type].find((row) => row.id === op.id)?.parent, op,
      }))
      const blockers: string[] = []
      const ordered = orderHierarchy(rows, blockers, type)
      if (blockers.length) throw new DskError('待删除资源存在循环引用', 'VALIDATION_ERROR')
      let index = 0
      deletes = deletes.map((op) => op.type === type ? ordered[index++]!.op : op)
    }
  }
  operations.splice(0, operations.length, ...operations.filter((item) => item.action !== 'delete'), ...deletes)

  if (managed?.mismatch || operations.some((item) => item.action === 'conflict') || operations.some((item) => item.action === 'delete') && !options.confirmDestructive) {
    return { resourceSyncVersion: 1, dryRun, status: 'blocked', operations, completed: [] }
  }
  if (dryRun) return { resourceSyncVersion: 1, dryRun: true, status: 'success', operations, completed: [] }
  if (!options.writer) throw new DskError('Resource apply 缺少 writer', 'CONFIG_ERROR')

  managed?.save()
  const completed: ResourceSyncOperation[] = []
  for (const operation of operations) {
    if (operation.action === 'unchanged') continue
    const definition = options.definitions[operation.type]!.find((item) => item.key === operation.key)!
    try {
      const data = operation.action === 'delete' ? {} : resolveResourceData(definition, idByRef, systemIds, options.environment ?? {})
      if (operation.action === 'create') {
        const saved = await options.writer.createSystemResource(endpoints[operation.type], data)
        if (managed && !isResourceId(saved?.id)) throw new DskError('创建后未返回有效 ID，请重新检查实例再认领', 'CONNECTION_ERROR')
        if (isResourceId(saved.id)) {
          idByRef.set(`${operation.type}.${operation.key}`, saved.id)
          managed?.register(operation.type, operation.key, saved.id, data)
        }
      } else if (operation.action === 'update') {
        const patch = operation.type === 'translations' || operation.type === 'settings'
          ? Object.fromEntries((operation.changes ?? []).map((change) => [change.path, data[change.path]]))
          : data
        await options.writer.updateSystemResource(endpoints[operation.type], operation.id!, patch)
      } else if (operation.action === 'delete') {
        await options.writer.deleteSystemResource(endpoints[operation.type], operation.id!)
        managed?.remove(operation.type, operation.id!)
      }
      completed.push(operation)
      if (managed) {
        const id = operation.id ?? idByRef.get(operation.type + '.' + operation.key)!
        const refreshed = managed.refreshAuthorization(matches, current, operation.type, id, data, operation.action === 'delete')
        if (operation.action !== 'update' || refreshed) managed.save()
      }
    } catch (error) {
      return {
        resourceSyncVersion: 1, dryRun: false, status: 'failed', operations, completed,
        failure: { type: operation.type, key: operation.key, message: completed.includes(operation) ? '实例已变更，但登记保存失败，请重新核对并认领' : formatError(error) },
        notExecuted: operations.slice(operations.indexOf(operation) + 1).filter((item) => item.action !== 'unchanged'),
      }
    }
  }
  return { resourceSyncVersion: 1, dryRun: false, status: 'success', operations, completed }
}

export function orderHierarchy<T extends { id?: unknown; parent?: unknown }>(rows: T[], blockers: string[], resource: string): T[] {
  const ordered: T[] = []
  const visited = new Set<unknown>()
  const visiting = new Set<unknown>()
  const visit = (row: T): void => {
    if (visited.has(row.id)) return
    if (visiting.has(row.id)) { blockers.push(`${resource} 存在循环引用: ${String(row.id)}`); return }
    visiting.add(row.id)
    for (const child of rows.filter((item) => item.parent === row.id)) visit(child)
    visiting.delete(row.id)
    visited.add(row.id)
    ordered.push(row)
  }
  for (const row of rows) visit(row)
  return ordered
}

export function matchResourceDefinitions(
  definitions: ResourceDefinitions,
  current: Partial<Record<ResourceType, Array<Record<string, unknown>>>>,
  environment: Record<string, string>,
): Map<string, Set<string | number>> {
  const ids = new Map<string, string | number>()
  const systems = resolveSystemReferences(definitions, current)
  const matched = new Map<string, Set<string | number>>()
  for (const definition of orderedDefinitions(definitions)) {
    const target = resolveResourceData(definition, ids, systems, environment, true)
    // reset 按完整业务键标注来源，省略的视图 / 授权维度不能成为通配符。
    const rows = findByIdentity(definition.type, target, current[definition.type] ?? [], true)
    if (rows.length > 1) throw new DskError(`资源业务键匹配不唯一: ${definition.type}.${definition.key}`, 'VALIDATION_ERROR')
    const id = rows[0]?.id
    if (typeof id !== 'string' && typeof id !== 'number') continue
    ids.set(`${definition.type}.${definition.key}`, id)
    if (!matched.has(definition.type)) matched.set(definition.type, new Set())
    matched.get(definition.type)!.add(id)
  }
  return matched
}

// 仅在命中删除时检查外部引用。旧 SDK reader 不额外读取关系或业务记录。
async function checkReferences(matches: ResourceMatch[], reader: ResourceReader, managed?: ManagedResources) {
  let relations: Array<Record<string, unknown>> | undefined
  for (const match of matches) {
    const { type } = match.definition
    const id = match.found?.id
    if (!match.definition.delete || !isResourceId(id) || (!managed && type !== 'folders')) continue
    if (!reader.hasReference) {
      if (managed) throw new DskError('受管删除缺少反向引用读取能力', 'CONFIG_ERROR')
      continue
    }
    // 两类文件夹都可能被 Files 和 Flows 引用。
    const sources = type === 'folders' ? ['files', 'flows'] : type === 'roles' ? ['users', 'shares'] : []
    const field = type === 'folders' ? 'folder' : 'role'
    for (const source of sources) {
      if (await reader.hasReference(source, field, id)) {
        match.referencedBy = source + '.' + field
        if (!managed) match.conflict = '保留项 ' + match.referencedBy + ' 仍引用待删除资源'
        break
      }
      if (managed?.unavailable.has(source)) match.unavailable = true
    }
    if (!managed || match.referencedBy || match.unavailable) continue
    relations ??= await reader.listSystemResource('relations')
    if (managed.unavailable.has('relations')) match.unavailable = true
    const target = 'directus_' + type
    for (const { collection, field, related_collection, schema, meta } of relations) {
      // 内置关系由上面的定向查询和受管依赖检查处理，系统集合也可能有项目自定义外键。
      if (object(meta) && meta.system === true) continue
      const foreignTable = object(schema) && schema.foreign_key_table
      if (related_collection !== target && foreignTable !== target) continue
      if (typeof collection !== 'string' || !collection || typeof field !== 'string' || !field
        || (foreignTable && foreignTable !== related_collection)
        || (object(schema) && schema.foreign_key_column && schema.foreign_key_column !== 'id')) {
        throw new DskError('无法核对业务外键引用，拒绝删除', 'CONNECTION_ERROR')
      }
      const endpoint = collection.startsWith('directus_') ? systemEndpoints[collection] : 'items/' + encodeURIComponent(collection)
      if (!endpoint) throw new DskError(`无法核对 ${collection}.${field} 的引用，拒绝删除`, 'CONNECTION_ERROR')
      if (await reader.hasReference(endpoint, field, id)) {
        match.referencedBy = collection + '.' + field
        break
      }
      if (managed.unavailable.has(endpoint)) match.unavailable = true
    }
  }
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function formatError(error: unknown): string {
  if (error instanceof DskError) return [error.message, ...error.details].join(': ')
  return error instanceof Error ? error.message : String(error)
}
