import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createJiti } from 'jiti'
import { glob } from 'tinyglobby'
import { safeErrorMessage } from './redaction.js'
import { DskError } from './errors.js'
import { expandRelationBlueprint } from './dsl/expand.js'
import type { CollectionDefinition, DskConfig, Manifest, ResourceDefinition, ResourceType, SchemaDefinition } from './types.js'

const resourceTypes: ResourceType[] = ['settings', 'folders', 'roles', 'policies', 'access', 'permissions', 'presets', 'translations']

export async function sourceFiles(config: DskConfig, configDirectory: string): Promise<string[]> {
  const patterns = [config.paths.schemaSource, config.paths.resourceSource]
  const files = await glob(patterns, { cwd: configDirectory, absolute: true, onlyFiles: true, followSymbolicLinks: false })
  return [...new Set(files.map((file) => path.resolve(file)))].sort((a, b) => a.localeCompare(b, 'en'))
}

export function calculateSourceDigest(files: string[], projectRoot: string): string {
  const hash = createHash('sha256')
  for (const file of files) {
    const relative = normalizePath(path.relative(projectRoot, file))
    hash.update(relative)
    hash.update('\0')
    hash.update(readFileSync(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}

export async function compileManifest(options: {
  config: DskConfig
  configDirectory: string
  projectRoot: string
  packageVersion: string
}): Promise<Manifest> {
  const files = await sourceFiles(options.config, options.configDirectory)
  if (files.length === 0) {
    throw new DskError('没有找到 Schema DSL 或 Resource DSL 文件', 'BUILD_ERROR', ['请检查 dsk/config.json 中的 paths 配置'])
  }

  // DSL 可以直接访问进程环境。阻止常用凭据被误用为字面值，不读取项目 .env 或解析 env()。
  const names = ['ADMIN_TOKEN', 'ADMIN_PASSWORD', 'DB_PASSWORD', 'SECRET', 'LICENSE_KEY',
    ...(options.config.env?.allowedVariables ?? []).filter(name => /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/.test(name))]
  const secrets = [...new Set(names.map(name => process.env[name]).filter((value): value is string => !!value))]
  const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false, fsCache: false })
  const definitions: Array<SchemaDefinition & { source: string }> = []

  for (const file of files) {
    let exported: unknown
    try {
      exported = await jiti.import(file, { default: true })
    } catch (error) {
      const message = safeErrorMessage(error)
      throw new DskError(`加载 DSL 失败: ${normalizePath(path.relative(options.projectRoot, file))}`, 'BUILD_ERROR',
        secrets.some(value => message.includes(value)) ? [] : [message])
    }
    const relative = normalizePath(path.relative(options.projectRoot, file))
    definitions.push({ ...normalizeDefinitions(exported, relative), source: relative })
  }

  const collections: Manifest['collections'] = []
  const fields: Manifest['fields'] = []
  const relations: Manifest['relations'] = []
  const resources: Manifest['resources'] = {
    settings: [], folders: [], roles: [], policies: [], access: [], permissions: [], presets: [], translations: [],
  }

  for (const unit of definitions.sort((a, b) => a.source.localeCompare(b.source, 'en'))) {
    for (const definition of [...(unit.groups ?? []), ...(unit.collections ?? [])]) {
      const normalizedCollection = { ...definition, source: unit.source, fields: [] }
      collections.push(normalizedCollection)
      for (const sourceField of definition.fields) {
        const { relation, ...plainField } = sourceField
        fields.push({ ...plainField, collection: definition.collection, source: unit.source })
        if (relation) {
          relations.push({
            collection: definition.collection, field: sourceField.field, ...relation,
            meta: { many_collection: definition.collection, many_field: sourceField.field, ...relation.meta }, source: unit.source,
          })
        }
      }
    }
    for (const blueprint of unit.relations ?? []) {
      const expanded = expandRelationBlueprint(blueprint)
      collections.push(...expanded.collections.map((item) => ({ ...item, fields: [], source: unit.source })))
      fields.push(...expanded.fields.map((item) => ({ ...item, source: unit.source })))
      relations.push(...expanded.relations.map((item) => ({ ...item, source: unit.source })))
    }
    for (const definition of unit.resources ?? []) {
      resources[definition.type]!.push({ ...definition, source: unit.source })
    }
  }

  const relativeFiles = files.map((file) => normalizePath(path.relative(options.projectRoot, file)))
  const manifest = sortDeep<Manifest>({
    manifestVersion: 1,
    generator: { name: '@deeptimes/directus-schema-kit', version: options.packageVersion },
    source: { algorithm: 'sha256', digest: calculateSourceDigest(files, options.projectRoot), files: relativeFiles },
    collections,
    fields,
    relations: relations.map(completeRelation),
    resources,
  })
  if (secrets.length && hasSecret([manifest.collections, manifest.fields, manifest.relations, manifest.resources], secrets)) {
    throw new DskError('Manifest 包含已知的环境凭据，请移除明文并检查 DSL', 'BUILD_ERROR')
  }
  return manifest
}

// 短凭据只匹配完整字符串值，避免把常见属性名和任意文本片段当成泄露。
function hasSecret(value: unknown, secrets: string[]): boolean {
  if (typeof value === 'string') return secrets.some(secret => value === secret || (secret.length >= 12 && value.includes(secret)))
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) =>
    secrets.some(secret => secret.length >= 12 && key.includes(secret)) || hasSecret(child, secrets))
}

function completeRelation(relation: Manifest['relations'][number]): Manifest['relations'][number] {
  return {
    ...relation,
    meta: {
      many_collection: relation.collection,
      many_field: relation.field,
      one_collection: relation.related_collection,
      one_field: null,
      one_collection_field: null,
      one_allowed_collections: null,
      junction_field: null,
      sort_field: null,
      one_deselect_action: relation.schema?.on_delete === 'CASCADE' ? 'delete' : 'nullify',
      ...relation.meta,
    },
  }
}

function normalizeDefinitions(value: unknown, source: string): SchemaDefinition {
  const values = Array.isArray(value) ? value : [value]
  const result: SchemaDefinition = { collections: [], groups: [], relations: [], resources: [] }

  for (const item of values) {
    if (!item || typeof item !== 'object') throw new DskError(`${source} 的默认导出必须是 DSL 定义`, 'BUILD_ERROR')
    const candidate = item as Record<string, unknown>
    if (Object.keys(candidate).length === 0 || Array.isArray(candidate.collections) || Array.isArray(candidate.groups) || Array.isArray(candidate.relations) || Array.isArray(candidate.resources)) {
      const definition = item as SchemaDefinition
      result.collections?.push(...(definition.collections ?? []))
      result.groups?.push(...(definition.groups ?? []))
      result.relations?.push(...(definition.relations ?? []))
      result.resources?.push(...(definition.resources ?? []))
    } else if (typeof candidate.collection === 'string' && Array.isArray(candidate.fields)) {
      if (candidate.schema === null) result.groups?.push(item as CollectionDefinition & { schema: null })
      else result.collections?.push(item as CollectionDefinition)
    } else if (resourceTypes.includes(candidate.type as ResourceType) && typeof candidate.key === 'string') {
      result.resources?.push(item as ResourceDefinition)
    } else {
      throw new DskError(`${source} 包含无法识别的 DSL 定义`, 'BUILD_ERROR')
    }
  }
  return result
}

function sortDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortDeep) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([key, item]) => [key, sortDeep(item)])) as T
  }
  return value
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
}
