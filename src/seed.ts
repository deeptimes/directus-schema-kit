import { readFileSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Ajv } from 'ajv'
import { glob } from 'tinyglobby'
import { formatAjvErrors } from './config.js'
import { DskError } from './errors.js'
import { containsCredential, safeErrorMessage, sensitive, sensitiveValue } from './redaction.js'
import { isResourceId } from './resource-match.js'
import { seedJsonSchema } from './schemas.js'
import type { SeedBatch, SeedOperation, SeedResult } from './types.js'

export interface SeedReader {
  listItems(collection: string, options?: { fields?: string[]; limit?: number; offset?: number; filter?: Record<string, unknown> }): Promise<Array<Record<string, unknown>>>
}

export interface SeedWriter {
  createItem(collection: string, data: Record<string, unknown>): Promise<Record<string, unknown>>
  updateItem(collection: string, id: string | number, data: Record<string, unknown>): Promise<Record<string, unknown>>
}

export async function loadSeedBatches(pattern: string, baseDirectory: string): Promise<SeedBatch[]> {
  const files = await glob(pattern, { cwd: baseDirectory, absolute: true, onlyFiles: true })
  const ajv = new Ajv({ allErrors: true, strict: false })
  const validate = ajv.compile(seedJsonSchema)
  const batches: SeedBatch[] = []
  const errors: string[] = []
  for (const file of files.sort((a, b) => a.localeCompare(b, 'en'))) {
    try {
      const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (!validate(value)) {
        errors.push(...formatAjvErrors(validate.errors).map((item) => `${file}${item}`))
        continue
      }
      const batch = { ...(value as Omit<SeedBatch, 'file'>), file: normalizePath(path.relative(baseDirectory, file)) }
      errors.push(...validateBatch(batch))
      batches.push(batch)
    } catch {
      errors.push(`${file}: Seed 文件无法读取或 JSON 无效`)
    }
  }
  if (errors.length) throw new DskError('Seed 校验失败', 'VALIDATION_ERROR', errors)
  return batches
}

export function validateBatch(batch: SeedBatch): string[] {
  const errors: string[] = []
  if (!batch.upsertBy.length) errors.push(`${batch.file}: Seed 须声明自然键`)
  if (/^directus_/i.test(batch.collection)) errors.push(`${batch.file}: Seed 禁止写入系统集合`)
  if (!orderedReferences(batch)) errors.push(`${batch.file}: 引用 scope 存在循环依赖`)
  batch.items.forEach((row, index) => {
    const item = { ...batch.defaults, ...row }
    const input = (field: string) => {
      const from = batch.refs?.[field]?.from
      return from && Object.hasOwn(item, from) ? item[from] : item[field]
    }
    for (const field of batch.upsertBy) {
      const value = input(field)
      if (value == null) errors.push(`${batch.file}/items/${index}: 缺少自然键 ${field}`)
      else if (typeof value === 'object' || String(value).includes('\u0000')) errors.push(`${batch.file}/items/${index}: 自然键 ${field} 无效`)
    }
    for (const [target, reference] of Object.entries(batch.refs ?? {})) {
      const source = reference.from ?? target
      const value = item[source]
      if (value === null && !reference.nullable) errors.push(`${batch.file}/items/${index}: 引用 ${target} 不允许 null`)
      for (const scope of reference.scope ?? []) {
        if (input(scope) === undefined) errors.push(`${batch.file}/items/${index}: 引用 ${target} 缺少 scope ${scope}`)
      }
    }
  })
  return errors
}

// scope 可能使用另一条引用解析后的 ID，不能依赖 JSON 对象的键顺序。
function orderedReferences(batch: SeedBatch) {
  const pending = new Map(Object.entries(batch.refs ?? {}))
  const ordered: string[] = []
  while (pending.size) {
    const next = [...pending].find(([, ref]) => !ref.scope?.some(field => pending.has(field)))
    if (!next) return
    ordered.push(next[0])
    pending.delete(next[0])
  }
  return ordered
}

export async function runSeeds(options: {
  batches: SeedBatch[]
  mode: 'dry-run' | 'plan' | 'apply'
  reader?: SeedReader
  writer?: SeedWriter
}): Promise<SeedResult> {
  if (!['dry-run', 'plan', 'apply'].includes(options.mode)) throw new DskError('Seed mode 无效', 'CONFIG_ERROR')
  const errors = options.batches.flatMap(validateBatch)
  if (errors.length) throw new DskError('Seed 校验失败', 'VALIDATION_ERROR', errors)
  const summary = { create: 0, update: 0, unchanged: 0 }
  const operations: SeedOperation[] = []
  const total = options.batches.reduce((count, batch) => count + batch.items.length, 0)
  if (options.mode === 'dry-run') return { seedVersion: 1, mode: 'dry-run', status: 'success', batches: options.batches.length, items: total, summary, operations }
  if (!options.reader) throw new DskError('Seed plan 缺少 reader', 'CONFIG_ERROR')
  if (options.mode === 'apply' && !options.writer) throw new DskError('Seed apply 缺少 writer', 'CONFIG_ERROR')

  // 每个已读集合只维护一份视图。计划项和已写入项按 ID 替换旧行，不能遮住同名的另一条记录。
  const collections = new Map<string, Map<string | number, Row>>()
  const result = { seedVersion: 1 as const, mode: options.mode, batches: options.batches.length, items: total, summary, operations }
  for (const batch of options.batches) {
    let reportKey = ''
    try {
      const targets = orderedReferences(batch)!
      const rows = collections.get(batch.collection) ?? await loadAll(options.reader, batch.collection)
      collections.set(batch.collection, rows)
      const index = new Map<string, Row>()
      for (const item of rows.values()) {
        const key = itemKey(batch.upsertBy, item)
        if (index.has(key)) throw new Error('实例自然键重复，无法唯一定位 Seed 记录')
        index.set(key, item)
      }
      for (const source of batch.items) {
        const initial = { ...batch.defaults, ...source }
        reportKey = batch.upsertBy.some(field => targets.includes(field) || hidden(field, initial))
          ? '[REDACTED]' : itemKey(batch.upsertBy, initial)
        const data = await resolveReferences(batch, targets, initial, options.reader, collections)
        const key = itemKey(batch.upsertBy, data)
        const current = index.get(key)
        const action = !current ? 'create' : hasChanges(current, data) ? 'update' : 'unchanged'
        reportKey = batch.upsertBy.some(field => hidden(field, data)) ? '[REDACTED]' : key
        const preview = Object.fromEntries(Object.entries(data).map(([field, value]) => [field, hidden(field, data) ? '[REDACTED]' : value]))
        operations.push({ collection: batch.collection, key: reportKey, action, data: preview, ...(current ? { id: current.id as string | number } : {}) })
        summary[action]++
        if (action === 'unchanged') continue
        const saved = options.mode === 'plan'
          ? { id: current?.id ?? `__dsk_seed_plan__:${operations.length}` }
          : current
            ? await options.writer!.updateItem(batch.collection, current.id as string | number, data)
            : await options.writer!.createItem(batch.collection, data)
        const id = saved?.id ?? current?.id
        if (!isResourceId(id) || (current ? id !== current.id : rows.has(id))) {
          throw new Error('Seed 写入后主键缺失或不一致，请重新读取实例并核对结果')
        }
        const registered = { ...current, ...data, ...saved, id }
        rows.set(id, registered)
        index.set(key, registered)
      }
    } catch (error) {
      return { ...result, status: 'failed', failure: { collection: batch.collection, key: reportKey, message: safeErrorMessage(error) } }
    }
  }
  return { ...result, status: 'success' }
}

type Row = Record<string, unknown>

function hidden(field: string, data: Row): boolean {
  return sensitive.test(field) || sensitiveValue(field, data) || containsCredential(data[field])
}

async function resolveReferences(batch: SeedBatch, targets: string[], source: Row, reader: SeedReader, collections: Map<string, Map<string | number, Row>>): Promise<Row> {
  const result = { ...source }
  for (const target of targets) {
    const reference = batch.refs![target]!
    const from = reference.from ?? target
    const value = source[from]
    if (value === undefined) continue
    if (from !== target && !reference.keepSource) delete result[from]
    if (value === null) {
      if (!reference.nullable) throw new Error(`引用 ${batch.collection}.${target} 不允许 null`)
      result[target] = null
      continue
    }
    const filter: Row = { [reference.field ?? 'slug']: value }
    for (const scope of reference.scope ?? []) {
      if (result[scope] === undefined) throw new Error(`引用 ${target} 缺少 scope ${scope}`)
      filter[scope] = result[scope]
    }
    const rows = collections.get(reference.collection)
    const matches = rows
      ? [...rows.values()].filter(row => Object.entries(filter).every(([field, expected]) => row[field] === expected))
      : [...(await loadAll(reader, reference.collection, filter)).values()]
    const path = `${batch.collection}.${target} -> ${reference.collection}`
    if (!matches.length) throw new Error(`引用不存在: ${path}`)
    if (matches.length !== 1) throw new Error(`引用不唯一: ${path}`)
    result[target] = matches[0]!.id
  }
  return result
}

async function loadAll(reader: SeedReader, collection: string, filter?: Row): Promise<Map<string | number, Row>> {
  const rows = new Map<string | number, Row>()
  for (;;) {
    const page = await reader.listItems(collection, {
      offset: rows.size, ...(filter ? { filter, fields: ['id'], limit: 2 } : { fields: ['*'], limit: 100 }),
    })
    if (!page.length) return rows
    for (const row of page) {
      if (!isResourceId(row.id) || rows.has(row.id)) throw new Error('Seed 分页主键缺失或重复')
      rows.set(row.id, row)
      if (filter && rows.size > 1) return rows
    }
  }
}

function itemKey(fields: string[], item: Record<string, unknown>): string {
  return fields.map((field) => {
    const value = item[field]
    if (value === undefined || value === null) throw new Error(`缺少自然键 ${field}`)
    if (typeof value === 'object' || String(value).includes('\u0000')) throw new Error(`自然键 ${field} 无效`)
    return String(value)
  }).join('\u0000')
}

function hasChanges(current: Record<string, unknown>, target: Record<string, unknown>): boolean {
  return Object.entries(target).some(([key, value]) => !isDeepStrictEqual(current[key], value))
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
}
