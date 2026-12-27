import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { Ajv } from 'ajv'
import { loadSeedBatches } from './seed.js'
import { validateConditions } from './conditions.js'
import { object, orderedDefinitions } from './resource-match.js'
import { validateFolders, validatePermissionChain, validatePresets, validateResourceReferences, validateSettings, validateTranslations } from './resource-validation.js'
import { formatAjvErrors } from './config.js'
import { DskError } from './errors.js'
import { orderedCollections, validateSchemaTargets } from './collections.js'
import { calculateSourceDigest, sourceFiles } from './manifest.js'
import { manifestJsonSchema } from './schemas.js'
import type { DskConfig, Manifest } from './types.js'

const validateManifestSchema = new Ajv({ allErrors: true, strict: false }).compile(manifestJsonSchema)

export function validateManifest(
  manifest: Manifest, config: Pick<DskConfig, 'env' | 'validation'>, supplementalRelations?: ReadonlySet<string>,
): string[] {
  const errors: string[] = []
  const validate = validateManifestSchema
  if (!validate(manifest)) {
    errors.push(...formatAjvErrors(validate.errors).map((item) => `manifest${item}`))
    if (!object(manifest?.resources)) return errors
    if (Array.isArray(manifest.resources?.folders)) errors.push(...validateFolders(manifest.resources.folders))
    if (Array.isArray(manifest.resources?.presets)) errors.push(...validatePresets(manifest.resources.presets))
    const { roles, policies, access, permissions } = manifest.resources
    if ([roles, policies, access, permissions].every(Array.isArray)) {
      errors.push(...validatePermissionChain(manifest.resources))
    }
    if (Array.isArray(manifest.resources?.settings)) errors.push(...validateSettings(manifest.resources.settings))
    if (Array.isArray(manifest.resources?.translations)) errors.push(...validateTranslations(manifest.resources.translations))
    return errors
  }

  errors.push(...validateSchemaTargets(manifest, supplementalRelations !== undefined))
  for (const collection of manifest.collections) {
    if (!object(collection.meta) || (collection.schema !== null && !object(collection.schema))) errors.push('集合 meta 或 schema 无效')
  }
  for (const field of manifest.fields) {
    if (!object(field.meta) || typeof field.field !== 'string' || !field.field.trim() || typeof field.type !== 'string' || !field.type.trim()
      || (field.type === 'alias' ? field.schema !== null : !object(field.schema))) {
      errors.push('字段名称、类型、meta 或 schema 无效')
    }
  }
  for (const relation of manifest.relations) {
    if (typeof relation.field !== 'string' || !relation.field.trim()
      || (relation.related_collection !== null && (typeof relation.related_collection !== 'string' || !relation.related_collection.trim()))
      || (relation.schema != null && !object(relation.schema))) errors.push('关系字段、目标集合或 schema 无效')
  }
  if (errors.length) return errors

  collectDefinitionDuplicates(manifest.collections, (item) => item.collection, '集合', errors)
  collectDefinitionDuplicates(manifest.fields, (item) => `${item.collection}.${item.field}`, '字段', errors)
  collectDefinitionDuplicates(manifest.relations, (item) => `${item.collection}.${item.field}`, '关系', errors)
  for (const [type, definitions] of Object.entries(manifest.resources)) {
    collectDefinitionDuplicates(definitions, (item) => item.key, `${type} 资源`, errors)
  }
  errors.push(...validateFolders(manifest.resources.folders))
  errors.push(...validatePresets(manifest.resources.presets))
  errors.push(...validatePermissionChain(manifest.resources))
  errors.push(...validateSettings(manifest.resources.settings))
  errors.push(...validateTranslations(manifest.resources.translations ?? []))
  for (const field of manifest.fields) {
    if (field.meta && Object.hasOwn(field.meta, 'conditions')) {
      errors.push(...validateConditions(field.meta.conditions, `${field.source}: ${field.collection}.${field.field}.meta.conditions`))
    }
  }
  errors.push(...validateResourceReferences(manifest.resources, config.env?.allowedVariables ?? []))
  try {
    orderedDefinitions(manifest.resources)
  } catch (error) {
    if (!(error instanceof DskError)) throw error
    errors.push(error.message)
  }
  try {
    orderedCollections(manifest.collections)
  } catch (error) {
    if (!(error instanceof DskError)) throw error
    errors.push(error.message)
  }

  const collections = new Set(manifest.collections.map((item) => item.collection))
  for (const collection of manifest.collections.filter((item) => item.schema !== null)) {
    const primaryKeys = manifest.fields.filter((item) => item.collection === collection.collection && item.schema?.is_primary_key)
    if (primaryKeys.length !== 1) errors.push(`集合 ${collection.collection} 必须且只能有一个主键，当前为 ${primaryKeys.length} 个`)
  }
  for (const relation of manifest.relations) {
    // 系统集合本身不在 d6s 定义中，只有离线检查显式补充的关系可使用它作为来源。
    const extension = supplementalRelations?.has(`${relation.collection}.${relation.field}`) && relation.collection.startsWith('directus_')
    if (!extension && !collections.has(relation.collection)) errors.push(`关系 ${relation.collection}.${relation.field} 的来源集合不存在`)
    const relationField = manifest.fields.find((item) => item.collection === relation.collection && item.field === relation.field)
    if (!relationField) errors.push(`关系 ${relation.collection}.${relation.field} 缺少来源字段`)
    if (relation.related_collection !== null && !collections.has(relation.related_collection) && !relation.related_collection.startsWith('directus_')) {
      errors.push(`关系 ${relation.collection}.${relation.field} 的目标集合 ${relation.related_collection} 不存在`)
    }
    validateRelation(manifest, relation, errors)
  }
  if (config.validation?.requireChineseTranslations) {
    for (const item of manifest.fields) {
      if (!Array.isArray(item.meta.translations) || !item.meta.translations.some(translation =>
        translation?.language === 'zh-CN' && typeof translation.translation === 'string' && translation.translation.trim())) {
        errors.push(`字段 ${item.collection}.${item.field} 缺少 zh-CN 翻译`)
      }
    }
  }
  return errors
}

function validateRelation(manifest: Manifest, relation: Manifest['relations'][number], errors: string[]): void {
  const name = `${relation.collection}.${relation.field}`
  const meta = relation.meta ?? {}
  if (meta.many_collection !== relation.collection || meta.many_field !== relation.field) {
    errors.push(`关系 ${name} 的 meta.many_collection/many_field 与来源字段不一致`)
  }
  if (relation.related_collection === null) {
    if (!meta.one_collection_field) errors.push(`M2A 关系 ${name} 缺少 meta.one_collection_field`)
    if (!meta.one_allowed_collections?.length) errors.push(`M2A 关系 ${name} 缺少 meta.one_allowed_collections`)
    if (meta.one_collection_field && !hasField(manifest, relation.collection, meta.one_collection_field)) {
      errors.push(`M2A 关系 ${name} 的 collection discriminator 字段不存在: ${relation.collection}.${meta.one_collection_field}`)
    }
  } else if (meta.one_collection !== relation.related_collection) {
    errors.push(`关系 ${name} 的 meta.one_collection 与 related_collection 不一致`)
  }
  if (meta.one_field) {
    const oneCollection = relation.related_collection ?? meta.one_collection
    const alias = oneCollection ? manifest.fields.find((item) => item.collection === oneCollection && item.field === meta.one_field) : undefined
    if (!alias || alias.type !== 'alias' || alias.schema !== null) errors.push(`关系 ${name} 引用的 alias 字段无效: ${oneCollection ?? 'null'}.${meta.one_field}`)
  }
  if (meta.junction_field && !hasField(manifest, relation.collection, meta.junction_field)) {
    errors.push(`关系 ${name} 的 junction_field 不存在: ${relation.collection}.${meta.junction_field}`)
  }
  if (meta.junction_field) {
    const reciprocal = manifest.relations.find((item) => item.collection === relation.collection && item.field === meta.junction_field)
    if (!reciprocal) {
      errors.push(`关系 ${name} 的 junction relation 不存在: ${relation.collection}.${meta.junction_field}`)
    } else if (reciprocal.meta?.junction_field !== relation.field) {
      errors.push(`关系 ${name} 与 ${reciprocal.collection}.${reciprocal.field} 的 junction_field 必须互相引用`)
    }
  }
  if (meta.sort_field && !hasField(manifest, relation.collection, meta.sort_field)) {
    errors.push(`关系 ${name} 的 sort_field 不存在: ${relation.collection}.${meta.sort_field}`)
  }
}

function hasField(manifest: Manifest, collection: string, field: string): boolean {
  return manifest.fields.some((item) => item.collection === collection && item.field === field)
}

interface WorkspaceOptions {
  config: DskConfig
  configDirectory: string
  projectRoot: string
}

export async function readValidatedManifest(options: WorkspaceOptions): Promise<Manifest> {
  const manifestPath = path.resolve(options.configDirectory, options.config.paths.manifest)
  if (!existsSync(manifestPath)) throw new DskError(`Manifest 不存在: ${manifestPath}`, 'VALIDATION_ERROR', ['请先运行 dsk build'])
  let manifest: Manifest
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const version = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).manifestVersion : undefined
    if (version !== 1) {
      throw new DskError(`不支持的 Manifest 版本: ${String(version)}`, 'VALIDATION_ERROR', ['当前仅支持 Manifest V1；请运行 dsk build 重新生成'])
    }
    manifest = parsed as Manifest
  } catch (error) {
    if (error instanceof DskError) throw error
    throw new DskError(`Manifest 不是有效 JSON: ${manifestPath}`, 'VALIDATION_ERROR')
  }

  const errors = validateManifest(manifest, options.config)
  const files = await sourceFiles(options.config, options.configDirectory)
  const digest = calculateSourceDigest(files, options.projectRoot)
  if (manifest.source?.digest !== digest) errors.push('Manifest 已过期，DSL 源码与上次 build 不一致；请运行 dsk build')

  if (errors.length > 0) throw new DskError('工作区校验失败', 'VALIDATION_ERROR', errors)
  return manifest
}

export async function validateWorkspace(options: WorkspaceOptions): Promise<{ manifest: Manifest; seedFiles: number }> {
  const manifest = await readValidatedManifest(options)
  const batches = await loadSeedBatches(options.config.paths.seeds, options.configDirectory)
  return { manifest, seedFiles: batches.length }
}

function collectDefinitionDuplicates<T extends { source?: string }>(items: T[], key: (item: T) => string, label: string, errors: string[]): void {
  const sources = new Map<string, string[]>()
  for (const item of items) {
    const value = key(item)
    const current = sources.get(value) ?? []
    current.push(item.source ?? 'unknown')
    sources.set(value, current)
  }
  for (const [value, definitions] of sources) {
    if (definitions.length > 1) errors.push(`${label}重复定义: ${value}（${definitions.join('、')}）`)
  }
}
