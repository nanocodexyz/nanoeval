import {
  Bash,
  Browser,
  type Command,
  type FileSystem,
  MemoryFileSystem,
  Node,
  type Python,
  VirtualNet,
} from 'nanocode-ts/bash'
import type * as Eval from './Eval.ts'
import * as Bytes from './internal/Bytes.ts'
import * as Judge from './Judge.ts'
import * as Tar from './Tar.ts'
import * as Task from './Task.ts'
import * as Verdict from './Verdict.ts'
import * as WorkspaceCompose from './WorkspaceCompose.ts'
import * as WorkspacePython from './WorkspacePython.ts'

export class InvalidError extends Error {
  override name = 'Workspace.InvalidError'
}

export type ArchiveSource = {
  digest: string
  from: string
  mounts?: readonly { from: string; to: string }[]
  to: string
}

export type Exec = {
  afterFiles?: readonly (readonly [path: string, base64: string])[]
  archives?: readonly ArchiveSource[]
  collect?: string
  composeSidecars?: readonly WorkspaceCompose.SidecarSpec[]
  cwd: string
  env: Record<string, string>
  files: readonly (readonly [path: string, base64: string])[]
  modes?: Record<string, number>
  isolate?: {
    artifacts: readonly { exclude: readonly string[]; source: string }[]
    collect: readonly { command: string; timeoutSec: number }[]
  }
  offline?: boolean
  script: string
  timeoutMs: number
}

export type Ran = {
  code: number
  collected: readonly (readonly [name: string, base64: string])[]
  stderr: string
  stdout: string
}

export type Layout = {
  dirs: string[]
  env: Record<string, string>
  links: { from: string; to: string }[]
  mounts: { from: string; to: string }[]
  workdir: string
}

export type Eligibility = { ok: true } | { ok: false; reason: string }

const transientRuntimePattern =
  /Worker exceeded memory limit|Workers runtime canceled this request|Subrequest depth limit exceeded|Too many subrequests|Network connection lost|exceeded CPU|internal error|temporarily unavailable|reset because its code was updated|Durable Object storage operation exceeded timeout|which caused object to be reset|Durable Object (?:is )?(?:overloaded|reset)|StaleLeaseError|turn requires reopen/i

const capacityBackpressurePattern = /worker isolate at memory capacity|at memory capacity;\s*retry/i
const memoryLimitPattern = /Worker exceeded memory limit/i

export function isTransientRuntimeError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    if ((error as { retryable?: unknown }).retryable === true) return true
  }
  const text = error instanceof Error ? error.message : String(error)
  return transientRuntimePattern.test(text)
}

export type DriveRetryState = {
  count: number
  nextAt: number
  phase: string
  since: number
}

export type DriveRetryDecision =
  | { delayMs: number; exhausted: false; next: DriveRetryState }
  | { count: number; exhausted: true }

export function isCapacityBackpressureError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as { status?: unknown }).status !== 503) return false
  const text = error instanceof Error ? error.message : String(error)
  return capacityBackpressurePattern.test(text)
}

export function isMemoryLimitError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return memoryLimitPattern.test(text)
}

export function nextDriveRetry(input: {
  capacityBudgetMs: number
  deadlineAt: number | null
  error: unknown
  jitterMs?: number
  maxMemoryLimitRetries?: number
  maxNonRunRetries: number
  maxRunRetries?: number
  now: number
  phase: string
  prev: DriveRetryState | undefined
}): DriveRetryDecision {
  const samePhase = input.prev !== undefined && input.prev.phase === input.phase
  const count = samePhase ? input.prev!.count + 1 : 1
  const since = samePhase ? input.prev!.since : input.now
  const pastRunDeadline =
    input.phase === 'run' && input.deadlineAt !== null && input.now > input.deadlineAt
  const capacity = isCapacityBackpressureError(input.error)
  const memoryLimit = !capacity && isMemoryLimitError(input.error)
  const pastCapacityBudget = capacity && input.now - since > input.capacityBudgetMs
  const maxMemoryLimitRetries = input.maxMemoryLimitRetries ?? 6
  const maxRunRetries = input.maxRunRetries ?? 20
  const exhausted =
    pastRunDeadline ||
    pastCapacityBudget ||
    (memoryLimit && count >= maxMemoryLimitRetries) ||
    (!capacity && input.phase === 'run' && input.deadlineAt === null && count >= maxRunRetries) ||
    (!capacity && input.phase !== 'run' && count >= input.maxNonRunRetries)
  if (exhausted) return { count, exhausted: true }
  const baseDelayMs = capacity
    ? Math.min(30_000, 2_000 * 2 ** Math.min(count - 1, 4))
    : Math.min(15_000, 500 * 2 ** Math.min(count - 1, 5))
  const delayMs = baseDelayMs + Math.max(0, input.jitterMs ?? 0)
  return {
    delayMs,
    exhausted: false,
    next: { count, nextAt: input.now + delayMs, phase: input.phase, since },
  }
}

export const defaultWorkdir = '/app'
export const metaPath = '/.nanoeval-workspace.json'
export const execPath = '/nanoeval/workspace/exec'
export const logs = '/logs/verifier'
export const runner = 0
export const solutionRoot = '/solution'
export const testsRoot = '/tests'

const denyFetch: typeof fetch = () =>
  Promise.reject(new Error('network access is disabled in this workspace'))

export const rootCommands: Record<string, Command.Handler> = {
  'apt-get': (ctx) => {
    ctx.stderr.write('apt-get: package installation is disabled in this workspace\n')
    return Promise.resolve(1)
  },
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
const systemWrappers: readonly (readonly [path: string, base64: string])[] = (() => {
  const py = Bytes.toBase64(Bytes.fromText('#!/bin/sh\nexec python3 "$@"\n'))
  const pip = Bytes.toBase64(Bytes.fromText('#!/bin/sh\nexec pip "$@"\n'))
  const pytest = Bytes.toBase64(Bytes.fromText('#!/bin/sh\nexec python3 -m pytest "$@"\n'))
  const runuser = Bytes.toBase64(Bytes.fromText('#!/bin/sh\nexec runuser "$@"\n'))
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
    ['/usr/sbin/runuser', runuser],
  ]
})()

function normalize(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

function resolve(base: string, raw: string): string {
  const clean = raw.replace(/^["']|["']$/g, '')
  if (clean.includes('$'))
    throw new InvalidError(
      'a Dockerfile path with a variable has no fixed workspace path: ' + clean,
    )
  return normalize(clean.startsWith('/') ? clean : base.replace(/\/+$/, '') + '/' + clean)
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

function parseEnv(body: string, into: Record<string, string>): void {
  const tokens = body.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  if (!tokens.length) return
  if (tokens[0]!.includes('=')) {
    for (const token of tokens) {
      const at = token.indexOf('=')
      if (at < 1) continue
      const key = token.slice(0, at)
      const val = unquote(token.slice(at + 1))
      if (!val.includes('$')) into[key] = val
    }
    return
  }
  const key = tokens[0]!
  const rest = unquote(body.slice(key.length).trim())
  if (!rest.includes('$')) into[key] = rest
}

function parseCopy(body: string, currentWorkdir: string): { from: string; to: string }[] {
  const trimmed = body.trim()
  if (trimmed.startsWith('[')) {
    try {
      const list = JSON.parse(trimmed) as unknown
      if (Array.isArray(list) && list.length >= 2 && list.every((x) => typeof x === 'string')) {
        const dest = resolve(currentWorkdir, list.at(-1) as string)
        return (list.slice(0, -1) as string[]).map((src) => ({
          from: src.replace(/^\.\//, '').replace(/^\/+/, ''),
          to: dest,
        }))
      }
    } catch {}
    return []
  }
  const parts = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  const args: string[] = []
  for (const part of parts) {
    if (part.startsWith('--from=')) return []
    if (part.startsWith('--')) continue
    args.push(unquote(part))
  }
  if (args.length < 2) return []
  const rawDest = args.at(-1)!
  const dest = resolve(currentWorkdir, rawDest)
  const sources = args.slice(0, -1)
  const dirDest = rawDest.endsWith('/') || rawDest === '.' || rawDest === './' || sources.length > 1
  const target = dirDest ? (dest === '/' ? '/' : dest + '/') : dest
  return sources.map((src) => {
    const clean = src.replace(/^\.\//, '').replace(/^\/+/, '')
    return { from: clean === '.' ? '' : clean, to: target }
  })
}

export function dockerfile(text: string | undefined): Layout {
  let currentWorkdir = defaultWorkdir
  const env: Record<string, string> = {}
  const links: { from: string; to: string }[] = []
  const mounts: { from: string; to: string }[] = []
  const dirs = new Set<string>()
  for (const line of logicalLines(text ?? '')) {
    if (/^FROM\s+/i.test(line)) {
      currentWorkdir = defaultWorkdir
      for (const key of Object.keys(env)) delete env[key]
      links.length = 0
      mounts.length = 0
      dirs.clear()
      continue
    }
    const work = /^WORKDIR\s+(\S+)\s*$/i.exec(line)
    if (work) {
      currentWorkdir = resolve(currentWorkdir, work[1]!)
      continue
    }
    const envMatch = /^ENV\s+(.+)$/i.exec(line)
    if (envMatch) {
      parseEnv(envMatch[1]!, env)
      continue
    }
    const copyMatch = /^COPY\s+(.+)$/i.exec(line)
    if (copyMatch) {
      mounts.push(...parseCopy(copyMatch[1]!, currentWorkdir))
      continue
    }
    const runMatch = /^RUN\s+(.+)$/i.exec(line)
    if (runMatch) {
      for (const mkdir of runMatch[1]!.matchAll(/\bmkdir\s+(?:-p\s+)?([^;&|]+)/g)) {
        for (const token of mkdir[1]!.trim().split(/\s+/)) {
          const clean = unquote(token)
          if (clean.startsWith('/') && !clean.includes('$') && !clean.includes('{'))
            dirs.add(normalize(clean))
        }
      }
      for (const ln of runMatch[1]!.matchAll(/\bln\s+(?:-[a-zA-Z]+\s+)*([^;&|]+)/g)) {
        const parts = (ln[1]!.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [])
          .map(unquote)
          .filter((t) => !t.startsWith('-'))
        if (parts.length === 2) {
          const from = parts[0]!
          const to = parts[1]!
          if (
            !from.includes('$') &&
            !to.includes('$') &&
            from.startsWith('/') &&
            to.startsWith('/')
          )
            links.push({ from: normalize(from), to: normalize(to) })
        }
      }
    }
  }
  return { dirs: [...dirs].sort(), env, links, mounts, workdir: currentWorkdir }
}

export function workdir(text: string | undefined): string {
  return dockerfile(text).workdir
}

const nativePatterns: readonly [pattern: RegExp, label: string][] = [
  [/\b(cargo|rustc)\b/i, 'Rust toolchain'],
  [/\b(cmake|gfortran)\b/i, 'CMake/Fortran compiler'],
  [/\b(golang|go\s+(build|test|run))\b/i, 'Go toolchain'],
  [/\b(coqc|opam)\b/i, 'Coq toolchain'],
  [/\b(elan|lake\s+(build|env|exe))\b/i, 'Lean toolchain'],
  [/\bfreecad\b/i, 'FreeCAD'],
  [/\b(pnpm\s+install|npm\s+(ci|install)|vite\.config)\b/i, 'bundled JS toolchain'],
  [/\b(nvidia|cuda|torch|pytorch|vllm)\b/i, 'GPU/ML runtime'],
  [/\b(pydrake|qemu|ovmf|edk2|verilator|iverilog|ngspice|kicad|Rscript)\b/i, 'native simulator'],
  [/\b(micromamba|conda|miniforge)\b/i, 'conda environment'],
  [/\b(openjdk|temurin|javac|scala|sbt)\b/i, 'JVM toolchain'],
  [/\btesseract\b/i, 'tesseract OCR'],
]

function stripShellComments(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart()
      if (trimmed.startsWith('#') && !trimmed.startsWith('#!')) return ''
      return line.replace(/(^|\s)#.*$/, '')
    })
    .join('\n')
}

function stripConditionalJsGuards(text: string): string {
  return text
    .replace(/\bif\s+\[\s+-f\s+["']?package\.json["']?\s*\]\s*;\s*then\b[^\n]*?\bfi\b/gi, '')
    .replace(
      /\[\s+-f\s+["']?package\.json["']?\s*\]\s*&&\s*(?:npm|pnpm)\s+(?:ci|install)[^\n;&|]*/gi,
      '',
    )
}

export function eligible(input: {
  composeYaml?: string
  dockerfile?: string
  files?: Readonly<Record<string, Uint8Array>>
  task: Task.Task
  tests?: string
  verifierDockerfile?: string
}): Eligibility {
  if (input.task.compose) {
    if (!input.composeYaml || !input.files) return { ok: false, reason: 'uses Compose services' }
    const plan = WorkspaceCompose.analyze({ composeYaml: input.composeYaml, files: input.files })
    if (!plan.ok) return { ok: false, reason: plan.reason }
  }
  try {
    dockerfile(input.dockerfile)
  } catch (error) {
    return { ok: false, reason: (error as Error).message }
  }
  const combined =
    (input.dockerfile ? '' : (input.task.environment.dockerImage ?? '')) +
    '\n' +
    stripConditionalJsGuards(stripShellComments(input.dockerfile ?? '')) +
    '\n' +
    stripConditionalJsGuards(stripShellComments(input.verifierDockerfile ?? '')) +
    '\n' +
    stripShellComments(input.tests ?? '')
  for (const [pattern, label] of nativePatterns)
    if (pattern.test(combined)) return { ok: false, reason: 'requires ' + label }
  return { ok: true }
}

/**
 * Prunes non-code bulk data assets from Python site-packages so large verifier wheels
 * (notably music21==7.3.3, whose bundled corpus and Scala .scl files bloat the tests tar
 * to ~87 MiB) fit within the 128 MiB Cloudflare Worker isolate budget.
 *
 * All Python modules (.py) are preserved intact; only bytecode caches, .dist-info/RECORD,
 * and non-.py data files under music21/{corpus,scale/*.scl,audioSearch,languageExcerpts,omr}
 * are skipped.
 */
export function isPrunedSitePackagePath(rel: string): boolean {
  const parts = rel.split('/')
  if (parts.includes('__pycache__') || rel.endsWith('.pyc')) return true
  if (rel.startsWith('music21/corpus/') && !rel.endsWith('.py')) return true
  if (rel.startsWith('music21/scale/') && rel.endsWith('.scl')) return true
  if (rel.startsWith('music21/audioSearch/') && !rel.endsWith('.py')) return true
  if (rel.startsWith('music21/languageExcerpts/') && !rel.endsWith('.py')) return true
  if (rel.startsWith('music21/omr/') && !rel.endsWith('.py')) return true
  if (/^[^/]+\.dist-info\/RECORD$/.test(rel)) return true
  return false
}

function isBlobRef(value: Uint8Array | Eval.Blob): value is Eval.Blob {
  return !(value instanceof Uint8Array)
}

function resolveArchiveTargets(
  entryPath: string,
  source: Pick<ArchiveSource, 'from' | 'mounts' | 'to'>,
): { paths: string[]; preserveMode: boolean } {
  if (entryPath.startsWith('site-packages/')) {
    const rel = entryPath.slice('site-packages/'.length)
    if (isPrunedSitePackagePath(rel)) return { paths: [], preserveMode: false }
    return { paths: [join(WorkspacePython.sitePackagesRoot, rel)], preserveMode: false }
  }
  if (entryPath.startsWith('fs/')) {
    return { paths: ['/' + entryPath.slice('fs/'.length)], preserveMode: true }
  }
  if (!entryPath.startsWith(source.from)) return { paths: [], preserveMode: false }
  const rel = entryPath.slice(source.from.length)
  if (!source.mounts?.length) {
    return { paths: [join(source.to, rel)], preserveMode: true }
  }
  const paths: string[] = []
  for (const rule of source.mounts) {
    const prefix = rule.from.replace(/\/+$/, '')
    const base = prefix.split('/').at(-1) ?? ''
    if (prefix === '') {
      paths.push(join(rule.to, rel))
    } else if (rel === prefix) {
      const target = rule.to.endsWith('/') && base ? join(rule.to, base) : rule.to
      paths.push(target)
    } else if (rel.startsWith(prefix + '/')) {
      paths.push(join(rule.to, rel.slice(prefix.length + 1)))
    }
  }
  return { paths, preserveMode: true }
}

function placedModes(
  archive: Uint8Array,
  input: { from: string; to: string },
): Record<string, number> {
  const modes: Record<string, number> = {}
  for (const entry of Tar.unpack(archive)) {
    const mode = entry.mode ?? (entry.executable ? 0o755 : undefined)
    if (mode === undefined) continue
    if (entry.path.startsWith(input.from))
      modes[join(input.to, entry.path.slice(input.from.length))] = mode
    else if (entry.path.startsWith('fs/')) modes['/' + entry.path.slice('fs/'.length)] = mode
  }
  return modes
}

export function placed(archive: Uint8Array, input: { from: string; to: string }): Exec['files'] {
  const files: (readonly [path: string, base64: string])[] = []
  for (const entry of Tar.unpack(archive)) {
    if (entry.path.startsWith(input.from))
      files.push([join(input.to, entry.path.slice(input.from.length)), Bytes.toBase64(entry.data)])
    else if (entry.path.startsWith('site-packages/')) {
      const rel = entry.path.slice('site-packages/'.length)
      if (!isPrunedSitePackagePath(rel))
        files.push([join(WorkspacePython.sitePackagesRoot, rel), Bytes.toBase64(entry.data)])
    } else if (entry.path.startsWith('fs/'))
      files.push(['/' + entry.path.slice('fs/'.length), Bytes.toBase64(entry.data)])
  }
  return files
}

function mapped(
  archive: Uint8Array,
  input: { mounts: readonly { from: string; to: string }[]; workdir: string },
): Exec['files'] {
  const entries = Tar.unpack(archive)
  const extras: (readonly [path: string, base64: string])[] = []
  for (const entry of entries) {
    if (entry.path.startsWith('site-packages/')) {
      const rel = entry.path.slice('site-packages/'.length)
      if (!isPrunedSitePackagePath(rel))
        extras.push([join(WorkspacePython.sitePackagesRoot, rel), Bytes.toBase64(entry.data)])
    } else if (entry.path.startsWith('fs/'))
      extras.push(['/' + entry.path.slice('fs/'.length), Bytes.toBase64(entry.data)])
  }
  if (!input.mounts.length)
    return [
      ...entries.flatMap((entry) =>
        entry.path.startsWith('environment/')
          ? [
              [
                join(input.workdir, entry.path.slice('environment/'.length)),
                Bytes.toBase64(entry.data),
              ] as const,
            ]
          : [],
      ),
      ...extras,
    ]
  const files: (readonly [path: string, base64: string])[] = []
  for (const entry of entries) {
    if (!entry.path.startsWith('environment/')) continue
    const rel = entry.path.slice('environment/'.length)
    for (const rule of input.mounts) {
      const prefix = rule.from.replace(/\/+$/, '')
      const base = prefix.split('/').at(-1) ?? ''
      if (prefix === '') {
        files.push([join(rule.to, rel), Bytes.toBase64(entry.data)])
      } else if (rel === prefix) {
        const target = rule.to.endsWith('/') && base ? join(rule.to, base) : rule.to
        files.push([target, Bytes.toBase64(entry.data)])
      } else if (rel.startsWith(prefix + '/')) {
        files.push([join(rule.to, rel.slice(prefix.length + 1)), Bytes.toBase64(entry.data)])
      }
    }
  }
  return [...files, ...extras]
}

function linkSetup(links: readonly { from: string; to: string }[] | undefined): string[] {
  return (links ?? []).map(
    (link) =>
      'if [ -e ' +
      quote(link.from) +
      ' ] && [ ! -e ' +
      quote(link.to) +
      ' ]; then mkdir -p ' +
      quote(link.to.slice(0, link.to.lastIndexOf('/')) || '/') +
      ' && ln -sf ' +
      quote(link.from) +
      ' ' +
      quote(link.to) +
      '; fi',
  )
}

export async function readMeta(
  fs: FileSystem.FileSystem,
): Promise<{ cwd?: string; env?: Record<string, string> }> {
  try {
    const raw = await fs.read(metaPath)
    const parsed = JSON.parse(Bytes.toText(raw)) as { cwd?: unknown; env?: unknown }
    const cwd =
      typeof parsed.cwd === 'string' && parsed.cwd.startsWith('/') ? parsed.cwd : undefined
    const env =
      parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)
        ? Object.fromEntries(
            Object.entries(parsed.env as Record<string, unknown>).filter(
              ([, v]) => typeof v === 'string',
            ) as [string, string][],
          )
        : undefined
    return {
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
    }
  } catch {
    return {}
  }
}

export function seed(input: { environment: Uint8Array | Eval.Blob; task: Eval.Task }): Exec {
  const envSpec = environment(input.task)
  const dirs = [...new Set([envSpec.workdir, ...(envSpec.dirs ?? [])])]
  const linkCommands = linkSetup(envSpec.links)
  const envBlob = isBlobRef(input.environment) ? input.environment : undefined
  const envBytes = input.environment instanceof Uint8Array ? input.environment : undefined
  const mounts = envSpec.mounts ?? []
  return {
    ...(envBlob && envBlob.bytes > 0
      ? {
          archives: [
            {
              digest: envBlob.digest,
              from: 'environment/',
              ...(mounts.length ? { mounts } : {}),
              to: envSpec.workdir,
            },
          ],
        }
      : {}),
    cwd: '/',
    env: { ...envSpec.env, ...input.task.env },
    files: [
      [
        metaPath,
        Bytes.toBase64(
          Bytes.fromText(
            JSON.stringify({
              cwd: envSpec.workdir,
              env: { OPENPYXL_LXML: 'False', ...envSpec.env, ...input.task.env },
            }),
          ),
        ),
      ],
      ...systemWrappers,
      ...WorkspacePython.agentFiles(),
      ...(envBytes
        ? mapped(envBytes, {
            mounts,
            workdir: envSpec.workdir,
          })
        : []),
    ],
    ...(envBytes
      ? { modes: placedModes(envBytes, { from: 'environment/', to: envSpec.workdir }) }
      : {}),
    offline: !input.task.network.allowInternet,
    script: ['mkdir -p ' + dirs.map(quote).join(' '), ...linkCommands].join(' && '),
    timeoutMs: input.task.agent.timeoutSec * 1000,
  }
}

export function solve(input: { solution: Uint8Array | Eval.Blob; task: Eval.Task }): Exec {
  const envSpec = environment(input.task)
  const solBlob = isBlobRef(input.solution) ? input.solution : undefined
  const solBytes = input.solution instanceof Uint8Array ? input.solution : undefined
  return {
    ...(solBlob && solBlob.bytes > 0
      ? {
          archives: [
            {
              digest: solBlob.digest,
              from: 'solution/',
              to: solutionRoot,
            },
          ],
        }
      : {}),
    ...(envSpec.composeSidecars?.length ? { composeSidecars: envSpec.composeSidecars } : {}),
    cwd: envSpec.workdir,
    env: { ...envSpec.env, ...input.task.env, ...input.task.solution?.env },
    files: solBytes ? placed(solBytes, { from: 'solution/', to: solutionRoot }) : [],
    offline: !input.task.network.allowInternet,
    script: 'bash ' + solutionRoot + '/solve.sh',
    timeoutMs: input.task.agent.timeoutSec * 1000,
  }
}

export function verifier(input: {
  environment?: Uint8Array | Eval.Blob
  judgeResponse?: string
  message: string
  task: Eval.Task
  tests: Uint8Array | Eval.Blob
}): Exec {
  const envSpec = environment(input.task)
  const verifierInternet = input.task.network.verifierInternet ?? input.task.network.allowInternet
  const separate = input.task.verifier.separate
  const verifierDirs = [
    ...new Set([
      logs,
      ...(separate ? [envSpec.workdir, ...(envSpec.dirs ?? [])] : []),
      ...(envSpec.verifierDirs ?? []),
    ]),
  ]
  const verifierLinks = [
    ...(separate ? linkSetup(envSpec.links) : []),
    ...linkSetup(envSpec.verifierLinks),
  ]
  const envBlob =
    input.environment !== undefined && isBlobRef(input.environment) ? input.environment : undefined
  const envBytes = input.environment instanceof Uint8Array ? input.environment : undefined
  const testsBlob = isBlobRef(input.tests) ? input.tests : undefined
  const testsBytes = input.tests instanceof Uint8Array ? input.tests : undefined
  const archives: ArchiveSource[] = []
  if (separate && envBlob && envBlob.bytes > 0) {
    const mounts = envSpec.mounts ?? []
    archives.push({
      digest: envBlob.digest,
      from: 'environment/',
      ...(mounts.length ? { mounts } : {}),
      to: envSpec.workdir,
    })
  }
  if (testsBlob && testsBlob.bytes > 0) {
    archives.push({
      digest: testsBlob.digest,
      from: 'tests/',
      to: testsRoot,
    })
  }
  const trailingFiles: (readonly [path: string, base64: string])[] = [
    ...WorkspacePython.files(),
    ...(input.task.verifier.finalMessage
      ? [
          [
            testsRoot + Task.verifierInputs.slice('tests'.length) + '/final_message.txt',
            Bytes.toBase64(Bytes.fromText(input.message)),
          ] as const,
        ]
      : []),
    ...(input.judgeResponse === undefined
      ? []
      : [
          [
            testsRoot + Task.verifierInputs.slice('tests'.length) + '/' + Judge.responseFile,
            Bytes.toBase64(Bytes.fromText(input.judgeResponse)),
          ] as const,
        ]),
  ]
  return {
    ...(archives.length ? { afterFiles: trailingFiles, archives } : {}),
    collect: logs,
    ...(envSpec.composeSidecars?.length ? { composeSidecars: envSpec.composeSidecars } : {}),
    cwd: envSpec.workdir,
    env: {
      ...envSpec.env,
      ...input.task.env,
      ...envSpec.verifierEnv,
      ...input.task.verifier.env,
      NANOEVAL_VERIFIER_LOGS: logs,
    },
    files: [
      ...systemWrappers,
      ...(separate && envBytes
        ? mapped(envBytes, { mounts: envSpec.mounts ?? [], workdir: envSpec.workdir })
        : []),
      ...(testsBytes ? placed(testsBytes, { from: 'tests/', to: testsRoot }) : []),
      ...(archives.length ? [] : trailingFiles),
    ],
    modes: {
      ...(separate && envBytes
        ? placedModes(envBytes, { from: 'environment/', to: envSpec.workdir })
        : {}),
      ...(testsBytes ? placedModes(testsBytes, { from: 'tests/', to: testsRoot }) : {}),
    },
    ...(separate
      ? {
          isolate: {
            artifacts: separate.artifacts.map((a) => ({ exclude: a.exclude, source: a.source })),
            collect: separate.collect.map((c) => ({
              command: c.command,
              timeoutSec: c.timeoutSec,
            })),
          },
        }
      : {}),
    offline: !verifierInternet,
    script: [
      'rm -rf ' + logs,
      'mkdir -p ' + verifierDirs.map(quote).join(' '),
      ...verifierLinks,
      'bash ' + testsRoot + '/test.sh',
    ].join(' && '),
    timeoutMs: input.task.verifier.timeoutSec * 1000,
  }
}

export function judgeRequest(ran: Ran): string | undefined {
  const files = new Map(ran.collected.map(([name, data]) => [name, Bytes.fromBase64(data)]))
  if (files.has(Verdict.reward) || files.has(Verdict.rewardJson)) return undefined
  const request = files.get(Judge.requestFile)
  return request === undefined ? undefined : Bytes.toText(request)
}

export function facts(ran: Ran): Verdict.Verifier {
  const files = new Map(ran.collected.map(([name, data]) => [name, Bytes.fromBase64(data)]))
  const text = (name: string) => {
    const data = files.get(name)
    return data === undefined ? undefined : Bytes.toText(data)
  }
  return {
    code: ran.code,
    files: [...files.keys()].sort(),
    reward: Verdict.score({ json: text(Verdict.rewardJson), text: text(Verdict.reward) }),
  }
}

function globMatches(name: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.')
  return new RegExp('^' + escaped + '$').test(name)
}

function excluded(rel: string, patterns: readonly string[]): boolean {
  const parts = rel.split('/').filter(Boolean)
  return patterns.some((pattern) => {
    const clean = pattern.replace(/^\/+|\/+$/g, '')
    if (!clean) return false
    return globMatches(rel, clean) || parts.some((part) => globMatches(part, clean))
  })
}

async function mkdirp(fs: FileSystem.FileSystem, path: string): Promise<void> {
  const parts = normalize(path).split('/').filter(Boolean)
  let cur = ''
  for (const part of parts) {
    cur += '/' + part
    await fs.mkdir(cur).catch(() => {})
  }
}

async function copyArtifacts(
  source: FileSystem.FileSystem,
  target: FileSystem.FileSystem,
  artifacts: readonly { exclude: readonly string[]; source: string }[],
): Promise<void> {
  const copyPath = async (
    root: string,
    current: string,
    excludes: readonly string[],
  ): Promise<void> => {
    const stat = await source.stat(current).catch(() => undefined)
    if (!stat) return
    const rel = current === root ? '' : current.slice(root.length + 1)
    if (rel && excluded(rel, excludes)) return
    if (stat.kind === 'directory') {
      await mkdirp(target, current)
      for (const name of (await source.list(current)).sort())
        await copyPath(root, current === '/' ? '/' + name : current + '/' + name, excludes)
    } else {
      const parent = current.slice(0, current.lastIndexOf('/')) || '/'
      await mkdirp(target, parent)
      await target.write(current, await source.read(current))
      if (stat.mode !== undefined) await target.chmod?.(current, stat.mode & 0o777)
    }
  }
  for (const artifact of artifacts)
    await copyPath(normalize(artifact.source), normalize(artifact.source), artifact.exclude)
}

export async function isolateFs(
  source: FileSystem.FileSystem,
  artifacts: readonly { exclude: readonly string[]; source: string }[],
): Promise<MemoryFileSystem.MemoryFileSystem> {
  const clean = MemoryFileSystem.create({ maxFileBytes: 1024 ** 3 })
  await copyArtifacts(source, clean, artifacts)
  return clean
}

export function defaultMaxMemoryBytes(python?: Python.Options): number {
  return python?.sci ? 80 * 1024 * 1024 : 256 * 1024 * 1024
}

export async function run(input: run.Input): Promise<Ran> {
  const { exec } = input
  const maxMemoryBytes = input.maxMemoryBytes ?? defaultMaxMemoryBytes(input.python)
  let targetFs: FileSystem.FileSystem = input.fs
  const activeFetch: typeof fetch = exec.offline
    ? denyFetch
    : (input, init) => globalThis.fetch(input, init)
  const virtualNet = input.virtualNet ?? VirtualNet.create()
  if (exec.composeSidecars?.length) {
    WorkspaceCompose.attach({
      createPythonHttpHandler: VirtualNet.createPythonHttpHandler,
      fs: targetFs,
      plan: {
        mainEnv: {},
        mainService: 'main',
        mounts: [],
        ok: true,
        sidecars: [...exec.composeSidecars],
      },
      python: input.python,
      virtualNet,
    })
  }
  const commands = { ...Node.commands({ fetch: activeFetch, virtualNet }), ...rootCommands }
  const python: Python.Options = {
    maxBytes: 1024 ** 3,
    maxRetainBytes: 0,
    ...input.python,
    packages: [Browser.pythonPackage, ...(input.python?.packages ?? [])],
  }
  const collectNotes: string[] = []
  if (exec.isolate) {
    if (exec.isolate.collect.length) {
      const collector = await Bash.create({
        commands,
        cwd: exec.cwd,
        fetch: activeFetch,
        fs: input.fs,
        limits: {
          maxMemoryBytes,
          maxOutputLength: 16 * 1024 * 1024,
          timeoutMs: exec.timeoutMs,
        },
        python,
        virtualNet,
      })
      for (const hook of exec.isolate.collect) {
        const collected = await collector.exec(hook.command, {
          cwd: exec.cwd,
          env: { OPENPYXL_LXML: 'False', ...exec.env },
          timeoutMs: hook.timeoutSec * 1000,
        })
        if (collected.exitCode !== 0 || collected.stderr.trim()) {
          const parts: string[] = []
          if (collected.exitCode !== 0)
            parts.push('nanoeval-workspace: verifier.collect exited ' + collected.exitCode)
          if (collected.stderr.trim()) parts.push(collected.stderr.trimEnd())
          collectNotes.push(parts.join('\n'))
        }
      }
    }
    targetFs = MemoryFileSystem.create({ maxFileBytes: 1024 ** 3 })
    await mkdirp(targetFs, exec.cwd)
  }
  const shell = await Bash.create({
    commands,
    cwd: exec.cwd,
    fetch: activeFetch,
    fs: targetFs,
    limits: {
      maxMemoryBytes,
      maxOutputLength: 16 * 1024 * 1024,
      timeoutMs: exec.timeoutMs,
    },
    python,
    virtualNet,
  })
  const writeExecFile = async (path: string, bytes: Uint8Array, explicitMode?: number) => {
    await shell.writeFile(path, bytes)
    if (explicitMode !== undefined) {
      await targetFs.chmod?.(path, explicitMode)
    } else if (
      (bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) ||
      (bytes[0] === 0x23 && bytes[1] === 0x21)
    ) {
      await targetFs.chmod?.(path, 0o755)
    }
  }
  for (const [path, data] of exec.files) {
    await writeExecFile(path, Bytes.fromBase64(data), exec.modes?.[path])
  }
  if (exec.archives?.length) {
    if (!input.readBlob)
      throw new Error(
        'workspace exec requires readBlob to unpack archive ' + exec.archives[0]!.digest,
      )
    for (const source of exec.archives) {
      const stream = await input.readBlob(source.digest)
      await Tar.unpackStream(
        stream,
        async (entry) => {
          const resolved = resolveArchiveTargets(entry.path, source)
          const mode = resolved.preserveMode
            ? (entry.mode ?? (entry.executable ? 0o755 : undefined))
            : undefined
          for (const target of resolved.paths) {
            await writeExecFile(target, entry.data, mode)
          }
        },
        {
          filter: (entryPath) => resolveArchiveTargets(entryPath, source).paths.length > 0,
        },
      )
    }
  }
  for (const [path, data] of exec.afterFiles ?? []) {
    await writeExecFile(path, Bytes.fromBase64(data), exec.modes?.[path])
  }
  if (exec.isolate) await copyArtifacts(input.fs, targetFs, exec.isolate.artifacts)
  const ran = await shell.exec(exec.script, {
    cwd: exec.cwd,
    env: { OPENPYXL_LXML: 'False', ...exec.env },
    timeoutMs: exec.timeoutMs,
  })
  const diagnostics = collectNotes.length ? collectNotes.join('\n') + '\n' : ''
  return {
    code: ran.exitCode,
    collected: exec.collect === undefined ? [] : await gather(targetFs, exec.collect),
    stderr: diagnostics + ran.stderr,
    stdout: ran.stdout,
  }
}

export declare namespace run {
  type Input = {
    exec: Exec
    fs: FileSystem.FileSystem
    maxMemoryBytes?: number
    python?: Python.Options
    readBlob?: (digest: string) => Promise<ReadableStream<Uint8Array>>
    virtualNet?: VirtualNet.VirtualNet
  }
}

async function gather(
  fs: FileSystem.FileSystem,
  root: string,
  prefix = '',
): Promise<Ran['collected']> {
  const directory = prefix ? root + '/' + prefix : root
  if ((await fs.stat(directory))?.kind !== 'directory') return []
  const found: (readonly [string, string])[] = []
  for (const name of (await fs.list(directory)).sort()) {
    const relative = prefix ? prefix + '/' + name : name
    const stat = await fs.stat(root + '/' + relative)
    if (stat?.kind === 'directory') found.push(...(await gather(fs, root, relative)))
    else if (stat) found.push([relative, Bytes.toBase64(await fs.read(root + '/' + relative))])
  }
  return found
}

export function log(ran: Pick<Ran, 'stderr' | 'stdout'>): string {
  return ran.stdout + ran.stderr
}

function environment(task: Eval.Task): Eval.Workspace {
  if (task.environment.kind !== 'workspace')
    throw new InvalidError(task.name + ' has a ' + task.environment.kind + ' environment')
  return task.environment
}

function join(root: string, path: string): string {
  return root.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
}

function quote(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'"
}
