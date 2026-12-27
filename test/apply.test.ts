import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig } from '../src/config.js'
import { createPlan } from '../src/plan.js'
import { validateManifest } from '../src/validate.js'
import { executeApply, type SchemaWriter } from '../src/apply.js'
import { collection, collectionGroup, field } from '../src/index.js'
import type { Manifest, Plan, PlanOperation } from '../src/types.js'

function fixture(): { manifest: Manifest; plan: Plan } {
  const parent = collectionGroup({ name: 'parent', label: '父分组' })
  const child = collectionGroup({ name: 'child', label: '子分组', group: 'parent' })
  const articles = collection({ name: 'articles', label: '文章', group: 'child', fields: [field.string('title', { label: '标题' })] })
  const fields = articles.fields.map(({ relation: _relation, ...item }) => ({ ...item, collection: 'articles', source: 'dsk/schemas/content.ts' }))
  const manifest: Manifest = {
    manifestVersion: 1,
    generator: { name: 'test', version: '1' },
    source: { algorithm: 'sha256', digest: 'a'.repeat(64), files: [] },
    collections: [{ ...child, source: 'dsk/schemas/content.ts' }, { ...parent, source: 'dsk/schemas/content.ts' }, { ...articles, fields: [], source: 'dsk/schemas/content.ts' }],
    fields,
    relations: [],
    resources: { folders: [], roles: [], policies: [], access: [], permissions: [], presets: [] },
  }
  const operations: PlanOperation[] = [
    create('field', 'articles.id'), create('collection', 'articles'), create('collection', 'child'),
    create('field', 'articles.title'), create('collection', 'parent'),
  ]
  return {
    manifest,
    plan: {
      planVersion: 1, manifestDigest: manifest.source.digest, target: { url: 'http://localhost:8055' }, operations,
      summary: { create: operations.length, update: 0, unchanged: 0, conflict: 0, dangerous: 0 },
    },
  }
}

function create(resourceType: PlanOperation['resourceType'], resource: string): PlanOperation {
  return { source: 'dsk/schemas/content.ts', resourceType, resource, action: 'create', risk: 'low', executable: true, changes: [] }
}

function fakeWriter(log: string[], failAt?: string): SchemaWriter {
  const call = async (value: string): Promise<void> => {
    log.push(value)
    if (value === failAt) throw new Error('expected failure')
  }
  return {
    createCollection: async (item, primary) => call(`collection:${item.collection}:${primary?.field ?? '-'}`),
    updateCollection: async (name) => call(`update-collection:${name}`),
    createField: async (name, item) => call(`field:${name}.${item.field}`),
    updateField: async (name, item) => call(`update-field:${name}.${item}`),
    createRelation: async (item) => call(`relation:${item.collection}.${item.field}`),
    updateRelation: async (collection, field) => call(`update-relation:${collection}.${field}`),
  }
}

test('apply 按父 group、子 group、collection、field 执行且主键不重复写入', async () => {
  const { manifest, plan } = fixture()
  const log: string[] = []
  const result = await executeApply({ manifest, plan, writer: fakeWriter(log) })
  assert.equal(result.status, 'success')
  assert.deepEqual(log, ['collection:parent:-', 'collection:child:-', 'collection:articles:id', 'field:articles.title'])
  assert.equal(result.completed.find((item) => item.resource === 'articles.id')?.detail, '已随集合创建')
})

test('存在 dangerous 时在任何写入前阻断', async () => {
  const { manifest, plan } = fixture()
  plan.operations.push({ source: 'dsk/schemas/content.ts', resourceType: 'field', resource: 'articles.title', action: 'dangerous', risk: 'high', executable: false, changes: [], reason: 'type changed' })
  plan.summary.dangerous = 1
  const log: string[] = []
  const result = await executeApply({ manifest, plan, writer: fakeWriter(log) })
  assert.equal(result.status, 'blocked')
  assert.deepEqual(log, [])
})

test('失败后停止并准确报告已完成和未执行项', async () => {
  const { manifest, plan } = fixture()
  const log: string[] = []
  const result = await executeApply({ manifest, plan, writer: fakeWriter(log, 'collection:articles:id') })
  assert.equal(result.status, 'failed')
  assert.equal(result.completed.length, 2)
  assert.equal(result.failed?.resource, 'articles')
  assert.equal(result.notExecuted.length, 2)
})

test('dry-run 不调用 writer', async () => {
  const { manifest, plan } = fixture()
  const log: string[] = []
  const result = await executeApply({ manifest, plan, writer: fakeWriter(log), dryRun: true })
  assert.equal(result.status, 'success')
  assert.equal(result.notExecuted.length, 5)
  assert.deepEqual(log, [])
})

test('安全 update 只发送 Plan 中变化的白名单属性', async () => {
  const { manifest, plan } = fixture()
  const article = manifest.collections.find((item) => item.collection === 'articles')
  assert.ok(article)
  article.meta.icon = 'article'
  plan.operations = [{
    source: 'dsk/schemas/content.ts', resourceType: 'collection', resource: 'articles', action: 'update', risk: 'low', executable: true,
    changes: [{ path: 'meta.icon', current: 'old', target: 'article' }],
  }]
  plan.summary = { create: 0, update: 1, unchanged: 0, conflict: 0, dangerous: 0 }
  let patch: Record<string, unknown> | undefined
  const writer = fakeWriter([])
  writer.updateCollection = async (_name, meta) => { patch = meta }
  const result = await executeApply({ manifest, plan, writer })
  assert.equal(result.status, 'success')
  assert.deepEqual(patch, { icon: 'article' })
})

test('拒绝执行摘要不匹配的 Plan', async () => {
  const { manifest, plan } = fixture()
  plan.manifestDigest = 'b'.repeat(64)
  await assert.rejects(() => executeApply({ manifest, plan, writer: fakeWriter([]) }), /Plan 与 Manifest 摘要不一致/)
})

function nestedFixture(): Manifest {
  const { manifest } = fixture()
  const definitions = [
    collection({ name: 'article_contexts', label: '上下文', group: 'article_categories' }),
    collection({ name: 'article_categories', label: '分类', group: 'articles' }),
    collection({ name: 'articles', label: '文章' }),
  ]
  manifest.collections = definitions.map((item) => ({ ...item, fields: [] }))
  manifest.fields = definitions.flatMap((item) => item.fields.map((definition) => ({ ...definition, collection: item.collection, source: 'test.ts' })))
  return manifest
}

test('普通集合与分组混合时按多层 group 依赖创建，子集合可以先声明', async () => {
  const manifest = nestedFixture()
  manifest.collections.push(collectionGroup({ name: 'content', label: '内容' }))
  manifest.collections.find((item) => item.collection === 'articles')!.meta.group = 'content'
  const plan = createPlan(manifest, { collections: [], fields: [], relations: [] }, 'http://localhost:8055')
  const log: string[] = []
  const result = await executeApply({ manifest, plan, writer: fakeWriter(log) })
  assert.equal(result.status, 'success')
  assert.deepEqual(log, [
    'collection:content:-', 'collection:articles:id',
    'collection:article_categories:id', 'collection:article_contexts:id',
  ])
})

for (const [name, parent, pattern] of [
  ['父集合缺失', 'missing', /父集合.*missing.*不存在/],
  ['自引用', 'articles', /循环依赖/],
  ['多层循环', 'article_contexts', /循环依赖/],
] as const) {
  test(`group ${name} 在校验和 apply 中阻断，任何写入之前报错`, async () => {
    const manifest = nestedFixture()
    manifest.collections.find((item) => item.collection === 'articles')!.meta.group = parent
    assert.ok(validateManifest(manifest, defaultConfig).some((message) => pattern.test(message)))
    const plan = createPlan(manifest, { collections: [], fields: [], relations: [] }, 'http://localhost:8055')
    const log: string[] = []
    await assert.rejects(() => executeApply({ manifest, plan, writer: fakeWriter(log) }), pattern)
    assert.deepEqual(log, [])
  })
}

test('普通 Schema 校验和 SDK apply 禁止系统集合和未声明来源字段，系统关联目标仍允许', async () => {
  for (const name of ['directus_users', 'unknown']) {
    const { manifest, plan } = fixture()
    manifest.fields.push({ ...manifest.fields[1]!, collection: name })
    plan.operations.push(create('field', name + '.title'))
    const writes: string[] = []
    assert.ok(validateManifest(manifest, defaultConfig).length)
    await assert.rejects(executeApply({ manifest, plan, writer: fakeWriter(writes) }), /集合/)
    assert.deepEqual(writes, [])
  }
  const { manifest, plan } = fixture()
  manifest.collections.push(collectionGroup({ name: 'directus_files', label: 'Files' }))
  assert.ok(validateManifest(manifest, defaultConfig).length)
  await assert.rejects(executeApply({ manifest, plan, writer: fakeWriter([]) }), /系统集合/)
})

test('Schema Plan 与被阻断的 apply 报告隐藏嵌套凭据，安全 PATCH 仍使用原始声明', async () => {
  const { manifest } = fixture()
  const title = manifest.fields[1]!
  title.meta.options = { name: 'new' }
  const state = {
    collections: manifest.collections.map(row => ({ ...row })), fields: [{ ...title, meta: { ...title.meta, options: { password: 'private-value' } } }], relations: [],
  }
  const plan = createPlan(manifest, state, 'http://localhost')
  assert.doesNotMatch(JSON.stringify(plan), /private-value/)
  const writer = fakeWriter([])
  let saved: unknown
  writer.updateField = async (_, __, data) => { saved = data }
  const applied = await executeApply({ manifest, plan, writer })
  assert.equal(applied.status, 'success')
  assert.deepEqual(saved, { meta: { options: { name: 'new' } } })
  state.fields[0]!.type = 'text'
  const blocked = await executeApply({ manifest, plan: createPlan(manifest, state, 'http://localhost'), writer })
  assert.equal(blocked.status, 'blocked')
  assert.doesNotMatch(JSON.stringify(blocked), /private-value/)
})
