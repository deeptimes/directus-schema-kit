import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { defaultConfig, loadConfig } from '../src/config.js'

function project(config: unknown): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsk-config-'))
  mkdirSync(path.join(directory, 'dsk'))
  writeFileSync(path.join(directory, 'dsk/config.json'), JSON.stringify(config, null, 2))
  return directory
}

test('config 接受显式 development 环境和 allowedHosts', () => {
  const loaded = loadConfig(project({
    ...defaultConfig,
    safety: { environment: 'development', allowedHosts: ['172.16.0.0/12'] },
  }))
  assert.equal(loaded.config.safety?.environment, 'development')
  assert.deepEqual(loaded.config.safety?.allowedHosts, ['172.16.0.0/12'])
})

test('config 拒绝非 development 环境', () => {
  assert.throws(
    () => loadConfig(project({ ...defaultConfig, safety: { environment: 'production' } })),
    /配置文件校验失败/,
  )
})

test('config 允许省略 environment 以支持离线命令，但在线命令会拒绝', () => {
  const loaded = loadConfig(project({ ...defaultConfig, safety: { clearEnabled: true } }))
  assert.equal(loaded.config.safety?.environment, undefined)
})

test('config 校验 allowedHosts 类型', () => {
  assert.throws(
    () => loadConfig(project({ ...defaultConfig, safety: { environment: 'development', allowedHosts: [1] } })),
    /配置文件校验失败/,
  )
})

test('运行时和公开配置 Schema 均支持受管资源开关，旧配置不隐式启用', () => {
  const schema = JSON.parse(readFileSync(path.resolve('schemas/config.schema.json'), 'utf8'))
  const validate = new Ajv2020().compile(schema)
  const legacy = { schemaVersion: 1, paths: defaultConfig.paths }
  const disabled = { ...defaultConfig, managedResources: { enabled: false } }
  assert.equal(loadConfig(project(legacy)).config.managedResources, undefined)
  assert.equal(loadConfig(project(disabled)).config.managedResources?.enabled, false)
  for (const config of [legacy, defaultConfig, disabled]) assert.equal(validate(config), true, JSON.stringify(validate.errors))
  for (const managedResources of [{}, { enabled: 'true' }, { enabled: true, unknown: true }]) {
    const config = { ...defaultConfig, managedResources }
    assert.equal(validate(config), false)
    assert.throws(() => loadConfig(project(config)), /配置文件校验失败/)
  }
})
