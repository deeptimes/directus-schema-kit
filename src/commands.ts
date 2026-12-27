import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { loadConfig } from './config.js'
import { DskError } from './errors.js'
import { executeApply } from './apply.js'
import { executeClear } from './clear.js'
import { executeCleanup, type CleanupMode, type CleanupPlan, type CleanupResult } from './cleanup.js'
import { readCleanupSnapshot } from './cleanup-reader.js'
import { DirectusReader, DirectusWriter, IncompletePermissionsError } from './directus.js'
import { diagnoseProject } from './doctor.js'
import { directusConnection, loadProjectEnvironment } from './env.js'
import { initializeWorkspace, type InitResult } from './init.js'
import { compileManifest } from './manifest.js'
import { createPlan, extraSchema } from './plan.js'
import { loadSeedBatches, runSeeds } from './seed.js'
import { ManagedResources, readManagedState } from './managed-resources.js'
import { requiresCustomPermissionRules, runResourceSync, syncResources } from './resources.js'
import { discoverDirectusProject } from './project.js'
import { readValidatedManifest, validateManifest, validateWorkspace } from './validate.js'
import type { ApplyResult, BootstrapResult, ClearOperation, ClearResult, DoctorResult, Manifest, Plan, ResourceSyncResult, SeedResult } from './types.js'

export interface CommandContext {
  cwd: string
  configPath?: string
  packageVersion: string
}

export async function initCommand(context: CommandContext, dryRun: boolean): Promise<InitResult & { manifest?: string }> {
  const project = discoverDirectusProject(context.cwd)
  const result = initializeWorkspace(project.root, dryRun)
  if (dryRun) return result
  const manifest = await buildCommand({ ...context, cwd: project.root }, false)
  return { ...result, manifest: manifest.path }
}

export async function buildCommand(context: CommandContext, check: boolean): Promise<{ path: string; changed: boolean }> {
  const project = discoverDirectusProject(context.cwd)
  const loaded = loadConfig(project.root, context.configPath)
  const manifest = await compileManifest({
    config: loaded.config,
    configDirectory: loaded.directory,
    projectRoot: project.root,
    packageVersion: context.packageVersion,
  })
  const errors = validateManifest(manifest, loaded.config)
  if (errors.length > 0) throw new DskError('Manifest 语义校验失败', 'VALIDATION_ERROR', errors)
  const manifestPath = path.resolve(loaded.directory, loaded.config.paths.manifest)
  const content = JSON.stringify(manifest, null, 2) + '\n'
  const current = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : null
  const changed = current !== content
  if (check && changed) throw new DskError('Manifest 与 DSL 源码不一致', 'VALIDATION_ERROR', ['请运行 dsk build 更新 Manifest'])
  if (!check && changed) atomicWrite(manifestPath, content)
  return { path: manifestPath, changed }
}

export async function validateCommand(context: CommandContext): Promise<{ manifestPath: string; collections: number; fields: number; seeds: number }> {
  const project = discoverDirectusProject(context.cwd)
  const loaded = loadConfig(project.root, context.configPath)
  const result = await validateWorkspace({ config: loaded.config, configDirectory: loaded.directory, projectRoot: project.root })
  return {
    manifestPath: path.resolve(loaded.directory, loaded.config.paths.manifest),
    collections: result.manifest.collections.length,
    fields: result.manifest.fields.length,
    seeds: result.seedFiles,
  }
}

export async function planCommand(context: CommandContext): Promise<Plan> {
  return (await preparePlan(context)).plan
}

export async function applyCommand(context: CommandContext, options: { dryRun?: boolean }): Promise<ApplyResult> {
  const prepared = await preparePlan(context)
  const writer = new DirectusWriter(prepared.connection.url, prepared.connection.token)
  return executeApply({ manifest: prepared.manifest, plan: prepared.plan, writer, dryRun: options.dryRun ?? false })
}

export async function bootstrapCommand(context: CommandContext, options: { dryRun?: boolean } = {}): Promise<BootstrapResult> {
  const dryRun = options.dryRun ?? false
  const build = await buildCommand(context, false)
  const validation = await validateCommand(context)
  const { plan, managedEnabled } = await preparePlan(context)
  // 在首次 Schema 写入前拦截已知的身份冲突。实际应用资源时重新读取。
  if (!dryRun && managedEnabled && !plan.summary.conflict && !plan.summary.dangerous) {
    const preview = await resourcesApplyCommand(context, { dryRun: true })
    if (preview.status === 'blocked') {
      return { bootstrapVersion: 1, dryRun, status: 'blocked', stopped: 'resources', build, validation, planSummary: plan.summary, resources: preview }
    }
  }
  const apply = await applyCommand(context, { dryRun })
  if (apply.status !== 'success') {
    return {
      bootstrapVersion: 1,
      dryRun,
      status: apply.status,
      stopped: 'apply',
      build,
      validation,
      planSummary: plan.summary,
      apply,
    }
  }
  const resources = await resourcesApplyCommand(context, { dryRun })
  if (resources.status !== 'success') {
    return {
      bootstrapVersion: 1,
      dryRun,
      status: resources.status,
      stopped: 'resources',
      build,
      validation,
      planSummary: plan.summary,
      apply,
      resources,
    }
  }
  return {
    bootstrapVersion: 1,
    dryRun,
    status: 'success',
    build,
    validation,
    planSummary: plan.summary,
    apply,
    resources,
  }
}

export async function seedCommand(context: CommandContext, options: { path?: string; dryRun?: boolean; plan?: boolean }): Promise<SeedResult> {
  if (options.dryRun && options.plan) throw new DskError('--dry-run 与 --plan 不能同时使用', 'CONFIG_ERROR')
  const project = discoverDirectusProject(context.cwd)
  const loaded = loadConfig(project.root, context.configPath)
  const pattern = seedPattern(options.path, project.root, loaded.config.paths.seeds)
  const batches = await loadSeedBatches(pattern, options.path ? project.root : loaded.directory)
  const mode = options.dryRun ? 'dry-run' : options.plan ? 'plan' : 'apply'
  if (mode === 'dry-run') return runSeeds({ batches, mode })
  const connection = directusConnection(loaded.config, loaded.directory)
  const reader = new DirectusReader(connection.url, connection.token)
  const writer = new DirectusWriter(connection.url, connection.token)
  return runSeeds({ batches, mode, reader, ...(mode === 'apply' ? { writer } : {}) })
}

async function resourceWorkspace(context: CommandContext, apply = false) {
  const project = discoverDirectusProject(context.cwd)
  const loaded = loadConfig(project.root, context.configPath)
  const workspace = { config: loaded.config, configDirectory: loaded.directory, projectRoot: project.root }
  const manifest = apply ? (await validateWorkspace(workspace)).manifest : await readValidatedManifest(workspace)
  const connection = directusConnection(loaded.config, loaded.directory)
  const reader = new DirectusReader(connection.url, connection.token)
  const environment = loadProjectEnvironment(loaded.config, loaded.directory)
  return { loaded, manifest, connection, reader, environment }
}

interface Diagnostic {
  resource: string
  code: 'INCOMPLETE_READ' | 'READ_FAILED' | 'CUSTOM_RULES_DISABLED'
  message: string
  expected?: number
  received?: number
}

function readFailure(resource: string, error: unknown): Diagnostic {
  if (error instanceof IncompletePermissionsError) {
    return { resource, code: 'INCOMPLETE_READ', message: error.message, received: error.received,
      ...(error.expected === undefined ? {} : { expected: error.expected }) }
  }
  if (!(error instanceof DskError) || error.code !== 'CONNECTION_ERROR') throw error
  return { resource, code: 'READ_FAILED', message: error.message }
}

async function inspectLocal(
  workspace: Awaited<ReturnType<typeof resourceWorkspace>>,
  options: { dryRun: boolean; confirm?: boolean; confirmDestructive?: boolean },
  diagnostics?: Diagnostic[],
) {
  const { loaded, manifest, reader, connection, environment } = workspace
  const fields = ['id', 'project_id', ...Object.keys(manifest.resources.settings?.[0]?.data ?? {})]
  if (manifest.resources.roles.some((row) => row.delete)) fields.push('public_registration_role')
  if (manifest.resources.folders.some((row) => row.delete)) fields.push('storage_default_folder', 'default_exports_folder')
  const settings = await reader.readObject('settings', fields.join(','))
  const managed = new ManagedResources(loaded.directory, settings.project_id, options.confirm)
  const dryRun = options.dryRun || diagnostics !== undefined
  // status 独立报告许可和读取结果。adopt 和 apply 仍执行完整预检。
  if (diagnostics && requiresCustomPermissionRules(manifest.resources)) {
    try {
      if (!await reader.getCustomPermissionRulesEnabled()) {
        diagnostics.push({ resource: 'permissions', code: 'CUSTOM_RULES_DISABLED', message: '未启用 custom_permission_rules_enabled，无法同步自定义权限规则' })
      }
    } catch (error) {
      diagnostics.push(readFailure('license', error))
    }
  }
  const onReadError = (endpoint: string, error: unknown) => {
    if (!diagnostics) throw error
    diagnostics.push(readFailure(endpoint, error))
    managed.unavailable.add(endpoint)
  }
  const result = await runResourceSync({
    definitions: manifest.resources,
    reader: {
      ...(!diagnostics ? { getCustomPermissionRulesEnabled: () => reader.getCustomPermissionRulesEnabled() } : {}),
      listSystemResource: async (endpoint) => {
        if (endpoint === 'settings') return [settings]
        try {
          if (endpoint === 'relations') return await reader.readRelations()
          return await (endpoint === 'permissions' ? reader.listStoredPermissions() : reader.listAll(endpoint))
        } catch (error) {
          onReadError(endpoint, error)
          return []
        }
      },
      hasReference: async (endpoint, field, id) => {
        try {
          return await reader.hasReference(endpoint, field, id)
        } catch (error) {
          onReadError(endpoint, error)
          return false
        }
      },
    },
    ...(!dryRun ? { writer: new DirectusWriter(connection.url, connection.token) } : {}),
    environment, dryRun,
    confirmDestructive: options.confirmDestructive ?? false,
  }, managed)
  return { managed, result }
}

export async function resourcesApplyCommand(context: CommandContext, options: { dryRun?: boolean; confirmDestructive?: boolean }): Promise<ResourceSyncResult> {
  const workspace = await resourceWorkspace(context, true)
  if (workspace.loaded.config.managedResources?.enabled) {
    const { result } = await inspectLocal(workspace, { ...options, dryRun: options.dryRun ?? false })
    return result
  }
  const { manifest, connection, reader, environment } = workspace
  return syncResources({
    definitions: manifest.resources, reader, environment,
    writer: new DirectusWriter(connection.url, connection.token),
    dryRun: options.dryRun ?? false,
    confirmDestructive: options.confirmDestructive ?? false,
  })
}

export async function resourcesAdoptCommand(context: CommandContext, options: { dryRun?: boolean; confirm?: boolean } = {}) {
  const dryRun = options.dryRun ?? false
  const workspace = await resourceWorkspace(context)
  const { loaded } = workspace
  // 认领始终只读 Directus。确认后仅保存本地登记和配置。
  const { managed, result } = await inspectLocal(workspace, { ...options, dryRun: true })
  const blocked = managed.mismatch || result.operations.some((op) => op.action === 'conflict')
  if (!dryRun && !blocked) {
    managed.save()
    if (!loaded.config.managedResources?.enabled) {
      atomicWrite(loaded.path, JSON.stringify({ ...loaded.config, managedResources: { enabled: true } }, null, 2) + '\n')
    }
  }
  return { reportVersion: 1, dryRun, blocked, binding: dryRun || blocked ? managed.binding : 'active', resources: managed.resources }
}

async function inspectSchema({ reader, manifest, connection }: Awaited<ReturnType<typeof resourceWorkspace>>) {
  const state = await reader.readState()
  const plan = createPlan(manifest, state, connection.url, connection.databaseClient)
  // 只报告属性路径，不将原始配置或解析后的环境变量写入诊断。
  const schema: Array<{ type: string; key: string; status: string; source?: string; fields?: string[]; reason?: string }> = plan.operations.map((op) => ({
    type: op.resourceType, key: op.resource, status: op.action, source: op.source, fields: op.changes.map((change) => change.path),
    ...(op.reason ? { reason: op.reason } : {}),
  }))
  schema.push(...extraSchema(state, plan.operations))
  return schema
}

export async function statusCommand(context: CommandContext) {
  const workspace = await resourceWorkspace(context)
  const diagnostics: Diagnostic[] = []
  const schema = await inspectSchema(workspace).catch((error: unknown) => {
    diagnostics.push(readFailure('schema', error))
    return []
  })
  const inspection = await inspectLocal(workspace, { dryRun: true }, diagnostics).catch((error: unknown) => {
    if (diagnostics.some((issue) => issue.resource === 'schema')) throw error
    diagnostics.push(readFailure('resources', error))
  })
  const resources = inspection?.managed.resources ?? []
  const complete = diagnostics.every((issue) => issue.code === 'CUSTOM_RULES_DISABLED') && !resources.some((row) => row.status === 'unknown')
  const blocked = !complete || diagnostics.length > 0 || inspection?.result.status === 'blocked'
    || schema.some((item) => item.status === 'conflict' || item.status === 'dangerous')
  return {
    reportVersion: 1, complete, blocked, enabled: workspace.loaded.config.managedResources?.enabled ?? false,
    binding: inspection?.managed.binding ?? 'unknown', manifestFresh: true, manifestDigest: workspace.manifest.source.digest,
    schema, resources, diagnostics: diagnostics.sort((a, b) => a.resource.localeCompare(b.resource)),
  }
}

export async function clearCommand(context: CommandContext, options: {
  confirm?: boolean
  authorize?: (operations: readonly ClearOperation[]) => Promise<boolean>
  onTarget?: (origin: string, externalFields: ReadonlyMap<string, string>) => void
}): Promise<ClearResult> {
  const project = discoverDirectusProject(context.cwd)
  const loaded = loadConfig(project.root, context.configPath)
  const validated = await validateWorkspace({ config: loaded.config, configDirectory: loaded.directory, projectRoot: project.root })
  const connection = directusConnection(loaded.config, loaded.directory)
  const reader = new DirectusReader(connection.url, connection.token)
  const writer = new DirectusWriter(connection.url, connection.token)
  const state = await reader.readState()
  if (options.onTarget) {
    const declared = new Set(validated.manifest.collections.map(row => row.collection))
    const externalFields = new Map<string, string>()
    for (const { collection, field, related_collection } of state.relations) {
      if (!declared.has(collection) && related_collection && declared.has(related_collection)) {
        externalFields.set(`${collection}.${field}`, related_collection)
      }
    }
    options.onTarget(new URL(connection.url).origin, externalFields)
  }
  return executeClear({
    manifest: validated.manifest,
    state,
    writer,
    confirm: options.confirm ?? false,
    ...(options.authorize ? { authorize: options.authorize } : {}),
    enabled: loaded.config.safety?.clearEnabled ?? true,
  })
}

export async function cleanupCommand(context: CommandContext, options: {
  mode: CleanupMode
  dryRun?: boolean
  confirm?: boolean
  adminUser?: string
  authorize?: (plan: CleanupPlan) => Promise<boolean>
  onTarget?: (origin: string) => void
}): Promise<CleanupResult> {
  if (options.dryRun && options.confirm) throw new DskError('--dry-run 不能与 --confirm 同时使用', 'CONFIG_ERROR')
  const project = discoverDirectusProject(context.cwd)
  const loaded = loadConfig(project.root, context.configPath)
  const validated = await validateWorkspace({ config: loaded.config, configDirectory: loaded.directory, projectRoot: project.root })
  const connection = directusConnection(loaded.config, loaded.directory)
  options.onTarget?.(new URL(connection.url).origin)
  const environment = loadProjectEnvironment(loaded.config, loaded.directory)
  const reader = new DirectusReader(connection.url, connection.token)
  const first = await readCleanupSnapshot(reader, options.mode)
  const preserveUserIds: string[] = []
  if (options.adminUser) preserveUserIds.push(options.adminUser)
  else if (environment.ADMIN_EMAIL) {
    const matches = first.resources.users.filter((row) => typeof row.email === 'string' && row.email.toLowerCase() === environment.ADMIN_EMAIL!.toLowerCase())
    if (matches.length !== 1 || typeof matches[0]?.id !== 'string') throw new DskError('无法唯一定位 ADMIN_EMAIL 指定的初始管理员；请使用 --admin-user <id> 明确保留账号', 'CONFIG_ERROR')
    preserveUserIds.push(matches[0].id)
  }
  let initial = true
  let latest = first
  const managed = options.mode === 'full' && loaded.config.managedResources?.enabled && readManagedState(loaded.directory)
    ? new ManagedResources(loaded.directory, first.settings.project_id) : undefined
  if (managed?.mismatch) throw new DskError('实例 project_id 已变化，reset 前请先核对受管登记', 'CONFIG_ERROR')
  const result = await executeCleanup({
    mode: options.mode, manifest: validated.manifest, environment, preserveUserIds,
    writer: new DirectusWriter(connection.url, connection.token),
    readSnapshot: async () => {
      if (initial) {
        initial = false
        return first
      }
      latest = await readCleanupSnapshot(reader, options.mode)
      return latest
    },
    dryRun: options.dryRun ?? false, confirm: options.confirm ?? false,
    enabled: loaded.config.safety?.clearEnabled ?? true,
    ...(options.authorize ? { authorize: options.authorize } : {}),
  })
  if (!managed || result.dryRun) return result
  // 仅在最终快照通过验证后对账。执行中断时只能信任已成功的 DELETE。
  if (result.verified) managed.reconcile(latest.resources)
  else {
    for (const op of result.completed) {
      if (op.kind === 'resource' && op.id !== undefined) managed.remove(op.resource, op.id)
    }
  }
  try {
    managed.save()
  } catch {
    const reason = result.failure?.message ?? '实例已完成清理和验证'
    return { ...result, status: 'failed', failure: { ...result.failure, message: reason + '，本地登记保存失败，请核对登记后再同步' } }
  }
  return result
}

export function doctorCommand(context: CommandContext): Promise<DoctorResult> {
  return diagnoseProject(context.cwd, context.configPath)
}

async function preparePlan(context: CommandContext): Promise<{
  manifest: Manifest
  plan: Plan
  connection: { url: string; token?: string }
  managedEnabled: boolean
}> {
  const project = discoverDirectusProject(context.cwd)
  const loaded = loadConfig(project.root, context.configPath)
  const validated = await validateWorkspace({ config: loaded.config, configDirectory: loaded.directory, projectRoot: project.root })
  const connection = directusConnection(loaded.config, loaded.directory)
  const state = await new DirectusReader(connection.url, connection.token).readState()
  return {
    manifest: validated.manifest,
    managedEnabled: loaded.config.managedResources?.enabled ?? false,
    plan: createPlan(validated.manifest, state, connection.url, connection.databaseClient),
    connection,
  }
}

function atomicWrite(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.tmp`
  writeFileSync(temporary, content, 'utf8')
  renameSync(temporary, filePath)
}

function seedPattern(requestedPath: string | undefined, projectRoot: string, configuredPattern: string): string {
  if (!requestedPath) return configuredPattern
  const absolute = path.resolve(projectRoot, requestedPath)
  if (!existsSync(absolute)) throw new DskError(`Seed 路径不存在: ${absolute}`, 'CONFIG_ERROR')
  return statSync(absolute).isDirectory() ? `${requestedPath.replace(/\/$/, '')}/**/*.json` : requestedPath
}
