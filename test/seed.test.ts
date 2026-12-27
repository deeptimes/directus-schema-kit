import assert from 'node:assert/strict'
import test from 'node:test'
import { runSeeds, validateBatch, type SeedReader, type SeedWriter } from '../src/seed.js'
import type { SeedBatch } from '../src/types.js'

class MemoryItems implements SeedReader, SeedWriter {
  readonly data = new Map<string, Array<Record<string, unknown>>>()
  writes: string[] = []

  async listItems(collection: string, options = {} as { limit?: number; offset?: number; filter?: Record<string, unknown> }): Promise<Array<Record<string, unknown>>> {
    const rows = this.data.get(collection) ?? []
    const filtered = rows.filter((row) => Object.entries(options.filter ?? {}).every(([key, value]) => row[key] === value))
    return filtered.slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 100))
  }

  async createItem(collection: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rows = this.data.get(collection) ?? []
    const saved = { ...data, id: rows.length + 1 }
    rows.push(saved)
    this.data.set(collection, rows)
    this.writes.push(`create:${collection}`)
    return saved
  }

  async updateItem(collection: string, id: string | number, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rows = this.data.get(collection) ?? []
    const index = rows.findIndex((item) => item.id === id)
    const saved = { ...rows[index], ...data, id }
    rows[index] = saved
    this.writes.push(`update:${collection}.${id}`)
    return saved
  }
}

function batch(value: Partial<SeedBatch> & Pick<SeedBatch, 'collection' | 'upsertBy' | 'items'>): SeedBatch {
  return { schemaVersion: 1, file: `${value.collection}.json`, ...value }
}

test('seed apply 通过自然键创建、更新并解析跨批次引用', async () => {
  const store = new MemoryItems()
  store.data.set('categories', [{ id: 7, slug: 'existing', name: '旧名称' }])
  const batches = [
    batch({ collection: 'categories', upsertBy: ['slug'], items: [{ slug: 'existing', name: '新名称' }, { slug: 'new', name: '新分类' }] }),
    batch({
      collection: 'articles', upsertBy: ['slug'],
      refs: { category_id: { collection: 'categories', field: 'slug', from: 'category' } },
      items: [{ slug: 'hello', title: 'Hello', category: 'new' }],
    }),
  ]
  const result = await runSeeds({ batches, mode: 'apply', reader: store, writer: store })
  assert.equal(result.status, 'success')
  assert.deepEqual(result.summary, { create: 2, update: 1, unchanged: 0 })
  assert.deepEqual(store.writes, ['update:categories.7', 'create:categories', 'create:articles'])
  assert.equal(store.data.get('articles')?.[0]?.category_id, 2)
  assert.equal(Object.hasOwn(store.data.get('articles')?.[0] ?? {}, 'category'), false)
})

test('seed plan 不写入且识别 unchanged', async () => {
  const store = new MemoryItems()
  store.data.set('categories', [{ id: 1, slug: 'same', name: '相同' }])
  const batches = [batch({ collection: 'categories', upsertBy: ['slug'], items: [{ slug: 'same', name: '相同' }] })]
  const result = await runSeeds({ batches, mode: 'plan', reader: store })
  assert.deepEqual(result.summary, { create: 0, update: 0, unchanged: 1 })
  assert.deepEqual(store.writes, [])
})

test('缺失引用立即失败且不创建错误数据', async () => {
  const store = new MemoryItems()
  const batches = [batch({
    collection: 'articles', upsertBy: ['slug'], refs: { category_id: { collection: 'categories', from: 'category' } },
    items: [{ slug: 'hello', category: 'missing' }],
  })]
  const result = await runSeeds({ batches, mode: 'apply', reader: store, writer: store })
  assert.equal(result.status, 'failed')
  assert.match(result.failure?.message ?? '', /引用不存在/)
  assert.deepEqual(store.writes, [])
})

test('静态校验组合自然键和引用 scope', () => {
  const errors = validateBatch(batch({
    collection: 'chapters', upsertBy: ['book', 'slug'], refs: { parent_id: { collection: 'chapters', from: 'parent', scope: ['book'] } },
    items: [{ slug: 'chapter-1', parent: 'unit-1' }],
  }))
  assert.equal(errors.some((item) => item.includes('缺少自然键 book')), true)
  assert.equal(errors.some((item) => item.includes('缺少 scope book')), true)
})

test('首次 seed plan 解析同次计划的跨批次和带 scope 自引用，且不写入实例', async () => {
  const store = new MemoryItems()
  const result = await runSeeds({
    batches: [
      batch({ collection: 'categories', upsertBy: ['slug'], items: [{ slug: 'new' }] }),
      batch({ collection: 'articles', upsertBy: ['slug'], refs: { category_id: { collection: 'categories', from: 'category' } }, items: [{ slug: 'hello', category: 'new' }] }),
      batch({
        collection: 'chapters', upsertBy: ['book', 'slug'],
        refs: { parent_id: { collection: 'chapters', from: 'parent', scope: ['book'] } },
        items: [{ book: 'guide', slug: 'intro' }, { book: 'guide', slug: 'child', parent: 'intro' }],
      }),
    ],
    mode: 'plan', reader: store,
  })
  assert.equal(result.status, 'success', result.failure?.message)
  assert.deepEqual(result.summary, { create: 4, update: 0, unchanged: 0 })
  assert.equal(typeof result.operations[1]?.data.category_id, 'string')
  assert.equal(typeof result.operations[3]?.data.parent_id, 'string')
  assert.deepEqual(store.writes, [])
  assert.equal(store.data.size, 0)
})

test('seed plan 不把其他 scope 的计划项当成有效引用', async () => {
  const store = new MemoryItems()
  const result = await runSeeds({
    batches: [batch({
      collection: 'chapters', upsertBy: ['book', 'slug'],
      refs: { parent_id: { collection: 'chapters', from: 'parent', scope: ['book'] } },
      items: [{ book: 'other', slug: 'intro' }, { book: 'guide', slug: 'child', parent: 'intro' }],
    })],
    mode: 'plan', reader: store,
  })
  assert.equal(result.status, 'failed')
  assert.match(result.failure?.message ?? '', /引用不存在/)
  assert.deepEqual(store.writes, [])
})

test('Seed 读取短页直到空页，重复主键、重复自然键和无主键行均不能触发写入', async () => {
  const rows = [{ id: 1, slug: 'a' }, { id: 2, slug: 'b' }]
  const batches = [batch({ collection: 'categories', upsertBy: ['slug'], items: [{ slug: 'b' }] })]
  for (const data of [rows, [rows[0]!, rows[0]!], [{ id: 1, slug: 'b' }, rows[1]!], [{ slug: 'b' }]]) {
    const writer = new MemoryItems()
    const reader: SeedReader = { listItems: async (_, { offset = 0 } = {}) => data.slice(offset, offset + 1) }
    const result = await runSeeds({ mode: 'apply', reader, writer, batches })
    assert.equal(result.status, data === rows ? 'success' : 'failed')
    assert.deepEqual(writer.writes, [])
    if (data === rows) assert.equal(result.summary.unchanged, 1)
  }
})

test('Seed 引用作为组合自然键时按解析后的 ID 收敛，歧义引用拒绝写入', async () => {
  const store = new MemoryItems()
  const books = [{ id: 0, slug: 'a' }]
  store.data.set('books', books)
  const batches = [batch({
    collection: 'chapters', upsertBy: ['book', 'slug'],
    refs: { book: { collection: 'books', from: 'book_slug' } },
    items: [{ slug: 'intro', book_slug: 'a' }],
  })]
  assert.deepEqual(validateBatch(batches[0]!), [])
  const apply = () => runSeeds({ batches, mode: 'apply', reader: store, writer: store })
  assert.equal((await apply()).summary.create, 1)
  assert.equal((await apply()).summary.unchanged, 1)
  books.push({ id: 1, slug: 'a' })
  assert.equal((await apply()).status, 'failed')
  assert.deepEqual(store.writes, ['create:chapters'])
})

test('Seed 引用缓存不能把多个同名记录当成唯一匹配，包含计划内记录', async () => {
  for (const mode of ['plan', 'apply'] as const) {
    const store = new MemoryItems()
    const result = await runSeeds({
      batches: [
        batch({ collection: 'books', upsertBy: ['slug'], items: [{ slug: 'a', name: 'same' }, { slug: 'b', name: 'same' }] }),
        batch({ collection: 'chapters', upsertBy: ['slug'], items: [{ slug: 'intro', book: 'same' }], refs: { book: { collection: 'books', field: 'name' } } }),
      ],
      mode, reader: store, writer: store,
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.failure?.collection, 'chapters')
    assert.ok(!store.data.get('chapters')?.length)
  }
})

test('Seed 报告脱敏且不更改写入值，后续批次读取失败保留已执行结果', async () => {
  const store = new MemoryItems()
  const first = batch({ collection: 'accounts', upsertBy: ['email'], items: [{ email: 'test@example.invalid', auth: { password: 'sensitive' } }] })
  const second = batch({ collection: 'books', upsertBy: ['slug'], items: [{ slug: 'a' }] })
  const result = await runSeeds({
    mode: 'apply', batches: [first, second], writer: store,
    reader: { listItems: async name => { if (name === 'books') throw new Error('read failed'); return [] } },
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.operations.length, 1)
  assert.equal(result.failure?.collection, 'books')
  assert.doesNotMatch(JSON.stringify(result), /sensitive|test@example/)
  assert.deepEqual(store.data.get('accounts')![0]!.auth, { password: 'sensitive' })
})

test('Seed 明确的 null 覆盖 defaults，静态校验不接受无效的自然键或引用', () => {
  const value = batch({
    collection: 'articles', upsertBy: ['slug'], refs: { category: { collection: 'categories' } },
    defaults: { category: 'other', slug: 'default' }, items: [{ slug: null, category: null }],
  })
  assert.equal(validateBatch(value).length, 2)
})

test('Seed 不允许未确认主键的创建结果继续被引用', async () => {
  const store = new MemoryItems()
  const batches = [batch({ collection: 'books', upsertBy: ['slug'], items: [{ slug: 'new' }] })]
  store.createItem = async () => ({})
  const result = await runSeeds({ batches, mode: 'apply', reader: store, writer: store })
  assert.equal(result.status, 'failed')
  assert.match(result.failure!.message, /主键/)
})

test('Seed SDK 错误的 mode、空自然键及系统集合均不得触发写入', async () => {
  const store = new MemoryItems()
  const target = batch({ collection: 'books', upsertBy: ['slug'], items: [{ slug: 'test' }] })
  const cases: Array<[string, SeedBatch]> = [
    ['invalid', target],
    ['apply', { ...target, upsertBy: [] }],
    ['apply', { ...target, collection: 'directus_users' }],
  ]
  for (const [mode, value] of cases) {
    await assert.rejects(runSeeds({ batches: [value], mode: mode as 'apply', reader: store, writer: store }))
  }
  assert.deepEqual(store.writes, [])
})

test('Seed scope 按引用依赖解析，与声明顺序无关，已提供的外键可直接参与自然键', async () => {
  const store = new MemoryItems()
  store.data.set('books', [{ id: 1, slug: 'guide' }])
  store.data.set('chapters', [{ id: 7, slug: 'intro', book: 1 }, { id: 8, slug: 'intro', book: 2 }])
  const target = batch({
    collection: 'chapters', upsertBy: ['book', 'slug'],
    refs: {
      parent_id: { collection: 'chapters', from: 'parent', scope: ['book'] },
      book: { collection: 'books', from: 'book_slug' },
    },
    items: [{ slug: 'child', book_slug: 'guide', parent: 'intro' }, { slug: 'intro', book: 2 }],
  })
  const result = await runSeeds({ batches: [target], mode: 'plan', reader: store })
  assert.equal(result.status, 'success', result.failure?.message)
  assert.equal(result.operations[0]?.data.parent_id, 7)
  assert.equal(result.summary.unchanged, 1)
  target.refs!.book!.scope = ['parent_id']
  assert.ok(validateBatch(target).some(error => error.includes('循环')))
})
