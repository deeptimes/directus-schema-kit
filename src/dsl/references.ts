import type { EnvReference, ResourceReference, SystemResourceKey, SystemResourceReference } from '../types.js'

const referencePattern = /^[a-zA-Z][a-zA-Z0-9_.-]*$/

export function env(name: string): EnvReference {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) {
    throw new Error(`无效的环境变量名: ${name}`)
  }
  return { $env: name }
}

export function ref(key: string): ResourceReference {
  if (!referencePattern.test(key)) {
    throw new Error(`无效的资源引用: ${key}`)
  }
  return { $ref: key }
}

export function systemRef(key: SystemResourceKey): SystemResourceReference {
  if (key !== 'policies.public') {
    throw new Error(`不支持的系统资源引用: ${String(key)}`)
  }
  return { $system: key }
}

// DSL 标记只占用一个键。普通 JSON 中的同名属性不能遮住相邻的嵌套声明。
export function isMarker(value: object): value is ResourceReference | EnvReference | { $system: string } {
  const keys = Object.keys(value)
  if (keys.length !== 1) return false
  const key = keys[0]!
  return ['$ref', '$env', '$system'].includes(key) && typeof (value as Record<string, unknown>)[key] === 'string'
}

export function collectMarkers(value: unknown): { refs: string[]; env: string[]; systems: string[] } {
  const result = { refs: [] as string[], env: [] as string[], systems: [] as string[] }
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) return item.forEach(visit)
    if (!item || typeof item !== 'object') return
    if (!isMarker(item)) return Object.values(item).forEach(visit)
    if ('$ref' in item) result.refs.push(item.$ref)
    else if ('$env' in item) result.env.push(item.$env)
    else result.systems.push(item.$system)
  }
  visit(value)
  return result
}
