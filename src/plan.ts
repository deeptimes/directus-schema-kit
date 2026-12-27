import { containsCredential, sensitive } from './redaction.js'
import type { DirectusState, Manifest, Plan, PlanAction, PlanChange, PlanOperation } from './types.js'

const safeCollectionMeta = [
  'icon', 'note', 'display_template', 'hidden', 'singleton', 'accountability', 'archive_field',
  'archive_app_filter', 'archive_value', 'unarchive_value', 'sort_field', 'group', 'sort', 'collapse',
  'color', 'translations',
] as const
const safeFieldMeta = ['interface', 'options', 'display', 'display_options', 'note', 'hidden', 'readonly', 'required', 'sort', 'width', 'translations', 'conditions'] as const
const dangerousFieldSchema = ['is_nullable', 'is_unique', 'is_primary_key', 'has_auto_increment', 'max_length', 'numeric_precision', 'numeric_scale'] as const
const structuralRelationMeta = [
  'many_collection', 'many_field', 'one_collection', 'one_field', 'one_collection_field',
  'one_allowed_collections', 'junction_field', 'one_deselect_action',
] as const
const safeRelationMeta = ['sort_field'] as const

export function createPlan(manifest: Manifest, state: DirectusState, targetUrl: string, databaseClient?: string): Plan {
  const operations = compareDeclaredSchema(manifest, state, databaseClient)
  const summary: Record<PlanAction, number> = { create: 0, update: 0, unchanged: 0, conflict: 0, dangerous: 0 }
  for (const item of operations) {
    summary[item.action]++
    // apply 按路径从 Manifest 取值。暴露给 SDK 和 CLI 的 Plan 不需要包含原始凭据。
    for (const change of item.changes) {
      if (sensitive.test(change.path) || (change.path === 'schema.default_value' && sensitive.test(item.resource))
        || containsCredential(change.current) || containsCredential(change.target)) {
        change.current = change.target = '[REDACTED]'
      }
    }
  }
  return { planVersion: 1, manifestDigest: manifest.source.digest, target: { url: new URL(targetUrl).origin }, operations, summary }
}

// 执行计划与离线检查共享类型归一化、属性范围及风险判定。
export function compareDeclaredSchema(
  manifest: Manifest, state: DirectusState, databaseClient?: string, mode: 'plan' | 'snapshot' = 'plan',
): PlanOperation[] {
  const operations: PlanOperation[] = []
  const collections = new Map(state.collections.map((item) => [item.collection, item]))
  const fields = new Map(state.fields.map((item) => [`${item.collection}.${item.field}`, item]))
  const relations = new Map(state.relations.map((item) => [`${item.collection}.${item.field}`, item]))
  const targetRelations = new Map(manifest.relations.map((item) => [`${item.collection}.${item.field}`, item]))
  // 兼容未传 databaseClient 的原有调用。已知数据库时，仅 SQLite 允许 UUID 外键回读为 string。
  const allowUuidAsString = !databaseClient || databaseClient.toLowerCase() === 'sqlite3'

  for (const target of manifest.collections) {
    const current = collections.get(target.collection)
    if (!current) operations.push(operation(target.source ?? 'unknown', 'collection', target.collection, 'create', [], '集合不存在'))
    else if (current.schema !== undefined && (target.schema === null) !== (current.schema === null)) {
      operations.push(operation(target.source ?? 'unknown', 'collection', target.collection, 'dangerous',
        [{ path: 'schema', current: current.schema, target: target.schema }], '同名集合的实体表和分组类型不一致'))
    } else {
      const changes = compareProperties(asRecord(current.meta), target.meta, safeCollectionMeta, 'meta')
      const conflicts = compareUnsupported(asRecord(current.meta), target.meta, safeCollectionMeta, 'meta')
      operations.push(operation(target.source ?? 'unknown', 'collection', target.collection,
        conflicts.length ? 'conflict' : changes.length ? 'update' : 'unchanged', [...changes, ...conflicts],
        conflicts.length ? '集合包含未列入安全更新白名单的差异' : undefined))
    }
  }

  for (const target of manifest.fields) {
    const resource = `${target.collection}.${target.field}`
    const current = fields.get(resource)
    if (!current) {
      operations.push(operation(target.source, 'field', resource, 'create', [], '字段不存在'))
      continue
    }
    const dangerous: PlanChange[] = []
    const sqliteDecimal = isSqliteDecimalNormalization(current, target, databaseClient)
    const uuidAsString = allowUuidAsString && targetRelations.has(resource) && current.type === 'string' && target.type === 'uuid'
    if (current.type !== target.type && !sqliteDecimal && !uuidAsString) {
      dangerous.push({ path: 'type', current: current.type, target: target.type })
    }
    // PostgreSQL 将主键回读为唯一，SQLite 可返回 false。仅双方确认为主键时等价。
    const primaryKey = asRecord(current.schema).is_primary_key === true && target.schema?.is_primary_key === true
    const dangerousSchemaKeys = dangerousFieldSchema.filter((key) =>
      !(sqliteDecimal && (key === 'numeric_precision' || key === 'numeric_scale')) && !(primaryKey && key === 'is_unique'))
    dangerous.push(...compareProperties(asRecord(current.schema), asRecord(target.schema), dangerousSchemaKeys, 'schema'))
    const currentMeta = asRecord(current.meta)
    if (Object.hasOwn(target.meta, 'special') && !equal(currentMeta.special, target.meta.special)) {
      dangerous.push({ path: 'meta.special', current: currentMeta.special, target: target.meta.special })
    }
    const safe = compareProperties(currentMeta, asRecord(target.meta), safeFieldMeta, 'meta')
    const defaultChanges = compareProperties(asRecord(current.schema), asRecord(target.schema), ['default_value'] as const, 'schema')
    const metaConflicts = compareUnsupported(currentMeta, asRecord(target.meta), [...safeFieldMeta, 'special'] as const, 'meta')
    const schemaConflicts = compareUnsupported(asRecord(current.schema), asRecord(target.schema), [...dangerousFieldSchema, 'default_value'] as const, 'schema')
    const conflicts = [...metaConflicts, ...schemaConflicts]
    const all = [...dangerous, ...safe, ...defaultChanges, ...conflicts]
    const action = dangerous.length ? 'dangerous' : conflicts.length ? 'conflict' : all.length ? 'update' : 'unchanged'
    const clearOnSaveChanged = safe.some((change) => change.path === 'meta.conditions'
      && (hasClearOnSave(change.current) || hasClearOnSave(change.target)))
    const reason = dangerous.length ? '字段类型或数据库约束变化需要显式迁移'
      : conflicts.length ? '字段包含未列入安全更新白名单的差异'
      : clearOnSaveChanged ? '条件包含隐藏时保存清空：会影响后续 Studio 保存的字段值' : undefined
    operations.push(operation(target.source, 'field', resource, action, all, reason))
  }

  for (const target of manifest.relations) {
    const resource = `${target.collection}.${target.field}`
    const current = relations.get(resource)
    if (!current) {
      operations.push(operation(target.source ?? 'unknown', 'relation', resource, 'create', [], '关系不存在'))
      continue
    }
    const changes: PlanChange[] = []
    if (!equal(current.related_collection, target.related_collection)) {
      changes.push({ path: 'related_collection', current: current.related_collection, target: target.related_collection })
    }
    // d6s 省略无外键关系的 schema。补充定义可用 null 或 {} 显式约束外键是否存在。
    if (mode === 'snapshot' && target.schema !== undefined && (target.schema === null) !== (current.schema == null)) {
      changes.push({ path: 'schema', current: current.schema, target: target.schema })
    } else {
      changes.push(...compareProperties(asRecord(current.schema), asRecord(target.schema), ['on_delete', 'on_update'] as const, 'schema'))
    }
    changes.push(...compareProperties(asRecord(current.meta), asRecord(target.meta), structuralRelationMeta, 'meta'))
    const safe = compareProperties(asRecord(current.meta), asRecord(target.meta), safeRelationMeta, 'meta')
    const conflicts = [
      ...compareUnsupported(asRecord(current.schema), asRecord(target.schema), ['on_delete', 'on_update'] as const, 'schema'),
      ...compareUnsupported(asRecord(current.meta), asRecord(target.meta), [...structuralRelationMeta, ...safeRelationMeta] as const, 'meta'),
    ]
    operations.push(operation(target.source ?? 'unknown', 'relation', resource, changes.length ? 'dangerous' : conflicts.length ? 'conflict' : safe.length ? 'update' : 'unchanged', [...changes, ...safe, ...conflicts],
      changes.length ? '关系目标或删除策略变化需要显式迁移' : conflicts.length ? '关系包含未支持自动更新的差异' : undefined))
  }

  return operations
}

export function extraSchema(state: DirectusState, operations: PlanOperation[]) {
  const declared = new Set(operations.map((item) => item.resourceType + ':' + item.resource))
  const extra: Array<{ type: PlanOperation['resourceType']; key: string; status: 'unmanaged' }> = []
  for (const [type, rows] of [['collection', state.collections], ['field', state.fields], ['relation', state.relations]] as const) {
    for (const row of rows) {
      if (row.collection.startsWith('directus_') && (type === 'collection' || (row.meta as { system?: boolean } | null)?.system)) continue
      const key = type === 'collection' ? row.collection : row.collection + '.' + String(row.field)
      // Directus 12.8.0 的这个内置字段缺少 meta.system 标记。仍须报告系统集合上的项目扩展。
      if (type === 'field' && key === 'directus_deployments.webhook_secret') continue
      if (!declared.has(type + ':' + key)) extra.push({ type, key, status: 'unmanaged' })
    }
  }
  return extra
}

function operation(source: string, resourceType: PlanOperation['resourceType'], resource: string, action: PlanAction, changes: PlanChange[], reason?: string): PlanOperation {
  const risk = action === 'dangerous' ? 'high' : action === 'conflict' ? 'medium' : action === 'create' || action === 'update' ? 'low' : 'none'
  return { source, resourceType, resource, action, risk, executable: action === 'create' || action === 'update', changes, ...(reason ? { reason } : {}) }
}

function compareProperties<const T extends readonly string[]>(current: Record<string, unknown>, target: Record<string, unknown>, keys: T, prefix: string): PlanChange[] {
  const changes: PlanChange[] = []
  for (const key of keys) {
    if (Object.hasOwn(target, key) && !(prefix === 'meta' && key === 'conditions'
      ? equal(current[key] ?? [], target[key] ?? [])
      : equal(current[key], target[key]))) changes.push({ path: `${prefix}.${key}`, current: current[key], target: target[key] })
  }
  return changes
}

function compareUnsupported(current: Record<string, unknown>, target: Record<string, unknown>, allowed: readonly string[], prefix: string): PlanChange[] {
  const allowedKeys = new Set(allowed)
  return Object.keys(target)
    .filter((key) => !allowedKeys.has(key) && !equal(current[key], target[key]))
    .sort()
    .map((key) => ({ path: `${prefix}.${key}`, current: current[key], target: target[key] }))
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]))
  return value
}

function isSqliteDecimalNormalization(
  current: DirectusState['fields'][number],
  target: Manifest['fields'][number],
  databaseClient?: string,
): boolean {
  if (databaseClient?.toLowerCase() !== 'sqlite3' || current.type !== 'float' || target.type !== 'decimal') return false
  const currentSchema = asRecord(current.schema)
  return currentSchema.numeric_precision == null && currentSchema.numeric_scale == null
}

export function hasClearOnSave(value: unknown): boolean {
  return Array.isArray(value) && value.some((condition) => asRecord(condition).clear_hidden_value_on_save === true)
}
