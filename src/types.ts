export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

export interface EnvReference {
  $env: string
}

export interface ResourceReference {
  $ref: string
}

export type SystemResourceKey = 'policies.public'

export interface SystemResourceReference {
  $system: SystemResourceKey
}

export type DeclarativeValue = JsonPrimitive | EnvReference | ResourceReference | SystemResourceReference | DeclarativeValue[] | { [key: string]: DeclarativeValue }

export type PrimaryKeyType = 'uuid' | 'integer'
export type FieldType =
  | 'alias' | 'bigInteger' | 'binary' | 'boolean' | 'csv' | 'date' | 'dateTime'
  | 'decimal' | 'float' | 'geometry' | 'geometry.Point' | 'geometry.LineString'
  | 'geometry.Polygon' | 'geometry.MultiPoint' | 'geometry.MultiLineString'
  | 'geometry.MultiPolygon' | 'hash' | 'integer' | 'json' | 'string' | 'text'
  | 'time' | 'timestamp' | 'uuid'
export type FieldWidth = 'full' | 'half' | 'half-left' | 'half-right' | 'fill'
export type OnDelete = 'NO ACTION' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT' | 'RESTRICT'

export interface Translation {
  language: string
  translation: string
}

export interface FieldCondition {
  name: string
  rule: Record<string, DeclarativeValue>
  hidden?: boolean
  required?: boolean
  readonly?: boolean
  options?: Record<string, DeclarativeValue>
  clear_hidden_value_on_save?: boolean
}

export interface FieldMeta {
  group?: string | null
  interface?: string | null
  options?: Record<string, DeclarativeValue> | null
  display?: string | null
  display_options?: Record<string, DeclarativeValue> | null
  special?: string[] | null
  note?: string | null
  hidden?: boolean
  readonly?: boolean
  required?: boolean
  sort?: number | null
  width?: FieldWidth
  translations?: Translation[]
  conditions?: FieldCondition[] | null
  validation?: Record<string, DeclarativeValue> | null
  validation_message?: string | null
  searchable?: boolean
  clear_hidden_value_on_save?: boolean
}

export interface FieldSchema {
  name?: string
  table?: string
  data_type?: string
  default_value?: DeclarativeValue
  is_nullable?: boolean
  is_unique?: boolean
  is_primary_key?: boolean
  has_auto_increment?: boolean
  max_length?: number | null
  numeric_precision?: number | null
  numeric_scale?: number | null
  foreign_key_schema?: string | null
  foreign_key_table?: string | null
  foreign_key_column?: string | null
  is_generated?: boolean
  generation_expression?: string | null
}

export interface RelationMeta {
  many_collection?: string
  many_field?: string
  one_collection?: string | null
  one_field?: string | null
  one_collection_field?: string | null
  one_allowed_collections?: string[] | null
  junction_field?: string | null
  sort_field?: string | null
  one_deselect_action?: 'nullify' | 'delete'
  system?: boolean
  [key: string]: DeclarativeValue | undefined
}

export interface RelationSchema {
  constraint_name?: string
  table?: string
  column?: string
  foreign_key_schema?: string | null
  foreign_key_table?: string
  foreign_key_column?: string
  on_delete?: OnDelete
  on_update?: OnDelete
}

export interface RelationDefinition {
  collection: string
  field: string
  related_collection: string | null
  schema: RelationSchema | null
  meta?: RelationMeta
  source?: string
}

export interface FieldDefinition {
  field: string
  type: FieldType
  meta: FieldMeta
  schema: FieldSchema | null
  relation?: Omit<RelationDefinition, 'collection' | 'field' | 'source'>
}

export interface RelationFieldOptions {
  label?: string
  order?: number
  width?: FieldWidth
  required?: boolean
  hidden?: boolean
  readonly?: boolean
  note?: string | null
  interface?: string | null
  options?: Record<string, DeclarativeValue> | null
  display?: string | null
  displayOptions?: Record<string, DeclarativeValue> | null
  displayTemplate?: string
}

export interface JunctionOptions {
  collection?: string
  primaryKey?: PrimaryKeyType
  sourceField?: string
  targetField?: string
  sortField?: string | false
  onDelete?: OnDelete
}

interface RelationBlueprintBase {
  kind: 'relation-blueprint'
  type: 'm2o' | 'o2m' | 'm2m' | 'm2a' | 'translations' | 'file' | 'image' | 'files'
  collection: string
  field: string
  fieldOptions?: RelationFieldOptions
  meta?: RelationMeta
}

export interface M2ORelationBlueprint extends RelationBlueprintBase {
  type: 'm2o'
  relatedCollection: string
  foreignKeyType?: Exclude<FieldType, 'alias'>
  onDelete?: OnDelete
}

export interface FileRelationBlueprint extends RelationBlueprintBase {
  type: 'file' | 'image'
  relatedCollection: 'directus_files'
  foreignKeyType?: Exclude<FieldType, 'alias'>
  onDelete?: OnDelete
  allowedMimeTypes?: string[]
}

export interface O2MRelationBlueprint extends RelationBlueprintBase {
  type: 'o2m'
  relatedCollection: string
  relatedField: string
  onDelete?: OnDelete
}

export interface JunctionRelationBlueprint extends RelationBlueprintBase {
  type: 'm2m'
  relatedCollection: string
  junction?: JunctionOptions
}

export interface FilesRelationBlueprint extends RelationBlueprintBase {
  type: 'files'
  relatedCollection: 'directus_files'
  allowedMimeTypes?: string[]
  junction?: JunctionOptions
}

export interface TranslationsRelationBlueprint extends RelationBlueprintBase {
  type: 'translations'
  translationsCollection?: string
  languagesCollection?: string
  languageField?: string
  junction?: JunctionOptions
}

export interface M2ARelationBlueprint extends RelationBlueprintBase {
  type: 'm2a'
  allowedCollections: string[]
  collectionField?: string
  junction?: JunctionOptions
}

export type RelationBlueprint = M2ORelationBlueprint | FileRelationBlueprint | O2MRelationBlueprint | JunctionRelationBlueprint | FilesRelationBlueprint | TranslationsRelationBlueprint | M2ARelationBlueprint

export interface CollectionOptions {
  name: string
  label: string
  icon?: string
  note?: string | null
  displayTemplate?: string | null
  group?: string | null
  order?: number | null
  primaryKey?: PrimaryKeyType
  archive?: boolean
  defaultStatus?: string
  accountability?: 'all' | 'activity' | null
  fields?: FieldDefinition[]
}

export interface CollectionDefinition {
  collection: string
  meta: Record<string, DeclarativeValue>
  schema: Record<string, DeclarativeValue> | null
  fields: FieldDefinition[]
  source?: string
}

export interface CollectionGroupDefinition extends CollectionDefinition {
  schema: null
}

export type ResourceType = 'settings' | 'folders' | 'roles' | 'policies' | 'access' | 'permissions' | 'presets' | 'translations'

// translations / settings 可省略，兼容已有 Manifest V1。
export type ResourceDefinitions = Record<Exclude<ResourceType, 'translations' | 'settings'>, ResourceDefinition[]>
  & { translations?: ResourceDefinition[]; settings?: ResourceDefinition[] }

export interface ResourceDefinition {
  type: ResourceType
  key: string
  data: Record<string, DeclarativeValue>
  source?: string
  delete?: boolean
}

export interface TabularPresetOptions {
  key?: string
  collection: string
  fields: string[]
  icon?: string
  color?: string
  page?: number
  widths?: Record<string, number>
  defaultWidth?: number
  bookmark?: string | null
  role?: DeclarativeValue
  user?: DeclarativeValue
}

export interface SchemaDefinition {
  collections?: CollectionDefinition[]
  groups?: CollectionGroupDefinition[]
  relations?: RelationBlueprint[]
  resources?: ResourceDefinition[]
}

export interface Manifest {
  manifestVersion: 1
  generator: { name: string; version: string }
  source: { algorithm: 'sha256'; digest: string; files: string[] }
  collections: CollectionDefinition[]
  fields: Array<FieldDefinition & { collection: string; source: string }>
  relations: RelationDefinition[]
  resources: ResourceDefinitions
}

export interface DskConfig {
  schemaVersion: 1
  managedResources?: { enabled: boolean }
  paths: {
    schemaSource: string
    resourceSource: string
    seeds: string
    manifest: string
  }
  env?: {
    file?: string
    allowedVariables?: string[]
  }
  validation?: {
    requireChineseTranslations?: boolean
  }
  safety?: {
    clearEnabled?: boolean
    environment?: 'development'
    allowedHosts?: string[]
  }
}

export type PlanAction = 'create' | 'update' | 'unchanged' | 'conflict' | 'dangerous'
export type PlanRisk = 'none' | 'low' | 'medium' | 'high'
export type PlanResourceType = 'collection' | 'field' | 'relation'

export interface PlanChange {
  path: string
  current: unknown
  target: unknown
}

export interface PlanOperation {
  source: string
  resourceType: PlanResourceType
  resource: string
  action: PlanAction
  risk: PlanRisk
  executable: boolean
  changes: PlanChange[]
  reason?: string
}

export interface Plan {
  planVersion: 1
  manifestDigest: string
  target: { url: string }
  operations: PlanOperation[]
  summary: Record<PlanAction, number>
}

export interface DirectusState {
  collections: Array<Record<string, unknown> & { collection: string }>
  fields: Array<Record<string, unknown> & { collection: string; field: string; type: string }>
  relations: Array<Record<string, unknown> & { collection: string; field: string; related_collection: string | null }>
}

export interface ApplyItem {
  resourceType: PlanResourceType
  resource: string
  action: 'create' | 'update'
  detail?: string
}

export interface ApplyFailure extends ApplyItem {
  message: string
}

export interface ApplyResult {
  applyVersion: 1
  manifestDigest: string
  dryRun: boolean
  status: 'success' | 'blocked' | 'failed'
  completed: ApplyItem[]
  failed: ApplyFailure | null
  notExecuted: ApplyItem[]
  blocked: PlanOperation[]
  skippedUnchanged: number
}

export interface SeedReferenceDefinition {
  collection: string
  field?: string
  from?: string
  scope?: string[]
  nullable?: boolean
  keepSource?: boolean
}

export interface SeedBatch {
  schemaVersion: 1
  collection: string
  upsertBy: string[]
  defaults?: Record<string, unknown>
  refs?: Record<string, SeedReferenceDefinition>
  items: Array<Record<string, unknown>>
  file: string
}

export interface SeedOperation {
  collection: string
  key: string
  action: 'create' | 'update' | 'unchanged'
  data: Record<string, unknown>
  id?: string | number
}

export interface SeedResult {
  seedVersion: 1
  mode: 'dry-run' | 'plan' | 'apply'
  status: 'success' | 'failed'
  batches: number
  items: number
  summary: { create: number; update: number; unchanged: number }
  operations: SeedOperation[]
  failure?: { collection: string; key: string; message: string }
}

export interface ResourceSyncOperation {
  type: ResourceType
  key: string
  action: 'create' | 'update' | 'unchanged' | 'delete' | 'conflict'
  dangerous: boolean
  id?: string | number
  reason?: string
  changes?: PlanChange[]
  /** 仅在本地受管模式中标记本次随同步认领的记录。 */
  adopt?: boolean
}

export interface BootstrapResult {
  bootstrapVersion: 1
  dryRun: boolean
  status: 'success' | 'blocked' | 'failed'
  stopped?: 'apply' | 'resources'
  build: { path: string; changed: boolean }
  validation: { manifestPath: string; collections: number; fields: number; seeds: number }
  planSummary: Plan['summary']
  apply?: ApplyResult
  resources?: ResourceSyncResult
}

export interface ResourceSyncResult {
  resourceSyncVersion: 1
  dryRun: boolean
  status: 'success' | 'blocked' | 'failed'
  operations: ResourceSyncOperation[]
  completed: ResourceSyncOperation[]
  failure?: { type: ResourceType; key: string; message: string }
  notExecuted?: ResourceSyncOperation[]
}

export interface ClearOperation {
  resourceType: 'field' | 'collection'
  resource: string
}

export interface ClearResult {
  clearVersion: 1
  dryRun: boolean
  status: 'planned' | 'success' | 'blocked' | 'failed'
  operations: ClearOperation[]
  completed: ClearOperation[]
  failures: Array<ClearOperation & { message: string }>
  reason?: string
}

export interface DoctorCheck {
  name: string
  status: 'pass' | 'warn' | 'fail'
  message: string
}

export interface DoctorResult {
  doctorVersion: 1
  ok: boolean
  project: {
    root: string
    directusVersion: string
    packageManager: 'pnpm' | 'npm' | 'yarn' | 'bun' | 'unknown'
  }
  environment: {
    file: string
    exists: boolean
    configuredVariables: string[]
    missingVariables: string[]
  }
  safety: {
    environment: 'development' | null
    allowedHosts: string[]
    host: string | null
    hostAllowed: boolean | null
    matchedRule: string | null
  }
  workspace: {
    config: string
    manifest: string | null
  }
  checks: DoctorCheck[]
}

// 离线读取保留缺失与空集的区别。完整性由本轮采集范围及诊断共同决定。
export type ResourceRecord = Record<string, unknown>
export interface ReadD6sSnapshotOptions {
  directory: string
  pullReport?: unknown
  metadata?: {
    cliVersion?: string
    projectId?: string
    customPermissionRulesEnabled?: boolean
  }
}

export interface SnapshotCoverage {
  schema: 'all' | string[] | false
  resources: ResourceType[]
  excludeCollections?: string[]
}

export interface SnapshotMetadata {
  directus?: string
  vendor?: string
  snapshotVersion?: number
  cliVersion?: string
  projectId?: string
  source?: string
  project?: string
  customPermissionRulesEnabled?: boolean
  coverage: SnapshotCoverage
}

export interface SnapshotDiagnostic {
  code: string
  resource: string
  message: string
  blocking: boolean
}

export interface DirectusSnapshot {
  schema?: DirectusState & {
    systemFields?: Array<{ collection: string; field: string; schema: { is_indexed: boolean } }>
  }
  resources: Partial<Record<ResourceType, ResourceRecord[]>>
  metadata: SnapshotMetadata
  diagnostics: SnapshotDiagnostic[]
}

export type ComparisonScope = { schema?: 'all' | string[] | false } & (
  | { resources?: ResourceType[]; excludeResources?: never }
  | { resources?: never; excludeResources: ResourceType[] }
)

export interface ResolvedComparisonScope {
  schema: 'all' | string[] | false
  resources: ResourceType[]
  excludedResources: ResourceType[]
}

export interface ComparisonSupplements {
  collections?: Array<Partial<Omit<CollectionDefinition, 'fields'>> & { collection: string }>
  fields?: Array<Partial<Omit<FieldDefinition, 'relation'>> & { collection: string; field: string; source?: string }>
  relations?: Array<Partial<RelationDefinition> & { collection: string; field: string }>
  resources?: Partial<ResourceDefinitions>
}

export interface CompareSnapshotOptions {
  manifest: Manifest
  remote: DirectusSnapshot
  scope?: ComparisonScope
  expected?: { directus?: string; vendor?: string; projectId?: string }
  supplements?: ComparisonSupplements
  source?: { snapshot: DirectusSnapshot; idMap?: unknown }
  diffReport?: unknown
}

export interface ComparisonSummary {
  unchanged: number
  changed: number
  localOnly: number
  remoteOnly: number
  identityConflicts: number
  ambiguous: number
  unknown: number
}

export type ComparisonValue =
  | { state: 'value'; value: unknown }
  | { state: 'missing' | 'undeclared' | 'unknown' | 'redacted' }

export interface ComparisonIssue {
  resourceType: PlanResourceType | ResourceType
  key: string
  status: 'changed' | 'local-only' | 'remote-only' | 'identity-conflict' | 'ambiguous' | 'unknown'
  path?: Array<string | number>
  basis?: 'declared' | 'supplement' | 'source' | 'implicit'
  local?: ComparisonValue
  remote?: ComparisonValue
  source?: string
  risk: PlanRisk
  blocking: boolean
  reason?: string
}

export interface ComparisonReport {
  reportVersion: 1
  complete: boolean
  blocked: boolean
  manifestDigest: string
  scope: ResolvedComparisonScope
  summary: ComparisonSummary
  issues: ComparisonIssue[]
  diagnostics: SnapshotDiagnostic[]
}
