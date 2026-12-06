import * as ChildProcess from 'node:child_process'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import {
  Bash,
  Browser,
  type Command,
  type FileSystem,
  MemoryFileSystem,
  Node,
} from 'nanocode-ts/bash'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Tar from '../src/Tar.ts'
import * as WorkspacePython from '../src/WorkspacePython.ts'
import * as WorkspaceDeps from './WorkspaceDeps.ts'
import * as WorkspaceJsDeps from './WorkspaceJsDeps.ts'

export class BuildError extends Error {
  override name = 'WorkspaceBuild.BuildError'
}

export type Input = {
  cache: string
  contextFiles: Readonly<Record<string, Uint8Array>>
  contextPrefix: string
  deps?: readonly WorkspaceDeps.FileEntry[]
  dockerfile: string
  executable?: readonly string[]
  fetch?: typeof fetch
  timeoutMs?: number
}

export type Built = {
  cached: boolean
  files: WorkspaceDeps.FileEntry[]
  hasTestsScript: boolean
}

type CopyInstruction = {
  dest: string
  dirDest: boolean
  fromStageIndex?: number
  kind: 'copy'
  sources: string[]
}

type Instruction =
  | CopyInstruction
  | { kind: 'env'; values: Record<string, string> }
  | { kind: 'run'; script: string }
  | { kind: 'workdir'; path: string }

type Stage = {
  args: Record<string, string>
  image: string
  index: number
  instructions: Instruction[]
  name?: string
}

type Segment = {
  op: '' | '&&' | ';'
  text: string
}

const backtickChar = '\x60'
const braceVarPattern = new RegExp('\\$\\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\\}', 'g')
const buildFlights = new Map<string, Promise<Built>>()
const cacheVersion = 'ws-build-v9'
const defaultMaxFileBytes = 1024 ** 3
const defaultMemoryBytes = 2 * 1024 ** 3
const defaultTimeoutMs = 600_000
const fallbackWordlist =
  'a\nabout\nafter\nall\nalso\nan\nand\nany\nare\nas\nat\nback\nbe\nbecause\nbeen\nbut\nby\ncan\ncome\ncould\nday\ndo\neven\nfirst\nfor\nfrom\nget\ngive\ngo\ngood\nhad\nhas\nhave\nhe\nher\nhim\nhis\nhow\ni\nif\nin\ninto\nis\nit\nits\njust\nknow\nlike\nlook\nmake\nman\nmany\nme\nmore\nmost\nmy\nnew\nno\nnot\nnow\nof\non\none\nonly\nor\nother\nour\nout\nover\npeople\nsay\nsee\nshe\nso\nsome\ntake\nthan\nthat\nthe\ntheir\nthem\nthen\nthere\nthese\nthey\nthink\nthis\ntime\nto\ntwo\nup\nus\nuse\nvery\nwant\nwas\nway\nwe\nwell\nwhat\nwhen\nwhich\nwho\nwill\nwith\nwork\nwould\nyear\nyou\nyour\n'
const gitFlights = new Map<string, Promise<void>>()
const globSpecialPattern = new RegExp('[.+^' + '$' + '{}()|[\\]\\\\]', 'g')
const plainVarPattern = /\$([A-Za-z_][A-Za-z0-9_]*)/g
const wordlistPath = '/usr/share/dict/american-english'
const wordlistUrl = 'https://raw.githubusercontent.com/dwyl/english-words/master/words_alpha.txt'

const denyFetch: typeof fetch = () =>
  Promise.reject(new Error('network access is disabled in this workspace'))

function cachedPypiFetch(cache: string, fetchFn: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return denyFetch(input, init)
    }
    if (parsed.hostname !== 'pypi.org' && parsed.hostname !== 'files.pythonhosted.org') {
      return denyFetch(input, init)
    }
    const bytes = await loadCachedUrl(url, cache, fetchFn)
    return new Response(new Uint8Array(bytes), {
      headers: parsed.pathname.endsWith('/json')
        ? { 'content-type': 'application/json' }
        : { 'content-type': 'application/octet-stream' },
      status: 200,
    })
  }
}

const rootCommands: Record<string, Command.Handler> = {
  id: (ctx) => {
    const args = new Set(ctx.args)
    if (
      args.has('-un') ||
      args.has('-gn') ||
      (args.has('-u') && args.has('-n')) ||
      (args.has('-g') && args.has('-n'))
    ) {
      ctx.stdout.write('root\n')
      return Promise.resolve(0)
    }
    if (args.has('-u') || args.has('-g') || args.has('-ru') || args.has('-rg') || args.has('-G')) {
      ctx.stdout.write('0\n')
      return Promise.resolve(0)
    }
    ctx.stdout.write('uid=0(root) gid=0(root) groups=0(root)\n')
    return Promise.resolve(0)
  },
  whoami: (ctx) => {
    ctx.stdout.write('root\n')
    return Promise.resolve(0)
  },
}

const systemWrappers: readonly (readonly [path: string, bytes: Uint8Array])[] = (() => {
  const py = Bytes.fromText('#!/bin/sh\nexec python3 "$@"\n')
  const pip = Bytes.fromText('#!/bin/sh\nexec pip "$@"\n')
  const pytest = Bytes.fromText('#!/bin/sh\nexec python3 -m pytest "$@"\n')
  return [
    ['/usr/bin/pip', pip],
    ['/usr/bin/pip3', pip],
    ['/usr/bin/python', py],
    ['/usr/bin/python3', py],
    ['/usr/local/bin/pip', pip],
    ['/usr/local/bin/pip3', pip],
    ['/usr/local/bin/pytest', pytest],
    ['/usr/local/bin/python', py],
    ['/usr/local/bin/python3', py],
  ]
})()

const skippedSystemCommands = new Set([
  'addgroup',
  'adduser',
  'apk',
  'apt',
  'apt-get',
  'chgrp',
  'chpasswd',
  'chown',
  'dnf',
  'dpkg',
  'dpkg-reconfigure',
  'groupadd',
  'groupmod',
  'ldconfig',
  'locale-gen',
  'microdnf',
  'passwd',
  'update-ca-certificates',
  'update-locale',
  'useradd',
  'usermod',
  'virtualenv',
  'yum',
])

const trivialBuildCommands = new Set([':', 'cd', 'chmod', 'ln', 'mkdir', 'true'])

function baseOf(path: string): string {
  const clean = path.replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx < 0 ? clean : clean.slice(idx + 1)
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  return true
}

function joinPath(root: string, rel: string): string {
  const cleanRoot = root === '/' ? '' : root.replace(/\/+$/, '')
  const cleanRel = rel.replace(/^\/+/, '')
  return cleanRel ? cleanRoot + '/' + cleanRel : cleanRoot || '/'
}

function normalizePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

function resolveWorkPath(base: string, raw: string): string {
  const clean = unquote(raw)
  return normalizePath(clean.startsWith('/') ? clean : joinPath(base, clean))
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  )
    return value.slice(1, -1)
  return value
}

function expandVars(value: string, env: Readonly<Record<string, string>>): string {
  return value
    .replace(braceVarPattern, (_m, key: string, fallback?: string) =>
      env[key] !== undefined && env[key] !== '' ? env[key]! : (fallback ?? ''),
    )
    .replace(plainVarPattern, (_m, key: string) => env[key] ?? '')
}

function logicalLines(text: string): string[] {
  const out: string[] = []
  let current = ''
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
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

function tokenizeLine(body: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '' | '"' | "'" = ''
  let escaping = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (escaping) {
      cur += ch
      escaping = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

function parseEnvLine(body: string): Record<string, string> {
  const into: Record<string, string> = {}
  const tokens = body.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  if (!tokens.length) return into
  if (tokens[0]!.includes('=')) {
    for (const token of tokens) {
      const at = token.indexOf('=')
      if (at < 1) continue
      into[token.slice(0, at)] = unquote(token.slice(at + 1))
    }
    return into
  }
  const key = tokens[0]!
  into[key] = unquote(body.slice(key.length).trim())
  return into
}

function shellQuote(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'"
}

function parseRunBody(body: string): string {
  const trimmed = body.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string'))
        return (parsed as string[]).map(shellQuote).join(' ')
    } catch {}
  }
  return trimmed
}

function parseCopyInstruction(input: {
  body: string
  stageCount: number
  stageMap: ReadonlyMap<string, number>
  workdir: string
}): CopyInstruction | undefined {
  const trimmed = input.body.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (
        Array.isArray(parsed) &&
        parsed.length >= 2 &&
        parsed.every((item) => typeof item === 'string')
      ) {
        const list = parsed as string[]
        const rawDest = list.at(-1)!
        const sources = list.slice(0, -1)
        const dirDest =
          rawDest.endsWith('/') || rawDest === '.' || rawDest === './' || sources.length > 1
        return {
          dest: resolveWorkPath(input.workdir, rawDest),
          dirDest,
          kind: 'copy',
          sources,
        }
      }
    } catch {}
    return undefined
  }
  const rawTokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  let fromValue: string | undefined
  const operands: string[] = []
  for (const token of rawTokens) {
    if (token.startsWith('--from=')) {
      fromValue = unquote(token.slice('--from='.length))
      continue
    }
    if (token.startsWith('--')) continue
    operands.push(unquote(token))
  }
  if (operands.length < 2) return undefined
  let fromStageIndex: number | undefined
  if (fromValue !== undefined) {
    const byName = input.stageMap.get(fromValue.toLowerCase())
    if (byName !== undefined) {
      fromStageIndex = byName
    } else if (/^\d+$/.test(fromValue)) {
      const idx = Number(fromValue)
      if (idx >= 0 && idx < input.stageCount) fromStageIndex = idx
      else return undefined
    } else {
      return undefined
    }
  }
  const rawDest = operands.at(-1)!
  const sources = operands.slice(0, -1)
  const dirDest = rawDest.endsWith('/') || rawDest === '.' || rawDest === './' || sources.length > 1
  return {
    dest: resolveWorkPath(input.workdir, rawDest),
    dirDest,
    ...(fromStageIndex === undefined ? {} : { fromStageIndex }),
    kind: 'copy',
    sources,
  }
}

export function parseStages(dockerfile: string): Stage[] {
  const stages: Stage[] = []
  const stageMap = new Map<string, number>()
  let current: Stage | undefined
  let workdir = '/'

  const ensureStage = (): Stage => {
    if (!current) {
      current = { args: {}, image: '', index: stages.length, instructions: [] }
      stages.push(current)
      workdir = '/'
    }
    return current
  }

  for (const line of logicalLines(dockerfile)) {
    const fromMatch = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line)
    if (fromMatch) {
      const name = fromMatch[2]?.toLowerCase()
      const stage: Stage = {
        args: {},
        image: fromMatch[1]!,
        index: stages.length,
        instructions: [],
        ...(name === undefined ? {} : { name }),
      }
      if (name !== undefined) stageMap.set(name, stage.index)
      stages.push(stage)
      current = stage
      workdir = '/'
      continue
    }
    const argMatch = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/i.exec(line)
    if (argMatch) {
      const stage = ensureStage()
      if (argMatch[2] !== undefined) stage.args[argMatch[1]!] = unquote(argMatch[2].trim())
      continue
    }
    const workMatch = /^WORKDIR\s+(.+)$/i.exec(line)
    if (workMatch) {
      const stage = ensureStage()
      workdir = resolveWorkPath(workdir, workMatch[1]!.trim())
      stage.instructions.push({ kind: 'workdir', path: workdir })
      continue
    }
    const envMatch = /^ENV\s+(.+)$/i.exec(line)
    if (envMatch) {
      const stage = ensureStage()
      const values = parseEnvLine(envMatch[1]!)
      if (Object.keys(values).length) stage.instructions.push({ kind: 'env', values })
      continue
    }
    const copyMatch = /^(?:COPY|ADD)\s+(.+)$/i.exec(line)
    if (copyMatch) {
      const stage = ensureStage()
      const parsed = parseCopyInstruction({
        body: copyMatch[1]!,
        stageCount: stage.index,
        stageMap,
        workdir,
      })
      if (parsed && parsed.sources.every((src) => !/^https?:\/\//i.test(src)))
        stage.instructions.push(parsed)
      continue
    }
    const runMatch = /^RUN\s+(.+)$/i.exec(line)
    if (runMatch) {
      const stage = ensureStage()
      const script = parseRunBody(runMatch[1]!)
      if (script) stage.instructions.push({ kind: 'run', script })
    }
  }
  return stages
}

export function splitRunSegments(script: string): Segment[] {
  const segments: Segment[] = []
  let cur = ''
  let quote: '' | '"' | "'" = ''
  let backtick = false
  let escaping = false
  let parenDepth = 0
  let controlDepth = 0
  let word = ''

  const flushWord = () => {
    if (!word) return
    if (word === 'if' || word === 'for' || word === 'while' || word === 'until' || word === 'case')
      controlDepth++
    else if (word === 'fi' || word === 'done' || word === 'esac')
      controlDepth = Math.max(0, controlDepth - 1)
    word = ''
  }

  const pushSegment = (op: Segment['op']) => {
    const trimmed = cur.trim()
    if (trimmed) segments.push({ op, text: trimmed })
    cur = ''
  }

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!
    const next = script[i + 1] ?? ''
    if (escaping) {
      cur += ch
      escaping = false
      continue
    }
    if (quote === "'") {
      cur += ch
      if (ch === "'") quote = ''
      continue
    }
    if (quote === '"') {
      cur += ch
      if (ch === '\\') escaping = true
      else if (ch === '"') quote = ''
      continue
    }
    if (backtick) {
      cur += ch
      if (ch === '\\') escaping = true
      else if (ch === backtickChar) backtick = false
      continue
    }
    if (ch === '\\') {
      cur += ch
      escaping = true
      flushWord()
      continue
    }
    if (ch === "'" || ch === '"') {
      flushWord()
      quote = ch
      cur += ch
      continue
    }
    if (ch === backtickChar) {
      flushWord()
      backtick = true
      cur += ch
      continue
    }
    if (ch === '(') {
      flushWord()
      parenDepth++
      cur += ch
      continue
    }
    if (ch === ')') {
      flushWord()
      parenDepth = Math.max(0, parenDepth - 1)
      cur += ch
      continue
    }
    if (parenDepth === 0 && controlDepth === 0) {
      if (ch === '&' && next === '&') {
        flushWord()
        pushSegment('&&')
        i++
        continue
      }
      if (ch === ';') {
        flushWord()
        pushSegment(';')
        continue
      }
      if (ch === '\n') {
        flushWord()
        pushSegment(';')
        continue
      }
    }
    if (/[A-Za-z0-9_]/.test(ch)) word += ch
    else flushWord()
    cur += ch
  }
  flushWord()
  pushSegment('')
  return segments
}

function commandOfSegment(segment: string): { args: string[]; cmd: string } | undefined {
  const tokens = tokenizeLine(segment)
  let index = 0
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]!)) index++
  if (index >= tokens.length) return undefined
  const rawCmd = tokens[index]!
  return { args: tokens.slice(index + 1), cmd: baseOf(rawCmd) }
}

function isCacheCleanupPath(path: string): boolean {
  return (
    path.startsWith('/var/lib/apt/lists') ||
    path.startsWith('/var/cache/') ||
    path.startsWith('/root/.cache/')
  )
}

function isTrivialCleanupPath(path: string): boolean {
  return (
    isCacheCleanupPath(path) ||
    path.startsWith('/tmp/') ||
    /^\/opt\/[^/]*deps(?:\/|$)/.test(path) ||
    path === '/opt/worker-uv'
  )
}

function isSkippedInBuild(segment: string): boolean {
  const parsed = commandOfSegment(segment)
  if (!parsed) return true
  const { args, cmd } = parsed
  if (skippedSystemCommands.has(cmd)) return true
  if (cmd === 'uv' || cmd.endsWith('-uv')) {
    const sub = args.find((arg) => !arg.startsWith('-'))
    if (
      sub === 'sync' ||
      sub === 'pip' ||
      sub === 'venv' ||
      sub === 'tool' ||
      sub === 'python' ||
      sub === 'cache'
    )
      return true
  }
  if (cmd === 'pip' || cmd === 'pip3') {
    const sub = args.find((arg) => !arg.startsWith('-'))
    if (sub === 'install' || sub === 'uninstall' || sub === 'cache' || sub === 'config') return true
  }
  if (/^python3?(?:\.\d+)?$/.test(cmd)) {
    const mIdx = args.indexOf('-m')
    if (mIdx >= 0) {
      const mod = args[mIdx + 1]
      if (mod === 'pip' || mod === 'venv' || mod === 'ensurepip') return true
    }
    if (
      args.includes('-c') &&
      /zipfile\.ZipFile/i.test(segment) &&
      /\.whl/i.test(segment) &&
      /extractall/i.test(segment)
    ) {
      return true
    }
  }

  if (cmd === 'rm') {
    const targets = args.filter((arg) => !arg.startsWith('-'))
    if (targets.length > 0 && targets.every(isCacheCleanupPath)) return true
  }
  if (cmd === 'cp' || cmd === 'mv' || cmd === 'ln') {
    const operands = args.filter((arg) => !arg.startsWith('-'))
    if (operands.length >= 2 && operands.every((arg) => /(?:^|\/)uvx?$/.test(arg))) return true
  }
  if (cmd === 'corepack') {
    const sub = args.find((arg) => !arg.startsWith('-'))
    if (sub === 'enable' || sub === 'prepare') return true
  }
  if (
    cmd === 'npm' &&
    (args.includes('-g') || args.includes('--prefix')) &&
    (args.includes('install') || args.includes('i'))
  ) {
    return true
  }
  if ((cmd === 'pnpm' || cmd === 'yarn') && args.includes('add') && args.includes('-g')) {
    return true
  }
  if (cmd === 'poetry') {
    const sub = args.find((arg) => !arg.startsWith('-'))
    if (sub === 'config' || sub === 'install' || sub === 'env' || sub === 'cache' || sub === 'run')
      return true
  }
  if (cmd === 'git') {
    const sub = args.find((arg) => !arg.startsWith('-'))
    if (
      sub === 'remote' ||
      sub === 'reflog' ||
      sub === 'gc' ||
      sub === 'branch' ||
      sub === 'tag' ||
      sub === 'for-each-ref' ||
      sub === 'config' ||
      sub === 'submodule' ||
      sub === 'status' ||
      (args.includes('status') && args.includes('--porcelain')) ||
      sub === 'rev-parse' ||
      sub === 'fetch' ||
      sub === 'prune'
    )
      return true
  }
  if (
    /^for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\s+\$\(git\s+(?:for-each-ref|tag|branch)/.test(
      segment.trim(),
    )
  )
    return true
  if (/^[A-Za-z_][A-Za-z0-9_]*="?\$\(git\s+(?:rev-parse|remote)/.test(segment.trim())) return true
  if (/^(?:test|\[)\s+-z\s+["']?\$\(git\b[^)]*status\s+--porcelain/.test(segment.trim()))
    return true
  if (/^\{\s*echo\b.*dirty worktree/i.test(segment.trim())) return true
  if (/^exit\s+1\s*;?\s*\}?$/.test(segment.trim())) return true
  if (/^(?:test\s+!\s+-s|rm(?:\s+-f)?)\s+\/tmp\/porcelain\.txt$/.test(segment.trim())) return true
  if (
    /^git\s+checkout\s+--\s+(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(segment.trim())
  )
    return true
  if (
    /^npm\s+.*(?:jest-ctrf-json-reporter|mocha-ctrf-json-reporter|junit-to-ctrf)/.test(
      segment.trim(),
    )
  )
    return true
  if (
    cmd === 'bash' &&
    args.some((a) => a === '-lc' || a === '-c') &&
    /\b(?:apt-get|pip\s+install|poetry\s+install)\b/.test(segment)
  )
    return true
  return false
}

function isTrivialForNeedsBuild(segment: string): boolean {
  if (isSkippedInBuild(segment)) return true
  const parsed = commandOfSegment(segment)
  if (!parsed) return true
  const { args, cmd } = parsed
  if (trivialBuildCommands.has(cmd)) return true
  if (cmd === 'rm') {
    const targets = args.filter((arg) => !arg.startsWith('-'))
    if (targets.length > 0 && targets.every(isTrivialCleanupPath)) return true
  }
  return false
}

function usesWordlist(dockerfile: string): boolean {
  return /\bwamerican\b/i.test(dockerfile) || dockerfile.includes(wordlistPath)
}

export function needsBuild(dockerfile: string | undefined): boolean {
  if (!dockerfile) return false
  if (usesWordlist(dockerfile)) return true
  const stages = parseStages(dockerfile)
  for (const stage of stages) {
    for (const instruction of stage.instructions) {
      if (instruction.kind === 'copy' && instruction.fromStageIndex !== undefined) return true
      if (instruction.kind === 'run') {
        for (const segment of splitRunSegments(instruction.script))
          if (!isTrivialForNeedsBuild(segment.text)) return true
      }
    }
  }
  return false
}

type GitCloneCommand = {
  dest: string
  ref?: string
  url: string
}

function parseGitClone(segment: string, workdir: string): GitCloneCommand | undefined {
  const parsed = commandOfSegment(segment)
  if (!parsed || parsed.cmd !== 'git') return undefined
  const { args } = parsed
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') {
      i += 2
      continue
    }
    if (arg.startsWith('-')) {
      i++
      continue
    }
    break
  }
  if (args[i] !== 'clone') return undefined
  i++
  let ref: string | undefined
  const operands: string[] = []
  while (i < args.length) {
    const arg = args[i]!
    if ((arg === '-b' || arg === '--branch') && i + 1 < args.length) {
      ref = args[++i]!
      i++
      continue
    }
    if (arg.startsWith('--branch=')) {
      ref = arg.slice('--branch='.length)
      i++
      continue
    }
    if (
      (arg === '--depth' ||
        arg === '--filter' ||
        arg === '--origin' ||
        arg === '-o' ||
        arg === '-c' ||
        arg === '-j') &&
      i + 1 < args.length
    ) {
      i += 2
      continue
    }
    if (arg.startsWith('-')) {
      i++
      continue
    }
    operands.push(arg)
    i++
  }
  const url = operands[0]
  if (!url || !/^https?:\/\//i.test(url)) return undefined
  const defaultName = baseOf(url).replace(/\.git$/i, '')
  const rawDest = operands[1] ?? defaultName
  return {
    dest: resolveWorkPath(workdir, rawDest),
    ...(ref === undefined ? {} : { ref }),
    url,
  }
}

type GitCheckoutCommand = {
  dest?: string
  ref: string
}

function parseGitCheckout(
  segment: string,
  workdir: string,
  env: Readonly<Record<string, string>> = {},
): GitCheckoutCommand | undefined {
  const parsed = commandOfSegment(segment)
  if (!parsed || parsed.cmd !== 'git') return undefined
  const { args } = parsed
  let dest: string | undefined
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '-C' && i + 1 < args.length) {
      dest = resolveWorkPath(workdir, expandVars(args[++i]!, env))
      i++
      continue
    }
    if (arg === '-c' || arg === '--git-dir' || arg === '--work-tree') {
      i += 2
      continue
    }
    if (arg.startsWith('-')) {
      i++
      continue
    }
    break
  }
  if (args[i] !== 'checkout') return undefined
  i++
  const operands: string[] = []
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') break
    if ((arg === '-b' || arg === '-B' || arg === '--orphan') && i + 1 < args.length) {
      i += 2
      continue
    }
    if (arg.startsWith('-')) {
      i++
      continue
    }
    operands.push(expandVars(arg, env))
    i++
  }
  const ref = operands[0]
  if (!ref) return undefined
  return { ...(dest === undefined ? {} : { dest }), ref }
}

function parseCurlDownload(
  segment: string,
  workdir: string,
  env: Readonly<Record<string, string>>,
): { outPath: string; url: string } | undefined {
  const parsed = commandOfSegment(segment)
  if (!parsed || parsed.cmd !== 'curl') return undefined
  let outPath: string | undefined
  let url: string | undefined
  for (let i = 0; i < parsed.args.length; i++) {
    const arg = parsed.args[i]!
    if ((arg === '-o' || arg === '--output') && i + 1 < parsed.args.length) {
      outPath = resolveWorkPath(workdir, expandVars(parsed.args[++i]!, env))
      continue
    }
    if (arg.startsWith('-')) continue
    const expanded = expandVars(arg, env)
    if (/^https?:\/\//i.test(expanded)) url = expanded
  }
  if (!outPath || !url) return undefined
  return { outPath, url }
}

function parseTarXzExtract(
  segment: string,
  workdir: string,
  env: Readonly<Record<string, string>>,
): { archive: string; dest: string } | undefined {
  const parsed = commandOfSegment(segment)
  if (!parsed || parsed.cmd !== 'tar') return undefined
  let archive: string | undefined
  let dest = workdir
  let isXz = false
  for (let i = 0; i < parsed.args.length; i++) {
    const arg = parsed.args[i]!
    if (arg === '-C' && i + 1 < parsed.args.length) {
      dest = resolveWorkPath(workdir, expandVars(parsed.args[++i]!, env))
      continue
    }
    if (arg === '-f' && i + 1 < parsed.args.length) {
      archive = resolveWorkPath(workdir, expandVars(parsed.args[++i]!, env))
      continue
    }
    if (arg === '-J' || arg === '--xz') {
      isXz = true
      continue
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.includes('x') && arg.includes('J')) {
      isXz = true
      if (arg.endsWith('f') && i + 1 < parsed.args.length)
        archive = resolveWorkPath(workdir, expandVars(parsed.args[++i]!, env))
      continue
    }
  }
  if (!archive || (!isXz && !archive.endsWith('.xz'))) return undefined
  return { archive, dest }
}

async function loadCachedUrl(
  url: string,
  cache: string,
  fetchFn: typeof fetch,
): Promise<Uint8Array> {
  const key = Crypto.createHash('sha256').update(url).digest('hex').slice(0, 24)
  const cached = Path.join(cache, 'downloads', 'url-' + key)
  const existing = await Fs.readFile(cached).catch(() => undefined)
  if (existing && existing.byteLength > 0) return new Uint8Array(existing)
  const response = await fetchFn(url)
  if (!response.ok) throw new BuildError('download failed (' + response.status + '): ' + url)
  const bytes = new Uint8Array(await response.arrayBuffer())
  await Fs.mkdir(Path.dirname(cached), { recursive: true })
  await Fs.writeFile(cached, bytes)
  return bytes
}

function execHost(command: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = ChildProcess.spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks))
      else
        reject(
          new BuildError(
            command +
              ' ' +
              args.join(' ') +
              ' exited with ' +
              code +
              ': ' +
              Buffer.concat(errChunks).toString('utf8').trim(),
          ),
        )
    })
  })
}

async function ensureGitObject(input: {
  cache: string
  ref?: string
  url: string
}): Promise<{ commit: string; repoDir: string }> {
  const key = Crypto.createHash('sha256').update(input.url).digest('hex').slice(0, 16)
  const repoDir = Path.join(input.cache, 'git', key + '.git')
  for (let flight = gitFlights.get(repoDir); flight; flight = gitFlights.get(repoDir)) await flight
  let release = () => {}
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  gitFlights.set(repoDir, pending)
  try {
    await Fs.mkdir(Path.dirname(repoDir), { recursive: true })
    const exists = await Fs.stat(Path.join(repoDir, 'HEAD')).then(
      () => true,
      () => false,
    )
    if (!exists) await execHost('git', ['init', '--bare', '-q', repoDir])
    const targetRef = input.ref ?? 'HEAD'
    const resolved = await execHost('git', [
      '--git-dir=' + repoDir,
      'rev-parse',
      '--verify',
      '--quiet',
      targetRef + '^{commit}',
    ])
      .then((buf) => buf.toString('utf8').trim())
      .catch(() => undefined)
    if (resolved) return { commit: resolved, repoDir }
    const fetched = await execHost('git', [
      '--git-dir=' + repoDir,
      'fetch',
      '-q',
      '--depth',
      '1',
      input.url,
      targetRef,
    ]).then(
      () => true,
      () => false,
    )
    if (!fetched) await execHost('git', ['--git-dir=' + repoDir, 'fetch', '-q', input.url])
    const commit = await execHost('git', [
      '--git-dir=' + repoDir,
      'rev-parse',
      '--verify',
      '--quiet',
      targetRef + '^{commit}',
    ])
      .then((buf) => buf.toString('utf8').trim())
      .catch(async () =>
        (await execHost('git', ['--git-dir=' + repoDir, 'rev-parse', 'FETCH_HEAD^{commit}']))
          .toString('utf8')
          .trim(),
      )
    return { commit, repoDir }
  } finally {
    gitFlights.delete(repoDir)
    release()
  }
}

function unpackGitTar(
  archive: Uint8Array,
): { data: Uint8Array; executable: boolean; path: string }[] {
  const entries: { data: Uint8Array; executable: boolean; path: string }[] = []
  const block = 512
  const readText = (offset: number, length: number) => {
    const field = archive.subarray(offset, offset + length)
    const end = field.indexOf(0)
    return Bytes.toText(end === -1 ? field : field.subarray(0, end))
  }
  let longPath: string | undefined
  for (let offset = 0; offset + block <= archive.length; ) {
    let empty = true
    for (let i = 0; i < block; i++) {
      if (archive[offset + i] !== 0) {
        empty = false
        break
      }
    }
    if (empty) break
    const size = Number.parseInt(readText(offset + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(archive[offset + 156]!)
    const data = archive.subarray(offset + block, offset + block + size)
    const prefix = readText(offset + 345, 155)
    const rawPath = longPath ?? (prefix ? prefix + '/' : '') + readText(offset, 100)
    const mode = Number.parseInt(readText(offset + 100, 8).trim() || '0', 8)
    offset += block + Math.ceil(size / block) * block

    if (type === 'x') {
      const records = Bytes.toText(data)
      for (let rest = records; rest; ) {
        const space = rest.indexOf(' ')
        const len = Number.parseInt(rest.slice(0, space), 10)
        if (space === -1 || !Number.isSafeInteger(len) || len <= space) break
        const encoded = Bytes.fromText(rest)
        const record = Bytes.toText(encoded.subarray(space + 1, len - 1))
        if (record.startsWith('path=')) longPath = record.slice('path='.length)
        rest = Bytes.toText(encoded.subarray(len))
      }
      continue
    }
    if (type === 'L') {
      const end = data.indexOf(0)
      longPath = Bytes.toText(end === -1 ? data : data.subarray(0, end))
      continue
    }
    longPath = undefined
    if (type !== '0' && type !== '\0') continue
    const clean = rawPath.replace(/^(\.\/)+/, '').replace(/^\/+/, '')
    if (!clean) continue
    entries.push({ data: data.slice(), executable: (mode & 0o111) !== 0, path: clean })
  }
  return entries
}

function githubRepositoryOf(url: string): string {
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url)
  return match ? match[1]! + '/' + match[2]! : ''
}

async function mkdirp(fs: FileSystem.FileSystem, dir: string): Promise<void> {
  const parts = normalizePath(dir).split('/').filter(Boolean)
  let cur = ''
  for (const part of parts) {
    cur += '/' + part
    await fs.mkdir(cur).catch(() => {})
  }
}

async function writeStageFile(input: {
  bytes: Uint8Array
  executable?: boolean
  fs: FileSystem.FileSystem
  mode?: number
  path: string
}): Promise<void> {
  const target = normalizePath(input.path)
  const parent = target.slice(0, target.lastIndexOf('/')) || '/'
  await mkdirp(input.fs, parent)
  await input.fs.write(target, input.bytes)
  if (input.mode !== undefined) await input.fs.chmod?.(target, input.mode)
  else if (input.executable) await input.fs.chmod?.(target, 0o755)
}

async function materializeGitCheckout(input: {
  cache: string
  dest: string
  fs: FileSystem.FileSystem
  ref?: string
  url: string
}): Promise<{ commit: string; repoDir: string }> {
  const { commit, repoDir } = await ensureGitObject({
    cache: input.cache,
    ...(input.ref === undefined ? {} : { ref: input.ref }),
    url: input.url,
  })
  const [treeBuf, archiveBuf] = await Promise.all([
    execHost('git', ['--git-dir=' + repoDir, 'ls-tree', '-r', '-z', commit]),
    execHost('git', ['--git-dir=' + repoDir, 'archive', '--format=tar', commit]),
  ])
  const blobIds = new Map<string, string>()
  const submodules: { path: string; sha: string }[] = []
  for (const record of treeBuf.toString('utf8').split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const meta = record.slice(0, tab).split(/\s+/)
    const rel = record.slice(tab + 1)
    if (meta[1] === 'blob' && meta[2]) blobIds.set(rel, meta[2])
    else if (meta[0] === '160000' && meta[1] === 'commit' && meta[2])
      submodules.push({ path: rel, sha: meta[2]! })
  }
  const dest = normalizePath(input.dest)
  await mkdirp(input.fs, dest)
  const snapshotFiles: Record<string, [number, number, string]> = {}
  const now = Date.now()
  for (const entry of unpackGitTar(new Uint8Array(archiveBuf))) {
    await writeStageFile({
      bytes: entry.data,
      executable: entry.executable,
      fs: input.fs,
      path: joinPath(dest, entry.path),
    })
    const sha = blobIds.get(entry.path)
    if (sha) {
      snapshotFiles[entry.path] = [entry.data.length, now, sha]
      await writeStageFile({
        bytes: entry.data,
        fs: input.fs,
        path: joinPath(dest, '.git/objects/' + sha),
      })
    }
  }
  const snapshot = {
    author: null,
    branch: null,
    cloned: new Date(now).toISOString(),
    commit,
    date: null,
    files: snapshotFiles,
    message: null,
    ref: commit,
    repository: githubRepositoryOf(input.url),
    url: input.url,
  }
  await writeStageFile({
    bytes: Bytes.fromText(commit + '\n'),
    fs: input.fs,
    path: joinPath(dest, '.git/HEAD'),
  })
  if (submodules.length > 0) {
    const gmText = await execHost('git', ['--git-dir=' + repoDir, 'show', commit + ':.gitmodules'])
      .then((b) => b.toString('utf8'))
      .catch(() => '')
    const urlByPath = new Map<string, string>()
    let curPath: string | undefined
    let curUrl: string | undefined
    const flushSub = () => {
      if (curPath && curUrl) urlByPath.set(curPath, curUrl)
      curPath = undefined
      curUrl = undefined
    }
    for (const raw of gmText.replaceAll('\r\n', '\n').split('\n')) {
      const line = raw.trim()
      if (line.startsWith('[submodule')) {
        flushSub()
        continue
      }
      const pm = /^path\s*=\s*(.+)$/.exec(line)
      if (pm) curPath = pm[1]!.trim()
      const um = /^url\s*=\s*(.+)$/.exec(line)
      if (um) curUrl = um[1]!.trim()
    }
    flushSub()
    for (const sub of submodules) {
      let subUrl = urlByPath.get(sub.path)
      if (!subUrl) continue
      if (subUrl.startsWith('./') || subUrl.startsWith('../')) {
        try {
          subUrl = new URL(subUrl, input.url.endsWith('/') ? input.url : input.url + '/').href
        } catch {
          continue
        }
      } else if (/^git@github\.com:/i.test(subUrl)) {
        subUrl = 'https://github.com/' + subUrl.slice('git@github.com:'.length)
      }
      await materializeGitCheckout({
        cache: input.cache,
        dest: joinPath(dest, sub.path),
        fs: input.fs,
        ref: sub.sha,
        url: subUrl,
      }).catch(() => {})
    }
  }
  await mkdirp(input.fs, joinPath(dest, '.git/info'))
  await writeStageFile({
    bytes: Bytes.fromText(
      '[remote "origin"]\n\turl = ' +
        input.url +
        '\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    ),
    fs: input.fs,
    path: joinPath(dest, '.git/config'),
  })
  await writeStageFile({
    bytes: Bytes.fromText(JSON.stringify(snapshot)),
    fs: input.fs,
    path: joinPath(dest, '.git/nanocode.json'),
  })
  return { commit, repoDir }
}

async function loadWordlist(cache: string, fetchFn: typeof fetch): Promise<Uint8Array> {
  const cached = Path.join(cache, 'downloads', 'american-english.txt')
  const existing = await Fs.readFile(cached).catch(() => undefined)
  if (existing && existing.byteLength > 0) return new Uint8Array(existing)
  for (const hostPath of ['/usr/share/dict/american-english', '/usr/share/dict/words']) {
    const local = await Fs.readFile(hostPath).catch(() => undefined)
    if (local && local.byteLength > 0) {
      await Fs.mkdir(Path.dirname(cached), { recursive: true })
      const temp = cached + '.' + Crypto.randomBytes(6).toString('hex')
      await Fs.writeFile(temp, local)
      await Fs.rename(temp, cached)
      return new Uint8Array(local)
    }
  }
  try {
    const response = await fetchFn(wordlistUrl, { redirect: 'follow' })
    if (response.ok) {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > 0) {
        await Fs.mkdir(Path.dirname(cached), { recursive: true })
        const temp = cached + '.' + Crypto.randomBytes(6).toString('hex')
        await Fs.writeFile(temp, bytes)
        await Fs.rename(temp, cached)
        return bytes
      }
    } else {
      await response.body?.cancel()
    }
  } catch {}
  return Bytes.fromText(fallbackWordlist)
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(globSpecialPattern, '\\$&')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
  return new RegExp('^' + escaped + '$')
}

async function copyFromContext(input: {
  contextFiles: Readonly<Record<string, Uint8Array>>
  contextPrefix: string
  executable: ReadonlySet<string>
  fs: FileSystem.FileSystem
  instruction: CopyInstruction
}): Promise<void> {
  const prefixWithSlash = input.contextPrefix + '/'
  const entries = Object.entries(input.contextFiles).filter(([path]) =>
    path.startsWith(prefixWithSlash),
  )
  for (const rawSrc of input.instruction.sources) {
    const clean = rawSrc.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
    const normSrc = clean === '.' ? '' : clean
    const isGlob = normSrc.includes('*') || normSrc.includes('?')
    const globRe = isGlob ? globToRegExp(normSrc) : undefined
    for (const [fullPath, data] of entries) {
      const rel = fullPath.slice(prefixWithSlash.length)
      if (normSrc === '' && rel === 'Dockerfile') continue
      let target: string | undefined
      if (isGlob) {
        if (globRe!.test(rel)) target = joinPath(input.instruction.dest, baseOf(rel))
      } else if (normSrc === '') {
        target = joinPath(input.instruction.dest, rel)
      } else if (rel === normSrc) {
        target = input.instruction.dirDest
          ? joinPath(input.instruction.dest, baseOf(normSrc))
          : input.instruction.dest
      } else if (rel.startsWith(normSrc + '/')) {
        target = joinPath(input.instruction.dest, rel.slice(normSrc.length + 1))
      }
      if (!target) continue
      if (isUnusableLinuxWheel(target)) continue
      await writeStageFile({
        bytes: data,
        executable: input.executable.has(fullPath),
        fs: input.fs,
        path: target,
      })
    }
  }
}

async function copyTree(input: {
  dest: string
  destFs: FileSystem.FileSystem
  source: string
  sourceFs: FileSystem.FileSystem
}): Promise<void> {
  const stat = await input.sourceFs.stat(input.source).catch(() => null)
  if (!stat) return
  if (stat.kind === 'directory') {
    await mkdirp(input.destFs, input.dest)
    for (const name of (await input.sourceFs.list(input.source)).sort()) {
      await copyTree({
        dest: joinPath(input.dest, name),
        destFs: input.destFs,
        source: joinPath(input.source, name),
        sourceFs: input.sourceFs,
      })
    }
    return
  }
  const bytes = await input.sourceFs.read(input.source)
  await writeStageFile({
    bytes,
    fs: input.destFs,
    mode: stat.mode,
    path: input.dest,
  })
}

async function copyFromStage(input: {
  destFs: FileSystem.FileSystem
  instruction: CopyInstruction
  sourceFs: FileSystem.FileSystem
}): Promise<void> {
  for (const rawSrc of input.instruction.sources) {
    const src = normalizePath(rawSrc.startsWith('/') ? rawSrc : '/' + rawSrc)
    const stat = await input.sourceFs.stat(src).catch(() => null)
    if (!stat) continue
    if (stat.kind === 'directory') {
      await copyTree({
        dest: input.instruction.dest,
        destFs: input.destFs,
        source: src,
        sourceFs: input.sourceFs,
      })
    } else {
      const target = input.instruction.dirDest
        ? joinPath(input.instruction.dest, baseOf(src))
        : input.instruction.dest
      const bytes = await input.sourceFs.read(src)
      await writeStageFile({
        bytes,
        fs: input.destFs,
        mode: stat.mode,
        path: target,
      })
    }
  }
}

const builtinPythonSciPkgs = new Set([
  'numpy',
  'scipy',
  'pandas',
  'matplotlib',
  'lxml',
  'pillow',
  'scikit_learn',
  'sklearn',
  'pyarrow',
  'cryptography',
  'charset_normalizer',
  'pyyaml',
  'yaml',
])

function isUnusableLinuxWheel(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  if (!base.endsWith('.whl')) return false
  if (!/(?:manylinux|linux_x86_64|linux_aarch64|musllinux)/.test(base)) return false
  const pkg = base.split('-')[0]?.replaceAll('-', '_') ?? ''
  return builtinPythonSciPkgs.has(pkg)
}

function isUnusableLinuxElf(path: string): boolean {
  const lower = path.toLowerCase()
  if (/\.cpython-\d+-[a-z0-9_]+-linux-gnu\.so$/.test(lower)) return true
  if (/\.libs\/[^/]+\.so(?:\.\d+)*$/.test(lower)) return true
  return false
}

async function collectFiles(input: {
  dir: string
  fs: FileSystem.FileSystem
  out: WorkspaceDeps.FileEntry[]
  prepopulated: ReadonlyMap<string, Uint8Array>
}): Promise<void> {
  const entries = await input.fs.list(input.dir).catch(() => [])
  for (const name of entries.sort()) {
    const full = input.dir === '/' ? '/' + name : input.dir + '/' + name
    if (full === '/proc' || full === '/sys' || full === '/dev') continue
    const stat = await input.fs.stat(full).catch(() => null)
    if (!stat) continue
    if (stat.kind === 'directory') {
      await collectFiles({
        dir: full,
        fs: input.fs,
        out: input.out,
        prepopulated: input.prepopulated,
      })
      continue
    }
    if (isUnusableLinuxWheel(full) || isUnusableLinuxElf(full)) continue
    const data = await input.fs.read(full)
    const baseline = input.prepopulated.get(full)
    if (baseline && bytesEqual(baseline, data)) continue
    input.out.push({
      data,
      executable: (stat.mode & 0o111) !== 0,
      mode: stat.mode & 0o777,
      path: 'fs/' + full.replace(/^\/+/, ''),
    })
  }
}

function cacheKeyOf(input: Input): string {
  const hash = Crypto.createHash('sha256')
  hash.update(cacheVersion + '\0')
  hash.update(input.contextPrefix + '\0')
  hash.update(input.dockerfile + '\0')
  const execSet = new Set(input.executable ?? [])
  const prefix = input.contextPrefix + '/'
  const contextEntries = Object.entries(input.contextFiles)
    .filter(([path]) => path.startsWith(prefix))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (const [path, data] of contextEntries) {
    hash.update('ctx:' + path + ':' + (execSet.has(path) ? '1' : '0') + ':')
    hash.update(data)
    hash.update('\0')
  }
  const deps = [...(input.deps ?? [])].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )
  for (const dep of deps) {
    hash.update('dep:' + dep.path + ':' + (dep.executable ? '1' : '0') + ':')
    hash.update(dep.data)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function isCdOnly(batch: readonly Segment[]): boolean {
  return batch.every((seg) => commandOfSegment(seg.text)?.cmd === 'cd')
}

function joinBatch(batch: readonly Segment[]): string {
  let out = ''
  for (let i = 0; i < batch.length; i++) {
    const seg = batch[i]!
    out += seg.text
    if (i + 1 < batch.length) out += ' ' + (seg.op || '&&') + ' '
  }
  return out
}

async function runBuild(input: Input): Promise<Built> {
  const stages = parseStages(input.dockerfile)
  if (!stages.length) return { cached: false, files: [], hasTestsScript: false }
  const fetchFn = input.fetch ?? fetch
  const needWordlist = usesWordlist(input.dockerfile)
  const wordlistBytes = needWordlist ? await loadWordlist(input.cache, fetchFn) : undefined
  const executableSet = new Set(input.executable ?? [])
  const pyFiles = WorkspacePython.agentFiles().map(
    ([path, b64]) => [path, Bytes.fromBase64(b64)] as const,
  )
  const stageFilesystems: MemoryFileSystem.MemoryFileSystem[] = []
  let finalPrepopulated = new Map<string, Uint8Array>()

  for (const stage of stages) {
    const stageFs = MemoryFileSystem.create({ maxFileBytes: defaultMaxFileBytes })
    const prepopulated = new Map<string, Uint8Array>()
    const addBase = async (path: string, bytes: Uint8Array, executable = false) => {
      const norm = normalizePath(path)
      await writeStageFile({ bytes, executable, fs: stageFs, path: norm })
      prepopulated.set(norm, bytes)
    }
    for (const [path, bytes] of systemWrappers) await addBase(path, bytes, true)
    for (const [path, bytes] of pyFiles) await addBase(path, bytes, false)
    for (const dep of input.deps ?? []) {
      const target = dep.path.startsWith('site-packages/')
        ? joinPath(WorkspacePython.sitePackagesRoot, dep.path.slice('site-packages/'.length))
        : dep.path.startsWith('fs/')
          ? '/' + dep.path.slice('fs/'.length)
          : undefined
      if (target) await addBase(target, dep.data, dep.executable)
    }
    if (wordlistBytes) {
      await writeStageFile({ bytes: wordlistBytes, fs: stageFs, path: wordlistPath })
      const stageUsesWordlist = stage.instructions.some(
        (inst) => inst.kind === 'run' && usesWordlist(inst.script),
      )
      if (!stageUsesWordlist) prepopulated.set(wordlistPath, wordlistBytes)
    }
    await mkdirp(stageFs, '/tmp')
    await mkdirp(stageFs, '/root')
    if (/jest-ctrf-json-reporter|mocha-ctrf-json-reporter/i.test(input.dockerfile)) {
      for (const shim of WorkspaceJsDeps.ctrfReporterShims()) {
        const target = shim.path.startsWith('fs/') ? '/' + shim.path.slice(3) : undefined
        if (target)
          await writeStageFile({
            bytes: shim.data,
            executable: shim.executable,
            fs: stageFs,
            path: target,
          })
      }
    }

    let workdir = '/'
    const stageEnv: Record<string, string> = {
      HOME: '/root',
      LANG: 'C.UTF-8',
      OPENPYXL_LXML: 'False',
      PATH: '/usr/local/bin:/usr/bin:/bin',
      TMPDIR: '/tmp',
      USER: 'root',
      ...stage.args,
    }
    const clonedRepos = new Map<string, { url: string }>()
    const pipInfo = WorkspaceDeps.parseDockerfilePip(input.dockerfile)
    const pypiFetch = cachedPypiFetch(input.cache, fetchFn)
    let reposMaterialized = false
    const writeDepFiles = async (depFiles: readonly WorkspaceDeps.FileEntry[]) => {
      for (const dep of depFiles) {
        const target = dep.path.startsWith('site-packages/')
          ? joinPath(WorkspacePython.sitePackagesRoot, dep.path.slice('site-packages/'.length))
          : dep.path.startsWith('fs/')
            ? '/' + dep.path.slice('fs/'.length)
            : undefined
        if (target)
          await writeStageFile({
            bytes: dep.data,
            executable: dep.executable,
            fs: stageFs,
            path: target,
          })
      }
    }
    const materializeRepos = async () => {
      if (reposMaterialized || clonedRepos.size === 0) return
      reposMaterialized = true
      const pthSet = new Set<string>()
      const dirExtras = new Map<string, Set<string>>()
      for (const repoDest of clonedRepos.keys()) dirExtras.set(repoDest, new Set())
      for (const ed of pipInfo.editablePaths) {
        const resolved = resolveWorkPath(workdir, ed.path)
        const st = await stageFs.stat(resolved).catch(() => null)
        if (st?.kind === 'directory') {
          const set = dirExtras.get(resolved) ?? new Set<string>()
          for (const ex of ed.extras) set.add(ex)
          dirExtras.set(resolved, set)
        }
      }
      const reqTextParts: string[] = []
      for (const rf of pipInfo.requirementFiles) {
        const candidates = [
          resolveWorkPath(workdir, rf),
          ...[...clonedRepos.keys()].map((d) => resolveWorkPath(d, rf)),
        ]
        for (const cand of candidates) {
          const bytes = await stageFs.read(cand).catch(() => undefined)
          if (bytes) {
            reqTextParts.push(Bytes.toText(bytes))
            break
          }
        }
      }
      const groups: 'all' | 'test' | readonly string[] = pipInfo.groups.includes('all')
        ? 'all'
        : pipInfo.groups.length > 0
          ? [...new Set(['test', 'tests', ...pipInfo.groups])]
          : 'test'
      const excludePackages = new Set<string>()
      const repoSnapshots: {
        dir: string
        extras: Set<string>
        pyproject?: string
        reqs?: string
        setupCfg?: string
        setupPy?: string
      }[] = []
      for (const [repoDir, extrasSet] of dirExtras) {
        const srcDir = joinPath(repoDir, 'src')
        const hasSrc = (await stageFs.stat(srcDir).catch(() => null))?.kind === 'directory'
        if (hasSrc) pthSet.add(srcDir)
        pthSet.add(repoDir)
        const pyprojBytes = await stageFs
          .read(joinPath(repoDir, 'pyproject.toml'))
          .catch(() => undefined)
        const setupCfgBytes = await stageFs
          .read(joinPath(repoDir, 'setup.cfg'))
          .catch(() => undefined)
        const setupPyBytes = await stageFs
          .read(joinPath(repoDir, 'setup.py'))
          .catch(() => undefined)
        const reqsBytes = await stageFs
          .read(joinPath(repoDir, 'requirements.txt'))
          .catch(() => undefined)
        const pyproject = pyprojBytes ? Bytes.toText(pyprojBytes) : undefined
        const setupCfg = setupCfgBytes ? Bytes.toText(setupCfgBytes) : undefined
        const setupPy = setupPyBytes ? Bytes.toText(setupPyBytes) : undefined
        const reqs = reqsBytes ? Bytes.toText(reqsBytes) : undefined
        const metaFiles = WorkspaceDeps.editableMetadata({
          dirName: Path.posix.basename(repoDir),
          ...(pyproject ? { pyproject } : {}),
          ...(setupCfg ? { setupCfg } : {}),
          ...(setupPy ? { setupPy } : {}),
        })
        for (const mf of metaFiles) {
          if (mf.path.endsWith('/METADATA')) {
            const nm = /^Name:\s*(.+)$/m.exec(Bytes.toText(mf.data))?.[1]?.trim()
            if (nm) excludePackages.add(nm.toLowerCase().replace(/[-_.]+/g, '-'))
          }
        }
        await writeDepFiles(metaFiles)
        repoSnapshots.push({
          dir: repoDir,
          extras: extrasSet,
          ...(pyproject ? { pyproject } : {}),
          ...(reqs ? { reqs } : {}),
          ...(setupCfg ? { setupCfg } : {}),
          ...(setupPy ? { setupPy } : {}),
        })
      }
      for (let idx = 0; idx < repoSnapshots.length; idx++) {
        const snap = repoSnapshots[idx]!
        const combinedReqs = [
          ...(snap.reqs ? [snap.reqs] : []),
          ...(idx === 0 ? reqTextParts : []),
        ].join('\n')
        const extrasOpt: 'all' | readonly string[] = pipInfo.allExtras
          ? 'all'
          : [...new Set(['test', 'tests', ...snap.extras])]
        if (snap.pyproject || snap.setupCfg || snap.setupPy || combinedReqs) {
          const repoDeps = await WorkspaceDeps.materialize({
            cache: input.cache,
            excludePackages,
            extras: extrasOpt,
            fetch: fetchFn,
            groups,
            ...(snap.pyproject ? { pyproject: snap.pyproject } : {}),
            ...(snap.setupCfg ? { setupCfg: snap.setupCfg } : {}),
            ...(snap.setupPy ? { setupPy: snap.setupPy } : {}),
            ...(combinedReqs ? { requirements: combinedReqs } : {}),
          })
          await writeDepFiles(repoDeps.files)
        }
      }
      if (pthSet.size > 0) {
        await writeStageFile({
          bytes: Bytes.fromText([...pthSet].join('\n') + '\n'),
          fs: stageFs,
          path: joinPath(WorkspacePython.sitePackagesRoot, '_editable_repos.pth'),
        })
      }
    }
    const timeoutMs = input.timeoutMs ?? defaultTimeoutMs
    const shell = await Bash.create({
      commands: { ...Node.commands({ fetch: pypiFetch }), ...rootCommands },
      cwd: '/',
      fetch: pypiFetch,
      fs: stageFs,
      limits: { maxMemoryBytes: defaultMemoryBytes, timeoutMs },
      python: {
        maxBytes: defaultMaxFileBytes,
        packages: [Browser.pythonPackage],
      },
    })

    for (const instruction of stage.instructions) {
      if (instruction.kind === 'workdir') {
        workdir = resolveWorkPath(workdir, expandVars(instruction.path, stageEnv))
        await mkdirp(stageFs, workdir)
        continue
      }
      if (instruction.kind === 'env') {
        for (const [key, val] of Object.entries(instruction.values))
          stageEnv[key] = expandVars(val, stageEnv)
        continue
      }
      if (instruction.kind === 'copy') {
        if (instruction.fromStageIndex !== undefined) {
          await copyFromStage({
            destFs: stageFs,
            instruction,
            sourceFs: stageFilesystems[instruction.fromStageIndex]!,
          })
        } else {
          await copyFromContext({
            contextFiles: input.contextFiles,
            contextPrefix: input.contextPrefix,
            executable: executableSet,
            fs: stageFs,
            instruction,
          })
        }
        continue
      }
      if (/^\s*(?:test|\[)\s+-z\s+["']?\$\(git\b[^)]*status\s+--porcelain/.test(instruction.script))
        continue
      const segments = splitRunSegments(instruction.script)
      let batch: Segment[] = []
      const flushBatch = async () => {
        if (!batch.length || isCdOnly(batch)) {
          batch = []
          return
        }
        if (clonedRepos.size > 0 && !reposMaterialized) await materializeRepos()
        const script = joinBatch(batch)
        batch = []
        const ran = await shell.exec(script, { cwd: workdir, env: stageEnv, timeoutMs })
        if (ran.exitCode !== 0)
          throw new BuildError(
            'Dockerfile RUN failed (exit ' +
              ran.exitCode +
              '): ' +
              script +
              '\n' +
              (ran.stderr || ran.stdout).slice(-1200),
          )
      }
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i]!
        if (isSkippedInBuild(segment.text)) {
          if (/zipfile\.ZipFile/i.test(segment.text) && /extractall/i.test(segment.text)) {
            for (const m of segment.text.matchAll(/Path\(['"]([^'"]+)['"]\)/g)) {
              const dir = m[1]!
              if (dir.startsWith('/opt/') || dir.startsWith('/usr/')) {
                await mkdirp(stageFs, dir)
                await writeStageFile({
                  bytes: new Uint8Array(),
                  fs: stageFs,
                  path: joinPath(dir, '.keep'),
                })
              }
            }
          }
          continue
        }
        const cloneCmd = parseGitClone(segment.text, workdir)
        if (cloneCmd) {
          await flushBatch()
          let ref = cloneCmd.ref
          let j = i + 1
          while (j < segments.length && isSkippedInBuild(segments[j]!.text)) j++
          const next = segments[j]
          if (next) {
            const checkout = parseGitCheckout(next.text, workdir, stageEnv)
            if (checkout && (checkout.dest ?? workdir) === cloneCmd.dest) {
              ref = checkout.ref
              i = j
            }
          }
          await materializeGitCheckout({
            cache: input.cache,
            dest: cloneCmd.dest,
            fs: stageFs,
            ...(ref === undefined ? {} : { ref }),
            url: cloneCmd.url,
          })
          clonedRepos.set(cloneCmd.dest, { url: cloneCmd.url })
          continue
        }
        const curlCmd = parseCurlDownload(segment.text, workdir, stageEnv)
        if (curlCmd) {
          await flushBatch()
          const downloaded = await loadCachedUrl(curlCmd.url, input.cache, fetchFn)
          await writeStageFile({ bytes: downloaded, fs: stageFs, path: curlCmd.outPath })
          continue
        }
        const tarXzCmd = parseTarXzExtract(segment.text, workdir, stageEnv)
        if (tarXzCmd) {
          await flushBatch()
          const archiveBytes = await stageFs.read(tarXzCmd.archive)
          const decompressed = await new Promise<Buffer>((resolve, reject) => {
            const child = ChildProcess.spawn('xz', ['-dc'], { stdio: ['pipe', 'pipe', 'pipe'] })
            const chunks: Buffer[] = []
            const errs: Buffer[] = []
            child.stdout.on('data', (c: Buffer) => chunks.push(c))
            child.stderr.on('data', (c: Buffer) => errs.push(c))
            child.on('error', reject)
            child.on('close', (code) =>
              code === 0
                ? resolve(Buffer.concat(chunks))
                : reject(
                    new BuildError(
                      'xz -dc exited ' + code + ': ' + Buffer.concat(errs).toString('utf8'),
                    ),
                  ),
            )
            child.stdin.end(archiveBytes)
          })
          await mkdirp(stageFs, tarXzCmd.dest)
          for (const entry of unpackGitTar(new Uint8Array(decompressed))) {
            await writeStageFile({
              bytes: entry.data,
              executable: entry.executable,
              fs: stageFs,
              path: joinPath(tarXzCmd.dest, entry.path),
            })
          }
          continue
        }
        const checkoutCmd = parseGitCheckout(segment.text, workdir, stageEnv)
        if (checkoutCmd) {
          const targetDest = checkoutCmd.dest ?? workdir
          const repo = clonedRepos.get(targetDest)
          if (repo) {
            await flushBatch()
            await materializeGitCheckout({
              cache: input.cache,
              dest: targetDest,
              fs: stageFs,
              ref: checkoutCmd.ref,
              url: repo.url,
            })
            continue
          }
        }
        const jsInstall = WorkspaceJsDeps.parseJsInstall(segment.text, workdir)
        if (jsInstall) {
          await flushBatch()
          const installed = await WorkspaceJsDeps.materializeJsDeps({
            cache: input.cache,
            cwd: jsInstall.cwd,
            fs: stageFs,
            manager: jsInstall.manager,
          })
          for (const entry of installed.files) {
            const target = entry.path.startsWith('fs/') ? '/' + entry.path.slice(3) : undefined
            if (target) {
              await writeStageFile({
                bytes: entry.data,
                executable: entry.executable,
                fs: stageFs,
                mode: entry.mode,
                path: target,
              })
            }
          }
          continue
        }
        batch.push(segment)
      }
      await flushBatch()
    }

    await materializeRepos()
    stageFilesystems.push(stageFs)
    finalPrepopulated = prepopulated
  }

  const finalFs = stageFilesystems.at(-1)!
  const files: WorkspaceDeps.FileEntry[] = []
  await collectFiles({ dir: '/', fs: finalFs, out: files, prepopulated: finalPrepopulated })
  const hasTestsScript = (await finalFs.stat('/tests/test.sh'))?.kind === 'file'
  return { cached: false, files, hasTestsScript }
}

export async function build(input: Input): Promise<Built> {
  const key = cacheKeyOf(input)
  const cacheFile = Path.join(input.cache, 'ws-build', key + '.tar')
  const existing = await Fs.readFile(cacheFile).catch(() => undefined)
  if (existing) {
    const entries = Tar.unpack(new Uint8Array(existing)).map((entry) => ({
      data: entry.data,
      executable: entry.executable === true,
      ...(entry.mode === undefined ? {} : { mode: entry.mode }),
      path: entry.path,
    }))
    return {
      cached: true,
      files: entries,
      hasTestsScript: entries.some((entry) => entry.path === 'fs/tests/test.sh'),
    }
  }
  const inflight = buildFlights.get(key)
  if (inflight) return inflight
  const promise = (async () => {
    const built = await runBuild(input)
    await Fs.mkdir(Path.dirname(cacheFile), { recursive: true })
    const temp = cacheFile + '.' + Crypto.randomBytes(6).toString('hex')
    await Fs.writeFile(temp, Tar.pack(built.files))
    await Fs.rename(temp, cacheFile)
    return built
  })()
  buildFlights.set(key, promise)
  try {
    return await promise
  } finally {
    buildFlights.delete(key)
  }
}
