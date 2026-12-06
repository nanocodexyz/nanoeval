import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import * as Zlib from 'node:zlib'
import { PythonWheels } from 'nanocode-ts/bash'
import * as Toml from 'smol-toml'
import * as Zip from '../datasets/Zip.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Tar from '../src/Tar.ts'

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

export type DockerfilePipInfo = {
  allExtras: boolean
  editablePaths: { extras: string[]; path: string }[]
  groups: string[]
  requirementFiles: string[]
  requirements: Requirement[]
}

const skipConsoleScripts = new Set(['pip', 'pip3', 'pytest', 'python', 'python3'])
const sdistNativeExtensions = /\.(c|cc|cpp|cxx|pyx|rs|f|f90|go|zig)$/i
const optionalCompiledSdist = new Set([
  'aiohttp',
  'charset-normalizer',
  'frozenlist',
  'markupsafe',
  'multidict',
  'pyyaml',
  'sqlalchemy',
  'tornado',
  'wrapt',
  'yarl',
])

export function consoleScriptWrappers(entryPointsText: string): FileEntry[] {
  const out: FileEntry[] = []
  let inConsole = false
  for (const raw of entryPointsText.replaceAll('\r\n', '\n').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sec = /^\[([^\]]+)\]$/.exec(line)
    if (sec) {
      inConsole = sec[1]!.trim() === 'console_scripts'
      continue
    }
    if (!inConsole) continue
    const eq = line.indexOf('=')
    if (eq < 1) continue
    const name = line.slice(0, eq).trim()
    const target = line
      .slice(eq + 1)
      .trim()
      .replace(/\s*\[.*\]$/, '')
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name) || skipConsoleScripts.has(name)) continue
    const [mod, attr] = target.split(':')
    if (!mod || !/^[A-Za-z0-9_.]+$/.test(mod)) continue
    if (attr && !/^[A-Za-z0-9_.]+$/.test(attr)) continue
    const py = attr
      ? 'import importlib, sys; m = importlib.import_module(' +
        JSON.stringify(mod) +
        '); fn = m; ' +
        attr
          .split('.')
          .map((p) => 'fn = getattr(fn, ' + JSON.stringify(p) + ')')
          .join('; ') +
        '; sys.exit(fn())'
      : 'import runpy, sys; runpy.run_module(' + JSON.stringify(mod) + ', run_name="__main__")'
    const script = '#!/bin/sh\nexec python3 -c ' + JSON.stringify(py) + ' "$@"\n'
    out.push({
      data: Bytes.fromText(script),
      executable: true,
      path: 'fs/usr/local/bin/' + name,
    })
  }
  return out
}

export function editableMetadata(input: {
  dirName: string
  pyproject?: string
  setupCfg?: string
  setupPy?: string
}): FileEntry[] {
  let name: string | undefined
  let version: string | undefined
  const scripts: [string, string][] = []
  if (input.pyproject) {
    try {
      const doc = Toml.parse(input.pyproject) as Record<string, unknown>
      const project = doc['project'] as Record<string, unknown> | undefined
      if (typeof project?.['name'] === 'string') name = project['name'].trim()
      if (typeof project?.['version'] === 'string') version = project['version'].trim()
      const projScripts = project?.['scripts'] as Record<string, unknown> | undefined
      if (projScripts && typeof projScripts === 'object') {
        for (const [k, v] of Object.entries(projScripts))
          if (typeof v === 'string') scripts.push([k, v])
      }
      const tool = doc['tool'] as Record<string, unknown> | undefined
      const poetry = tool?.['poetry'] as Record<string, unknown> | undefined
      if (!name && typeof poetry?.['name'] === 'string') name = poetry['name'].trim()
      if (!version && typeof poetry?.['version'] === 'string') version = poetry['version'].trim()
      const poetryScripts = poetry?.['scripts'] as Record<string, unknown> | undefined
      if (poetryScripts && typeof poetryScripts === 'object') {
        for (const [k, v] of Object.entries(poetryScripts))
          if (typeof v === 'string') scripts.push([k, v])
      }
    } catch {}
  }
  if (input.setupCfg) {
    let section = ''
    let inScripts = false
    for (const raw of input.setupCfg.replaceAll('\r\n', '\n').split('\n')) {
      const trimmed = raw.trim()
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
      const sec = /^\[([^\]]+)\]$/.exec(trimmed)
      if (sec) {
        section = sec[1]!.trim()
        inScripts = false
        continue
      }
      if (section === 'metadata') {
        const nm = /^name\s*=\s*(.+)$/.exec(trimmed)
        if (nm && !name) name = nm[1]!.trim()
        const ver = /^version\s*=\s*([0-9][A-Za-z0-9._+-]*)$/.exec(trimmed)
        if (ver && !version) version = ver[1]!.trim()
      } else if (section === 'options.entry_points') {
        if (/^console_scripts\s*=/.test(trimmed)) {
          inScripts = true
          const after = trimmed.slice(trimmed.indexOf('=') + 1).trim()
          if (after.includes('=')) {
            const eq = after.indexOf('=')
            scripts.push([after.slice(0, eq).trim(), after.slice(eq + 1).trim()])
          }
        } else if (inScripts && /^\s/.test(raw) && trimmed.includes('=')) {
          const eq = trimmed.indexOf('=')
          scripts.push([trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim()])
        } else {
          inScripts = false
        }
      }
    }
  }
  if (input.setupPy) {
    if (!name) name = /\bname\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(input.setupPy)?.[1]
    if (!version)
      version = /\bversion\s*=\s*["']([0-9][A-Za-z0-9._+-]*)["']/.exec(input.setupPy)?.[1]
  }
  const finalName = name || input.dirName
  if (!finalName || !/^[A-Za-z0-9._-]+$/.test(finalName)) return []
  const finalVersion = version || '0.0.0'
  const dist = finalName.replace(/[-_.]+/g, '_') + '-' + finalVersion + '.dist-info'
  const out: FileEntry[] = [
    {
      data: Bytes.fromText(
        'Metadata-Version: 2.1\nName: ' + finalName + '\nVersion: ' + finalVersion + '\n',
      ),
      executable: false,
      path: 'site-packages/' + dist + '/METADATA',
    },
  ]
  if (scripts.length) {
    const ep = '[console_scripts]\n' + scripts.map(([k, v]) => k + ' = ' + v).join('\n') + '\n'
    out.push({
      data: Bytes.fromText(ep),
      executable: false,
      path: 'site-packages/' + dist + '/entry_points.txt',
    })
    out.push(...consoleScriptWrappers(ep))
  }
  return out
}

export function parseSetupPy(text: string): Requirement[] {
  const out: Requirement[] = []
  const m = /install_requires\s*=\s*\[([\s\S]*?)\]/.exec(text)
  if (m) {
    for (const item of m[1]!.matchAll(/["']([^"']+)["']/g)) {
      const parsed = parseRequirement(item[1]!)
      if (parsed) out.push(parsed)
    }
  }
  return out
}

export function parseSetupCfg(
  text: string,
  options?: { extras?: 'all' | readonly string[] },
): Requirement[] {
  const out: Requirement[] = []
  let section = ''
  let inInstall = false
  let currentExtra: string | undefined
  const wantExtra = (name: string) => {
    if (!options?.extras) return false
    if (options.extras === 'all') return true
    return options.extras.includes(name)
  }
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
    const sec = /^\[([^\]]+)\]$/.exec(trimmed)
    if (sec) {
      section = sec[1]!.trim()
      inInstall = false
      currentExtra = undefined
      continue
    }
    if (section === 'options') {
      if (/^install_requires\s*=/.test(trimmed)) {
        inInstall = true
        const rest = trimmed.slice(trimmed.indexOf('=') + 1).trim()
        if (rest) {
          const parsed = parseRequirement(rest)
          if (parsed) out.push(parsed)
        }
      } else if (inInstall && /^\s/.test(raw)) {
        const parsed = parseRequirement(trimmed)
        if (parsed) out.push(parsed)
      } else {
        inInstall = false
      }
    } else if (section === 'options.extras_require') {
      if (!/^\s/.test(raw) && trimmed.includes('=')) {
        const eq = trimmed.indexOf('=')
        const key = trimmed.slice(0, eq).trim()
        currentExtra = wantExtra(key) ? key : undefined
        const rest = trimmed.slice(eq + 1).trim()
        if (currentExtra && rest) {
          const parsed = parseRequirement(rest)
          if (parsed) out.push(parsed)
        }
      } else if (currentExtra && /^\s/.test(raw)) {
        const parsed = parseRequirement(trimmed)
        if (parsed) out.push(parsed)
      }
    }
  }
  return out
}

const pipValuedFlags = new Set([
  '-c',
  '--constraint',
  '-i',
  '--index-url',
  '--extra-index-url',
  '-f',
  '--find-links',
  '--trusted-host',
  '-t',
  '--target',
  '--prefix',
  '--root',
  '--python',
  '--python-version',
  '--platform',
  '--implementation',
  '--abi',
  '--only-binary',
  '--no-binary',
  '--config-settings',
  '-C',
  '--cache-dir',
  '--timeout',
  '--retries',
])

function tokenizeShellWords(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: "'" | '"' | undefined
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote) {
      if (ch === quote) quote = undefined
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) cur += text[++i]!
      else cur += ch
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
    } else if (ch === '\\' && i + 1 < text.length) {
      cur += text[++i]!
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

function parseLocalEditableSpec(token: string): { extras: string[]; path: string } | undefined {
  const m = /^([^[]+)(?:\[([^\]]+)\])?$/.exec(token)
  if (!m) return undefined
  const path = m[1]!
  if (
    path !== '.' &&
    path !== '..' &&
    !path.startsWith('./') &&
    !path.startsWith('../') &&
    !path.startsWith('/') &&
    !path.includes('/')
  )
    return undefined
  if (/^(?:https?|git\+|file:)/i.test(path)) return undefined
  const extras = (m[2] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return { extras, path }
}

export function parseDockerfilePip(dockerfile: string): DockerfilePipInfo {
  const requirements: Requirement[] = []
  const requirementFiles: string[] = []
  const editablePaths: { extras: string[]; path: string }[] = []
  const groups: string[] = []
  let allExtras = false
  for (const line of logicalLines(dockerfile)) {
    const run = /^RUN\s+(.+)$/i.exec(line)
    if (!run) continue
    const segments = run[1]!.split(/\s*(?:&&|\|\||;)\s*/)
    for (const seg of segments) {
      const words = tokenizeShellWords(seg.trim())
      let idx = 0
      while (
        idx < words.length &&
        (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx]!) || words[idx] === 'env')
      )
        idx++
      const cmd = (words[idx] ?? '').replace(/^.*\//, '')
      let mode: 'pip' | 'poetry' | 'uv-sync' | undefined
      let argStart = idx + 1
      if (cmd === 'pip' || cmd === 'pip3') {
        if (words[idx + 1] === 'install') {
          mode = 'pip'
          argStart = idx + 2
        }
      } else if (/^python3?(?:\.\d+)?$/.test(cmd)) {
        if (words[idx + 1] === '-m' && words[idx + 2] === 'pip' && words[idx + 3] === 'install') {
          mode = 'pip'
          argStart = idx + 4
        }
      } else if (cmd === 'uv' || cmd.endsWith('-uv')) {
        if (words[idx + 1] === 'pip' && words[idx + 2] === 'install') {
          mode = 'pip'
          argStart = idx + 3
        } else if (words[idx + 1] === 'sync') {
          mode = 'uv-sync'
          argStart = idx + 2
        }
      } else if (cmd === 'poetry' && words[idx + 1] === 'install') {
        mode = 'poetry'
        argStart = idx + 2
      }
      if (!mode) continue
      for (let i = argStart; i < words.length; i++) {
        const tok = words[i]!
        if (tok === '>' || tok === '>>' || tok === '2>&1' || tok.startsWith('2>')) break
        if (mode === 'poetry' || mode === 'uv-sync') {
          if (tok === '--all-extras' || tok === '-E') {
            if (tok === '--all-extras') allExtras = true
            else i++
            continue
          }
          if (tok === '--with' || tok === '--group') {
            const val = words[++i] ?? ''
            groups.push(
              ...val
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            )
            continue
          }
          if (tok.startsWith('--with=') || tok.startsWith('--group=')) {
            const val = tok.slice(tok.indexOf('=') + 1)
            groups.push(
              ...val
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            )
            continue
          }
          if (tok === '--all-groups') {
            groups.push('all')
            continue
          }
          continue
        }
        if (tok === '-r' || tok === '--requirement') {
          const rf = words[++i]
          if (rf && !rf.includes('$')) requirementFiles.push(rf)
          continue
        }
        if (tok.startsWith('--requirement=')) {
          const rf = tok.slice('--requirement='.length)
          if (rf && !rf.includes('$')) requirementFiles.push(rf)
          continue
        }
        if (tok === '-e' || tok === '--editable') {
          const ed = words[++i]
          if (ed && !ed.includes('$')) {
            const local = parseLocalEditableSpec(ed)
            if (local) editablePaths.push(local)
          }
          continue
        }
        if (pipValuedFlags.has(tok)) {
          i++
          continue
        }
        if (tok.startsWith('-')) continue
        if (tok.includes('$') || tok.includes('*')) continue
        const local = parseLocalEditableSpec(tok)
        if (local) {
          editablePaths.push(local)
          continue
        }
        if (/^(?:https?|git\+|file:)/i.test(tok) || /\.(?:whl|tar\.gz|zip)$/i.test(tok)) continue
        const parsed = parseRequirement(tok)
        if (parsed) requirements.push(parsed)
      }
    }
  }
  return {
    allExtras,
    editablePaths,
    groups: [...new Set(groups)],
    requirementFiles: [...new Set(requirementFiles)],
    requirements,
  }
}

export function parsePyproject(
  text: string,
  options: { extras?: 'all' | readonly string[]; groups?: 'all' | 'test' | readonly string[] } = {},
): Requirement[] {
  let doc: Record<string, unknown>
  try {
    doc = Toml.parse(text) as Record<string, unknown>
  } catch {
    return []
  }
  const groupOpt = options.groups ?? 'all'
  const groupSet = Array.isArray(groupOpt) ? new Set(groupOpt) : undefined
  const includeGroup = (gName: string): boolean => {
    if (groupOpt === 'all') return true
    if (groupSet) return groupSet.has('all') || groupSet.has(gName)
    return gName === 'test' || gName === 'tests'
  }
  const extraSet = Array.isArray(options.extras) ? new Set(options.extras) : undefined
  const includeExtra = (eName: string): boolean => {
    if (options.extras === 'all') return true
    if (extraSet) return extraSet.has(eName)
    return false
  }
  const raw: string[] = []
  const project = doc['project'] as Record<string, unknown> | undefined
  if (Array.isArray(project?.['dependencies'])) {
    for (const item of project['dependencies']) if (typeof item === 'string') raw.push(item)
  }
  const optDeps = project?.['optional-dependencies'] as Record<string, unknown> | undefined
  if (optDeps && typeof optDeps === 'object') {
    for (const [eName, list] of Object.entries(optDeps)) {
      if (!includeExtra(eName) || !Array.isArray(list)) continue
      for (const item of list) if (typeof item === 'string') raw.push(item)
    }
  }
  const groups = doc['dependency-groups'] as Record<string, unknown> | undefined
  if (groups && typeof groups === 'object') {
    for (const [gName, list] of Object.entries(groups)) {
      if (!includeGroup(gName)) continue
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
  if (groupOpt === 'all' || groupSet?.has('dev') || groupSet?.has('all')) {
    addPoetryDeps(poetry?.['dev-dependencies'])
  }
  const poetryGroups = poetry?.['group'] as Record<string, unknown> | undefined
  if (poetryGroups && typeof poetryGroups === 'object') {
    for (const [gName, grp] of Object.entries(poetryGroups)) {
      const wantPoetryGroup =
        gName === 'test' || gName === 'tests' || (groupSet !== undefined && includeGroup(gName))
      if (wantPoetryGroup && grp && typeof grp === 'object')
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
  releases?: Record<string, (PypiReleaseFile & { yanked?: boolean })[]>
  urls?: PypiReleaseFile[]
}

function compareVersionStrings(a: string, b: string): number {
  const pa = a
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number)
  const pb = b
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return a.localeCompare(b)
}

async function resolveFromPypi(input: {
  fetchFn: typeof fetch
  name: string
  version?: string
}): Promise<
  { deps: Requirement[]; kind: 'sdist' | 'wheel'; sha256?: string; url: string } | undefined
> {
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
  let wheel = (payload.urls ?? []).find(
    (file) => file.packagetype === 'bdist_wheel' && isPureWheelFilename(file.filename),
  )
  let usedHistorical = false
  if (!wheel && !input.version && payload.releases) {
    const versions = Object.keys(payload.releases)
      .filter((v) => !/[a-zA-Z]/.test(v.replace(/\.post\d+$/, '')))
      .sort((a, b) => compareVersionStrings(b, a))
    for (const ver of versions) {
      const pure = (payload.releases[ver] ?? []).find(
        (file) =>
          !file.yanked && file.packagetype === 'bdist_wheel' && isPureWheelFilename(file.filename),
      )
      if (pure) {
        wheel = pure
        usedHistorical = true
        break
      }
    }
  }
  const sdist = wheel
    ? undefined
    : (payload.urls ?? []).find(
        (file) =>
          file.packagetype === 'sdist' &&
          (file.filename.endsWith('.tar.gz') || file.filename.endsWith('.tgz')),
      )
  const chosen = wheel ?? sdist
  if (!chosen) return undefined
  const deps: Requirement[] = []
  if (!usedHistorical) {
    for (const raw of payload.info?.requires_dist ?? []) {
      const parsed = parseRequirement(raw)
      if (parsed) deps.push(parsed)
    }
  }
  return {
    deps,
    kind: wheel ? 'wheel' : 'sdist',
    ...(chosen.digests?.sha256 ? { sha256: chosen.digests.sha256 } : {}),
    url: chosen.url,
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
      if (base === 'entry_points.txt')
        files.push(...consoleScriptWrappers(Bytes.toText(entry.data)))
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

function unpackSdist(
  sdistBytes: Uint8Array,
  fallbackName: string,
  fallbackVersion: string,
): { deps: Requirement[]; files: FileEntry[] } | undefined {
  let tarBytes: Uint8Array
  try {
    tarBytes = new Uint8Array(Zlib.gunzipSync(sdistBytes))
  } catch {
    return undefined
  }
  const entries = Tar.unpack(tarBytes)
  const stripped = new Map<string, { data: Uint8Array; executable: boolean }>()
  for (const entry of entries) {
    const slash = entry.path.indexOf('/')
    if (slash < 0) continue
    const rel = entry.path.slice(slash + 1)
    if (!rel || rel.includes('__pycache__') || rel.endsWith('.pyc')) continue
    stripped.set(rel, { data: entry.data, executable: entry.executable === true })
  }
  if (!optionalCompiledSdist.has(normalizeName(fallbackName))) {
    for (const path of stripped.keys()) {
      if (
        sdistNativeExtensions.test(path) &&
        !/(^|\/)(tests?|docs?|examples?|benchmarks?)\//.test(path)
      )
        return undefined
    }
  }
  const paths = [...stripped.keys()]
  const base = paths.some((p) => /^src\/[^/]+\/__init__\.py$/.test(p) || /^src\/[^/]+\.py$/.test(p))
    ? 'src/'
    : ''
  const roots = new Set<string>()
  for (const path of paths) {
    if (!path.startsWith(base)) continue
    const rest = path.slice(base.length)
    const pkg = /^([A-Za-z_]\w*)\/__init__\.py$/.exec(rest)
    if (pkg && !/^(tests?|docs?|examples?|build|dist|scripts|tools)$/.test(pkg[1]!))
      roots.add(pkg[1]! + '/')
    const mod = /^([A-Za-z_]\w*)\.py$/.exec(rest)
    if (mod && !/^(setup|conftest|noxfile|tasks|fabfile|test_.*|.*_test)$/.test(mod[1]!))
      roots.add(mod[1]! + '.py')
  }
  if (!roots.size) return undefined
  const files: FileEntry[] = []
  let deps: Requirement[] = []
  for (const [path, info] of stripped) {
    if (!path.startsWith(base)) continue
    const rest = path.slice(base.length)
    if ([...roots].some((r) => (r.endsWith('/') ? rest.startsWith(r) : rest === r))) {
      files.push({ data: info.data, executable: info.executable, path: 'site-packages/' + rest })
    }
  }
  const pkgInfo = stripped.get('PKG-INFO')
  let pkgName = fallbackName
  let pkgVersion = fallbackVersion
  if (pkgInfo) {
    const text = Bytes.toText(pkgInfo.data)
    pkgName = /^Name:\s*(.+)$/m.exec(text)?.[1]?.trim() || pkgName
    pkgVersion = /^Version:\s*(.+)$/m.exec(text)?.[1]?.trim() || pkgVersion
    deps = metadataRequires(pkgInfo.data)
  }
  const dist = pkgName.replace(/[-_.]+/g, '_') + '-' + pkgVersion + '.dist-info'
  files.push({
    data:
      pkgInfo?.data ??
      Bytes.fromText('Metadata-Version: 2.1\nName: ' + pkgName + '\nVersion: ' + pkgVersion + '\n'),
    executable: false,
    path: 'site-packages/' + dist + '/METADATA',
  })
  for (const [path, info] of stripped) {
    if (path.endsWith('.egg-info/entry_points.txt')) {
      files.push({
        data: info.data,
        executable: false,
        path: 'site-packages/' + dist + '/entry_points.txt',
      })
      files.push(...consoleScriptWrappers(Bytes.toText(info.data)))
      break
    }
  }
  for (const [path, info] of stripped) {
    if (/^(?:filters|bin)\/[A-Za-z0-9._-]+$/.test(path)) {
      const scriptText = Bytes.toText(info.data)
      if (scriptText.startsWith('#!')) {
        const scriptName = path.slice(path.lastIndexOf('/') + 1)
        if (!skipConsoleScripts.has(scriptName)) {
          files.push({
            data: Bytes.fromText(scriptText.replace(/^#![^\n]+/, '#!/usr/bin/env python3')),
            executable: true,
            path: 'fs/usr/local/bin/' + scriptName,
          })
        }
      }
    }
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
  excludePackages?: ReadonlySet<string>
  extraRequirements?: readonly Requirement[]
  extras?: 'all' | readonly string[]
  fetch?: typeof fetch
  groups?: 'all' | 'test' | readonly string[]
  maxDownloadBytes?: number
  pyproject?: string
  requirements?: string
  setupCfg?: string
  setupPy?: string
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
    ...(input.pyproject
      ? parsePyproject(input.pyproject, {
          ...(input.extras ? { extras: input.extras } : {}),
          groups: input.groups ?? 'all',
        })
      : []),
    ...(input.setupCfg
      ? parseSetupCfg(input.setupCfg, input.extras ? { extras: input.extras } : undefined)
      : []),
    ...(input.setupPy ? parseSetupPy(input.setupPy) : []),
    ...(input.requirements ? parseRequirements(input.requirements) : []),
    ...(input.dockerfile ? parseDockerfilePip(input.dockerfile).requirements : []),
    ...(input.extraRequirements ?? []),
  ]
  const lockMap = input.uvLock ? parseUvLock(input.uvLock) : new Map<string, LockedPackage[]>()
  const visited = new Set<string>()
  const packages: string[] = []
  const native: string[] = []
  const wheelCacheDir = Path.join(input.cache, 'wheels')

  while (queue.length > 0) {
    const req = queue.shift()!
    const name = normalizeName(req.name)
    if (visited.has(name) || providedPackages.has(name) || input.excludePackages?.has(name))
      continue
    visited.add(name)

    const candidates = lockMap.get(name) ?? []
    const locked =
      (req.version ? candidates.find((c) => c.version === req.version) : undefined) ?? candidates[0]

    let wheelUrl: string | undefined
    let wheelSha: string | undefined
    let distKind: 'sdist' | 'wheel' = 'wheel'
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
      distKind = resolved.kind
      extraDeps = resolved.deps
    }

    const cacheKey =
      (wheelSha ?? sha256Hex(Bytes.fromText(wheelUrl))) +
      (distKind === 'sdist' ? '.tar.gz' : '.whl')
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

    const unpacked =
      distKind === 'sdist'
        ? unpackSdist(wheelBytes, name, req.version ?? '0.0.0')
        : unpackWheel(wheelBytes)
    if (!unpacked) {
      native.push(name)
      continue
    }
    packages.push(name)
    for (const file of unpacked.files) pushFile(file)
    const nextDeps = locked ? extraDeps : [...extraDeps, ...unpacked.deps]
    for (const dep of nextDeps) {
      const depName = normalizeName(dep.name)
      if (
        !visited.has(depName) &&
        !providedPackages.has(depName) &&
        !input.excludePackages?.has(depName)
      )
        queue.push(dep)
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
