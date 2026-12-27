import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { DskError } from './errors.js'
import { isSupportedDirectusVersion } from './project.js'
import { completeIdentity, isResourceId, object, resourceOrder } from './resource-match.js'
import type { DirectusSnapshot, ReadD6sSnapshotOptions, ResourceRecord as Row, ResourceType } from './types.js'

type Schema = Required<NonNullable<DirectusSnapshot['schema']>>
export type IdMap = Record<string, Record<string, string>>
const ownedFile = /^[a-z0-9-]*_[0-9a-f]{16}\.json$/

function name(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function names(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(name) && new Set(value).size === value.length
}

function validCoverage(value: unknown): boolean {
  return object(value) && (value.schema === false || value.schema === 'all' || (names(value.schema) && value.schema.length > 0))
    && (value.excludeCollections === undefined || names(value.excludeCollections))
    && names(value.resources) && value.resources.every(item => resourceOrder.some(type => type === item))
}

export function supportedCliVersion(version: unknown): boolean {
  return version === undefined || version === '12.5.1' || version === '12.5.2'
}

export function supportedSchemaHeader(directus: unknown, vendor: unknown, version: unknown): boolean {
  return isSupportedDirectusVersion(directus)
    && name(vendor) && ['mysql', 'postgres', 'cockroachdb', 'sqlite', 'oracle', 'mssql', 'redshift'].includes(vendor)
    && (version === 1 || version === 2)
}

function incompleteList(value: unknown): value is string[] {
  return names(value) && value.every((item) => resourceOrder.some((type) => item === 'directus_' + type))
}

export function sourceUrl(value: unknown): string | undefined {
  if (!name(value) || /[?#\s]/.test(value) || !URL.canParse(value)) return
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
  return url.origin + url.pathname.replace(/\/+$/, '')
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function parseD6sDiff(report: unknown) {
  if (!object(report) || 'error' in report || typeof report.changes !== 'boolean' || typeof report.schemaSkipped !== 'boolean') return
  const target = sourceUrl(report.target)
  if (!target) return
  const { project, schemaSkipped, data } = report
  if (data === null) return { target, project, schemaSkipped, data }
  if (!object(data) || !object(data.reconciliation) || !validCount(data.reconciliation.ambiguous)
    || !validCount(data.skipped) || !incompleteList(data.incomplete)) return
  const source = sourceUrl(data.source)
  if (!source) return
  return { target, project, schemaSkipped, data: {
    source, skipped: data.skipped, ambiguous: data.reconciliation.ambiguous, incomplete: data.incomplete,
  } }
}

export function parseD6sIdMap(raw: unknown, from?: string, to?: string): IdMap | undefined {
  const source = sourceUrl(from)
  const target = sourceUrl(to)
  if (!source || !target || !object(raw) || raw.formatVersion !== 1 || !object(raw.maps)) return
  const targets = raw.maps[source]
  const pair = object(targets) && targets[target]
  if (!object(pair)) return
  // 每个集合内的目标 ID 必须唯一，包括本轮未出现的历史映射。
  for (const [collection, map] of Object.entries(pair)) {
    if (!/^directus_[a-z_]+$/.test(collection) || !object(map) || !Object.keys(map).every(name) || !names(Object.values(map))) return
  }
  return pair as IdMap
}

// d6s 以 collection 生成文件名。校验内容与文件名相符，不接受任意相对路径。
function fileName(collection: string) {
  const slug = collection.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug + '_' + createHash('sha256').update(collection).digest('hex').slice(0, 16) + '.json'
}

function issue(snapshot: DirectusSnapshot, resource: string, code: string, message: string, blocking = true) {
  snapshot.diagnostics.push({ resource, code, message, blocking })
}

async function readObject(directory: string, file: string): Promise<Row | undefined> {
  try {
    const location = path.join(directory, file)
    if (!(await lstat(location)).isFile()) return
    const parsed: unknown = JSON.parse(await readFile(location, 'utf8'))
    if (!object(parsed)) return
    if (file === 'metadata.json' || (name(parsed.collection) && fileName(parsed.collection) === file)) return parsed
  } catch { /* 文件系统及 JSON 错误可能包含本地路径或数据片段，不透传。 */ }
}

async function readManifest(directory: string, part: 'schema' | 'data', snapshot: DirectusSnapshot) {
  const folder = path.join(directory, part)
  const stat = await lstat(folder).catch(() => undefined)
  const meta = stat?.isDirectory() ? await readObject(folder, 'metadata.json') : undefined
  // Schema 文件没有独立来源标识。即使不比较配置，明确的来源冲突也会使整份快照失效。
  if (part === 'data' && meta) {
    const source = sourceUrl(meta.source)
    if (snapshot.metadata.source && name(meta.source) && snapshot.metadata.source !== source) {
      return issue(snapshot, 'snapshot', 'INVALID_SOURCE', 'data 来源与 pull 报告不一致')
    }
    if (!source || source !== meta.source) return issue(snapshot, 'data', 'INVALID_SOURCE', 'data 来源无效')
    snapshot.metadata.source = source
  }
  if (!meta || !names(meta.files) || !meta.files.every((file) => ownedFile.test(file))) {
    return issue(snapshot, part, 'INVALID_MANIFEST', `${part}/metadata.json 不可读、文件清单无效或重复`)
  }
  const files = new Set(meta.files)
  const entries = await readdir(folder).catch(() => undefined)
  if (!entries) return issue(snapshot, part, 'UNREADABLE_DIRECTORY', `无法读取 ${part} 目录`)
  if (entries.some((file) => ownedFile.test(file) && !files.has(file))) {
    issue(snapshot, part, 'UNLISTED_FILES', `${part} 存在未列入清单的旧文件，已忽略`, false)
  }
  return { folder, files, meta }
}

// d6s 可以省略重复的身份属性，提供时必须与外层一致。
function consistent(value: unknown, identity: Row): boolean {
  return value == null || (object(value) && Object.entries(identity).every(([key, expected]) => !Object.hasOwn(value, key) || value[key] === expected))
}

function validSchemaItem(row: unknown, collection: string): row is Row {
  return object(row) && row.collection === collection
    && consistent(row.meta, { collection }) && consistent(row.schema, { table: collection })
}

function validCollection(row: unknown, collection: string): row is Row {
  return validSchemaItem(row, collection) && consistent(row.schema, { name: collection })
}

function validField(row: unknown, collection: string): row is Row & { field: string } {
  return validSchemaItem(row, collection) && name(row.field)
    && consistent(row.meta, { field: row.field }) && consistent(row.schema, { name: row.field })
}

function validRelation(row: unknown, collection: string): row is Row & { field: string; related_collection: string | null } {
  return validSchemaItem(row, collection) && name(row.field) && (row.related_collection === null || name(row.related_collection))
    && consistent(row.meta, { many_collection: collection, many_field: row.field, one_collection: row.related_collection })
    && consistent(row.schema, { column: row.field, foreign_key_table: row.related_collection })
}

// 字段和关系可能各自携带外键信息。仅核对实际提供的重复属性，不能用一侧覆盖另一侧的矛盾值。
function consistentForeignKeys(schema: NonNullable<DirectusSnapshot['schema']>): boolean {
  const fields = new Map(schema.fields.map(row => [row.collection + '.' + row.field, row.schema]))
  return schema.relations.every(row => {
    const field = fields.get(row.collection + '.' + row.field)
    if (!object(field)) return true
    if (field.foreign_key_table != null && (field.foreign_key_table !== row.related_collection || row.schema == null)) return false
    if (!object(row.schema)) return true
    const relation = row.schema
    return ['foreign_key_table', 'foreign_key_column', 'foreign_key_schema'].every(key =>
      !Object.hasOwn(field, key) || !Object.hasOwn(relation, key) || field[key] === relation[key])
  })
}

// compareSnapshot 也可接收从 JSON 恢复的快照，不能只依靠调用方的 TypeScript 类型。
export function validSnapshotShape(snapshot: DirectusSnapshot): boolean {
  const { resources, metadata, diagnostics, schema } = snapshot
  if (!object(resources) || !validCoverage(metadata?.coverage) || !Array.isArray(diagnostics)
    || resourceOrder.some(type => Array.isArray(resources[type]) && !resources[type].every(object))
    || diagnostics.some(item => !object(item) || typeof item.blocking !== 'boolean'
      || !name(item.resource) || !name(item.code) || typeof item.message !== 'string')) return false
  if (schema === undefined) return true
  return object(schema)
    && Array.isArray(schema.collections) && schema.collections.every(row => name(row?.collection) && validCollection(row, row.collection))
    && Array.isArray(schema.fields) && schema.fields.every(row => name(row?.collection) && name(row.type) && validField(row, row.collection))
    && Array.isArray(schema.relations) && schema.relations.every(row => name(row?.collection) && validRelation(row, row.collection))
    && (schema.systemFields === undefined || (Array.isArray(schema.systemFields) && schema.systemFields.every(row =>
      name(row?.collection) && name(row.field) && typeof row.schema?.is_indexed === 'boolean')))
    && consistentForeignKeys(schema)
}

function appendSchema(schema: Schema, file: Row): boolean {
  const { collection, definition, fields, systemFields, relations } = file
  if (!name(collection) || !Array.isArray(fields) || !Array.isArray(systemFields) || !Array.isArray(relations)) return false
  if (definition === null) {
    if (!collection.startsWith('directus_')) return false
  } else {
    if (!validCollection(definition, collection)) return false
    // Directus 只导出 schema.name，分组的 schema: null 会被省略。
    if (definition.schema == null && (fields.length || systemFields.length || relations.length)) return false
    if (definition.schema === undefined && (!object(definition.meta) || definition.meta.collection !== collection)) return false
    schema.collections.push({ ...definition, collection, schema: definition.schema ?? null })
  }
  const fieldNames = new Set<string>()
  for (const row of fields) {
    if (!validField(row, collection) || !name(row.type) || fieldNames.has(row.field)) return false
    fieldNames.add(row.field)
    schema.fields.push({ ...row, collection, field: row.field, type: row.type })
  }
  for (const row of systemFields) {
    if (!validField(row, collection) || fieldNames.has(row.field)
      || !object(row.schema) || typeof row.schema.is_indexed !== 'boolean') return false
    fieldNames.add(row.field)
    schema.systemFields.push({ collection, field: row.field, schema: { is_indexed: row.schema.is_indexed } })
  }
  const relationNames = new Set<string>()
  for (const row of relations) {
    if (!validRelation(row, collection) || !fieldNames.has(row.field) || relationNames.has(row.field)) return false
    relationNames.add(row.field)
    schema.relations.push({ ...row, collection, field: row.field, related_collection: row.related_collection })
  }
  return true
}

function hasMissingReference(schema: Schema): boolean {
  const collections = new Set(schema.collections.map((row) => row.collection))
  const missing = (key: unknown) => name(key) && !key.startsWith('directus_') && !collections.has(key)
  if (schema.collections.some((row) => object(row.meta) && missing(row.meta.group))) return true
  const fields = new Map(schema.fields.map((row) => [row.collection + '.' + row.field, row.type]))
  const aliases = new Set<string>()
  for (const row of schema.relations) {
    if (missing(row.related_collection)) return true
    if (!object(row.meta)) {
      if (row.related_collection === null) return true
      continue
    }
    for (const field of [row.meta.junction_field, row.meta.one_collection_field, row.meta.sort_field]) {
      if (field != null && (!name(field) || !fields.has(row.collection + '.' + field))) return true
    }
    const { one_allowed_collections: allowed, one_field: alias } = row.meta
    if (row.related_collection === null) {
      if (!name(row.meta.one_collection_field) || !names(allowed) || !allowed.length || allowed.some(missing)) return true
    } else if (alias != null) {
      if (!name(alias)) return true
      const key = row.related_collection + '.' + alias
      if (fields.get(key) !== 'alias') return true
      aliases.add(key)
    }
  }
  // 自定义关联可能被分到不同文件，包括指向系统集合的反向 alias。
  const relational = ['o2m', 'm2m', 'm2a', 'translations', 'files']
  return schema.fields.some((row) => object(row.meta) && Array.isArray(row.meta.special)
    && row.meta.special.some((flag) => relational.includes(flag)) && !aliases.has(row.collection + '.' + row.field))
}

async function readSchema(directory: string, snapshot: DirectusSnapshot, report?: Row) {
  if (report?.schemaSkipped === true) {
    return issue(snapshot, 'schema', 'SCHEMA_SKIPPED', '本次 pull 跳过 Schema，未使用旧文件', false)
  }
  const store = await readManifest(directory, 'schema', snapshot)
  if (!store) return
  const header = store.meta.snapshot
  if (object(header) && header.directus !== undefined && !isSupportedDirectusVersion(header.directus)) {
    return issue(snapshot, 'snapshot', 'UNSUPPORTED_FORMAT', '不支持此 Directus 服务版本')
  }
  if (!object(header) || !supportedSchemaHeader(header.directus, header.vendor, header.version)) {
    return issue(snapshot, 'schema', 'UNSUPPORTED_FORMAT', 'Schema 快照版本、Directus 版本或数据库 vendor 无效或不受支持')
  }
  // scope pull 可保留上一次全量快照的 version: 1 和范围外文件，不能仅凭版本判断全量。
  const scope = report?.scope
  let selected = [...store.files]
  let include: string[] | undefined
  let exclude: string[] | undefined
  if (report && scope !== null) {
    if (object(scope) && Object.keys(scope).length === 1) {
      if (names(scope.include) && scope.include.length) include = scope.include
      if (names(scope.exclude) && scope.exclude.length) exclude = scope.exclude
    }
    const collections = include ?? exclude
    if (!collections) return issue(snapshot, 'schema', 'INVALID_SCOPE', '无法确认 pull 的 Schema 范围')
    const files = new Set(collections.map(fileName))
    selected = selected.filter((file) => files.has(file) === Boolean(include))
    if (include && selected.length !== include.length) {
      return issue(snapshot, 'schema', 'MISSING_COLLECTION', '指定集合未全部返回，不能据此推断缺失')
    }
  } else if (report && header.version !== 1) {
    return issue(snapshot, 'schema', 'INVALID_SCOPE', '局部快照与全量 pull 报告冲突')
  }
  const schema: Schema = { collections: [], fields: [], relations: [], systemFields: [] }
  for (const file of selected.sort()) {
    const body = await readObject(store.folder, file)
    if (!body || !appendSchema(schema, body)) {
      return issue(snapshot, 'schema', 'INVALID_SCHEMA_FILE', 'Schema 文件缺失、格式无效、集合不符、字段或关系重复')
    }
  }
  if (!consistentForeignKeys(schema)) return issue(snapshot, 'schema', 'INVALID_SCHEMA_FILE', '字段与关系的外键目标不一致')
  const unresolved = hasMissingReference(schema)
  if (unresolved) issue(snapshot, 'schema', 'UNRESOLVED_REFERENCE', 'Schema 缺少分组、关系目标、引用字段或对应的 alias')
  if (report) {
    if (report.files !== selected.length + 1 || report.collections !== schema.collections.length
      || report.fields !== schema.fields.length || report.systemFields !== schema.systemFields.length
      || report.relations !== schema.relations.length) {
      return issue(snapshot, 'schema', 'SCHEMA_COUNT_MISMATCH', '本轮 Schema 文件、集合、字段或关系数量与 pull 报告不符')
    }
    snapshot.metadata.coverage.schema = include ? [...include].sort() : 'all'
    if (exclude) snapshot.metadata.coverage.excludeCollections = [...exclude].sort()
    // 纯资源检查也可能指定 expected。只有本轮已核实的 Schema 可以证明版本和 vendor。
    if (!unresolved) Object.assign(snapshot.metadata, { directus: header.directus, vendor: header.vendor, snapshotVersion: header.version })
  }
  snapshot.schema = schema
}

function validRecords(type: ResourceType, records: unknown[]): records is Row[] {
  const ids = new Set<string>()
  for (const row of records) {
    if (!object(row) || !isResourceId(row.id) || ids.has(String(row.id)) || !completeIdentity(type, row)) return false
    ids.add(String(row.id))
  }
  return type !== 'settings' || records.length === 1
}

async function readData(directory: string, snapshot: DirectusSnapshot, report?: Row) {
  const store = await readManifest(directory, 'data', snapshot)
  if (!store) return
  const { incomplete } = store.meta
  if (!incompleteList(incomplete)) return issue(snapshot, 'data', 'INVALID_INCOMPLETE', 'data 清单缺少有效的 incomplete 标记')
  const partial = new Set(incomplete)
  let selected: string[]
  const data = report?.data
  if (report) {
    if (!object(data) || !names(data.resources) || !names(data.collections) || !incompleteList(data.incomplete)
      || data.resources.length !== data.collections.length || data.collectionCount !== data.resources.length
      || data.fileCount !== data.resources.length + 1 || !validCount(data.recordCount)) {
      return issue(snapshot, 'data', 'INVALID_DATA_REPORT', 'pull 报告的配置清单、数量或 incomplete 标记无效')
    }
    selected = data.resources
    if (data.collections.some((collection, index) => collection !== 'directus_' + selected[index])) {
      return issue(snapshot, 'data', 'INVALID_RESOURCES', 'pull 报告的 resources 和 collections 不对应')
    }
    if (data.skipped !== undefined && data.skipped !== 0) issue(snapshot, 'data', 'RESOURCE_SKIPPED', '本次 pull 跳过配置记录')
    for (const collection of data.incomplete) partial.add(collection)
  } else {
    selected = resourceOrder.filter((type) => store.files.has(fileName('directus_' + type)))
  }
  let count = 0
  let counted = true
  for (const resource of selected) {
    const collection = 'directus_' + resource
    const type = resourceOrder.find((item) => item === resource)
    const file = fileName(collection)
    const body = store.files.has(file) && await readObject(store.folder, file)
    if (!body || body.collection !== collection || !Array.isArray(body.records) || body.primaryKey !== 'id') {
      issue(snapshot, type ?? 'data', 'INVALID_DATA_FILE', '本次 pull 的配置文件缺失、不可读或结构不符')
      counted = false
      continue
    }
    count += body.records.length
    // 官方 recordCount 包括流程、仪表盘等非 DSK 资源，只计数，不导入内容。
    if (!type) continue
    if (!validRecords(type, body.records)) {
      issue(snapshot, type, 'INVALID_RECORDS', '配置记录、业务键或主键无效，主键重复或 singleton 数量不符')
      continue
    }
    snapshot.resources[type] = body.records
    if (report) snapshot.metadata.coverage.resources.push(type)
    if (partial.has(collection)) issue(snapshot, type, 'INCOMPLETE_EXPORT', 'd6s 将本次拉取的资源标记为 incomplete，可能存在许可或读取限制')
  }
  // 只有本轮总数，没有分类型计数。任一文件无法计数时，其余类型也无法核实。
  if (object(data) && (!counted || count !== data.recordCount)) {
    if (counted) issue(snapshot, 'data', 'RECORD_COUNT_MISMATCH', '本轮配置记录总数与 pull 报告不符')
    else issue(snapshot, 'data', 'RECORD_COUNT_UNVERIFIED', '无法核对本轮配置记录总数')
    snapshot.metadata.coverage.resources = []
  }
}

/** 只读取传入的 d6s project 目录及本次 pull 的 JSON 报告，不加载配置或凭据。 */
export async function readD6sSnapshot(options: ReadD6sSnapshotOptions): Promise<DirectusSnapshot> {
  const { metadata, pullReport } = options
  const directory = name(options.directory) ? path.resolve(options.directory) : ''
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error()
    await readdir(directory)
  } catch {
    throw new DskError('d6s 项目目录不存在或不可读', 'VALIDATION_ERROR')
  }
  const snapshot: DirectusSnapshot = {
    resources: {}, metadata: { coverage: { schema: false, resources: [] } }, diagnostics: [],
  }
  if (!supportedCliVersion(metadata?.cliVersion)) {
    issue(snapshot, 'snapshot', 'UNSUPPORTED_FORMAT', '不支持此 d6s CLI 版本')
    return snapshot
  }
  if (metadata?.cliVersion) snapshot.metadata.cliVersion = metadata.cliVersion
  if (name(metadata?.projectId)) snapshot.metadata.projectId = metadata.projectId
  if (typeof metadata?.customPermissionRulesEnabled === 'boolean') snapshot.metadata.customPermissionRulesEnabled = metadata.customPermissionRulesEnabled
  if (pullReport === undefined) {
    issue(snapshot, 'snapshot', 'MISSING_PULL_REPORT', '缺少 d6s pull 报告，无法证明文件属于本次拉取')
  } else if (!object(pullReport) || !name(pullReport.project) || !/^[a-z0-9][a-z0-9_-]*$/i.test(pullReport.project)
    || !sourceUrl(pullReport.source) || typeof pullReport.schemaSkipped !== 'boolean' || 'error' in pullReport) {
    issue(snapshot, 'snapshot', 'INVALID_PULL_REPORT', 'd6s pull 报告格式、项目或来源无效')
    return snapshot
  } else {
    snapshot.metadata.source = sourceUrl(pullReport.source)!
    snapshot.metadata.project = pullReport.project
  }
  await readSchema(directory, snapshot, pullReport)
  await readData(directory, snapshot, pullReport)
  return snapshot
}
