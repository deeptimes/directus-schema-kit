import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { buildCommand, initCommand, validateCommand } from '../src/commands.js'
import { DskError } from '../src/errors.js'
import { compareSnapshot, type DirectusSnapshot, type Manifest } from '../src/index.js'

function project(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsk-test-'))
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ dependencies: { directus: '12.8.0' } }))
  return directory
}

test('init 幂等创建工作区并生成初始 Manifest', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '1.0.0' }
  const first = await initCommand(context, false)
  const second = await initCommand(context, false)

  assert.ok(first.created.includes('dsk/config.json'))
  assert.equal(JSON.parse(readFileSync(path.join(cwd, 'dsk/config.json'), 'utf8')).managedResources.enabled, true)
  assert.ok(first.created.includes('dsk/.gitignore'))
  assert.equal(readFileSync(path.join(cwd, 'dsk/.gitignore'), 'utf8'), '/.managed-state.json\n/.managed-state.json.*\n')
  assert.equal(existsSync(path.join(cwd, 'dsk/.managed-state.json')), false)
  assert.ok(first.created.includes('dsk/docs/README.md'))
  assert.ok(first.created.includes('dsk/docs/ai-guide.md'))
  assert.equal(existsSync(path.join(cwd, '.ai')), false)
  assert.equal(existsSync(path.join(cwd, 'dsk/docs/ai-guide.md')), true)
  assert.equal(second.created.length, 0)
  assert.ok(second.preserved.includes('dsk/schemas/example.ts'))
  assert.ok(second.preserved.includes('dsk/docs/ai-guide.md'))
  const manifest = JSON.parse(readFileSync(path.join(cwd, 'dsk/generated/manifest.json'), 'utf8')) as {
    manifestVersion: number
    source: { digest: string }
    resources: { presets: Array<{ data: { collection?: string } }> }
  }
  assert.equal(manifest.manifestVersion, 1)
  assert.match(manifest.source.digest, /^[a-f0-9]{64}$/)
  assert.equal(manifest.resources.presets.some((item) => item.data.collection === 'directus_presets'), true)
})

test('旧项目 init 保留配置与忽略规则，显式认领可幂等补齐忽略项', async () => {
  const cwd = project()
  const directory = path.join(cwd, 'dsk')
  mkdirSync(directory)
  const { defaultConfig } = await import('../src/config.js')
  const legacy = JSON.stringify({ schemaVersion: 1, paths: defaultConfig.paths })
  const ignore = path.join(directory, '.gitignore')
  writeFileSync(path.join(directory, 'config.json'), legacy)
  writeFileSync(ignore, '/.managed-state.json\r\n/custom')
  await initCommand({ cwd, packageVersion: '1.0.0' }, false)
  assert.equal(readFileSync(path.join(directory, 'config.json'), 'utf8'), legacy)
  assert.equal(readFileSync(ignore, 'utf8'), '/.managed-state.json\r\n/custom')

  const { ensureManagedStateIgnored } = await import('../src/init.js')
  ensureManagedStateIgnored(directory)
  ensureManagedStateIgnored(directory)
  assert.deepEqual(readFileSync(ignore, 'utf8').trim().split(/\r?\n/), ['/.managed-state.json', '/custom', '/.managed-state.json.*'])
})

test('build --check 和 validate 检测源码新鲜度', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '1.0.0' }
  await initCommand(context, false)
  const checked = await buildCommand(context, true)
  assert.equal(checked.changed, false)
  const result = await validateCommand(context)
  assert.equal(result.collections, 0)

  writeFileSync(path.join(cwd, 'dsk/schemas/example.ts'), 'export default []\n// changed\n')
  await assert.rejects(() => validateCommand(context), /工作区校验失败/)
  await assert.rejects(() => buildCommand(context, true), /Manifest 与 DSL 源码不一致/)
})

test('入口摘要不含间接导入，build --check 会重编译并发现共享依赖和生成器版本变化', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '3.1.0' }
  await initCommand(context, false)
  const shared = path.join(cwd, 'dsk/shared.ts')
  writeFileSync(shared, "export const name = 'Editor'\n")
  writeFileSync(path.join(cwd, 'dsk/resources/extra.ts'),
    "import { name } from '../shared.ts'\nexport default [{ type: 'roles', key: 'editor', data: { name } }]\n")
  const { path: file } = await buildCommand(context, false)
  const before = readFileSync(file, 'utf8')
  const next = { cwd, packageVersion: '3.2.0' }
  await assert.rejects(buildCommand(next, true), /Manifest 与 DSL 源码不一致/)
  writeFileSync(shared, "export const name = 'Author'\n")
  await validateCommand(context)
  await assert.rejects(buildCommand(context, true), /Manifest 与 DSL 源码不一致/)
  assert.equal(readFileSync(file, 'utf8'), before)
  await buildCommand(next, false)
  assert.equal((await buildCommand(next, true)).changed, false)
  const manifest: Manifest = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(manifest.source.digest, JSON.parse(before).source.digest)
  assert.equal(manifest.manifestVersion, 1)
  assert.equal(manifest.resources.roles[0]!.data.name, 'Author')
})

test('init --dry-run 不写入文件', async () => {
  const cwd = project()
  const result = await initCommand({ cwd, packageVersion: '1.0.0' }, true)
  assert.ok(result.created.length > 0)
  assert.throws(() => readFileSync(path.join(cwd, 'dsk/config.json')))
  assert.ok(result.created.includes('dsk/docs/ai-guide.md'))
  assert.equal(existsSync(path.join(cwd, 'dsk/docs/ai-guide.md')), false)
  assert.equal(existsSync(path.join(cwd, 'docs')), false)
  assert.equal(existsSync(path.join(cwd, '.ai')), false)
})

test('拒绝不受支持的 Directus 主版本', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'dsk-version-test-'))
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ dependencies: { directus: '13.0.0' } }))
  await assert.rejects(() => initCommand({ cwd, packageVersion: '1.0.0' }, true), /不支持 Directus 13\.0\.0/)
})

test('拒绝低于基线的项目，实际安装版本优先于声明且不写工作区', async () => {
  const cwd = project()
  const init = () => initCommand({ cwd, packageVersion: '3.2.1' }, false)
  for (const directus of ['11.17.4', '12.7.9', '12.8.0-rc.1']) {
    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ dependencies: { directus } }))
    await assert.rejects(init, /不支持 Directus/)
  }
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ dependencies: { directus: '^12.8.0' } }))
  const installed = path.join(cwd, 'node_modules/directus')
  mkdirSync(installed, { recursive: true })
  writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ version: '12.7.0' }))
  await assert.rejects(init, /不支持 Directus/)
  assert.equal(existsSync(path.join(cwd, 'dsk')), false)
})

test('接受从 Directus 12.8.0 起的 12.x 稳定版及常用版本范围', async () => {
  for (const version of ['12.8.0', '^12.8.0', '~12.8.1', '12.10.0']) {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'dsk-version-test-'))
    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ dependencies: { directus: version } }))
    await assert.doesNotReject(() => initCommand({ cwd, packageVersion: '1.0.0' }, true), version)
  }
})

test('build 将 Relation Blueprint 完整展开为无模块 Manifest V1', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '1.0.0' }
  await initCommand(context, false)
  const api = path.resolve('src/index.ts')
  writeFileSync(path.join(cwd, 'dsk/schemas/example.ts'), `
    import { collection, defineSchema, relation } from ${JSON.stringify(api)}
    export default defineSchema({
      collections: [
        collection({ name: 'articles', label: 'Articles' }),
        collection({ name: 'tags', label: 'Tags' }),
      ],
      relations: [relation.m2m({ collection: 'articles', field: 'tags', relatedCollection: 'tags' })],
    })
  `)
  await buildCommand(context, false)
  const manifest = JSON.parse(readFileSync(path.join(cwd, 'dsk/generated/manifest.json'), 'utf8')) as {
    manifestVersion: number
    collections: Array<{ collection: string }>
    fields: Array<{ collection: string; field: string; type: string }>
    relations: Array<{ collection: string; field: string }>
  }
  assert.equal(manifest.manifestVersion, 1)
  assert.equal(manifest.collections.some((item) => item.collection === 'articles_tags'), true)
  assert.equal(manifest.fields.some((item) => item.collection === 'articles' && item.field === 'tags' && item.type === 'alias'), true)
  assert.deepEqual(manifest.relations.map((item) => `${item.collection}.${item.field}`), ['articles_tags.articles_id', 'articles_tags.tags_id'])
})

test('真实 m2o 构建默认声明 one_field 为 null，只有显式省略后才可由原生步骤补齐', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '1.0.0' }
  await initCommand(context, false)
  const alias = { collection: 'directus_users', field: 'member', type: 'alias' as const, meta: { special: ['o2m'] } }
  const supplements = { fields: [alias], relations: [{ collection: 'members', field: 'user_owner', meta: { one_field: 'member' } }] }
  for (const omit of [false, true]) {
    writeFileSync(path.join(cwd, 'dsk/schemas/example.ts'), `
      import { collection, field } from ${JSON.stringify(path.resolve('src/index.ts'))}
      const owner = field.m2o('user_owner', { collection: 'directus_users' })
      if (${omit}) Object.assign(owner.relation!.meta!, { one_field: undefined })
      export default collection({ name: 'members', label: 'Members', fields: [owner] })
    `)
    await buildCommand(context, false)
    const manifest = JSON.parse(readFileSync(path.join(cwd, 'dsk/generated/manifest.json'), 'utf8')) as Manifest
    const { collections, fields, relations } = structuredClone(manifest)
    relations[0]!.meta!.one_field = 'member'
    const remote: DirectusSnapshot = {
      schema: {
        collections: collections.map((row) => ({ ...row })),
        fields: [...fields.map((row) => ({ ...row })), { ...alias, schema: null }],
        relations: relations.map((row) => ({ ...row })),
      },
      metadata: { vendor: 'postgres', directus: '12.8.0', snapshotVersion: 1, coverage: { schema: 'all', resources: [] } },
      resources: {}, diagnostics: [],
    }
    const check = () => compareSnapshot({ manifest, remote, supplements, scope: { resources: [] } })
    if (omit) {
      assert.equal(check().blocked, false)
      assert.equal(Object.hasOwn(manifest.relations[0]!.meta!, 'one_field'), false)
    } else {
      assert.equal(manifest.relations[0]!.meta!.one_field, null)
      assert.throws(check, /补充定义与声明冲突/)
    }
  }
})

test('跨文件重复 collection 报告全部来源', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '1.0.0' }
  await initCommand(context, false)
  const api = path.resolve('src/index.ts')
  const definition = `import { collection } from ${JSON.stringify(api)}\nexport default collection({ name: 'articles', label: 'Articles' })\n`
  writeFileSync(path.join(cwd, 'dsk/schemas/first.ts'), definition)
  writeFileSync(path.join(cwd, 'dsk/schemas/second.ts'), definition)
  await assert.rejects(
    () => buildCommand(context, false),
    (error: unknown) => error instanceof DskError
      && error.details.some((detail) => detail.includes('集合重复定义: articles') && detail.includes('first.ts') && detail.includes('second.ts')),
  )
})


test('init 保留用户已有的 dsk/docs 规则与旧 .ai 文件', async () => {
  const cwd = project()
  mkdirSync(path.join(cwd, 'dsk/docs'), { recursive: true })
  mkdirSync(path.join(cwd, '.ai'))
  const guide = path.join(cwd, 'dsk/docs/ai-guide.md')
  const legacy = path.join(cwd, '.ai/directus-schema-kit.md')
  writeFileSync(guide, '# 项目自定义规则\n')
  writeFileSync(legacy, '# 旧规则与项目备注\n')
  const result = await initCommand({ cwd, packageVersion: '1.0.0' }, false)
  assert.ok(result.preserved.includes('dsk/docs/ai-guide.md'))
  assert.equal(readFileSync(guide, 'utf8'), '# 项目自定义规则\n')
  assert.equal(readFileSync(legacy, 'utf8'), '# 旧规则与项目备注\n')
})

test('旧项目重新 init 时创建 dsk/docs 规则并保留旧 .ai 内容', async () => {
  const cwd = project()
  mkdirSync(path.join(cwd, '.ai'))
  const legacy = path.join(cwd, '.ai/directus-schema-kit.md')
  writeFileSync(legacy, '# 旧规则与项目备注\n')
  const result = await initCommand({ cwd, packageVersion: '1.0.0' }, false)
  assert.ok(result.created.includes('dsk/docs/ai-guide.md'))
  assert.equal(existsSync(path.join(cwd, 'dsk/docs/ai-guide.md')), true)
  assert.equal(readFileSync(legacy, 'utf8'), '# 旧规则与项目备注\n')
})

test('translations 与 conditions 的 DSL 构建和 JSON 校验一致，旧 Manifest V1 仍有效', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '1.0.0' }
  await initCommand(context, false)
  const api = path.resolve('src/index.ts')
  writeFileSync(path.join(cwd, 'dsk/resources/translations.ts'), `
    import { resource } from ${JSON.stringify(api)}
    export default [
      resource('translations', { key: 'sun-zh', data: { key: 'context.sun', language: 'zh-CN', value: '太阳' } }),
      resource('translations', { key: 'sun-en', data: { key: 'context.sun', language: 'en-US', value: 'Sun' } }),
    ]
  `)
  writeFileSync(path.join(cwd, 'dsk/schemas/example.ts'), `
    import { collection, field } from ${JSON.stringify(api)}
    export default collection({ name: 'articles', label: '文章', fields: [
      field.string('title', { conditions: [
        { name: '条件一', rule: { id: { _nnull: true } }, hidden: false, options: { choices: [{ text: '$t:context.sun', value: 1 }] } },
        { name: '条件二', rule: { id: { _null: true } }, clear_hidden_value_on_save: true },
      ] }),
    ] })
  `)
  await buildCommand(context, false)
  assert.equal((await buildCommand(context, true)).changed, false)
  assert.equal((await validateCommand(context)).fields, 2)
  const { validateManifest } = await import('../src/validate.js')
  const { defaultConfig } = await import('../src/config.js')
  const { Ajv2020 } = await import('ajv/dist/2020.js')
  const manifest = JSON.parse(readFileSync(path.join(cwd, 'dsk/generated/manifest.json'), 'utf8'))
  const schema = JSON.parse(readFileSync(path.resolve('schemas/manifest.schema.json'), 'utf8'))
  const validate = new Ajv2020({ strict: false }).compile(schema)
  assert.equal(validate(manifest), true, JSON.stringify(validate.errors))
  assert.deepEqual(validateManifest(manifest, defaultConfig), [])
  assert.equal(manifest.resources.translations.length, 2)
  assert.deepEqual(manifest.fields[1].meta.conditions.map((item: { name: string }) => item.name), ['条件一', '条件二'])
  delete manifest.resources.translations
  assert.equal(validate(manifest), true)
  assert.deepEqual(validateManifest(manifest, defaultConfig), [])
  manifest.fields[1].meta.conditions[0].hidden = 'false'
  assert.equal(validate(manifest), false)
  assert.ok(validateManifest(manifest, defaultConfig).some((message) => message.includes('conditions')))
})

test('无效 JSON 不从解析异常回显配置、Manifest 或 Seed 内容', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '3.2.0' }
  await initCommand(context, false)
  for (const relative of ['seeds/bad.json', 'generated/manifest.json', 'config.json']) {
    const file = path.join(cwd, 'dsk', relative)
    writeFileSync(file, 'fake-pin')
    await assert.rejects(validateCommand(context), (error: unknown) => {
      assert.ok(error instanceof DskError)
      assert.doesNotMatch(JSON.stringify([error.message, error.details]), /fake-pin/)
      return true
    })
  }
})

test('validate 与 seed 对缺失自然键的判定一致', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '3.2.0' }
  await initCommand(context, false)
  writeFileSync(path.join(cwd, 'dsk/seeds/input.json'), JSON.stringify({
    schemaVersion: 1, collection: 'posts', upsertBy: ['slug'], items: [{ title: 'missing' }],
  }))
  await assert.rejects(validateCommand(context), (error: unknown) =>
    error instanceof DskError && error.details.some(detail => detail.includes('缺少自然键 slug')))
})

test('build 保留 env 标记，拒绝把已知的 ADMIN_TOKEN 值写入 Manifest', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '3.2.0' }
  const file = path.join(cwd, 'dsk/resources/settings.ts')
  const manifest = path.join(cwd, 'dsk/generated/manifest.json')
  await initCommand(context, false)
  const previous = process.env.ADMIN_TOKEN
  try {
    process.env.ADMIN_TOKEN = 'local-synthetic-key'
    writeFileSync(file, "export default [{ type: 'settings', key: 'settings', data: { project_name: { $env: 'ADMIN_TOKEN' } } }]")
    await buildCommand(context, false)
    const before = readFileSync(manifest, 'utf8')
    assert.match(before, /"\$env": "ADMIN_TOKEN"/)
    assert.doesNotMatch(before, /local-synthetic-key/)
    writeFileSync(file, "import process from 'node:process'\nexport default [{ type: 'settings', key: 'settings', data: { project_name: process.env.ADMIN_TOKEN } }]")
    await assert.rejects(buildCommand(context, false), /凭据/)
    assert.equal(readFileSync(manifest, 'utf8'), before)
    process.env.ADMIN_TOKEN = 'key'
    await assert.rejects(buildCommand(context, false), /凭据/)
    writeFileSync(file, "export default [{ type: 'settings', key: 'settings', data: { project_name: 'My project' } }]")
    await buildCommand(context, false)
  } finally {
    if (previous === undefined) delete process.env.ADMIN_TOKEN
    else process.env.ADMIN_TOKEN = previous
  }
})

test('损坏的 Manifest 显式报告校验错误，避免按有效声明执行', async () => {
  const cwd = project()
  const context = { cwd, packageVersion: '3.2.0' }
  await initCommand(context, false)
  const file = path.join(cwd, 'dsk/generated/manifest.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  for (const patch of [
    { collections: [{ collection: 'articles', schema: {}, fields: [] }] },
    { collections: [{ collection: 'articles', schema: null, meta: 'invalid' }] },
    { collections: [{ collection: 'articles', schema: {}, meta: {} }], relations: [{ collection: 'articles', field: 'topic' }] },
    { resources: { ...manifest.resources, roles: {} } },
  ]) {
    writeFileSync(file, JSON.stringify({ ...manifest, ...patch }))
    await assert.rejects(validateCommand(context), (error: unknown) => error instanceof DskError && error.code === 'VALIDATION_ERROR')
  }
})
