import { isResourceId } from './resource-match.js'
import { DskError } from './errors.js'
import { isSupportedDirectusVersion } from './project.js'
import { containsCredential, credentialText } from './redaction.js'
import type { CollectionDefinition, DirectusState, FieldDefinition, RelationDefinition, ResourceRecord } from './types.js'

interface DirectusResponse<T> { data: T; meta?: { filter_count?: number } }

export const systemEndpoints: Record<string, string> = {
  directus_users: 'users', directus_roles: 'roles', directus_policies: 'policies', directus_access: 'access',
  directus_permissions: 'permissions', directus_presets: 'presets', directus_files: 'files', directus_folders: 'folders',
  directus_deployments: 'deployments', directus_shares: 'shares', directus_flows: 'flows', directus_operations: 'operations', directus_dashboards: 'dashboards',
  directus_panels: 'panels', directus_notifications: 'notifications', directus_activity: 'activity',
  directus_revisions: 'revisions', directus_versions: 'versions', directus_comments: 'comments',
}

export class IncompletePermissionsError extends DskError {
  constructor(readonly expected: number | undefined, readonly received: number) {
    super('权限记录未完整返回，请检查 Directus 许可或 API 查询限制', 'CONNECTION_ERROR')
  }
}

export class DirectusReader {
  constructor(
    private readonly url: string,
    private readonly token?: string,
    private readonly timeoutMs = 10_000,
    private readonly fetcher: typeof fetch = globalThis.fetch,
  ) {}

  async readState(): Promise<DirectusState> {
    const [collections, fields, relations] = await Promise.all([
      this.get<DirectusState['collections']>('/collections'),
      this.get<DirectusState['fields']>('/fields'),
      this.readRelations(),
    ])
    assertIdentities(collections, 'collections')
    assertIdentities(fields, 'fields')
    return { collections, fields, relations }
  }

  async readRelations(): Promise<DirectusState['relations']> {
    const rows = await this.get<DirectusState['relations']>('/relations')
    const named = (value: unknown) => typeof value === 'string' && value.length > 0
    if (rows.some(row => !named(row?.collection) || !named(row.field) || (row.related_collection !== null && !named(row.related_collection)))) {
      throw new DskError('Directus 返回的关系缺少集合或字段信息', 'CONNECTION_ERROR')
    }
    assertIdentities(rows, 'relations')
    return rows
  }

  async listItems(collection: string, options: { fields?: string[]; limit?: number; offset?: number; filter?: Record<string, unknown> } = {}): Promise<Array<Record<string, unknown>>> {
    const params = new URLSearchParams()
    params.set('fields', (options.fields ?? ['*']).join(','))
    params.set('limit', String(options.limit ?? 100))
    params.set('offset', String(options.offset ?? 0))
    if (options.offset !== undefined) params.set('sort', 'id')
    for (const [field, value] of Object.entries(options.filter ?? {})) {
      if (value === null) params.set(`filter[${field}][_null]`, 'true')
      else params.set(`filter[${field}][_eq]`, String(value))
    }
    return this.get<Array<Record<string, unknown>>>(`/items/${encodeURIComponent(collection)}?${params}`)
  }

  async listSystemResource(endpoint: string): Promise<Array<Record<string, unknown>>> {
    if (endpoint === 'settings') return [await this.readObject('settings')]
    if (endpoint === 'permissions') return this.listStoredPermissions()
    return this.listAll(endpoint)
  }

  async readObject(endpoint: string, fields = '*'): Promise<Record<string, unknown>> {
    const data = await this.getData<unknown>(`/${endpoint}?${new URLSearchParams({ fields })}`)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new DskError(`Directus ${endpoint} 返回了无效对象`, 'CONNECTION_ERROR')
    return data as Record<string, unknown>
  }

  async hasReference(endpoint: string, field: string, id: string | number): Promise<boolean> {
    // 只查外键，业务 singleton 可能返回对象而非列表，按实际过滤总数核实。
    const query = new URLSearchParams({ [`filter[${field}][_eq]`]: String(id), fields: field, limit: '1' })
    const business = endpoint.startsWith('items/')
    if (business) query.set('meta', 'filter_count')
    const result = await this.getPayload<ResourceRecord | ResourceRecord[]>(`/${endpoint}?${query}`).catch(() => null)
    const rows = result?.data
    if (business && rows && typeof rows === 'object') {
      const count = result?.meta?.filter_count
      if (count === 0 && (Array.isArray(rows) ? !rows.length : rows[field] !== id)) return false
      if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) return true
    } else if (Array.isArray(rows) && rows.every(row => row?.[field] === id)) {
      return rows.length > 0
    }
    throw new DskError(`无法核对 ${endpoint}.${field} 的引用`, 'CONNECTION_ERROR')
  }

  async listAll(endpoint: string, primaryKey = 'id', fields = '*'): Promise<Array<Record<string, unknown>>> {
    const rows: Array<Record<string, unknown>> = []
    const seen = new Set<string>()
    for (;;) {
      const query = new URLSearchParams({ limit: '100', offset: String(rows.length), sort: primaryKey, fields })
      const page = await this.get<Array<Record<string, unknown>>>(`/${endpoint}?${query}`)
      if (!page.length) return rows
      for (const row of page) {
        const id = row[primaryKey]
        if (!isResourceId(id) || seen.has(String(id))) throw new DskError(`Directus ${endpoint} 分页不完整或主键重复`, 'CONNECTION_ERROR')
        seen.add(String(id))
        rows.push(row)
      }
    }
  }

  async readSingletonItems(collection: string, primaryKey: string, fields: string): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ fields, meta: 'filter_count' })
    const payload = await this.getPayload<Record<string, unknown>>(`/items/${encodeURIComponent(collection)}?${query}`)
    if (payload.meta?.filter_count === 0) return []
    const row = payload.data
    if (payload.meta?.filter_count !== 1 || !row || Array.isArray(row) || (typeof row[primaryKey] !== 'string' && typeof row[primaryKey] !== 'number')) {
      throw new DskError(`singleton ${collection} 记录未完整返回，拒绝清理`, 'CONNECTION_ERROR')
    }
    return [row]
  }

  async listStoredPermissions(): Promise<Array<Record<string, unknown>>> {
    // Directus 会附加 system:true 且无主键的虚拟 App 权限；过滤后核对数据库总数，防止许可过滤静默遗漏。
    const params = new URLSearchParams({ limit: '-1', sort: 'id', 'filter[id][_nnull]': 'true', meta: 'filter_count' })
    const payload = await this.getPayload<Array<Record<string, unknown>>>(`/permissions?${params}`)
    const rows = Array.isArray(payload.data) ? payload.data.filter((row) => !(row.system === true && row.id === undefined)) : null
    if (!rows || payload.meta?.filter_count !== rows.length || rows.some((row) => !Number.isInteger(row.id)) || new Set(rows.map((row) => row.id)).size !== rows.length) {
      throw new IncompletePermissionsError(payload.meta?.filter_count, rows?.length ?? 0)
    }
    return rows
  }

  async getCustomPermissionRulesEnabled(): Promise<boolean> {
    const info = await this.getData<{ version?: string }>('/server/info')
    if (!isSupportedDirectusVersion(info.version)) throw new DskError('未知或不支持的 Directus 服务版本', 'CONNECTION_ERROR')
    const license = await this.getData<{
      entitlements?: { custom_permission_rules_enabled?: { default?: boolean; override?: boolean } }
    }>('/license')
    const capability = license.entitlements?.custom_permission_rules_enabled
    const enabled = capability?.override ?? capability?.default
    if (typeof enabled !== 'boolean') throw new DskError('Directus 未返回自定义权限规则许可信息', 'CONNECTION_ERROR')
    return enabled
  }

  private async get<T>(pathname: string): Promise<T> {
    const data = await this.getData<T>(pathname)
    if (!Array.isArray(data) || data.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new DskError(`Directus ${pathname.split('?')[0]} 返回了无效数据`, 'CONNECTION_ERROR')
    return data
  }

  private async getData<T>(pathname: string): Promise<T> {
    return (await this.getPayload<T>(pathname)).data
  }

  private async getPayload<T>(pathname: string): Promise<DirectusResponse<T>> {
    assertPath(pathname)
    const [endpoint, query] = pathname.split('?')
    const filtered = query?.includes('filter%5B')
    let response: Response
    try {
      response = await this.fetcher(`${this.url}${pathname}`, {
        method: 'GET', redirect: 'manual',
        headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new DskError(`读取 Directus ${endpoint} 失败`, 'CONNECTION_ERROR', filtered ? [] : [redact(error instanceof Error ? error.message : String(error), this.token)])
    }
    if (!response.ok) {
      const message = filtered ? null : await safeResponseMessage(response)
      throw new DskError(`读取 Directus ${endpoint} 失败: HTTP ${response.status}`, 'CONNECTION_ERROR', message ? [redact(message, this.token)] : [])
    }
    const payload = await response.json().catch(() => null) as DirectusResponse<T> | null
    if (!payload || Object.hasOwn(payload, 'errors') || payload.data == null) throw new DskError(`Directus ${endpoint} 返回了无效数据`, 'CONNECTION_ERROR')
    return payload
  }
}

export class DirectusWriter {
  constructor(
    private readonly url: string,
    private readonly token?: string,
    private readonly timeoutMs = 15_000,
    private readonly maxAttempts = 3,
    private readonly fetcher: typeof fetch = globalThis.fetch,
    private readonly sleeper: (milliseconds: number) => Promise<void> = sleep,
  ) {}

  createCollection(definition: CollectionDefinition, primaryField?: FieldDefinition): Promise<void> {
    return this.request('/collections', 'POST', {
      collection: definition.collection,
      meta: definition.meta,
      schema: definition.schema,
      fields: primaryField ? [stripField(primaryField)] : [],
    })
  }

  updateCollection(collection: string, meta: Record<string, unknown>): Promise<void> {
    return this.request(`/collections/${encodeURIComponent(collection)}`, 'PATCH', { meta })
  }

  createField(collection: string, definition: FieldDefinition): Promise<void> {
    return this.request(`/fields/${encodeURIComponent(collection)}`, 'POST', stripField(definition))
  }

  updateField(collection: string, field: string, patch: { meta?: Record<string, unknown>; schema?: Record<string, unknown> }): Promise<void> {
    return this.request(`/fields/${encodeURIComponent(collection)}/${encodeURIComponent(field)}`, 'PATCH', patch)
  }

  createRelation(definition: RelationDefinition): Promise<void> {
    const { source: _source, ...payload } = definition
    return this.request('/relations', 'POST', payload)
  }

  updateRelation(collection: string, field: string, patch: { meta?: Record<string, unknown> }): Promise<void> {
    return this.request(`/relations/${encodeURIComponent(collection)}/${encodeURIComponent(field)}`, 'PATCH', patch)
  }

  createItem(collection: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/items/${encodeURIComponent(collection)}`, 'POST', data)
  }

  updateItem(collection: string, id: string | number, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/items/${encodeURIComponent(collection)}/${encodeURIComponent(String(id))}`, 'PATCH', data)
  }

  createSystemResource(endpoint: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/${endpoint}`, 'POST', data)
  }

  updateSystemResource(endpoint: string, id: string | number, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (endpoint === 'settings') return this.request<Record<string, unknown>>('/settings', 'PATCH', data)
    return this.request<Record<string, unknown>>(`/${endpoint}/${encodeURIComponent(String(id))}`, 'PATCH', data)
  }

  deleteSystemResource(endpoint: string, id: string | number): Promise<void> {
    return this.request<void>(`/${endpoint}/${encodeURIComponent(String(id))}`, 'DELETE')
  }

  deleteItem(collection: string, id: string | number): Promise<void> {
    return this.request<void>(`/items/${encodeURIComponent(collection)}/${encodeURIComponent(String(id))}`, 'DELETE')
  }

  deleteField(collection: string, field: string): Promise<void> {
    return this.request<void>(`/fields/${encodeURIComponent(collection)}/${encodeURIComponent(field)}`, 'DELETE')
  }

  deleteCollection(collection: string): Promise<void> {
    return this.request<void>(`/collections/${encodeURIComponent(collection)}`, 'DELETE')
  }

  private async request<T = void>(pathname: string, method: 'POST' | 'PATCH' | 'DELETE', body?: unknown): Promise<T> {
    assertPath(pathname)
    let lastError: unknown
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      let response: Response | undefined
      try {
        response = await this.fetcher(`${this.url}${pathname}`, {
          method, redirect: 'manual',
          headers: { 'Content-Type': 'application/json', ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
        if (response.ok) {
          if (response.status === 204 && method !== 'POST') return undefined as T
          const payload = await response.json().catch(() => null) as { data: T } | null
          if (!payload || Object.hasOwn(payload, 'errors') || !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
            throw new Error('Directus 写入回执无效，请重新读取实例')
          }
          if (method === 'POST' && !['/collections', '/relations'].includes(pathname) && !pathname.startsWith('/fields/')
            && !isResourceId((payload.data as ResourceRecord).id)) throw new Error('创建后缺少主键')
          return payload.data
        }
        const message = containsCredential(body) ? '[REDACTED]' : await safeResponseMessage(response)
        const error = new Error(`${method} ${pathname}: HTTP ${response.status}${message ? ` - ${redact(message, this.token)}` : ''}`)
        if (method !== 'PATCH' || !isRetryableStatus(response.status) || attempt === this.maxAttempts) throw error
        await this.sleeper(retryDelay(response, attempt))
      } catch (error) {
        lastError = error
        // POST 可能已经提交，响应丢失或网关报错时不能自动再创建一份。
        if (method === 'POST' && (!response || response.ok || response.status >= 500)) {
          throw new DskError(`创建结果不确定: POST ${pathname}，请重新读取实例并核对计划后再执行`, 'CONNECTION_ERROR',
            response ? ['HTTP ' + response.status] : [])
        }
        if (!isRetryableNetworkError(error) || attempt === this.maxAttempts) {
          throw new DskError(`写入 Directus 失败: ${method} ${pathname}`, 'CONNECTION_ERROR', [redact(error instanceof Error ? error.message : String(error), this.token)])
        }
        await this.sleeper(250 * 2 ** (attempt - 1))
      }
    }
    throw new DskError(`写入 Directus 失败: ${method} ${pathname}`, 'CONNECTION_ERROR', [redact(String(lastError), this.token)])
  }
}

function assertIdentities(rows: ResourceRecord[], type: string): void {
  const seen = new Set<string>()
  for (const row of rows) {
    const keys = type === 'collections' ? [row.collection] : [row.collection, row.field]
    // Directus 内置关系可复用同一外键，例如 directus_access.policy 分别反向关联 roles 和 users。
    const system = type === 'relations' && String(row.collection).startsWith('directus_') && (row.meta as ResourceRecord | null)?.system === true
    const id = JSON.stringify(system ? [...keys, (row.meta as ResourceRecord).one_field] : keys)
    if (keys.some(key => typeof key !== 'string' || !key.trim()) || seen.has(id)) {
      throw new DskError(`Directus ${type} 身份缺失或重复`, 'CONNECTION_ERROR')
    }
    seen.add(id)
  }
}

// encodeURIComponent 保留点段，URL 规范化时会改变请求目标。
function assertPath(pathname: string): void {
  if (pathname.split('?')[0]!.slice(1).split('/').some(part => !part || part === '.' || part === '..')) {
    throw new DskError('Directus 请求路径包含无效的资源标识', 'VALIDATION_ERROR')
  }
}

async function safeResponseMessage(response: Response): Promise<string | null> {
  try {
    const payload = await response.json() as { errors?: Array<{ message?: string }> }
    const message = payload.errors?.[0]?.message
    return typeof message === 'string' ? message : null
  } catch {
    return null
  }
}

function stripField(definition: FieldDefinition): Record<string, unknown> {
  return { field: definition.field, type: definition.type, meta: definition.meta, schema: definition.schema }
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504
}

function isRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || error.name === 'TimeoutError' || error instanceof TypeError
}

function retryDelay(response: Response, attempt: number): number {
  const header = response.headers.get('retry-after')
  const retryAfter = header === null ? Number.NaN : Number(header)
  if (Number.isFinite(retryAfter) && retryAfter >= 0) return Math.min(5_000, Math.ceil(retryAfter * 1_000))
  return 250 * 2 ** (attempt - 1)
}

function redact(value: string, token?: string): string {
  const message = token ? value.split(token).join('[REDACTED]') : value
  return credentialText(message) ? '[REDACTED]' : message.slice(0, 300)
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
