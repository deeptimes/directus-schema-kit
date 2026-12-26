import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig } from './config.js'
import { DskError } from './errors.js'

const templateDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs/templates/dsk')
const managedIgnoreRules = ['/.managed-state.json', '/.managed-state.json.*']

export function ensureManagedStateIgnored(directory: string): void {
  const file = path.join(directory, '.gitignore')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new DskError('受管登记需要普通文件 .gitignore', 'CONFIG_ERROR')
  const current = stat ? readFileSync(file, 'utf8') : ''
  const lines = current.split(/\r?\n/)
  const missing = managedIgnoreRules.filter((rule) => !lines.includes(rule))
  if (!missing.length) return
  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const separator = current && !current.endsWith('\n') ? eol : ''
  appendFileSync(file, separator + missing.join(eol) + eol)
}

function template(name: string): string {
  return readFileSync(path.join(templateDirectory, name), 'utf8')
}

export interface InitResult {
  created: string[]
  preserved: string[]
  dryRun: boolean
}

const schemaExample = `/**
 * 安全的空 Schema 文件。按业务域复制此文件，并使用 collection()/field.*() 添加定义。
 * 详见 dsk/README.md。
 */
export default []
`

const resourceExample = `/** 安全的空 Resource 定义。 */
export default []
`

const settingsExample = `/** Directus settings 是 singleton，只允许受控字段；按需添加 project_name、custom_css、module_bar、theme overrides 等。 */
export default {
  type: 'settings',
  key: 'settings',
  data: {
    custom_css: '#app, #main-content, body {.collection-note{opacity:100}}',
    module_bar: [
      { type: 'module', id: 'content', enabled: true },
      { type: 'module', id: 'visual', enabled: false },
      { type: 'module', id: 'users', enabled: true },
      { type: 'module', id: 'files', enabled: true },
      { type: 'module', id: 'insights', enabled: false },
      { type: 'module', id: 'flows', enabled: true },
      { type: 'module', id: 'deployments', enabled: false },
      { type: 'module', id: 'settings', enabled: true, locked: true },
    ],
  },
}
`

const translationsExample = `export default [
  { type: 'translations', key: 'hello-zh', data: { key: 'hello', language: 'zh-CN', value: '你好' } },
  { type: 'translations', key: 'hello-en', data: { key: 'hello', language: 'en-US', value: 'hello' } },
]
`

const presetsExample = `/** 默认 Presets 页面布局：Icon / Color 在前且保持窄列。 */
export default [
  {
    type: 'presets',
    key: 'directus-presets-table',
    data: {
      collection: 'directus_presets',
      bookmark: null,
      user: null,
      role: null,
      layout: 'tabular',
      layout_query: {
        tabular: { page: 1, fields: ['icon', 'color', 'bookmark', 'collection', 'user', 'role'] },
      },
      layout_options: {
        tabular: {
          widths: { icon: 40, color: 40, bookmark: 200, collection: 245, user: 200, role: 170 },
        },
      },
    },
  },
]
`

const seedExample = JSON.stringify({ schemaVersion: 1, collection: 'example', upsertBy: ['slug'], items: [] }, null, 2) + '\n'

export function initializeWorkspace(projectRoot: string, dryRun = false): InitResult {
  const files = new Map<string, string>([
    ['dsk/config.json', JSON.stringify(defaultConfig, null, 2) + '\n'],
    ['dsk/README.md', template('README.md')],
    ['dsk/docs/README.md', template('docs/README.md')],
    ['dsk/docs/ai-guide.md', template('docs/ai-guide.md')],
    ['dsk/schemas/example.ts', schemaExample],
    ['dsk/resources/folders.ts', resourceExample],
    ['dsk/resources/roles.ts', resourceExample],
    ['dsk/resources/policies.ts', resourceExample],
    ['dsk/resources/access.ts', resourceExample],
    ['dsk/resources/permissions.ts', resourceExample],
    ['dsk/resources/presets.ts', presetsExample],
    ['dsk/resources/settings.ts', settingsExample],
    ['dsk/resources/translations.ts', translationsExample],
    ['dsk/seeds/example/10-example.json', seedExample],
  ])
  if (!existsSync(path.join(projectRoot, 'dsk/config.json'))) {
    files.set('dsk/.gitignore', managedIgnoreRules.join('\n') + '\n')
  }
  const directories = ['dsk/docs', 'dsk/schemas', 'dsk/resources', 'dsk/seeds/example', 'dsk/generated']
  const result: InitResult = { created: [], preserved: [], dryRun }

  for (const directory of directories) {
    const absolute = path.join(projectRoot, directory)
    if (!existsSync(absolute) && !dryRun) mkdirSync(absolute, { recursive: true })
  }
  for (const [relative, content] of files) {
    const absolute = path.join(projectRoot, relative)
    if (existsSync(absolute)) {
      result.preserved.push(relative)
      continue
    }
    result.created.push(relative)
    if (!dryRun) writeFileSync(absolute, content, { encoding: 'utf8', flag: 'wx' })
  }
  return result
}
