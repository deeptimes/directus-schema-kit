import type { ResourceRecord as Row } from './types.js'

export const sensitive = /secret|pass(?:word|[\s._-]*phrase)|token|license|(?:api|private|access)[\s._-]*key|connection[\s._-]*string|authorization|authentication|auth$|headers?$|credentials?|cookies?|ip_access|email/i

export function sensitiveValue(key: string, local: Row, remote?: Row): boolean {
  return key === 'value' && [local.name, local.key, remote?.name, remote?.key]
    .some(value => typeof value === 'string' && sensitive.test(value))
}

// 允许普通多行翻译和链接。检查备注、序列化 JSON 以及 URL 中的嵌套参数名。
export function credentialText(text: string): boolean {
  if (/bearer\s|:\/\/[^/\s]*@|[a-z0-9]{32,}/i.test(text)) return true
  const normalized = text.replace(/%5b/gi, '[').replace(/%5d/gi, ']').replace(/%20|\+/gi, ' ')
  for (const [, key] of normalized.matchAll(/(?<![\w.-])((?:(?:api|private|access|connection|pass)\s+)?[\w.-]+)['"\]]*(?:\[\d*\])*\s*[:=]/gi)) {
    if (sensitive.test(key!)) return true
  }
  return false
}

// CLI 以整个属性作为差异单元，任一子项敏感时隐藏两端的整个属性。
export function containsCredential(value: unknown): boolean {
  if (typeof value === 'string') return credentialText(value)
  if (Array.isArray(value)) return value.some(containsCredential)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) =>
    sensitive.test(key) || sensitiveValue(key, value as Row) || containsCredential(child))
}
