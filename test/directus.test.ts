import assert from 'node:assert/strict'
import test from 'node:test'
import { DirectusReader, DirectusWriter } from '../src/directus.js'

test('DirectusReader 并发读取三个端点且只使用 GET', async () => {
  const requests: Array<{ url: string; method: string | undefined; authorization: string | null }> = []
  const fetcher: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    requests.push({ url: String(input), method: init?.method, authorization: headers.get('authorization') })
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const state = await new DirectusReader('http://127.0.0.1:8055', 'secret', 10_000, fetcher).readState()
  assert.deepEqual(state, { collections: [], fields: [], relations: [] })
  assert.deepEqual(requests.map((item) => new URL(item.url).pathname).sort(), ['/collections', '/fields', '/relations'])
  assert.equal(requests.every((item) => item.method === 'GET'), true)
  assert.equal(requests.every((item) => item.authorization === 'Bearer secret'), true)
})

test('核对业务引用时兼容 singleton，截断、缺少计数或非匹配行不能放行删除', async () => {
  const check = (data: unknown, filter_count?: number) =>
    new DirectusReader('http://localhost', undefined, 1000, async () => Response.json({ data, meta: { filter_count } }))
      .hasReference('items/articles', 'role', 'editor')
  assert.equal(await check({ role: 'editor' }, 1), true)
  assert.equal(await check({}, 0), false)
  assert.equal(await check([], 0), false)
  assert.equal(await check([], 1), true)
  await assert.rejects(check({}), /无法核对/)
  await assert.rejects(check([]), /无法核对/)
  await assert.rejects(check([{ role: 'other' }], 0), /无法核对/)
})

test('DirectusWriter 对可恢复错误有限重试', async () => {
  let attempts = 0
  const delays: number[] = []
  const fetcher: typeof fetch = async () => {
    attempts++
    return attempts < 3
      ? new Response(JSON.stringify({ errors: [{ message: 'temporary' }] }), { status: 503 })
      : new Response(null, { status: 204 })
  }
  const writer = new DirectusWriter('http://localhost:8055', 'secret', 1000, 3, fetcher, async (delay) => { delays.push(delay) })
  await writer.updateCollection('articles', { icon: 'article' })
  assert.equal(attempts, 3)
  assert.deepEqual(delays, [250, 500])
})

test('创建资源时 HTTP 503 或成功响应被截断，均不能证明未写入，避免重放 POST', async () => {
  for (const status of [503, 200]) {
    let attempts = 0
    const writer = new DirectusWriter('http://localhost', undefined, 1000, 3, async () => {
      attempts++
      return new Response('{"data":', { status })
    }, async () => {})
    await assert.rejects(writer.createSystemResource('folders', {}), /创建结果不确定/)
    assert.equal(attempts, 1)
  }
})

test('DirectusWriter 不重试确定性 4xx', async () => {
  let attempts = 0
  const fetcher: typeof fetch = async () => {
    attempts++
    return new Response(JSON.stringify({ errors: [{ message: 'invalid payload' }] }), { status: 400 })
  }
  const writer = new DirectusWriter('http://localhost:8055', 'secret', 1000, 3, fetcher, async () => {})
  await assert.rejects(() => writer.updateCollection('articles', { icon: 'article' }), /写入 Directus 失败/)
  assert.equal(attempts, 1)
})

test('DirectusWriter 从错误详情中脱敏 token', async () => {
  const secret = 'token-that-must-not-leak'
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({ errors: [{ message: `invalid ${secret}` }] }), { status: 400 })
  const writer = new DirectusWriter('http://localhost:8055', secret, 1000, 1, fetcher, async () => {})
  await assert.rejects(
    () => writer.updateCollection('articles', { icon: 'article' }),
    (error: unknown) => {
      const value = error as { message?: string; details?: string[] }
      const serialized = JSON.stringify({ message: value.message, details: value.details })
      return !serialized.includes(secret) && serialized.includes('[REDACTED]')
    },
  )
})

test('DirectusReader 根据实际服务版本与许可判断自定义权限规则能力', async () => {
  for (const fixture of [
    { entitlement: { default: false }, enabled: false },
    { entitlement: { default: true }, enabled: true },
    { entitlement: { default: false, override: true }, enabled: true },
    { entitlement: { default: true, override: false }, enabled: false },
  ]) {
    const fetcher: typeof fetch = async (input, init) => {
      assert.equal(init?.method, 'GET')
      const pathname = new URL(String(input)).pathname
      if (pathname === '/server/info') return Response.json({ data: { version: '12.8.0' } })
      assert.equal(pathname, '/license')
      return Response.json({ data: { status: 'active', entitlements: { custom_permission_rules_enabled: fixture.entitlement } } })
    }
    const reader = new DirectusReader('http://localhost:8055', 'secret', 1000, fetcher)
    assert.equal(await reader.getCustomPermissionRulesEnabled(), fixture.enabled)
  }
})

test('旧版或未知服务版本不能绕过自定义权限规则许可检查', async () => {
  for (const version of ['11.17.4', '12.7.0', '13.0.0', undefined]) {
    const fetcher: typeof fetch = async () => Response.json({ data: { version } })
    const reader = new DirectusReader('http://localhost:8055', 'secret', 1000, fetcher)
    await assert.rejects(() => reader.getCustomPermissionRulesEnabled(), /Directus 服务版本/)
  }
})

test('DirectusReader 不将缺失许可信息或查询失败当作支持自定义规则', async () => {
  for (const response of [
    Response.json({ data: { status: 'active', entitlements: {} } }),
    Response.json({ errors: [{ message: 'forbidden' }] }, { status: 403 }),
  ]) {
    const fetcher: typeof fetch = async (input) => new URL(String(input)).pathname === '/server/info'
      ? Response.json({ data: { version: '12.8.0' } })
      : response
    const reader = new DirectusReader('http://localhost:8055', 'secret', 1000, fetcher)
    await assert.rejects(() => reader.getCustomPermissionRulesEnabled())
  }
})

test('清理读取按实际页长翻页，不受服务端 limit 上限截断', async () => {
  const offsets: number[] = []
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input))
    offsets.push(Number(url.searchParams.get('offset')))
    assert.equal(url.searchParams.get('sort'), 'id')
    return Response.json({ data: Number(url.searchParams.get('offset')) === 0 ? [{ id: 'a' }] : Number(url.searchParams.get('offset')) === 1 ? [{ id: 'b' }] : [] })
  }
  const reader = new DirectusReader('http://localhost:8055', 'secret', 1000, fetcher)
  assert.deepEqual(await reader.listAll('users'), [{ id: 'a' }, { id: 'b' }])
  assert.deepEqual(offsets, [0, 1, 2])
})

test('清理读取发现分页重复记录即拒绝，不生成不完整范围', async () => {
  const reader = new DirectusReader('http://localhost:8055', 'secret', 1000, async () => Response.json({ data: [{ id: 'a' }] }))
  await assert.rejects(() => reader.listAll('users'), /分页/)
})

test('清空记录使用逐个主键 DELETE，不发送无范围删除请求', async () => {
  const requests: Array<{ url: string; method: string | undefined }> = []
  const writer = new DirectusWriter('http://localhost:8055', 'secret', 1000, 1, async (input, init) => {
    requests.push({ url: String(input), method: init?.method })
    return new Response(null, { status: 204 })
  })
  await writer.deleteItem('articles', 'one/two')
  assert.deepEqual(requests, [{ url: 'http://localhost:8055/items/articles/one%2Ftwo', method: 'DELETE' }])
})

test('清理权限只读取有主键的持久记录并核对总数，不纳入内置虚拟权限', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input))
    assert.equal(url.searchParams.get('filter[id][_nnull]'), 'true')
    assert.equal(url.searchParams.get('meta'), 'filter_count')
    return Response.json({ data: [{ id: 7, policy: 'editor' }, { system: true, collection: 'directus_users', policy: null }], meta: { filter_count: 1 } })
  }
  const reader = new DirectusReader('http://localhost', 'secret', 1000, fetcher)
  assert.deepEqual(await reader.listStoredPermissions(), [{ id: 7, policy: 'editor' }])
})

test('许可或接口过滤导致权限未完整返回时阻断，不能静默遗漏', async () => {
  const reader = new DirectusReader('http://localhost', 'secret', 1000, async () => Response.json({ data: [], meta: { filter_count: 1 } }))
  await assert.rejects(() => reader.listStoredPermissions(), /权限.*完整/)
})

test('settings 使用 singleton GET 与 PATCH /settings', async () => {
  const requests: Array<{ url: URL; method: string | undefined; body?: unknown }> = []
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests.push({ url, method: init?.method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
    if (init?.method === 'GET') return Response.json({ data: { id: 1, project_name: 'Old', project_color: '#000000' } })
    return Response.json({ data: { id: 1, project_name: 'New', project_color: '#000000' } })
  }
  const reader = new DirectusReader('http://127.0.0.1:8055', 'secret', 1000, fetcher)
  assert.deepEqual(await reader.listSystemResource('settings'), [{ id: 1, project_name: 'Old', project_color: '#000000' }])
  assert.equal(requests[0]?.url.pathname, '/settings')
  assert.equal(requests[0]?.url.searchParams.get('fields'), '*')

  const writer = new DirectusWriter('http://127.0.0.1:8055', 'secret', 1000, 1, fetcher)
  await writer.updateSystemResource('settings', 1, { project_name: 'New' })
  assert.equal(requests[1]?.url.pathname, '/settings')
  assert.equal(requests[1]?.method, 'PATCH')
  assert.deepEqual(requests[1]?.body, { project_name: 'New' })
})

test('translations 使用分页官方 GET，更新与删除按实例 ID 路由', async () => {
  const requests: Array<{ url: URL; method: string | undefined; body?: unknown }> = []
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests.push({ url, method: init?.method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
    if (init?.method === 'GET') return Response.json({ data: url.searchParams.get('offset') === '0' ? [{ id: 'one', key: 'x', language: 'en-US', value: 'X' }] : [] })
    return new Response(null, { status: 204 })
  }
  const reader = new DirectusReader('http://localhost:8055', 'secret', 1000, fetcher)
  assert.equal((await reader.listSystemResource('translations')).length, 1)
  assert.deepEqual(requests.map((item) => item.url.searchParams.get('offset')), ['0', '1'])
  assert.equal(requests.every((item) => item.method === 'GET' && item.url.pathname === '/translations' && item.url.searchParams.get('sort') === 'id'), true)
  const writer = new DirectusWriter('http://localhost:8055', 'secret', 1000, 1, fetcher)
  await writer.updateSystemResource('translations', 'one/two', { value: '太阳\n☀️' })
  await writer.deleteSystemResource('translations', 'one/two')
  assert.equal(requests[2]?.url.pathname, '/translations/one%2Ftwo')
  assert.deepEqual(requests[2]?.body, { value: '太阳\n☀️' })
  assert.equal(requests[3]?.method, 'DELETE')
})

test('读取和写入均拒绝重定向，地址段不能被规范化到父路径', async () => {
  const redirects: Array<RequestRedirect | undefined> = []
  const fetcher: typeof fetch = async (_, options) => {
    redirects.push(options?.redirect)
    return new Response(null, { status: 307, headers: { Location: '/other' } })
  }
  const writer = new DirectusWriter('http://localhost', undefined, 1000, 1, fetcher)
  await assert.rejects(new DirectusReader('http://localhost', undefined, 1000, fetcher).readRelations())
  await assert.rejects(writer.deleteItem('articles', 1))
  assert.deepEqual(redirects, ['manual', 'manual'])
  for (const value of ['.', '..', '']) await assert.rejects(writer.deleteItem('articles', value))
  assert.equal(redirects.length, 2)
})

test('拒绝错误与数据混杂的响应、无效写入回执和重复的 Schema 身份', async () => {
  const errors = [{ message: 'incomplete' }]
  const reader = new DirectusReader('http://localhost', undefined, 1000, async () => Response.json({ data: [], errors }))
  await assert.rejects(reader.readRelations(), /无效/)
  for (const payload of [{}, { data: null }, { data: { id: 1 }, errors }]) {
    let attempts = 0
    const writer = new DirectusWriter('http://localhost', undefined, 1000, 3, async () => {
      attempts++
      return Response.json(payload)
    })
    await assert.rejects(writer.createItem('articles', {}), /创建结果不确定/)
    assert.equal(attempts, 1)
    await assert.rejects(writer.updateItem('articles', 1, {}), /写入 Directus 失败/)
  }
  const duplicate = new DirectusReader('http://localhost', undefined, 1000, async url =>
    Response.json({ data: String(url).endsWith('/collections') ? [{ collection: 'a' }, { collection: 'a' }] : [] }))
  await assert.rejects(duplicate.readState(), /重复/)
})

test('旧项目读取角色也按实际页长翻页，查询失败不回显筛选条件', async () => {
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input))
    if (url.pathname.includes('items')) return new Response(null, { status: 403 })
    const offset = Number(url.searchParams.get('offset'))
    return Response.json({ data: offset < 2 ? [{ id: offset }] : [] })
  }
  const reader = new DirectusReader('http://localhost', undefined, 1000, fetcher)
  assert.deepEqual(await reader.listSystemResource('roles'), [{ id: 0 }, { id: 1 }])
  await assert.rejects(reader.listItems('articles', { filter: { token: 'test-value' } }), (error: Error) =>
    error.message.includes('403') && !error.message.includes('test-value'))
})

test('系统关系可以通过同一外键指向不同反向字段，普通关系仍需唯一', async () => {
  const relation = { collection: 'directus_access', field: 'policy', related_collection: 'directus_policies' }
  const data = ['roles', 'users'].map(one_field => ({ ...relation, meta: { system: true, one_field } }))
  const reader = new DirectusReader('http://localhost', undefined, 1000, async () => Response.json({ data }))
  assert.equal((await reader.readRelations()).length, 2)
  for (const row of data) row.collection = 'articles'
  await assert.rejects(reader.readRelations(), /重复/)
})

test('创建记录和系统资源后未收到主键时不重试或报告成功', async () => {
  let calls = 0
  const writer = new DirectusWriter('http://localhost', undefined, 1000, 3, async () => {
    calls++
    return Response.json({ data: {} })
  })
  await assert.rejects(writer.createSystemResource('folders', {}), /创建结果不确定/)
  await assert.rejects(writer.createItem('articles', {}), /创建结果不确定/)
  assert.equal(calls, 2)
})

test('无效回执、长错误和网络异常不泄露响应片段、部分凭据或过滤值', async () => {
  const hidden = (error: unknown) => !/fake-pin|synthetic/.test(JSON.stringify(error))
  const writer = new DirectusWriter('http://localhost', undefined, 1000, 1, async () => new Response('fake-pin'))
  await assert.rejects(writer.updateItem('articles', 1, {}), hidden)
  const token = 'synthetic-credential'
  const reader = new DirectusReader('http://localhost', token, 1000, async input => {
    if (String(input).includes('/items/')) throw new Error(String(input))
    return Response.json({ errors: [{ message: 'x '.repeat(145) + token }] }, { status: 400 })
  })
  await assert.rejects(reader.readRelations(), hidden)
  await assert.rejects(reader.listItems('articles', { filter: { slug: 'fake-pin' } }), hidden)
})
