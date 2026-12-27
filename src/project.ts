import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DskError } from './errors.js'

export interface DirectusProject {
  root: string
  packageJsonPath: string
  packageJson: Record<string, unknown>
  directusVersion: string
}

export function isSupportedDirectusVersion(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const match = /^12\.([1-9]\d*)\.(?:0|[1-9]\d*)$/.exec(value)
  return match !== null && Number(match[1]) >= 8
}

export function discoverDirectusProject(startDirectory: string): DirectusProject {
  let current = path.resolve(startDirectory)

  while (true) {
    const packageJsonPath = path.join(current, 'package.json')
    if (existsSync(packageJsonPath)) {
      const packageJson = readPackageJson(packageJsonPath)
      const directusVersion = findDirectusVersion(packageJson)
      if (directusVersion) {
        const installedVersion = installedDirectusVersion(current)
        const effectiveVersion = installedVersion ?? normalizeDeclaredVersion(directusVersion)
        if (!isSupportedDirectusVersion(effectiveVersion)) {
          throw new DskError(
            `不支持 Directus ${installedVersion ?? directusVersion}`, 'CONFIG_ERROR',
            ['当前要求 Directus 12.x 稳定版，最低版本为 12.8.0'],
          )
        }
        return { root: current, packageJsonPath, packageJson, directusVersion: effectiveVersion }
      }
    }

    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  throw new DskError(
    `无法从 ${path.resolve(startDirectory)} 向上识别 Directus 项目`,
    'CONFIG_ERROR',
    ['请确认 package.json 的 dependencies 或 devDependencies 包含 directus'],
  )
}

function installedDirectusVersion(projectRoot: string): string | null {
  const file = path.join(projectRoot, 'node_modules/directus/package.json')
  if (!existsSync(file)) return null
  const value = readPackageJson(file).version
  return typeof value === 'string' ? value : null
}

function normalizeDeclaredVersion(value: string): string {
  const match = /^(?:[~^=]|>=)?\s*(\d+\.\d+\.\d+)(?=$|\s)/.exec(value.trim())
  return match?.[1] ?? value
}

function readPackageJson(filePath: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
  } catch {
    throw new DskError(`无法读取有效 JSON: ${filePath}`, 'CONFIG_ERROR')
  }
}

function findDirectusVersion(packageJson: Record<string, unknown>): string | null {
  for (const section of ['dependencies', 'devDependencies']) {
    const dependencies = packageJson[section]
    if (dependencies && typeof dependencies === 'object' && !Array.isArray(dependencies)) {
      const version = (dependencies as Record<string, unknown>).directus
      if (typeof version === 'string') return version
    }
  }
  return null
}
