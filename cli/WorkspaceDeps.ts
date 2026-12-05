import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { PythonWheels } from 'nanocode-ts/bash'
import * as Toml from 'smol-toml'
import * as Zip from '../datasets/Zip.ts'
import * as Bytes from '../src/internal/Bytes.ts'

export class FetchError extends Error {
  override name = 'WorkspaceDeps.FetchError'
}

export type FileEntry = { data: Uint8Array; executable: boolean; mode?: number; path: string }

export type Materialized = {
  downloads: string[]
  files: FileEntry[]
  native: string[]
  packages: string[]
  venvs: string[]
}

export const providedPackages = new Set([
  ...PythonWheels.defaultProvidedPackages,
  'harbor-rewardkit',
  'playwright',
  'psutil',
  'rtree',
])

const defaultMaxDownloadBytes = 8 * 1024 * 1024

export function normalizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-')
}

function markerMatches(marker: string): boolean {
  const m = marker.trim()
  if (!m) return true
  if (/\bextra\s*(?:==|in\b)/i.test(m)) return false
  if (/sys_platform\s*==\s*['"](win32|darwin|cygwin|freebsd)['"]/i.test(m)) return false
  if (/os_name\s*==\s*['"]nt['"]/i.test(m)) return false
  if (/platform_system\s*==\s*['"](Windows|Darwin)['"]/i.test(m)) return false
  if (/implementation_name\s*==\s*['"]pypy['"]/i.test(m)) return false
  const pyLt = /python_version\s*<\s*['"]3\.(\d+)['"]/.exec(m)
  if (pyLt && Number(pyLt[1]) <= 14) return false
  const pyLe = /python_version\s*<=\s*['"]3\.(\d+)['"]/.exec(m)
  if (pyLe && Number(pyLe[1]) < 14) return false
  const pyEq = /python_version\s*==\s*['"]3\.(\d+)['"]/.exec(m)
  if (pyEq && Number(pyEq[1]) !== 14) return false
  return true
}

export type Requirement = { name: string; version?: string }

export function parseRequirement(raw: string): Requirement | undefined {
  const clean = raw.replace(/#.*$/, '').trim()
  if (!clean || clean.startsWith('-')) return undefined
  const [specPart, markerPart] = clean.split(';', 2)
  if (markerPart !== undefined && !markerMatches(markerPart)) return undefined
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/.exec(specPart!.trim())
  if (!match) return undefined
  const name = normalizeName(match[1]!)
  const rest = match[2]!.trim()
  const pinned = /^==\s*([A-Za-z0-9._+-]+)/.exec(rest)
  return pinned ? { name, version: pinned[1]! } : { name }
}

export function parsePyproject(
  text: string,
  options: { groups?: 'all' | 'test' } = {},
): Requirement[] {
  let doc: Record<string, unknown>
  try {
    doc = Toml.parse(text) as Record<string, unknown>
  } catch {
    return []
  }
  const raw: string[] = []
  const project = doc['project'] as Record<string, unknown> | undefined
  if (Array.isArray(project?.['dependencies'])) {
    for (const item of project['dependencies']) if (typeof item === 'string') raw.push(item)
  }
  const groups = doc['dependency-groups'] as Record<string, unknown> | undefined
  if (groups && typeof groups === 'object') {
    for (const [gName, list] of Object.entries(groups)) {
      if (options.groups === 'test' && gName !== 'test' && gName !== 'tests') continue
      if (!Array.isArray(list)) continue
      for (const item of list) if (typeof item === 'string') raw.push(item)
    }
  }
  const tool = doc['tool'] as Record<string, unknown> | undefined
  const poetry = tool?.['poetry'] as Record<string, unknown> | undefined
  const addPoetryDeps = (table: unknown) => {
    if (!table || typeof table !== 'object') return
    for (const [depName, spec] of Object.entries(table as Record<string, unknown>)) {
      if (normalizeName(depName) === 'python') continue
      if (typeof spec === 'string') {
        raw.push(spec.startsWith('==') ? depName + spec : depName)
      } else if (spec && typeof spec === 'object') {
        const rec = spec as Record<string, unknown>
        if (
          rec['optional'] === true ||
          typeof rec['path'] === 'string' ||
          typeof rec['git'] === 'string'
        )
          continue
        const ver =
          typeof rec['version'] === 'string' && rec['version'].startsWith('==')
            ? rec['version']
            : ''
        raw.push(depName + ver)
      }
    }
  }
  addPoetryDeps(poetry?.['dependencies'])
  const poetryGroups = poetry?.['group'] as Record<string, unknown> | undefined
  if (poetryGroups && typeof poetryGroups === 'object') {
    for (const [gName, grp] of Object.entries(poetryGroups)) {
      if ((gName === 'test' || gName === 'tests') && grp && typeof grp === 'object')
        addPoetryDeps((grp as Record<string, unknown>)['dependencies'])
    }
  }
  return raw.flatMap((line) => {
    const parsed = parseRequirement(line)
    return parsed ? [parsed] : []
  })
}

export function parseRequirements(text: string): Requirement[] {
  const out: Requirement[] = []
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    const parsed = parseRequirement(line)
    if (parsed) out.push(parsed)
  }
  return out
}

type LockedWheel = { hash?: string; url: string }
type LockedPackage = {
  dependencies: { marker?: string; name: string }[]
  name: string
  version?: string
  wheels: LockedWheel[]
}

export function parseUvLock(text: string): Map<string, LockedPackage[]> {
  const map = new Map<string, LockedPackage[]>()
  let doc: Record<string, unknown>
  try {
    doc = Toml.parse(text) as Record<string, unknown>
  } catch {
    return map
  }
  const list = doc['package']
  if (!Array.isArray(list)) return map
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    if (typeof rec['name'] !== 'string') continue
    const name = normalizeName(rec['name'])
    const deps: { marker?: string; name: string }[] = []
    if (Array.isArray(rec['dependencies'])) {
      for (const dep of rec['dependencies']) {
        if (!dep || typeof dep !== 'object') continue
        const drec = dep as Record<string, unknown>
        if (typeof drec['name'] !== 'string') continue
        deps.push({
          ...(typeof drec['marker'] === 'string' ? { marker: drec['marker'] } : {}),
          name: normalizeName(drec['name']),
        })
      }
    }
    const wheels: LockedWheel[] = []
    if (Array.isArray(rec['wheels'])) {
      for (const whl of rec['wheels']) {
        if (!whl || typeof whl !== 'object') continue
        const wrec = whl as Record<string, unknown>
        if (typeof wrec['url'] !== 'string') continue
        wheels.push({
          ...(typeof wrec['hash'] === 'string' ? { hash: wrec['hash'] } : {}),
          url: wrec['url'],
        })
      }
    }
    const pkg: LockedPackage = {
      dependencies: deps,
      name,
      ...(typeof rec['version'] === 'string' ? { version: rec['version'] } : {}),
      wheels,
    }
    const existing = map.get(name)
    if (existing) existing.push(pkg)
    else map.set(name, [pkg])
  }
  return map
}

function isPureWheelFilename(filenameOrUrl: string): boolean {
  const clean = filenameOrUrl.split('?')[0]!.split('/').at(-1) ?? ''
  if (!clean.endsWith('.whl')) return false
  const parts = clean.slice(0, -4).split('-')
  if (parts.length < 5) return false
  const platform = parts.at(-1)!
  const abi = parts.at(-2)!
  const py = parts.at(-3)!
  if (abi !== 'none' || platform !== 'any') return false
  return py.split('.').some((tag) => /^py3\d*$/.test(tag))
}

function sha256Hex(bytes: Uint8Array): string {
  return Crypto.createHash('sha256').update(bytes).digest('hex')
}

async function fetchCached(input: {
  cacheDir: string
  fetchFn: typeof fetch
  key: string
  maxBytes?: number
  sha256?: string
  url: string
}): Promise<Uint8Array> {
  const target = Path.join(input.cacheDir, input.key)
  const existing = await Fs.readFile(target).catch(() => undefined)
  if (existing) {
    if (!input.sha256 || sha256Hex(existing) === input.sha256) return new Uint8Array(existing)
  }
  const response = await input.fetchFn(input.url, { redirect: 'follow' })
  if (!response.ok) {
    await response.body?.cancel()
    throw new FetchError(input.url + ' answered ' + response.status)
  }
  const lenHeader = response.headers.get('content-length')
  if (input.maxBytes !== undefined && lenHeader && Number(lenHeader) > input.maxBytes) {
    await response.body?.cancel()
    throw new FetchError(input.url + ' exceeds maxBytes ' + input.maxBytes)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (input.maxBytes !== undefined && bytes.byteLength > input.maxBytes)
    throw new FetchError(input.url + ' exceeds maxBytes ' + input.maxBytes)
  if (input.sha256 && sha256Hex(bytes) !== input.sha256)
    throw new FetchError(input.url + ' sha256 mismatch')
  await Fs.mkdir(input.cacheDir, { recursive: true })
  const temp = target + '.' + Crypto.randomBytes(6).toString('hex')
  await Fs.writeFile(temp, bytes)
  await Fs.rename(temp, target)
  return bytes
}

type PypiReleaseFile = {
  digests?: { sha256?: string }
  filename: string
  packagetype: string
  url: string
}

type PypiJson = {
  info?: { requires_dist?: string[] | null; version?: string }
  urls?: PypiReleaseFile[]
}

async function resolveFromPypi(input: {
  fetchFn: typeof fetch
  name: string
  version?: string
}): Promise<{ deps: Requirement[]; sha256?: string; url: string } | undefined> {
  const endpoint = input.version
    ? 'https://pypi.org/pypi/' +
      encodeURIComponent(input.name) +
      '/' +
      encodeURIComponent(input.version) +
      '/json'
    : 'https://pypi.org/pypi/' + encodeURIComponent(input.name) + '/json'
  const response = await input.fetchFn(endpoint, { redirect: 'follow' })
  if (!response.ok) {
    await response.body?.cancel()
    return undefined
  }
  const payload = (await response.json()) as PypiJson
  const wheel = (payload.urls ?? []).find(
    (file) => file.packagetype === 'bdist_wheel' && isPureWheelFilename(file.filename),
  )
  if (!wheel) return undefined
  const deps: Requirement[] = []
  for (const raw of payload.info?.requires_dist ?? []) {
    const parsed = parseRequirement(raw)
    if (parsed) deps.push(parsed)
  }
  return {
    deps,
    ...(wheel.digests?.sha256 ? { sha256: wheel.digests.sha256 } : {}),
    url: wheel.url,
  }
}

function metadataRequires(bytes: Uint8Array): Requirement[] {
  const text = Bytes.toText(bytes)
  const out: Requirement[] = []
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    if (!line.startsWith('Requires-Dist:')) continue
    const parsed = parseRequirement(line.slice('Requires-Dist:'.length))
    if (parsed) out.push(parsed)
  }
  return out
}

function unpackWheel(wheelBytes: Uint8Array): { deps: Requirement[]; files: FileEntry[] } {
  const raw = Zip.unpack(wheelBytes)
  const files: FileEntry[] = []
  let deps: Requirement[] = []
  for (const entry of raw) {
    const parts = entry.path.split('/')
    if (parts.some((p) => p === '__pycache__') || entry.path.endsWith('.pyc')) continue
    if (entry.path.startsWith('music21/corpus/') && !entry.path.endsWith('.py')) continue
    let rel = entry.path
    const dataIdx = parts.findIndex((p) => p.endsWith('.data'))
    if (dataIdx === 0 && parts.length >= 3 && (parts[1] === 'purelib' || parts[1] === 'platlib')) {
      rel = parts.slice(2).join('/')
    } else if (dataIdx === 0) {
      continue
    }
    const top = rel.split('/')[0]!
    if (top.endsWith('.dist-info')) {
      const base = rel.slice(top.length + 1)
      if (base === 'METADATA') deps = metadataRequires(entry.data)
      if (base !== 'METADATA' && base !== 'top_level.txt' && base !== 'entry_points.txt') continue
    }
    files.push({
      data: entry.data,
      executable: entry.executable,
      path: 'site-packages/' + rel,
    })
  }
  return { deps, files }
}

function logicalLines(text: string): string[] {
  const out: string[] = []
  let current = ''
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = raw.trim()
    if (!current && (!trimmed || trimmed.startsWith('#'))) continue
    if (trimmed.endsWith('\\')) {
      current += trimmed.slice(0, -1) + ' '
      continue
    }
    current += trimmed
    out.push(current.trim())
    current = ''
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  )
    return value.slice(1, -1)
  return value
}

export function extractPinnedDownloads(
  dockerfile: string | undefined,
): { dest: string; url: string }[] {
  if (!dockerfile) return []
  const found: { dest: string; url: string }[] = []
  for (const line of logicalLines(dockerfile)) {
    const runMatch = /^RUN\s+(.+)$/i.exec(line)
    if (!runMatch) continue
    for (const segment of runMatch[1]!.split(/&&|\|\||;/)) {
      const trimmed = segment.trim()
      if (!/\bcurl\b/.test(trimmed)) continue
      const tokens = (trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map(unquote)
      const curlIdx = tokens.findIndex((t) => t === 'curl')
      if (curlIdx < 0) continue
      let dest: string | undefined
      let url: string | undefined
      for (let i = curlIdx + 1; i < tokens.length; i++) {
        const tok = tokens[i]!
        if ((tok === '-o' || tok === '--output') && i + 1 < tokens.length) {
          dest = tokens[++i]!
        } else if (tok.startsWith('https://')) {
          url = tok
        }
      }
      if (
        dest &&
        url &&
        dest.startsWith('/') &&
        !dest.includes('$') &&
        !dest.includes('..') &&
        !url.includes('$') &&
        !url.includes('{')
      ) {
        found.push({ dest, url })
      }
    }
  }
  return found
}

export function extractVenvs(dockerfile: string | undefined): string[] {
  if (!dockerfile) return []
  const found = new Set<string>()
  for (const line of logicalLines(dockerfile)) {
    const runMatch = /^RUN\s+(.+)$/i.exec(line)
    if (!runMatch) continue
    const body = runMatch[1]!
    for (const match of body.matchAll(/UV_PROJECT_ENVIRONMENT=(\/[^\s"'&;|]+)/g)) {
      const p = match[1]!.replace(/\/+$/, '')
      if (p && p !== '/usr' && p !== '/usr/local' && !p.includes('$')) found.add(p)
    }
    for (const match of body.matchAll(/\bvenv(?:\s+--[a-z-]+\s+[^\s"'&;|]+)*\s+(\/[^\s"'&;|]+)/g)) {
      const p = match[1]!.replace(/\/+$/, '')
      if (p && p !== '/usr' && p !== '/usr/local' && !p.includes('$')) found.add(p)
    }
  }
  return [...found].sort()
}

function venvWrappers(venvPath: string): FileEntry[] {
  const base = 'fs/' + venvPath.replace(/^\/+/, '') + '/bin/'
  const py = Bytes.fromText('#!/bin/sh\nexec python3 "$@"\n')
  const pip = Bytes.fromText('#!/bin/sh\nexec pip "$@"\n')
  const pytest = Bytes.fromText('#!/bin/sh\nexec python3 -m pytest "$@"\n')
  return [
    { data: py, executable: true, path: base + 'python' },
    { data: py, executable: true, path: base + 'python3' },
    { data: pip, executable: true, path: base + 'pip' },
    { data: pip, executable: true, path: base + 'pip3' },
    { data: pytest, executable: true, path: base + 'pytest' },
  ]
}

export async function materialize(input: {
  cache: string
  dockerfile?: string
  fetch?: typeof fetch
  groups?: 'all' | 'test'
  maxDownloadBytes?: number
  pyproject?: string
  requirements?: string
  uvLock?: string
}): Promise<Materialized> {
  const fetchFn = input.fetch ?? fetch
  const files: FileEntry[] = []
  const seenFiles = new Set<string>()
  const pushFile = (entry: FileEntry) => {
    if (seenFiles.has(entry.path)) return
    seenFiles.add(entry.path)
    files.push(entry)
  }

  const queue: Requirement[] = [
    ...(input.pyproject ? parsePyproject(input.pyproject, { groups: input.groups ?? 'all' }) : []),
    ...(input.requirements ? parseRequirements(input.requirements) : []),
  ]
  const lockMap = input.uvLock ? parseUvLock(input.uvLock) : new Map<string, LockedPackage[]>()
  const visited = new Set<string>()
  const packages: string[] = []
  const native: string[] = []
  const wheelCacheDir = Path.join(input.cache, 'wheels')

  while (queue.length > 0) {
    const req = queue.shift()!
    const name = normalizeName(req.name)
    if (visited.has(name) || providedPackages.has(name)) continue
    visited.add(name)

    const candidates = lockMap.get(name) ?? []
    const locked =
      (req.version ? candidates.find((c) => c.version === req.version) : undefined) ?? candidates[0]

    let wheelUrl: string | undefined
    let wheelSha: string | undefined
    let extraDeps: Requirement[] = []

    if (locked) {
      const pure = locked.wheels.find((w) => isPureWheelFilename(w.url))
      if (pure) {
        wheelUrl = pure.url
        wheelSha = pure.hash?.startsWith('sha256:') ? pure.hash.slice('sha256:'.length) : undefined
        for (const dep of locked.dependencies) {
          if (dep.marker && !markerMatches(dep.marker)) continue
          extraDeps.push({ name: dep.name })
        }
      } else if (locked.wheels.length > 0) {
        native.push(name)
        continue
      }
    }

    if (!wheelUrl) {
      const resolved = await resolveFromPypi({
        fetchFn,
        name,
        ...(req.version ? { version: req.version } : {}),
      }).catch(() => undefined)
      if (!resolved) {
        native.push(name)
        continue
      }
      wheelUrl = resolved.url
      wheelSha = resolved.sha256
      extraDeps = resolved.deps
    }

    const cacheKey = (wheelSha ?? sha256Hex(Bytes.fromText(wheelUrl))) + '.whl'
    const wheelBytes = await fetchCached({
      cacheDir: wheelCacheDir,
      fetchFn,
      key: cacheKey,
      ...(wheelSha ? { sha256: wheelSha } : {}),
      url: wheelUrl,
    }).catch(() => undefined)
    if (!wheelBytes) {
      native.push(name)
      continue
    }

    const unpacked = unpackWheel(wheelBytes)
    packages.push(name)
    for (const file of unpacked.files) pushFile(file)
    const nextDeps = locked ? extraDeps : [...extraDeps, ...unpacked.deps]
    for (const dep of nextDeps) {
      const depName = normalizeName(dep.name)
      if (!visited.has(depName) && !providedPackages.has(depName)) queue.push(dep)
    }
  }

  const downloads: string[] = []
  const downloadCacheDir = Path.join(input.cache, 'downloads')
  const maxBytes = input.maxDownloadBytes ?? defaultMaxDownloadBytes
  for (const dl of extractPinnedDownloads(input.dockerfile)) {
    const key = sha256Hex(Bytes.fromText(dl.url))
    const bytes = await fetchCached({
      cacheDir: downloadCacheDir,
      fetchFn,
      key,
      maxBytes,
      url: dl.url,
    }).catch(() => undefined)
    if (!bytes) continue
    downloads.push(dl.dest)
    pushFile({
      data: bytes,
      executable: false,
      path: 'fs/' + dl.dest.replace(/^\/+/, ''),
    })
  }

  const venvs = extractVenvs(input.dockerfile)
  for (const venv of venvs) for (const wrapper of venvWrappers(venv)) pushFile(wrapper)

  return { downloads, files, native, packages, venvs }
}
