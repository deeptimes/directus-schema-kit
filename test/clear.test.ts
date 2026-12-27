import assert from 'node:assert/strict'
import test from 'node:test'
import { createClearPlan, deleteOrder, executeClear, type ClearWriter } from '../src/clear.js'
import type { DirectusState, Manifest } from '../src/types.js'

function fixture(): { manifest: Manifest; state: DirectusState } {
  return {
    manifest: {
      manifestVersion: 1, generator: { name: 'test', version: '1' },
      source: { algorithm: 'sha256', digest: 'a'.repeat(64), files: [] },
      collections: [
        { collection: 'content_group', meta: {}, schema: null, fields: [], source: 'dsk/schemas/content.ts' },
        { collection: 'parents', meta: {}, schema: {}, fields: [], source: 'dsk/schemas/content.ts' },
        { collection: 'children', meta: {}, schema: {}, fields: [], source: 'dsk/schemas/content.ts' },
      ], fields: [], relations: [], resources: { folders: [], roles: [], policies: [], access: [], permissions: [], presets: [] },
    },
    state: {
      collections: ['content_group', 'parents', 'children', 'outside'].map((collection) => ({ collection })),
      fields: [],
      relations: [{ collection: 'children', field: 'parent_id', related_collection: 'parents' }],
    },
  }
}

class MemoryClear implements ClearWriter {
  calls: string[] = []
  async deleteField(collection: string, field: string): Promise<void> { this.calls.push(`field:${collection}.${field}`) }
  async deleteCollection(collection: string): Promise<void> { this.calls.push(`collection:${collection}`) }
}

test('clear 先删除关系字段、子集合、父集合，最后删除 group', () => {
  const { manifest, state } = fixture()
  const plan = createClearPlan(manifest, state)
  assert.deepEqual(plan.map((item) => `${item.resourceType}:${item.resource}`), [
    'field:children.parent_id', 'collection:children', 'collection:parents', 'collection:content_group',
  ])
})

test('没有确认时只生成计划且零删除', async () => {
  const { manifest, state } = fixture()
  const writer = new MemoryClear()
  const planned = await executeClear({ manifest, state, writer })
  assert.equal(planned.status, 'planned')
  assert.deepEqual(writer.calls, [])
})

test('确认后删除 Manifest 声明的全部自定义集合', async () => {
  const { manifest, state } = fixture()
  const writer = new MemoryClear()
  const result = await executeClear({ manifest, state, writer, confirm: true })
  assert.equal(result.status, 'success')
  assert.equal(writer.calls.some((item) => item.includes('outside')), false)
  assert.equal(writer.calls.length, 4)
})

test('交互授权基于已生成计划执行，拒绝授权时零删除', async () => {
  const { manifest, state } = fixture()
  const writer = new MemoryClear()
  let plannedResources: string[] = []
  const accepted = await executeClear({
    manifest, state, writer,
    authorize: async (operations) => {
      plannedResources = operations.map((item) => item.resource)
      return true
    },
  })
  assert.equal(accepted.status, 'success')
  assert.deepEqual(plannedResources, accepted.completed.map((item) => item.resource))

  const rejectedWriter = new MemoryClear()
  const rejected = await executeClear({
    manifest, state, writer: rejectedWriter,
    authorize: async () => false,
  })
  assert.equal(rejected.status, 'planned')
  assert.match(rejected.reason ?? '', /用户取消/)
  assert.deepEqual(rejectedWriter.calls, [])
})

test('系统集合无条件拒绝', () => {
  for (const collection of ['directus_users', 'Directus_users']) {
    const { manifest, state } = fixture()
    manifest.collections.push({ collection, meta: {}, schema: {}, fields: [], source: 'dsk/schemas/content.ts' })
    assert.throws(() => createClearPlan(manifest, state), /禁止清理系统集合/)
  }
})

test('clear 只接受布尔确认，授权回调拿到的副本不能改写删除目标', async () => {
  const { manifest, state } = fixture()
  const invalid = 'false' as unknown as boolean
  for (const options of [{ confirm: invalid }, { authorize: async () => invalid }, { enabled: invalid, confirm: true }]) {
    const writer = new MemoryClear()
    const result = await executeClear({ manifest, state, writer, ...options })
    assert.equal(result.dryRun, true)
    assert.deepEqual(writer.calls, [])
  }
  const writer = new MemoryClear()
  const result = await executeClear({
    manifest, state, writer,
    authorize: async (operations) => {
      operations[1]!.resource = 'directus_users'
      return true
    },
  })
  assert.equal(result.status, 'success')
  assert.deepEqual(result.completed, createClearPlan(manifest, state))
  assert.ok(!writer.calls.includes('collection:directus_users'))
})

test('不删除 Directus 系统集合上的反向关系字段', () => {
  const { manifest, state } = fixture()
  state.relations.push({ collection: 'directus_users', field: 'child', related_collection: 'children' })
  state.collections.push({ collection: 'directus_users' })
  assert.equal(createClearPlan(manifest, state).some((item) => item.resource === 'directus_users.child'), false)
})

test('clear 脱敏失败信息，保留其他操作的执行结果', async () => {
  const { manifest, state } = fixture()
  const writer = new MemoryClear()
  writer.deleteField = async () => { throw new Error('Authorization: Bearer fixture-secret') }
  const result = await executeClear({ manifest, state, writer, confirm: true })
  assert.equal(result.status, 'failed')
  assert.equal(result.failures.length, 1)
  assert.equal(result.completed.length, 3)
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret/)
})

test('循环关系仍生成每个集合一次', () => {
  const relations: DirectusState['relations'] = [
    { collection: 'a', field: 'b_id', related_collection: 'b' },
    { collection: 'b', field: 'a_id', related_collection: 'a' },
  ]
  assert.deepEqual(new Set(deleteOrder(['a', 'b'], relations)), new Set(['a', 'b']))
})

test('clear 预览明确列出未声明集合指向目标的字段，并保留外部集合', async () => {
  const { manifest, state } = fixture()
  state.relations.push({ collection: 'outside', field: 'parent', related_collection: 'parents' })
  const writer = new MemoryClear()
  const result = await executeClear({ manifest, state, writer })
  assert.ok(result.operations.some(item => item.resourceType === 'field' && item.resource === 'outside.parent'))
  assert.ok(!result.operations.some(item => item.resource === 'outside'))
  assert.deepEqual(writer.calls, [])
})
