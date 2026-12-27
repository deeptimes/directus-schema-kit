#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import process from 'node:process'
import { Command } from 'commander'
import { applyCommand, bootstrapCommand, buildCommand, clearCommand, cleanupCommand, doctorCommand, initCommand, planCommand, resourcesAdoptCommand, resourcesApplyCommand, seedCommand, statusCommand, validateCommand, type CommandContext } from './commands.js'
import { safeErrorMessage } from './redaction.js'
import { DskError } from './errors.js'
import type { CleanupPlan } from './cleanup.js'
import type { ClearOperation } from './types.js'

const packageJsonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json')
const packageVersion = (JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version: string }).version
const program = new Command()
let inspectionCommand: 'status' | 'resources adopt' | undefined

program
  .name('dsk')
  .description('Directus Schema Kit')
  .version(packageVersion)
  .option('--cwd <path>', 'Directus 项目或其子目录', process.cwd())
  .option('--config <path>', '相对项目根目录的配置文件路径')
  .option('--format <format>', '输出格式: text 或 json', 'text')

program.command('init')
  .description('初始化 dsk/ 工作区')
  .option('--dry-run', '只展示将创建的文件')
  .action(async (options: { dryRun?: boolean }) => {
    const context = commandContext()
    const result = await initCommand(context, options.dryRun ?? false)
    output({ command: 'init', ok: true, ...result }, () => {
      console.log(result.dryRun ? '初始化预览：' : '初始化完成：')
      for (const file of result.created) console.log(`  创建 ${file}`)
      for (const file of result.preserved) console.log(`  保留 ${file}`)
      if (!result.dryRun) console.log('\n下一步：pnpm dsk validate，然后运行 pnpm dsk plan。')
    })
  })

program.command('build')
  .description('编译 DSL 并生成确定性 Manifest')
  .option('--check', '检查 Manifest 新鲜度但不写入')
  .action(async (options: { check?: boolean }) => {
    const result = await buildCommand(commandContext(), options.check ?? false)
    output({ command: 'build', ok: true, ...result }, () => console.log(result.changed ? `Manifest 已生成: ${result.path}` : `Manifest 无变化: ${result.path}`))
  })

program.command('validate')
  .description('离线校验配置、Manifest、DSL 入口文件摘要和 seed')
  .action(async () => {
    const result = await validateCommand(commandContext())
    output({ command: 'validate', ok: true, ...result }, () => console.log(`校验通过：${result.collections} collections，${result.fields} fields，${result.seeds} seed files`))
  })

program.command('doctor')
  .description('诊断项目识别、版本、环境变量和 DSK 工作区')
  .action(async () => {
    const result = await doctorCommand(commandContext())
    output({ command: 'doctor', ...result }, () => {
      console.log(`Directus ${result.project.directusVersion} · ${result.project.packageManager}`)
      for (const check of result.checks) console.log(`${check.status.padEnd(4)} ${check.name}: ${check.message}`)
      console.log(`环境变量：已配置 ${result.environment.configuredVariables.join(', ') || '(无)'}；缺少 ${result.environment.missingVariables.join(', ') || '(无)'}`)
    })
    if (!result.ok) process.exitCode = 5
  })

program.command('bootstrap')
  .description('首次本地开发初始化：build、validate、apply Schema，再同步默认 resources')
  .option('--dry-run', '只生成 Manifest 和计划，不写入实例')
  .action(async (options: { dryRun?: boolean }) => {
    const result = await bootstrapCommand(commandContext(), options)
    output({ command: 'bootstrap', ok: result.status === 'success', ...result }, () => {
      console.log(`Manifest: ${result.build.path}`)
      console.log(`校验：${result.validation.collections} collections，${result.validation.fields} fields，${result.validation.seeds} seed files`)
      const summary = result.planSummary
      console.log(`Schema：create ${summary.create}，update ${summary.update}，unchanged ${summary.unchanged}，conflict ${summary.conflict}，dangerous ${summary.dangerous}`)
      console.log(`Apply：${result.apply?.status ?? '未执行'}`)
      console.log(`Resources：${result.resources?.status ?? '未执行'}`)
      if (result.stopped) console.log(`停止阶段：${result.stopped}`)
      for (const item of result.resources?.operations ?? []) {
        if (item.action === 'conflict') console.error(`  ${item.type}.${item.key}：${item.reason}`)
      }
    })
    if (result.status === 'blocked') process.exitCode = 3
    else if (result.status === 'failed') process.exitCode = 4
  })

program.command('plan')
  .description('只读比较 Manifest 与本地 Directus 实例')
  .action(async () => {
    const result = await planCommand(commandContext())
    output({ command: 'plan', ok: true, ...result }, () => {
      for (const item of result.operations) {
        const marker = item.action === 'dangerous' ? '!' : item.action === 'unchanged' ? '=' : '+'
        console.log(`${marker} ${item.action.padEnd(9)} ${item.resourceType.padEnd(10)} ${item.resource}`)
        for (const change of item.changes) console.log(`    ${change.path}: ${display(change.current)} -> ${display(change.target)}`)
      }
      const summary = result.summary
      console.log(`\n汇总：create ${summary.create}，update ${summary.update}，unchanged ${summary.unchanged}，conflict ${summary.conflict}，dangerous ${summary.dangerous}`)
    })
    if (result.summary.dangerous > 0 || result.summary.conflict > 0) process.exitCode = 3
  })

program.command('apply')
  .description('执行 Plan 中允许的安全创建和更新')
  .option('--dry-run', '生成执行报告但不写入')
  .action(async (options: { dryRun?: boolean }) => {
    const result = await applyCommand(commandContext(), options)
    output({ command: 'apply', ok: result.status === 'success', ...result }, () => {
      console.log(`状态：${result.status}${result.dryRun ? ' (dry-run)' : ''}`)
      for (const item of result.completed) console.log(`  完成 ${item.action} ${item.resourceType} ${item.resource}${item.detail ? `（${item.detail}）` : ''}`)
      if (result.failed) console.error(`  失败 ${result.failed.resourceType} ${result.failed.resource}: ${result.failed.message}`)
      for (const item of result.blocked) console.error(`  阻断 ${item.action} ${item.resourceType} ${item.resource}: ${item.reason ?? '需要人工处理'}`)
      console.log(`汇总：完成 ${result.completed.length}，未执行 ${result.notExecuted.length}，阻断 ${result.blocked.length}`)
    })
    if (result.status === 'blocked') process.exitCode = 3
    else if (result.status === 'failed') process.exitCode = 4
  })

program.command('seed [path]')
  .description('校验、规划或幂等应用 JSON Seed')
  .option('--dry-run', '仅执行本地结构和引用格式校验')
  .option('--plan', '连接实例预测 create/update/unchanged，不写入')
  .action(async (seedPath: string | undefined, options: { dryRun?: boolean; plan?: boolean }) => {
    const result = await seedCommand(commandContext(), { ...(seedPath ? { path: seedPath } : {}), ...options })
    output({ command: 'seed', ok: result.status === 'success', ...result }, () => {
      console.log(`Seed ${result.mode}：${result.status}`)
      console.log(`汇总：create ${result.summary.create}，update ${result.summary.update}，unchanged ${result.summary.unchanged}`)
      if (result.failure) console.error(`失败 ${result.failure.collection}.${result.failure.key}: ${result.failure.message}`)
    })
    if (result.status === 'failed') process.exitCode = 4
  })

program.command('status')
  .description('只读检查本地 Schema、受管资源和未声明项')
  .action(async () => {
    inspectionCommand = 'status'
    const result = await statusCommand(commandContext())
    output({ command: 'status', ok: !result.blocked, ...result }, () => {
      if (!result.enabled) console.log('当前项目尚未启用受管登记，可执行 dsk resources adopt 接入。')
      console.log('Manifest 入口文件摘要一致，发布前请执行 dsk build --check')
      printInspection(result)
      for (const issue of result.diagnostics) {
        const counts = issue.received === undefined ? '' : `（返回 ${issue.received}，预期 ${issue.expected ?? '未知'}）`
        console.log(`  ${issue.resource}  ${issue.code}  ${issue.message}${counts}`)
      }
    })
    if (!result.complete) process.exitCode = 4
    else if (result.blocked) process.exitCode = 3
  })

const resources = program.command('resources').description('同步 Directus 系统资源')
resources.command('adopt')
  .description('将已有资源登记到本地并启用受管保护，不修改 Directus')
  .option('--dry-run', '仅预览，不修改登记和配置')
  .option('--confirm', '确认属性差异、同名替换、解除失效登记或切换实例')
  .action(async (options: { dryRun?: boolean; confirm?: boolean }) => {
    inspectionCommand = 'resources adopt'
    const result = await resourcesAdoptCommand(commandContext(), options)
    output({ command: 'resources adopt', ok: !result.blocked, ...result }, () => {
      printInspection(result)
      if (!result.blocked) console.log(result.dryRun ? '仅预览，未修改登记或配置。' : '已保存本地登记并启用受管保护。')
    })
    if (result.blocked) process.exitCode = 3
  })

resources.command('apply')
  .description('规划并同步 Directus 系统资源和访问关系')
  .option('--dry-run', '只输出计划，不写入')
  .option('--confirm-destructive', '允许定义中显式声明的删除')
  .action(async (options: { dryRun?: boolean; confirmDestructive?: boolean }) => {
    const result = await resourcesApplyCommand(commandContext(), options)
    output({ command: 'resources apply', ok: result.status === 'success', ...result }, () => {
      for (const item of result.operations) {
        console.log(`${(item.adopt ? 'adopt' : item.action).padEnd(9)} ${item.type}.${item.key}${item.reason ? `：${item.reason}` : ''}`)
        for (const change of item.changes ?? []) console.log(`  ${change.path}: ${JSON.stringify(change.current)} → ${JSON.stringify(change.target)}`)
      }
      console.log(`状态：${result.status}，完成 ${result.completed.length}/${result.operations.filter((item) => item.action !== 'unchanged').length}`)
      if (result.failure) console.error(`失败 ${result.failure.type}.${result.failure.key}: ${result.failure.message}`)
    })
    if (result.status === 'blocked') process.exitCode = 3
    else if (result.status === 'failed') process.exitCode = 4
  })

program.command('clear')
  .description('清理声明的自定义集合及相关字段，含其他自定义集合指向它们的关系字段')
  .option('--dry-run', '只输出删除计划，不进行交互')
  .option('--confirm', '非交互执行真实删除')
  .action(async (options: { dryRun?: boolean; confirm?: boolean }) => {
    if (options.dryRun && options.confirm) {
      throw new DskError('--dry-run 不能与 --confirm 同时使用', 'CONFIG_ERROR')
    }
    const interactive = !options.dryRun && !options.confirm && textFormat() && process.stdin.isTTY === true && process.stdout.isTTY === true
    let externalFields: ReadonlyMap<string, string> = new Map()
    let planDisplayed = false
    const result = await clearCommand(commandContext(), {
      confirm: options.confirm ?? false,
      ...(textFormat() ? {
        onTarget(origin, fields) {
          printCleanupTarget(origin)
          externalFields = fields
        },
      } : {}),
      ...(interactive || (textFormat() && options.confirm === true) ? {
        authorize: async (operations) => {
          printClearPlan(operations, externalFields)
          planDisplayed = true
          return interactive ? confirmClear() : options.confirm === true
        },
      } : {}),
    })
    output({ command: 'clear', ok: result.status === 'planned' || result.status === 'success', ...result }, () => {
      if (!planDisplayed) printClearPlan(result.operations, externalFields)
      console.log(`Clear：${result.status}${result.dryRun ? ' (dry-run)' : ''}`)
      if (result.reason) console.error(result.status === 'blocked' ? `阻断：${result.reason}` : result.reason)
      for (const failure of result.failures) console.error(`失败 ${failure.resource}: ${failure.message}`)
    })
    if (result.status === 'blocked') process.exitCode = 3
    else if (result.status === 'failed') process.exitCode = 4
  })

for (const [name, mode, description] of [
  ['clean', 'data', '清空全部自定义集合的记录，保留结构与权限配置'],
  ['reset', 'full', '完整清理开发业务环境，保留管理员、settings 和运行配置'],
] as const) {
  program.command(name)
    .description(description)
    .option('--dry-run', '只输出完整清理计划，不进行交互')
    .option('--confirm', '非交互执行真实删除')
    .option('--admin-user <id>', '额外保留的初始管理员 ID，默认使用 ADMIN_EMAIL 或当前认证管理员')
    .action(async (options: { dryRun?: boolean; confirm?: boolean; adminUser?: string }) => {
      const interactive = !options.dryRun && !options.confirm && textFormat() && process.stdin.isTTY === true && process.stdout.isTTY === true
      let displayed = false
      const result = await cleanupCommand(commandContext(), {
        mode, ...options,
        ...(textFormat() ? { onTarget: printCleanupTarget } : {}),
        ...(interactive ? { authorize: async (plan: CleanupPlan) => {
          printCleanupPlan(plan)
          displayed = true
          const prompt = createInterface({ input: process.stdin, output: process.stdout })
          try {
            const answer = await prompt.question(`${description}；删除无法自动恢复。是否继续？(y/N) `)
            return /^(y|yes)$/i.test(answer.trim())
          } finally { prompt.close() }
        } } : {}),
      })
      output({ command: name, ok: result.status === 'planned' || result.status === 'success', ...result }, () => {
        if (!displayed) printCleanupPlan(result)
        console.log(`${name}: ${result.status}${result.dryRun ? ' (dry-run)' : ''}，已完成 ${result.completed.length}/${result.operations.length}，验证 ${result.verified ? '通过' : '未完成'}`)
        for (const reason of result.blockers) console.error(`阻断：${reason}`)
        if (result.reason) console.log(result.reason)
        if (result.failure) console.error(`失败：${result.failure.message}`)
      })
      if (result.status === 'blocked') process.exitCode = 3
      else if (result.status === 'failed') process.exitCode = 4
    })
}

program.showHelpAfterError()

try {
  await program.parseAsync(process.argv)
} catch (error) {
  const details = error instanceof DskError ? error.details.map(safeErrorMessage) : []
  const payload = {
    ok: false, code: error instanceof DskError ? error.code : 'INTERNAL_ERROR',
    message: safeErrorMessage(error), details,
    ...(inspectionCommand ? { command: inspectionCommand, reportVersion: 1, blocked: true, complete: false } : {}),
  }
  if (program.opts<{ format: string }>().format === 'json') console.log(JSON.stringify(payload))
  else {
    console.error(payload.message)
    for (const detail of details) console.error(`  - ${detail}`)
  }
  process.exitCode = exitCode(error)
}

function commandContext(): CommandContext {
  const options = program.opts<{ cwd: string; config?: string }>()
  return {
    cwd: path.resolve(options.cwd),
    packageVersion,
    ...(options.config ? { configPath: options.config } : {}),
  }
}

function output(value: object, textOutput: () => void): void {
  if (program.opts<{ format: string }>().format === 'json') console.log(JSON.stringify(value))
  else textOutput()
}

function textFormat(): boolean {
  return program.opts<{ format: string }>().format === 'text'
}

function printInspection(result: Awaited<ReturnType<typeof resourcesAdoptCommand | typeof statusCommand>>): void {
  const schema = 'schema' in result ? result.schema : []
  console.log(`本地登记：${result.binding}`)
  const saved = 'dryRun' in result && !result.dryRun && !result.blocked
  for (const item of [...schema, ...result.resources]) {
    if (item.status === 'unchanged' || item.status === 'managed') continue
    const fields = item.fields?.length ? ' [' + item.fields.join(', ') + ']' : ''
    const status = saved && (item.status === 'auto-adoptable' || item.status === 'confirmed') ? 'adopted' : item.status
    console.log(`  ${status.padEnd(16)} ${item.type}.${item.key}${fields}${item.source ? '  ' + item.source : ''}`)
    if (item.reason) console.log('    ' + item.reason)
  }
  const prefix = 'schema' in result ? `Schema ${schema.length}，` : ''
  console.log(`${prefix}资源 ${result.resources.length}，${result.blocked ? '存在阻断项' : '无阻断项'}`)
}

function printCleanupPlan(plan: CleanupPlan): void {
  console.log(plan.mode === 'full' ? '完整清理开发业务环境计划（包括上传文件的实际存储）：' : '清空全部自定义集合记录计划：')
  for (const item of plan.operations) {
    console.log(`  ${item.kind === 'detach' ? 'set null' : 'delete'} ${item.kind} ${item.resource}${item.id !== undefined ? `/${item.id}` : ''}${item.field ? `.${item.field}` : ''} [${item.origin === 'declared' ? '代码声明项' : '实例未声明项'}]${item.count !== undefined ? `，含 ${item.count} 条记录` : ''}`)
    if (item.fields?.length) console.log(`    字段：${item.fields.join(', ')}`)
    if (item.relations?.length) console.log(`    关系：${item.relations.join(', ')}`)
  }
  console.log('保留的账号与配置：')
  for (const item of plan.protected) console.log(`  keep ${item.resource}/${item.id}`)
  console.log('License、环境配置和 Directus 系统表保留；不执行 bootstrap。')
}

function printCleanupTarget(origin: string): void {
  console.log(`目标实例：${origin}（仅限本地开发，请核对地址）`)
}

function printClearPlan(operations: readonly ClearOperation[], externalFields: ReadonlyMap<string, string>): void {
  console.log('Clear 删除计划：')
  for (const item of operations) console.log(`  delete ${item.resourceType} ${item.resource}`)
  const fields = operations.filter((item) => item.resourceType === 'field').length
  const collections = operations.length - fields
  console.log(`汇总：${fields} 个关系字段，${collections} 个集合`)
  // 只标注实际计划中的字段，排除系统集合及未参与本次清理的引用。
  const external = operations.filter(item => item.resourceType === 'field' && externalFields.has(item.resource))
  if (external.length) {
    console.log(`警告：以下 ${external.length} 个外部关系字段及其数据将被删除，所在的未声明集合保留。`)
    for (const { resource } of external) console.log(`  ${resource} → ${externalFields.get(resource)}`)
  }
}

async function confirmClear(): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await prompt.question('即将删除以上集合和关系字段，此操作无法自动恢复。是否继续？(y/N) ')
    return /^(y|yes)$/i.test(answer.trim())
  } finally {
    prompt.close()
  }
}

function exitCode(error: unknown): number {
  if (!(error instanceof DskError)) return 4
  if (error.code === 'CONFIG_ERROR') return 5
  if (error.code === 'CONNECTION_ERROR') return 4
  return 2
}

function display(value: unknown): string {
  const result = JSON.stringify(value)
  return result === undefined ? '(未设置)' : result
}
