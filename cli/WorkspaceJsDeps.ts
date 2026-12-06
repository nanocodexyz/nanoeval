import * as ChildProcess from 'node:child_process'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import type { FileSystem } from 'nanocode-ts/bash'
import * as Yaml from 'yaml'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Tar from '../src/Tar.ts'
import type * as WorkspaceDeps from './WorkspaceDeps.ts'

export type JsInstallCommand = {
  manager: 'npm' | 'pnpm' | 'yarn'
  cwd: string
  offline?: boolean
}

const cacheVersion = 'js-deps-v1'
const maxTypescriptJsBytes = 12 * 1024 * 1024
const installTimeoutMs = 120_000
const maxWalkDepth = 20

const prunedScopes = new Set([
  '@esbuild',
  '@rollup',
  '@swc',
  '@napi-rs',
  '@oxc-parser',
  '@vitest',
  '@jest',
  '@babel',
  '@typescript-eslint',
  '@biomejs',
  '@istanbuljs',
])

const prunedPackages = new Set([
  'esbuild',
  'rollup',
  'playwright',
  'playwright-core',
  'puppeteer',
  'chromium',
  'electron',
  'fsevents',
  'sharp',
  'canvas',
  'vitest',
  'jest',
  'jest-cli',
  'jest-runner',
  'jest-worker',
  'jest-haste-map',
  'jest-runtime',
  'babel-jest',
  'ts-jest',
  'eslint',
  'prettier',
  'webpack',
  'turbo',
  'biome',
  'c8',
  'nyc',
  'mocha',
])

const prunedDirs = new Set(['.github', 'test', 'tests', '__tests__', 'docs', 'examples'])

const prunedExtensions = [
  '.d.ts.map',
  '.tsbuildinfo',
  '.node',
  '.dylib',
  '.dll',
  '.exe',
  '.map',
  '.so',
]

const docBasenamePattern = /^(readme|changelog|history|license|authors)/i
const codeExtensionPattern = /\.(c?m?[jt]s|json)$/i
const soVersionedPattern = /\.so\..+$/i
const envAssignPattern = /^[A-Za-z_][A-Za-z0-9_]*=/
const redirectionPattern = /^(?:\d?>&?\d*|<\S*|\d?>>\S*|\d?>\S*)$/

const npmValueFlags = new Set([
  '--prefix',
  '--registry',
  '--cache',
  '--loglevel',
  '--workspace',
  '-w',
  '--include',
  '--omit',
  '--tag',
  '--userconfig',
  '--globalconfig',
  '--fetch-retries',
  '--fetch-retry-mintimeout',
  '--fetch-retry-maxtimeout',
  '--maxsockets',
])

const pnpmValueFlags = new Set([
  '--dir',
  '-C',
  '--filter',
  '-F',
  '--store-dir',
  '--registry',
  '--reporter',
  '--loglevel',
  '--config',
  '--workspace-concurrency',
  '--network-concurrency',
  '--node-linker',
])

const yarnValueFlags = new Set([
  '--cwd',
  '--registry',
  '--cache-folder',
  '--modules-folder',
  '--network-timeout',
  '--network-concurrency',
  '--mutex',
  '--mode',
])

const yarnInstallFlags = new Set([
  '--frozen-lockfile',
  '--immutable',
  '--offline',
  '--prefer-offline',
  '--ignore-scripts',
  '--ignore-engines',
  '--ignore-optional',
  '--ignore-platform',
  '--check-files',
  '--pure-lockfile',
  '--non-interactive',
  '--network-timeout',
  '--production',
  '--prod',
  '--cwd',
  '--silent',
  '--verbose',
])

function normalizePosix(p: string): string {
  const normalized = Path.posix.normalize(p || '/')
  if (normalized.length > 1 && normalized.endsWith('/')) return normalized.slice(0, -1)
  return normalized.startsWith('/') ? normalized : '/' + normalized
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let escaped = false
  let inToken = false

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
    if (escaped) {
      current += ch
      escaped = false
      inToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      inToken = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = undefined
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '#' && !inToken) break
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (inToken) tokens.push(current)
  return tokens
}

export function parseJsInstall(segment: string, workdir: string): JsInstallCommand | undefined {
  const rawTokens = tokenizeSegment(segment).filter((t) => !redirectionPattern.test(t))
  let idx = 0
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!
    if (tok === 'env' || envAssignPattern.test(tok)) {
      idx++
      continue
    }
    break
  }
  if (idx >= rawTokens.length) return undefined

  if (rawTokens[idx] === 'corepack') idx++
  if (idx >= rawTokens.length) return undefined

  const cmd = rawTokens[idx]!
  if (cmd !== 'npm' && cmd !== 'pnpm' && cmd !== 'yarn') return undefined
  const manager: 'npm' | 'pnpm' | 'yarn' = cmd
  const rest = rawTokens.slice(idx + 1)

  const valueFlags =
    manager === 'npm' ? npmValueFlags : manager === 'pnpm' ? pnpmValueFlags : yarnValueFlags

  let cwd = normalizePosix(workdir)
  let offline = false
  let sawInstallFlag = false
  const positionals: string[] = []

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (tok === '--') break
    if (tok === '-g' || tok === '--global' || tok === '--location=global') return undefined
    if (tok === '-h' || tok === '--help' || tok === '-v' || tok === '--version') return undefined
    if (tok === '--offline' || tok === '--prefer-offline') {
      offline = true
      sawInstallFlag = true
      continue
    }

    if (tok.startsWith('-')) {
      const eq = tok.indexOf('=')
      const flagName = eq === -1 ? tok : tok.slice(0, eq)
      const inlineVal = eq === -1 ? undefined : tok.slice(eq + 1)

      if (
        (manager === 'npm' && flagName === '--prefix') ||
        (manager === 'pnpm' && (flagName === '--dir' || flagName === '-C')) ||
        (manager === 'yarn' && flagName === '--cwd')
      ) {
        const dirVal = inlineVal ?? rest[++i]
        if (dirVal) cwd = normalizePosix(Path.posix.resolve(cwd, dirVal))
        if (manager === 'yarn') sawInstallFlag = true
        continue
      }

      if (manager === 'yarn' && yarnInstallFlags.has(flagName)) sawInstallFlag = true
      if (eq === -1 && valueFlags.has(flagName) && i + 1 < rest.length) i++
      continue
    }

    positionals.push(tok)
  }

  if (manager === 'npm') {
    if (positionals.length !== 1) return undefined
    const sub = positionals[0]!
    if (sub !== 'ci' && sub !== 'install' && sub !== 'i') return undefined
    return offline ? { manager, cwd, offline: true } : { manager, cwd }
  }

  if (manager === 'pnpm') {
    if (positionals.length !== 1) return undefined
    const sub = positionals[0]!
    if (sub !== 'install' && sub !== 'i') return undefined
    return offline ? { manager, cwd, offline: true } : { manager, cwd }
  }

  // yarn: yarn install, yarn --frozen-lockfile, or bare yarn with install flags
  if (positionals.length === 1 && positionals[0] === 'install') {
    return offline ? { manager, cwd, offline: true } : { manager, cwd }
  }
  if (positionals.length === 0 && (rest.length === 0 || sawInstallFlag)) {
    return offline ? { manager, cwd, offline: true } : { manager, cwd }
  }
  return undefined
}

export function shouldPrunePackage(packageName: string): boolean {
  const normalized = packageName.replace(/^\/+|\/+$/g, '')
  if (!normalized) return false
  if (normalized.startsWith('@')) {
    const slash = normalized.indexOf('/')
    const scope = slash === -1 ? normalized : normalized.slice(0, slash)
    if (prunedScopes.has(scope)) return true
    return false
  }
  if (prunedPackages.has(normalized)) return true
  if (normalized.startsWith('prettier-plugin-')) return true
  return false
}

export function shouldPruneNodeModulesPath(relPath: string, sizeBytes?: number): boolean {
  const clean = relPath.replaceAll('\\', '/').replace(/^\/+/, '')
  const parts = clean.split('/').filter(Boolean)
  if (parts.length === 0) return false

  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== 'node_modules') continue
    const next = parts[i + 1]
    if (!next) continue
    if (next === '.cache' || next === '.pnpm') return true

    let pkgName: string
    let pkgStart: number
    if (next.startsWith('@')) {
      const scoped = parts[i + 2]
      if (!scoped) return shouldPrunePackage(next)
      pkgName = next + '/' + scoped
      pkgStart = i + 3
    } else {
      pkgName = next
      pkgStart = i + 2
    }

    if (shouldPrunePackage(pkgName)) return true

    if (pkgName === 'typescript' && parts[pkgStart] === 'lib' && parts[pkgStart + 1]) {
      const libFile = parts[pkgStart + 1]!
      if (libFile.startsWith('tsserver')) return true
      if (
        libFile === 'typescript.js' &&
        sizeBytes !== undefined &&
        sizeBytes > maxTypescriptJsBytes
      )
        return true
    }

    for (let j = pkgStart; j < parts.length - 1; j++) {
      if (parts[j] === 'node_modules') break
      if (prunedDirs.has(parts[j]!)) return true
    }
  }

  const base = parts[parts.length - 1]!
  const lower = base.toLowerCase()
  for (const ext of prunedExtensions) {
    if (lower.endsWith(ext)) return true
  }
  if (soVersionedPattern.test(lower)) return true
  if (docBasenamePattern.test(base) && !codeExtensionPattern.test(base)) return true

  return false
}

async function readIfExists(
  fs: FileSystem.FileSystem,
  path: string,
): Promise<Uint8Array | undefined> {
  try {
    const stat = await fs.stat(path)
    if (!stat || stat.kind !== 'file') return undefined
    return await fs.read(path)
  } catch {
    return undefined
  }
}

function globToRegExp(pattern: string): RegExp {
  const clean = pattern.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
  let re = '^'
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!
    if (ch === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i += 1
      }
    } else if (ch === '*') {
      re += '[^/]*'
    } else if (ch === '?') {
      re += '[^/]'
    } else if (/[.+^$()|[\]\\{}]/.test(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re)
}

function extractWorkspaceGlobs(
  pkgJsonBytes: Uint8Array,
  pnpmWorkspaceBytes: Uint8Array | undefined,
): { include: RegExp[]; exclude: RegExp[] } {
  const raw: string[] = []
  try {
    const parsed = JSON.parse(Bytes.toText(pkgJsonBytes)) as Record<string, unknown>
    const ws = parsed['workspaces']
    if (Array.isArray(ws)) {
      for (const item of ws) if (typeof item === 'string') raw.push(item)
    } else if (ws && typeof ws === 'object') {
      const pkgs = (ws as Record<string, unknown>)['packages']
      if (Array.isArray(pkgs)) {
        for (const item of pkgs) if (typeof item === 'string') raw.push(item)
      }
    }
  } catch {
    // Ignore malformed package.json
  }

  if (pnpmWorkspaceBytes) {
    try {
      const doc = Yaml.parse(Bytes.toText(pnpmWorkspaceBytes)) as Record<string, unknown> | null
      const pkgs = doc?.['packages']
      if (Array.isArray(pkgs)) {
        for (const item of pkgs) if (typeof item === 'string') raw.push(item)
      }
    } catch {
      // Ignore malformed pnpm-workspace.yaml
    }
  }

  const include: RegExp[] = []
  const exclude: RegExp[] = []
  for (const entry of raw) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('!')) exclude.push(globToRegExp(trimmed.slice(1)))
    else include.push(globToRegExp(trimmed))
  }
  return { include, exclude }
}

const skipManifestWalkDirs = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'out',
  'coverage',
  '.turbo',
])

async function findWorkspacePackageJsons(
  fs: FileSystem.FileSystem,
  cwd: string,
  globs: { include: RegExp[]; exclude: RegExp[] },
): Promise<Map<string, Uint8Array>> {
  const found = new Map<string, Uint8Array>()
  const hasExplicitGlobs = globs.include.length > 0

  async function walk(relDir: string, depth: number): Promise<void> {
    if (depth > 3) return
    const absDir = relDir ? Path.posix.join(cwd, relDir) : cwd
    const entries = await fs.list(absDir).catch(() => [])
    for (const name of entries.sort()) {
      if (skipManifestWalkDirs.has(name)) continue
      const childRel = relDir ? relDir + '/' + name : name
      const childAbs = Path.posix.join(cwd, childRel)
      const stat = await fs.stat(childAbs).catch(() => null)
      if (!stat) continue
      if (stat.kind === 'directory') {
        await walk(childRel, depth + 1)
      } else if (name === 'package.json' && relDir) {
        const matches = hasExplicitGlobs
          ? globs.include.some((re) => re.test(relDir)) &&
            !globs.exclude.some((re) => re.test(relDir))
          : depth <= 2
        if (matches) {
          const data = await fs.read(childAbs).catch(() => undefined)
          if (data) found.set(childRel, data)
        }
      }
    }
  }

  await walk('', 0)
  return found
}

async function collectManifests(
  fs: FileSystem.FileSystem,
  cwd: string,
): Promise<Map<string, Uint8Array>> {
  const manifests = new Map<string, Uint8Array>()
  const rootFiles = [
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'yarn.lock',
    '.npmrc',
    '.yarnrc.yml',
    '.yarnrc',
  ]

  await Promise.all(
    rootFiles.map(async (name) => {
      const data = await readIfExists(fs, Path.posix.join(cwd, name))
      if (data) manifests.set(name, data)
    }),
  )

  const pkgJson = manifests.get('package.json')
  if (!pkgJson) return manifests

  const globs = extractWorkspaceGlobs(pkgJson, manifests.get('pnpm-workspace.yaml'))
  const members = await findWorkspacePackageJsons(fs, cwd, globs)
  for (const [relPath, data] of members) manifests.set(relPath, data)
  return manifests
}

function computeCacheKey(
  manager: 'npm' | 'pnpm' | 'yarn',
  manifests: ReadonlyMap<string, Uint8Array>,
): string {
  const hash = Crypto.createHash('sha256')
  hash.update(cacheVersion + '\0')
  hash.update(manager + '\0')
  const sortedKeys = [...manifests.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const key of sortedKeys) {
    const data = manifests.get(key)!
    hash.update(key + '\0' + data.length + '\0')
    hash.update(data)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function hasHostCommand(command: string): boolean {
  const result = ChildProcess.spawnSync(command, ['--version'], {
    stdio: 'ignore',
    timeout: 5_000,
  })
  return result.status === 0 && !result.error
}

function runHostInstall(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const child = ChildProcess.spawn(command, args, {
      cwd,
      env: {
        ...process.env,
        CI: 'true',
        HUSKY: '0',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_ignore_scripts: 'true',
        npm_config_update_notifier: 'false',
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        PUPPETEER_SKIP_DOWNLOAD: '1',
        ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
        SHARP_IGNORE_GLOBAL_LIBVIPS: '1',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const errChunks: Buffer[] = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, installTimeoutMs)

    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, stderr: String(err) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      resolve({ ok: !timedOut && code === 0, stderr: timedOut ? 'timed out' : stderr })
    })
  })
}

async function installOnHost(
  manager: 'npm' | 'pnpm' | 'yarn',
  tmpDir: string,
  manifests: ReadonlyMap<string, Uint8Array>,
): Promise<void> {
  const hasNpmLock = manifests.has('package-lock.json')
  const npmInstallFallback = async () => {
    const first = await runHostInstall(
      'npm',
      ['install', '--ignore-scripts', '--no-audit', '--no-fund'],
      tmpDir,
    )
    if (first.ok) return
    const second = await runHostInstall(
      'npm',
      ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps'],
      tmpDir,
    )
    if (!second.ok) {
      throw new Error('npm install failed: ' + (second.stderr || first.stderr))
    }
  }

  if (manager === 'npm') {
    if (hasNpmLock) {
      const ci = await runHostInstall(
        'npm',
        ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
        tmpDir,
      )
      if (ci.ok) return
    }
    await npmInstallFallback()
    return
  }

  if (manager === 'pnpm') {
    if (hasHostCommand('pnpm')) {
      const res = await runHostInstall(
        'pnpm',
        ['install', '--ignore-scripts', '--node-linker=hoisted'],
        tmpDir,
      )
      if (res.ok) return
    } else if (hasHostCommand('npx')) {
      const res = await runHostInstall(
        'npx',
        ['--yes', 'pnpm', 'install', '--ignore-scripts', '--node-linker=hoisted'],
        tmpDir,
      )
      if (res.ok) return
    }
    await npmInstallFallback()
    return
  }

  if (hasHostCommand('yarn')) {
    const res = await runHostInstall('yarn', ['install', '--ignore-scripts'], tmpDir)
    if (res.ok) return
  } else if (hasHostCommand('npx')) {
    const res = await runHostInstall(
      'npx',
      ['--yes', 'yarn', 'install', '--ignore-scripts'],
      tmpDir,
    )
    if (res.ok) return
  }
  await npmInstallFallback()
}

export async function collectNodeModules(
  rootDir: string,
  relBase = 'node_modules',
): Promise<WorkspaceDeps.FileEntry[]> {
  const entries: WorkspaceDeps.FileEntry[] = []
  const startDir = Path.join(rootDir, relBase)
  const startReal = await Fs.realpath(startDir).catch(() => undefined)
  if (!startReal) return entries

  async function walk(
    hostDir: string,
    relPrefix: string,
    ancestors: ReadonlySet<string>,
    depth: number,
  ): Promise<void> {
    if (depth > maxWalkDepth) return
    let dirents
    try {
      dirents = await Fs.readdir(hostDir, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const dirent of dirents) {
      const childHost = Path.join(hostDir, dirent.name)
      const childRel = relPrefix + '/' + dirent.name

      if (dirent.isDirectory()) {
        if (shouldPruneNodeModulesPath(childRel + '/_')) continue
      }

      let stat
      try {
        stat = await Fs.stat(childHost)
      } catch {
        continue
      }

      if (stat.isDirectory()) {
        if (shouldPruneNodeModulesPath(childRel + '/_')) continue
        const real = await Fs.realpath(childHost).catch(() => undefined)
        if (!real || ancestors.has(real)) continue
        const nextAncestors = new Set(ancestors)
        nextAncestors.add(real)
        await walk(childHost, childRel, nextAncestors, depth + 1)
        continue
      }

      if (!stat.isFile()) continue
      if (shouldPruneNodeModulesPath(childRel, stat.size)) continue

      let data: Uint8Array
      try {
        const buf = await Fs.readFile(childHost)
        data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      } catch {
        continue
      }

      const mode = stat.mode & 0o777
      entries.push({
        data,
        executable: (mode & 0o111) !== 0,
        mode,
        path: childRel,
      })
    }
  }

  await walk(startDir, relBase.replaceAll('\\', '/'), new Set([startReal]), 0)
  return entries
}

function prefixWorkspacePath(destRoot: string, relPath: string): string {
  const cleanRoot = normalizePosix(destRoot).replace(/^\/+/, '')
  const cleanRel = relPath.replace(/^\/+/, '')
  return cleanRoot ? 'fs/' + cleanRoot + '/' + cleanRel : 'fs/' + cleanRel
}

const builtinBinShims = new Set(['mocha', 'vitest', 'jest', 'tsc', 'tsx', 'vite', 'junit-to-ctrf'])

function injectBinShims(files: WorkspaceDeps.FileEntry[], cwd: string): WorkspaceDeps.FileEntry[] {
  const prefix = 'fs/' + cwd.replace(/^\/+/, '').replace(/\/+$/, '') + '/node_modules/.bin/'
  const out = files.filter((f) => {
    if (!f.path.startsWith(prefix)) return true
    const bin = f.path.slice(prefix.length)
    return !builtinBinShims.has(bin)
  })
  for (const bin of builtinBinShims) {
    out.push({
      data: Bytes.fromText('#!/bin/sh\nexec ' + bin + ' "$@"\n'),
      executable: true,
      mode: 0o755,
      path: prefix + bin,
    })
  }
  return out
}

export async function materializeJsDeps(input: {
  cache: string
  cwd: string
  fs: FileSystem.FileSystem
  manager: 'npm' | 'pnpm' | 'yarn'
  targetDir?: string
}): Promise<{ cached: boolean; files: WorkspaceDeps.FileEntry[]; totalBytes: number }> {
  const cwd = normalizePosix(input.cwd)
  const destRoot = normalizePosix(input.targetDir ?? cwd)
  const manifests = await collectManifests(input.fs, cwd)
  if (!manifests.has('package.json')) {
    return { cached: false, files: [], totalBytes: 0 }
  }

  const key = computeCacheKey(input.manager, manifests)
  const cacheDir = Path.join(input.cache, 'js-deps')
  const cachePath = Path.join(cacheDir, key + '.tar')

  try {
    const cachedTar = await Fs.readFile(cachePath)
    const unpacked = Tar.unpack(
      new Uint8Array(cachedTar.buffer, cachedTar.byteOffset, cachedTar.byteLength),
    )
    let totalBytes = 0
    const files: WorkspaceDeps.FileEntry[] = unpacked.map((entry) => {
      totalBytes += entry.data.byteLength
      return {
        data: entry.data,
        executable: Boolean(entry.executable),
        ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
        path: prefixWorkspacePath(destRoot, entry.path),
      }
    })
    const shimmed = injectBinShims(files, input.cwd)
    return {
      cached: true,
      files: shimmed,
      totalBytes: shimmed.reduce((s, f) => s + f.data.byteLength, 0),
    }
  } catch {
    // Cache miss or unreadable archive
  }

  const tmpDir = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-js-deps-'))
  try {
    for (const [relPath, data] of manifests) {
      const dest = Path.join(tmpDir, relPath)
      await Fs.mkdir(Path.dirname(dest), { recursive: true })
      await Fs.writeFile(dest, data)
    }

    await installOnHost(input.manager, tmpDir, manifests)

    const relEntries = await collectNodeModules(tmpDir, 'node_modules')
    for (const relPath of manifests.keys()) {
      if (relPath === 'package.json' || !relPath.endsWith('/package.json')) continue
      const memberDir = relPath.slice(0, -'/package.json'.length)
      const memberModules = await collectNodeModules(tmpDir, memberDir + '/node_modules')
      for (const entry of memberModules) relEntries.push(entry)
    }

    const archive = Tar.pack(relEntries)
    await Fs.mkdir(cacheDir, { recursive: true })
    const tmpArchive = cachePath + '.' + process.pid + '.' + Crypto.randomBytes(4).toString('hex')
    await Fs.writeFile(tmpArchive, archive)
    await Fs.rename(tmpArchive, cachePath)

    let totalBytes = 0
    const files: WorkspaceDeps.FileEntry[] = relEntries.map((entry) => {
      totalBytes += entry.data.byteLength
      return {
        ...entry,
        path: prefixWorkspacePath(destRoot, entry.path),
      }
    })
    const shimmed = injectBinShims(files, input.cwd)
    return {
      cached: false,
      files: shimmed,
      totalBytes: shimmed.reduce((sum, f) => sum + f.data.byteLength, 0),
    }
  } finally {
    await Fs.rm(tmpDir, { force: true, recursive: true }).catch(() => {})
  }
}

export function ctrfReporterShims(): WorkspaceDeps.FileEntry[] {
  const jestPkg =
    JSON.stringify(
      {
        name: 'jest-ctrf-json-reporter',
        version: '0.0.0-shim',
        main: 'index.js',
      },
      null,
      2,
    ) + '\n'

  const jestIndex = [
    "'use strict'",
    'class JestCtrfJsonReporter {',
    '  constructor(_globalConfig, _options) {}',
    '  onRunComplete() {}',
    '}',
    'module.exports = JestCtrfJsonReporter',
    'module.exports.default = JestCtrfJsonReporter',
    '',
  ].join('\n')

  const mochaPkg =
    JSON.stringify(
      {
        name: 'mocha-ctrf-json-reporter',
        version: '0.0.0-shim',
        main: 'dist/index.js',
      },
      null,
      2,
    ) + '\n'

  const mochaIndex = [
    "'use strict'",
    'function MochaCtrfJsonReporter(_runner, _options) {}',
    'module.exports = MochaCtrfJsonReporter',
    'module.exports.default = MochaCtrfJsonReporter',
    '',
  ].join('\n')

  return [
    {
      data: Bytes.fromText(jestPkg),
      executable: false,
      path: 'fs/opt/jest-ctrf/node_modules/jest-ctrf-json-reporter/package.json',
    },
    {
      data: Bytes.fromText(jestIndex),
      executable: false,
      path: 'fs/opt/jest-ctrf/node_modules/jest-ctrf-json-reporter/dist/index.js',
    },
    {
      data: Bytes.fromText('module.exports = require("./dist/index.js")\n'),
      executable: false,
      path: 'fs/opt/jest-ctrf/node_modules/jest-ctrf-json-reporter/index.js',
    },
    {
      data: Bytes.fromText(mochaPkg),
      executable: false,
      path: 'fs/opt/ctrf/node_modules/mocha-ctrf-json-reporter/package.json',
    },
    {
      data: Bytes.fromText(mochaIndex),
      executable: false,
      path: 'fs/opt/ctrf/node_modules/mocha-ctrf-json-reporter/dist/index.js',
    },
  ]
}
