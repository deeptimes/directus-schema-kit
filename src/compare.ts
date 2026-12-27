import { isDeepStrictEqual as equal } from 'node:util'
import { parseD6sDiff, parseD6sIdMap, sourceUrl, supportedCliVersion, supportedSchemaHeader, validSnapshotShape, type IdMap } from './d6s.js'
import { collectMarkers } from './dsl/references.js'
import { DskError } from './errors.js'
import { compareDeclaredSchema, extraSchema, hasClearOnSave } from './plan.js'
import { isSupportedDirectusVersion } from './project.js'
import { credentialText, sensitive, sensitiveValue } from './redaction.js'
import { completeIdentity, declarationIdentity, matchSnapshotResources, object, requiresCustomPermissionRules, resourceOrder } from './resource-match.js'
import { validateManifest } from './validate.js'
import type {
  CompareSnapshotOptions, ComparisonIssue, ComparisonReport, ComparisonScope, ComparisonSupplements,
  ComparisonValue, DirectusSnapshot, DirectusState, Manifest, PlanRisk, ResolvedComparisonScope,
  ResourceRecord as Row, ResourceType, SnapshotDiagnostic,
} from './types.js'

type Subject = Pick<ComparisonIssue, 'resourceType' | 'key' | 'source'>
type Basis = NonNullable<ComparisonIssue['basis']>
const schemaTypes = ['collection', 'field', 'relation'] as const

function privateText(text: string): boolean {
  return /@|:\/\/|[\da-f]{8}-[\da-f]{4}-|[\r\n]/i.test(text) || credentialText(text)
}

function invalid(message: string): never {
  throw new DskError(message, 'VALIDATION_ERROR')
}

function resolveScope(scope: ComparisonScope = {}, settings: boolean): ResolvedComparisonScope {
  if (!scope) invalid('检查范围无效')
  const { schema = 'all', resources, excludeResources } = scope
  if (!object(scope) || Object.keys(scope).some((k) => !['schema', 'resources', 'excludeResources'].includes(k))
    || (schema !== false && schema !== 'all' && (!Array.isArray(schema) || !schema.length || schema.some((s) => typeof s !== 'string' || !s.trim())))) {
    invalid('检查范围无效')
  }
  if (resources && excludeResources) invalid('resources 与 excludeResources 不能同时使用')
  for (const list of [resources, excludeResources]) {
    if (list !== undefined && (!Array.isArray(list) || list.some((type) => !resourceOrder.includes(type)))) invalid('资源类型不支持')
  }
  const selected = resourceOrder.filter((type) => resources ? resources.includes(type)
    : !excludeResources?.includes(type) && (type !== 'settings' || settings))
  if (schema === false && !selected.length) invalid('至少需要检查一个范围')
  return {
    schema: Array.isArray(schema) ? [...new Set(schema)].sort() : schema,
    resources: selected, excludedResources: resourceOrder.filter((type) => !selected.includes(type)),
  }
}

function schemaKey(row: { collection: string; field?: unknown }): string {
  return row.field === undefined ? row.collection : row.collection + '.' + String(row.field)
}

// 补充定义只允许填充空缺的可写属性。已声明的 JSON 属性整体比较，不做深层拼接。
function declarations(input: Manifest, additions?: ComparisonSupplements) {
  const manifest = additions ? structuredClone(input) : input
  const sources = new Map<string, string>()
  const supplementalRelations = new Set<string>()
  const merge = (id: string, target: Row, patch: Row, source: string, prefix?: string) => {
    for (const [key, value] of Object.entries(patch)) {
      if (prefix === undefined && key === 'source') continue
      const path = (prefix ?? '') + key
      if (prefix === undefined && ['meta', 'schema', 'data'].includes(key) && object(value)) {
        if (!Object.hasOwn(target, key)) {
          target[key] = {}
          sources.set(id + '/' + path, source)
        }
        if (!object(target[key])) invalid('补充定义与声明冲突')
        merge(id, target[key], value, source, key === 'data' ? '' : key + '.')
      } else if (Object.hasOwn(target, key)) {
        if (!equal(target[key], value)) invalid('补充定义与声明冲突')
      } else {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) invalid('补充定义属性无效')
        target[key] = value
        sources.set(id + '/' + path, source)
      }
    }
  }
  if (additions !== undefined) {
    const append = (type: string, list: object[], patches: unknown, allowed: string[]) => {
      const items = list as Row[]
      if (!Array.isArray(patches)) invalid('补充定义必须为数组')
      for (const patch of patches) {
        if (!object(patch) || Object.keys(patch).some((key) => key !== 'source' && !allowed.includes(key))
          || (patch.source !== undefined && typeof patch.source !== 'string')) invalid('补充定义结构无效')
        const keys = allowed.includes('key') ? ['type', 'key'] : allowed.includes('field') ? ['collection', 'field'] : ['collection']
        if (keys.some((name) => typeof patch[name] !== 'string' || !patch[name].trim())) invalid('补充定义缺少必要身份字段')
        const key = (row: Row) => allowed.includes('key') ? String(row.key) : schemaKey(row as { collection: string })
        const id = type + ':' + key(patch)
        const current = items.find((row) => key(row) === key(patch))
        if (current) {
          if (patch.delete !== undefined && patch.delete !== (current.delete ?? false)) invalid('补充定义不能改变资源删除意图')
          if (allowed.includes('key') && object(current.data) && object(patch.data)) {
            const identity = (data: Row) => declarationIdentity(type as ResourceType, data)
            if (!equal(identity(current.data), identity({ ...current.data, ...patch.data }))) invalid('补充定义不能改变资源业务键')
          }
          merge(id, current, patch, String(patch.source ?? ''))
        } else {
          const defaults = type === 'collection' ? { fields: [], meta: {}, schema: {} }
            : type === 'field' ? { meta: {}, schema: patch.type === 'alias' ? null : {} } : {}
          if (type === 'field' && (patch.type === 'alias' ? patch.schema != null : patch.schema === null)) invalid('补充字段的类型与 schema 不一致')
          items.push({ ...defaults, source: 'supplements', ...structuredClone(patch) })
          if (type === 'relation') supplementalRelations.add(key(patch))
          sources.set(id, String(patch.source ?? ''))
        }
      }
    }
    if (!object(additions) || (additions.resources !== undefined && !object(additions.resources)) || Object.keys(additions).some((key) => !['collections', 'fields', 'relations', 'resources'].includes(key))) invalid('补充定义类型无效')
    append('collection', manifest.collections, additions.collections ?? [], ['collection', 'meta', 'schema'])
    append('field', manifest.fields, additions.fields ?? [], ['collection', 'field', 'type', 'meta', 'schema'])
    append('relation', manifest.relations, additions.relations ?? [], ['collection', 'field', 'related_collection', 'meta', 'schema'])
    for (const [key, rows] of Object.entries(additions.resources ?? {})) {
      const type = key as ResourceType
      if (!resourceOrder.includes(type)) invalid('补充资源类型不支持')
      append(type, manifest.resources[type] ??= [], rows, ['type', 'key', 'data', 'delete'])
    }
  }
  // 调用者在本地验证过环境变量白名单。这里仅检查引用，不读取进程环境。
  const env = { allowedVariables: collectMarkers(manifest.resources).env }
  if (validateManifest(manifest, { env }, supplementalRelations).length) invalid('Manifest 或补充定义校验失败')
  if (manifest.collections.some(({ schema }) => schema !== null && (!object(schema) || Object.keys(schema).length))) {
    invalid('集合 schema 仅支持实体表 {} 或分组 null')
  }
  const collections = new Set(manifest.collections.map((row) => row.collection))
  const exists = (name: string) => collections.has(name) || name.startsWith('directus_')
  if (manifest.collections.some((row) => !row.collection || !object(row.meta))
    || manifest.fields.some((row) => !exists(row.collection) || !row.field || !row.type || !object(row.meta))
    || manifest.relations.some((row) => row.related_collection === undefined || (row.schema != null && !object(row.schema)))
    || resourceOrder.some((type) => manifest.resources[type]?.some((row) => row.type !== type || !row.key || !object(row.data)))) {
    invalid('声明对象缺少必要的身份或属性')
  }
  return { manifest, sources }
}

function evidence(options: CompareSnapshotOptions, scope: ResolvedComparisonScope, manifest: Manifest) {
  const { remote, expected, source, diffReport } = options
  const dev = source?.snapshot
  const diagnostics: SnapshotDiagnostic[] = []
  const unavailable = new Set<string>()
  const block = (code: string, message: string, resource = 'snapshot') => {
    diagnostics.push({ code, resource, message, blocking: true })
    unavailable.add(resource)
  }
  const required = new Set<string>(scope.resources)
  if (scope.schema) required.add('schema')
  if (scope.resources.length) required.add('data')
  const custom = required.has('permissions') && requiresCustomPermissionRules(manifest.resources)
  for (const snapshot of dev ? [remote, dev] : [remote]) {
    const { metadata, resources, schema } = snapshot
    const { coverage } = metadata
    const prefix = snapshot === remote ? '目标' : '来源'
    if (metadata.directus !== undefined && !isSupportedDirectusVersion(metadata.directus)) {
      block('UNSUPPORTED_FORMAT', prefix + '快照使用了不支持的 Directus 服务版本')
    }
    if (!supportedCliVersion(metadata.cliVersion)) block('UNSUPPORTED_FORMAT', prefix + '快照使用了不支持的 d6s CLI 版本')
    const requireHeader = snapshot === remote && (expected?.directus !== undefined || expected?.vendor !== undefined)
    for (const issue of snapshot.diagnostics) {
      if (issue.resource !== 'snapshot' && !required.has(issue.resource) && !(requireHeader && issue.resource === 'schema')) continue
      diagnostics.push({ ...issue, message: prefix + '：' + issue.message })
      if (issue.blocking) unavailable.add(issue.resource)
    }
    if ((scope.schema || requireHeader) && (!supportedSchemaHeader(metadata.directus, metadata.vendor, metadata.snapshotVersion)
      || !schema || !coverage.schema)) {
      block('UNSUPPORTED_FORMAT', prefix + '快照无法证明版本或数据库信息', 'schema')
    }
    if (scope.schema) {
      const covered = (name: string) => !coverage.excludeCollections?.includes(name)
        && (coverage.schema === 'all' || (coverage.schema && coverage.schema.includes(name)))
      if (!schema || (scope.schema === 'all' ? coverage.schema !== 'all' || coverage.excludeCollections?.length
        : scope.schema.some((name) => !covered(name)))) block('SCOPE_MISMATCH', prefix + '未覆盖所需 Schema', 'schema')
      if (schema?.collections.some(row => inSchemaScope(scope, row.collection) && row.schema !== null && !object(row.schema))) {
        block('UNSUPPORTED_FORMAT', prefix + '快照无法区分实体表和集合分组', 'schema')
      }
    }
    for (const type of scope.resources) {
      if (!coverage.resources.includes(type) || !Array.isArray(resources[type])) block('MISSING_RESOURCE', prefix + '未完整采集必要资源', type)
      else if (type === 'settings' && resources.settings?.length !== 1) block('MISSING_RESOURCE', prefix + ' Settings 必须唯一', type)
      // 过滤个人授权前须证明 role 为 null，否则可能遗漏作用于整个角色的绑定。
      else if (type === 'access' && resources.access?.some(row => !completeIdentity('access', row))) {
        block('INVALID_RECORDS', prefix + ' Access 身份字段未完整读取', type)
      }
    }
    if (custom && metadata.customPermissionRulesEnabled !== true) block('CUSTOM_RULES_DISABLED', prefix + '缺少自定义权限能力证明', 'permissions')
  }
  const target = remote.metadata
  if (expected?.projectId !== undefined && expected.projectId !== target.projectId) block('INSTANCE_MISMATCH', '目标实例与预期不符')
  for (const key of ['directus', 'vendor'] as const) {
    // 纯配置 pull 可能只有一端附带 Schema。显式 expected 始终要求目标有证据。
    const from = dev?.metadata[key]
    if ((expected?.[key] !== undefined && expected[key] !== target[key])
      || (from !== undefined && target[key] !== undefined && from !== target[key])) {
      block(key === 'vendor' ? 'VENDOR_MISMATCH' : 'VERSION_MISMATCH', '版本或数据库类型不匹配')
    }
  }
  if (required.has('access') && (!required.has('roles') || !required.has('policies'))) block('UNRESOLVED_REFERENCE', 'Access 依赖 Roles 和 Policies', 'access')
  if (required.has('permissions') && !required.has('policies')) block('UNRESOLVED_REFERENCE', 'Permissions 依赖 Policies', 'permissions')
  let idMap: IdMap | undefined
  if (source && scope.resources.length && Object.hasOwn(source, 'idMap')) {
    idMap = parseD6sIdMap(source.idMap, source.snapshot.metadata.source, target.source)
    if (!idMap) block('INVALID_ID_MAP', '映射版本、实例配对或 ID 格式无效，或多个来源 ID 指向同一目标')
  }
  if (diffReport !== undefined) {
    const diff = parseD6sDiff(diffReport)
    if (!diff) {
      block('UNSUPPORTED_FORMAT', '无法确认 d6s diff 报告格式')
    } else {
      const { data } = diff
      // diff 从发布目录执行，目标可另存于独立的采集项目。
      const project = dev?.metadata.project ?? target.project
      if (diff.target !== sourceUrl(target.source) || (data && dev && data.source !== sourceUrl(dev.metadata.source))
        || (project && diff.project !== project)) block('INSTANCE_MISMATCH', '预览与采集的实例或项目不符')
      if (scope.schema && diff.schemaSkipped) block('SCHEMA_SKIPPED', '预览跳过 Schema', 'schema')
      if (scope.resources.length && !data) block('MISSING_RESOURCE', '预览未包含配置资源', 'data')
      // d6s 12.5.x 的 skipped 只统计无法解析角色的 Preset。
      if (required.has('presets') && data?.skipped) block('RESOURCE_SKIPPED', '预览跳过角色视图', 'presets')
      if (scope.resources.length && data?.ambiguous) block('AMBIGUOUS', '预览存在未解决的身份歧义', 'data')
      for (const name of data?.incomplete ?? []) {
        const type = name.replace(/^directus_/, '')
        if (required.has(type)) block('INCOMPLETE_EXPORT', '预览存在不完整的配置资源', type)
      }
    }
  }
  if (unavailable.has('data')) for (const type of scope.resources) unavailable.add(type)
  return { diagnostics, unavailable, idMap }
}

function valueOf(value: unknown, hide: boolean): ComparisonValue {
  if (value === undefined) return { state: 'missing' }
  if (hide || (typeof value === 'string' && privateText(value))
    || (value !== null && typeof value === 'object')) return { state: 'redacted' }
  return { state: 'value', value }
}

function difference(issues: ComparisonIssue[], subject: Subject, basis: Basis, path: Array<string | number>,
  local: unknown, remote: unknown, risk: PlanRisk, hidden = false): void {
  if (basis !== 'implicit') {
    if (equal(local, remote)) return
    if (object(local) && object(remote)) {
      for (const key of [...new Set([...Object.keys(local), ...Object.keys(remote)])].sort()) {
        difference(issues, subject, basis, [...path, key], Object.hasOwn(local, key) ? local[key] : undefined,
          Object.hasOwn(remote, key) ? remote[key] : undefined, risk, hidden || sensitiveValue(key, local, remote))
      }
      return
    }
    if (Array.isArray(local) && Array.isArray(remote)) {
      for (let i = 0; i < Math.max(local.length, remote.length); i++) {
        difference(issues, subject, basis, [...path, i], local[i], remote[i], risk, hidden)
      }
      return
    }
  }
  const hide = hidden || ['settings', 'permissions', 'access', 'policies', 'roles'].includes(subject.resourceType)
    || path.some((key) => typeof key === 'string' && (sensitive.test(key) || ['filter', 'search', 'rule', 'validation', 'default_value'].includes(key)))
  issues.push({
    ...subject, status: 'changed', path, basis, risk, blocking: true,
    local: basis === 'implicit' ? { state: 'undeclared' } : valueOf(local, hide),
    remote: valueOf(remote, hide),
    ...(basis === 'implicit' ? { reason: '存在需要复核的未声明配置' } : {}),
  })
}

const implicitKeys: Partial<Record<Subject['resourceType'], string[]>> = {
  collection: ['meta.note', 'meta.display_template', 'meta.archive_field'],
  field: ['meta.note', 'meta.conditions', 'meta.validation', 'meta.validation_message', 'meta.options', 'meta.display_options'],
  relation: ['meta.one_field'],
  presets: ['filter', 'search', 'refresh_interval'],
}

function nonEmpty(value: unknown) {
  if (object(value) || Array.isArray(value)) return Object.keys(value).length > 0
  return value != null && value !== ''
}

function property(row: Row, name: string): unknown {
  const [group, key] = name.split('.')
  const container = key ? row[group!] : row
  return object(container) && Object.hasOwn(container, key ?? name) ? container[key ?? name] : undefined
}

// 实测值只补齐未声明的可比属性，绝不把 dev 中的新增对象当成声明。
function additionalProperties(issues: ComparisonIssue[], subject: Subject, declared: Row, remote: Row, source?: Row, implicit: string[] = []) {
  const type = subject.resourceType
  if (type === 'settings') return
  const keys = new Set(implicit)
  for (const name of implicitKeys[type] ?? []) {
    if (property(declared, name) === undefined && nonEmpty(property(remote, name))) keys.add(name)
  }
  for (const name of keys) {
    const value = property(remote, name)
    const destructive = name === 'meta.conditions' && hasClearOnSave(value)
    difference(issues, subject, 'implicit', name.split('.'), undefined, value,
      implicit.includes(name) || destructive || type === 'relation' ? 'high' : 'medium')
  }
  if (!source) return
  const groups = schemaTypes.some((name) => type === name) ? ['meta', 'schema'] : ['']
  for (const group of groups) {
    const names = (row: Row) => Object.keys((group ? row[group] : row) ?? {})
    for (const key of new Set([...names(source), ...names(remote)])) {
      const name = group ? group + '.' + key : key
      if (keys.has(name) || property(declared, name) !== undefined
        || ['id', 'collection', 'field', 'table', 'constraint_name', 'foreign_key_schema', 'data_type'].includes(key)
        || (group === 'schema' && key === 'name')) continue
      const before = property(source, name)
      const after = property(remote, name)
      if (name === 'meta.conditions' && equal(before ?? [], after ?? [])) continue
      difference(issues, subject, 'source', name.split('.'), before, after, group === 'schema' ? 'high' : 'low', sensitiveValue(key, source, remote))
    }
  }
}

function schemaIndex(state: Pick<Manifest | DirectusState, 'collections' | 'fields' | 'relations'>) {
  const index = new Map<string, Row>()
  for (const type of schemaTypes) {
    for (const row of state[`${type}s`]) {
      const id = type + ':' + schemaKey(row)
      if (index.has(id)) invalid('Schema 存在重复的业务键')
      index.set(id, row as Row)
    }
  }
  return index
}

function inSchemaScope(scope: ResolvedComparisonScope, collection: string) {
  return scope.schema === 'all' || (scope.schema && scope.schema.includes(collection))
}

function compareSchema(report: ComparisonReport, manifest: Manifest, sources: Map<string, string>, remote: DirectusSnapshot, dev?: DirectusSnapshot) {
  const { scope, issues } = report
  const included = (collection: string) => inSchemaScope(scope, collection)
  const state = remote.schema!
  const client = remote.metadata.vendor === 'sqlite' ? 'sqlite3' : remote.metadata.vendor
  const compare = (schema: DirectusState) => compareDeclaredSchema(manifest, schema, client, 'snapshot')
  const ops = compare(state)
  const desired = schemaIndex(manifest)
  const actual = schemaIndex(state)
  if (Array.isArray(scope.schema)) {
    const names = new Set([...desired.values(), ...actual.values(), ...(state.systemFields ?? [])].map((row) => row.collection))
    if (scope.schema.some((name) => !names.has(name))) {
      report.diagnostics.push({ code: 'SCOPE_MISMATCH', resource: 'schema', message: '指定的集合在声明和目标中均不存在', blocking: true })
    }
  }
  const source = dev?.schema && schemaIndex(dev.schema)
  if (dev?.schema && compare(dev.schema)
    .some((op) => included(op.resource.split('.')[0]!) && op.action !== 'unchanged')) {
    report.diagnostics.push({ code: 'SOURCE_MISMATCH', resource: 'schema', message: '来源快照与 Schema 声明不一致', blocking: true })
  }
  for (const op of ops) {
    const { resourceType, resource: key } = op
    if (!included(key.split('.')[0]!)) continue
    const id = resourceType + ':' + key
    const subject = { resourceType, key, source: op.source }
    const row = actual.get(id)
    const declaration = desired.get(id)!
    if (!row) {
      issues.push({ ...subject, status: 'local-only', risk: 'high', blocking: true })
      continue
    }
    const start = issues.length
    // 同样的占位符也不能证明值一致，需检查声明本身，不能只查看差异。
    const unresolved = new Set<string>()
    for (const group of ['meta', 'schema']) {
      for (const [name, value] of Object.entries(declaration[group] ?? {})) {
        if (!collectMarkers(value).env.length) continue
        const path = group + '.' + name
        unresolved.add(path)
        const file = sources.get(id + '/' + path)
        issues.push({ ...subject, ...(file ? { source: file } : {}), status: 'unknown', path: [group, name], risk: 'high', blocking: true,
          reason: '离线检查不解析环境变量' })
      }
    }
    for (const change of op.changes) {
      if (unresolved.has(change.path)) continue
      const file = sources.get(id + '/' + change.path) ?? sources.get(id)
      const risk = change.path === 'meta.conditions' && (hasClearOnSave(change.current) || hasClearOnSave(change.target)) ? 'high' : op.risk
      difference(issues, file ? { ...subject, source: file } : subject, file === undefined ? 'declared' : 'supplement',
        change.path.split('.'), change.target, change.current, risk)
    }
    additionalProperties(issues, subject, declaration, row, source?.get(id))
    if (start === issues.length) report.summary.unchanged++
  }
  for (const { type, key } of extraSchema(state, ops)) {
    if (included(key.split('.')[0]!)) issues.push({ resourceType: type, key, status: 'remote-only', risk: 'medium', blocking: true })
  }
  if (dev?.schema) {
    const system = (snapshot: DirectusState & Pick<NonNullable<DirectusSnapshot['schema']>, 'systemFields'>) =>
      new Map(snapshot.systemFields?.map((row) => [schemaKey(row), row.schema.is_indexed]))
    const before = system(dev.schema)
    const after = system(state)
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if (included(key.split('.')[0]!)) difference(issues, { resourceType: 'field', key }, 'source', ['schema', 'is_indexed'], before.get(key), after.get(key), 'high')
    }
  }
}

function compareResources(report: ComparisonReport, manifest: Manifest, sources: Map<string, string>, options: CompareSnapshotOptions,
  unavailable: Set<string>, idMap?: IdMap) {
  const { issues, scope } = report
  const matches = matchSnapshotResources({
    definitions: manifest.resources, types: scope.resources, remote: options.remote.resources, unavailable,
    ...(options.source ? { source: options.source.snapshot.resources } : {}), ...(idMap ? { idMap } : {}),
    missingCollection(name, side) {
      const snapshot = side === 'remote' ? options.remote : options.source?.snapshot
      return !name.startsWith('directus_') && inSchemaScope(scope, name)
        && !unavailable.has('schema') && !snapshot?.schema?.collections.some((item) => item.collection === name && item.schema !== null)
    },
  })
  for (const match of matches) {
    const { type, key, definition, remote, resolved, source, problem } = match
    const subject = { resourceType: type, key, ...(definition?.source ? { source: definition.source } : {}) }
    const risk = ['access', 'permissions', 'roles', 'policies'].includes(type) ? 'high' : 'low'
    if (problem) {
      issues.push({ ...subject, status: problem, risk: 'high', blocking: true, ...(match.reason ? { reason: match.reason } : {}) })
    } else if (definition?.delete && source) {
      issues.push({ ...subject, status: 'unknown', risk: 'high', blocking: true, reason: '来源快照仍包含声明已删除的资源' })
    } else if (!definition || definition.delete) {
      if (remote) issues.push({ ...subject, status: 'remote-only', risk: definition?.delete ? 'high' : risk, blocking: true })
      else report.summary.unchanged++
    } else if (source && resolved && Object.keys(resolved).some((name) => !equal(resolved[name], source[name]))) {
      issues.push({ ...subject, status: 'unknown', risk: 'high', blocking: true, reason: '来源快照与资源声明不一致' })
    } else if (!remote || !resolved) {
      issues.push({ ...subject, status: 'local-only', risk, blocking: true })
    } else {
      const start = issues.length
      const id = type + ':' + key
      for (const [name, value] of Object.entries(resolved)) {
        const file = sources.get(id + '/' + name) ?? sources.get(id)
        difference(issues, file ? { ...subject, source: file } : subject, file === undefined ? 'declared' : 'supplement',
          [name], value, remote[name], risk, sensitiveValue(name, resolved, remote))
      }
      additionalProperties(issues, subject, resolved, remote, source, match.implicit)
      if (start === issues.length) report.summary.unchanged++
    }
  }
}

export function compareSnapshot(options: CompareSnapshotOptions): ComparisonReport {
  if (!options || !options.remote || (options.source !== undefined && !options.source?.snapshot)) invalid('缺少比较快照')
  const { expected } = options
  if (expected !== undefined && (!object(expected) || Object.entries(expected).some(([key, value]) =>
    !['directus', 'vendor', 'projectId'].includes(key) || typeof value !== 'string' || !value.trim()))) invalid('目标实例约束无效')
  for (const snapshot of [options.remote, options.source?.snapshot]) {
    if (snapshot && !validSnapshotShape(snapshot)) invalid('比较快照格式或外键目标无效')
  }
  let definitions: ReturnType<typeof declarations>
  try {
    definitions = declarations(options.manifest, options.supplements)
  } catch (error) {
    if (error instanceof DskError) throw error
    invalid('Manifest 或补充定义格式无效')
  }
  const { manifest, sources } = definitions
  const scope = resolveScope(options.scope, Boolean(manifest.resources.settings?.length))
  const { diagnostics, unavailable, idMap } = evidence(options, scope, manifest)
  const report: ComparisonReport = {
    reportVersion: 1, complete: true, blocked: false, manifestDigest: manifest.source.digest, scope,
    summary: { unchanged: 0, changed: 0, localOnly: 0, remoteOnly: 0, identityConflicts: 0, ambiguous: 0, unknown: 0 },
    issues: [], diagnostics,
  }
  if (!unavailable.has('snapshot')) {
    if (scope.schema && !unavailable.has('schema')) compareSchema(report, manifest, sources, options.remote, options.source?.snapshot)
    if (scope.resources.length) compareResources(report, manifest, sources, options, unavailable, idMap)
  }
  const counted = new Set<string>()
  const safe = (text: string) => privateText(text) ? '[REDACTED]' : text
  for (const issue of report.issues) {
    const id = JSON.stringify([issue.resourceType, issue.key, issue.status])
    issue.key = safe(issue.key)
    if (issue.source) issue.source = safe(issue.source)
    if (issue.path) issue.path = issue.path.map((key) => typeof key === 'string' ? safe(key) : key)
    // 仅属性差异需要合并。不同额外对象可能使用相同的脱敏展示键。
    if (issue.path) {
      if (counted.has(id)) continue
      counted.add(id)
    }
    const status = issue.status
    report.summary[status === 'identity-conflict' ? 'identityConflicts' : status === 'local-only' ? 'localOnly' : status === 'remote-only' ? 'remoteOnly' : status]++
  }
  report.issues.sort((a, b) => (a.resourceType + ':' + a.key + JSON.stringify(a.path)).localeCompare(b.resourceType + ':' + b.key + JSON.stringify(b.path), 'en'))
  diagnostics.sort((a, b) => (a.resource + a.code).localeCompare(b.resource + b.code, 'en'))
  report.complete = !diagnostics.some((item) => item.blocking) && !report.issues.some((item) => item.status === 'unknown' || item.status === 'ambiguous')
  report.blocked = !report.complete || report.issues.some((issue) => issue.blocking)
  return report
}
