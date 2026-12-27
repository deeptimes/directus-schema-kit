import { DskError } from './errors.js'
import type { Manifest } from './types.js'

export function orderedCollections(collections: Manifest['collections']): Manifest['collections'] {
  const definitions = new Map(collections.map((item) => [item.collection, item]))
  const ordered: Manifest['collections'] = []
  const visited = new Set<string>()
  const visiting: string[] = []
  const visit = (name: string): void => {
    if (visited.has(name)) return
    if (visiting.includes(name)) {
      throw new DskError(`集合分组存在循环依赖: ${[...visiting, name].join(' -> ')}`, 'VALIDATION_ERROR')
    }
    const collection = definitions.get(name)!
    visiting.push(name)
    const parent = collection.meta.group
    if (parent !== null && parent !== undefined) {
      if (typeof parent !== 'string' || !parent) {
        throw new DskError(`集合 ${name} 的 meta.group 必须是非空集合名或 null`, 'VALIDATION_ERROR')
      }
      if (!definitions.has(parent)) {
        throw new DskError(`集合 ${name} 的父集合 ${parent} 不存在于 Manifest 中`, 'VALIDATION_ERROR')
      }
      visit(parent)
    }
    visiting.pop()
    visited.add(name)
    ordered.push(collection)
  }
  for (const collection of collections) visit(collection.collection)
  return ordered
}

// 本地写入只接受声明的业务集合。系统集合可作关系目标，系统扩展仅供离线比较。
export function validateSchemaTargets(manifest: Manifest, offline = false): string[] {
  const errors: string[] = []
  const names = new Set<string>()
  for (const row of manifest.collections) {
    if (typeof row.collection !== 'string' || !row.collection.trim()) errors.push('集合名称无效')
    else if (/^directus_/i.test(row.collection)) errors.push('禁止声明系统集合 ' + row.collection)
    else if (row.schema !== null) names.add(row.collection)
  }
  for (const row of [...manifest.fields, ...manifest.relations]) {
    if (offline && typeof row.collection === 'string' && row.collection.startsWith('directus_')) continue
    if (!names.has(row.collection)) errors.push('字段或关系的来源集合未声明或不是业务表 ' + row.collection)
  }
  return errors
}
