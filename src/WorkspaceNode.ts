import type { Command, FileSystem } from 'nanocode-ts/bash'
import * as Bytes from './internal/Bytes.ts'
import * as WorkspaceBrowser from './WorkspaceBrowser.ts'
import * as WorkspaceJs from './WorkspaceJs.ts'

class ExitSignal extends Error {
  readonly code: number
  constructor(code: number) {
    super('process.exit(' + code + ')')
    this.code = code
  }
}

function normalizePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

function resolvePath(cwd: string, ...segments: string[]): string {
  let cur = cwd
  for (const seg of segments) {
    if (!seg) continue
    cur = seg.startsWith('/') ? seg : cur.replace(/\/+$/, '') + '/' + seg
  }
  return normalizePath(cur)
}

function dirname(path: string): string {
  const norm = normalizePath(path)
  const idx = norm.lastIndexOf('/')
  return idx <= 0 ? '/' : norm.slice(0, idx)
}

function basename(path: string, suffix?: string): string {
  const norm = normalizePath(path)
  const base = norm === '/' ? '' : norm.slice(norm.lastIndexOf('/') + 1)
  return suffix && base.endsWith(suffix) ? base.slice(0, -suffix.length) : base
}

function extname(path: string): string {
  const base = basename(path)
  const idx = base.lastIndexOf('.')
  return idx <= 0 ? '' : base.slice(idx)
}

async function snapshotFs(
  fs: FileSystem.FileSystem,
  roots: readonly string[],
): Promise<{ dirs: Set<string>; files: Map<string, Uint8Array> }> {
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>(['/'])
  const visited = new Set<string>()
  const walkDir = async (dir: string): Promise<void> => {
    const norm = normalizePath(dir)
    if (visited.has(norm) || norm === '/usr' || norm === '/proc' || norm === '/dev') return
    visited.add(norm)
    const stat = await fs.stat(norm).catch(() => undefined)
    if (!stat || stat.kind !== 'directory') return
    dirs.add(norm)
    const entries = await fs.list(norm).catch(() => [])
    for (const name of entries) {
      const child = norm === '/' ? '/' + name : norm + '/' + name
      const cs = await fs.stat(child).catch(() => undefined)
      if (!cs) continue
      if (cs.kind === 'directory') await walkDir(child)
      else files.set(child, await fs.read(child))
    }
  }
  for (const root of roots) await walkDir(root)
  return { dirs, files }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  const ka = Object.keys(a as Record<string, unknown>)
  const kb = Object.keys(b as Record<string, unknown>)
  if (ka.length !== kb.length) return false
  return ka.every(
    (k) =>
      Object.hasOwn(b as object, k) &&
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  )
}

function formatArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a
      if (a instanceof Error) return a.stack ?? a.message
      try {
        return JSON.stringify(a)
      } catch {
        return String(a)
      }
    })
    .join(' ')
}

async function runNode(ctx: Command.Context, options: { fetch?: typeof fetch }): Promise<number> {
  const args = ctx.args.slice()
  let evalCode: string | undefined
  let scriptPath: string | undefined
  let scriptArgs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-v' || arg === '--version') {
      ctx.stdout.write('v24.0.0\n')
      return 0
    }
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
      evalCode = args[++i] ?? ''
      scriptArgs = args.slice(i + 1)
      break
    }
    if (arg.startsWith('--input-type=')) continue
    if (arg === '--input-type') {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    scriptPath = resolvePath(ctx.cwd, arg)
    scriptArgs = args.slice(i + 1)
    break
  }
  if (evalCode === undefined && !scriptPath) {
    const stdin = await ctx.stdin.text()
    if (!stdin.trim()) return 0
    evalCode = stdin
  }
  const scanRoots = [
    ctx.cwd,
    '/app',
    '/tests',
    '/logs',
    '/tmp',
    '/workspace',
    '/solution',
    '/results',
    ...(scriptPath ? [dirname(scriptPath)] : []),
  ]
  const snap = await snapshotFs(ctx.fs, scanRoots)
  const dirty = new Set<string>()
  const deleted = new Set<string>()
  const createdDirs = new Set<string>()

  const ensureParentDirs = (p: string) => {
    const parts = normalizePath(p).split('/').filter(Boolean)
    let cur = ''
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i]
      if (!snap.dirs.has(cur)) {
        snap.dirs.add(cur)
        createdDirs.add(cur)
      }
    }
  }

  const syncFs = {
    appendFileSync: (p: string, data: Uint8Array | string) => {
      const norm = resolvePath(ctx.cwd, p)
      const prev = snap.files.get(norm) ?? new Uint8Array()
      const add = typeof data === 'string' ? Bytes.fromText(data) : data
      const next = new Uint8Array(prev.length + add.length)
      next.set(prev)
      next.set(add, prev.length)
      ensureParentDirs(norm)
      snap.files.set(norm, next)
      dirty.add(norm)
      deleted.delete(norm)
    },
    copyFileSync: (src: string, dest: string) => {
      const data = snap.files.get(resolvePath(ctx.cwd, src))
      if (!data) throw new Error('ENOENT: ' + src)
      const to = resolvePath(ctx.cwd, dest)
      ensureParentDirs(to)
      snap.files.set(to, new Uint8Array(data))
      dirty.add(to)
      deleted.delete(to)
    },
    existsSync: (p: string) => {
      const norm = resolvePath(ctx.cwd, p)
      return snap.files.has(norm) || snap.dirs.has(norm)
    },
    mkdirSync: (p: string, opts?: { recursive?: boolean }) => {
      const norm = resolvePath(ctx.cwd, p)
      if (opts?.recursive) ensureParentDirs(norm + '/_')
      snap.dirs.add(norm)
      createdDirs.add(norm)
    },
    readdirSync: (p: string) => {
      const norm = resolvePath(ctx.cwd, p)
      const prefix = norm === '/' ? '/' : norm + '/'
      const names = new Set<string>()
      for (const f of snap.files.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length)
          if (rest && !rest.includes('/')) names.add(rest)
        }
      }
      for (const d of snap.dirs) {
        if (d !== norm && d.startsWith(prefix)) {
          const rest = d.slice(prefix.length)
          if (rest && !rest.includes('/')) names.add(rest)
        }
      }
      return [...names].sort()
    },
    readFileSync: (p: string, encoding?: { encoding?: string } | string) => {
      const norm = resolvePath(ctx.cwd, p)
      const data = snap.files.get(norm)
      if (!data) throw new Error('ENOENT: no such file or directory, open ' + JSON.stringify(norm))
      const enc = typeof encoding === 'string' ? encoding : encoding?.encoding
      return enc ? Bytes.toText(data) : new Uint8Array(data)
    },
    rmSync: (p: string) => {
      const norm = resolvePath(ctx.cwd, p)
      const prefix = norm + '/'
      for (const f of Array.from(snap.files.keys())) {
        if (f === norm || f.startsWith(prefix)) {
          snap.files.delete(f)
          dirty.delete(f)
          deleted.add(f)
        }
      }
      for (const d of Array.from(snap.dirs))
        if (d === norm || d.startsWith(prefix)) snap.dirs.delete(d)
    },
    statSync: (p: string) => {
      const norm = resolvePath(ctx.cwd, p)
      const file = snap.files.get(norm)
      if (file) return { isDirectory: () => false, isFile: () => true, size: file.byteLength }
      if (snap.dirs.has(norm)) return { isDirectory: () => true, isFile: () => false, size: 0 }
      throw new Error('ENOENT: ' + norm)
    },
    unlinkSync: (p: string) => {
      const norm = resolvePath(ctx.cwd, p)
      snap.files.delete(norm)
      dirty.delete(norm)
      deleted.add(norm)
    },
    writeFileSync: (p: string, data: Uint8Array | string) => {
      const norm = resolvePath(ctx.cwd, p)
      ensureParentDirs(norm)
      snap.files.set(norm, typeof data === 'string' ? Bytes.fromText(data) : new Uint8Array(data))
      dirty.add(norm)
      deleted.delete(norm)
    },
  }

  const fsPromises = {
    mkdir: async (p: string, opts?: { recursive?: boolean }) => syncFs.mkdirSync(p, opts),
    readdir: async (p: string) => syncFs.readdirSync(p),
    readFile: async (p: string, enc?: string) => syncFs.readFileSync(p, enc),
    rm: async (p: string) => syncFs.rmSync(p),
    stat: async (p: string) => syncFs.statSync(p),
    unlink: async (p: string) => syncFs.unlinkSync(p),
    writeFile: async (p: string, data: Uint8Array | string) => syncFs.writeFileSync(p, data),
  }

  const pathMod = {
    basename,
    dirname,
    extname,
    isAbsolute: (p: string) => p.startsWith('/'),
    join: (...parts: string[]) => {
      const joined = parts.filter(Boolean).join('/')
      return joined.startsWith('/') ? normalizePath(joined) : normalizePath('/' + joined).slice(1)
    },
    normalize: (p: string) =>
      p.startsWith('/') ? normalizePath(p) : normalizePath('/' + p).slice(1),
    relative: (from: string, to: string) => {
      const a = normalizePath(from).split('/').filter(Boolean)
      const b = normalizePath(to).split('/').filter(Boolean)
      let i = 0
      while (i < a.length && i < b.length && a[i] === b[i]) i++
      return [...Array.from({ length: a.length - i }, () => '..'), ...b.slice(i)].join('/') || '.'
    },
    resolve: (...parts: string[]) => resolvePath(ctx.cwd, ...parts),
    sep: '/',
  }

  const urlMod = {
    fileURLToPath: (u: URL | string) => {
      const s = typeof u === 'string' ? u : u.href
      return decodeURIComponent(s.replace(/^file:\/\//, ''))
    },
    pathToFileURL: (p: string) => new URL('file://' + encodeURI(resolvePath(ctx.cwd, p))),
    URL,
    URLSearchParams,
  }

  const assertFail = (msg: string): never => {
    throw new Error('AssertionError: ' + msg)
  }

  const assertMod = {
    deepEqual: (a: unknown, b: unknown, msg?: string) => {
      if (!deepEqual(a, b)) assertFail(msg ?? JSON.stringify(a) + ' !== ' + JSON.stringify(b))
    },
    deepStrictEqual: (a: unknown, b: unknown, msg?: string) => {
      if (!deepEqual(a, b)) assertFail(msg ?? JSON.stringify(a) + ' !== ' + JSON.stringify(b))
    },
    equal: (a: unknown, b: unknown, msg?: string) => {
      if (a !== b) assertFail(msg ?? String(a) + ' !== ' + String(b))
    },
    fail: (msg?: string) => assertFail(msg ?? 'failed'),
    match: (text: string, re: RegExp, msg?: string) => {
      if (!re.test(text)) assertFail(msg ?? text + ' does not match ' + re)
    },
    notEqual: (a: unknown, b: unknown, msg?: string) => {
      if (a === b) assertFail(msg ?? String(a) + ' === ' + String(b))
    },
    ok: (val: unknown, msg?: string) => {
      if (!val) assertFail(msg ?? 'expected truthy value')
    },
    strictEqual: (a: unknown, b: unknown, msg?: string) => {
      if (a !== b) assertFail(msg ?? String(a) + ' !== ' + String(b))
    },
    throws: (fn: () => unknown, pattern?: RegExp) => {
      let threw = false
      try {
        fn()
      } catch (err) {
        threw = true
        if (pattern && !pattern.test(String(err))) assertFail('error did not match ' + pattern)
      }
      if (!threw) assertFail('expected function to throw')
    },
  }

  const overlayFs: FileSystem.FileSystem = {
    ...ctx.fs,
    read: async (p: string) => {
      const norm = resolvePath(ctx.cwd, p)
      const hit = snap.files.get(norm)
      return hit ? new Uint8Array(hit) : ctx.fs.read(norm)
    },
    write: async (p: string, data: Uint8Array) => {
      syncFs.writeFileSync(p, data)
    },
  }

  const playwrightMod = WorkspaceBrowser.createPlaywright({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    fs: overlayFs,
  })

  const processObj = {
    argv: ['node', scriptPath ?? '-e', ...scriptArgs],
    cwd: () => ctx.cwd,
    env: { ...ctx.env },
    exit: (code = 0) => {
      throw new ExitSignal(Number(code) || 0)
    },
    platform: 'linux',
    stderr: { write: (s: string) => ctx.stderr.write(String(s)) },
    stdout: { write: (s: string) => ctx.stdout.write(String(s)) },
    version: 'v24.0.0',
  }

  const builtins: Record<string, Record<string, unknown>> = {
    assert: { ...assertMod, default: assertMod },
    'assert/strict': { ...assertMod, default: assertMod },
    crypto: { randomUUID: () => crypto.randomUUID() },
    fs: { ...syncFs, default: syncFs, promises: fsPromises },
    'fs/promises': { ...fsPromises, default: fsPromises },
    'node:assert': { ...assertMod, default: assertMod },
    'node:assert/strict': { ...assertMod, default: assertMod },
    'node:crypto': { randomUUID: () => crypto.randomUUID() },
    'node:fs': { ...syncFs, default: syncFs, promises: fsPromises },
    'node:fs/promises': { ...fsPromises, default: fsPromises },
    'node:os': {
      EOL: '\n',
      arch: () => 'x64',
      homedir: () => '/root',
      platform: () => 'linux',
      tmpdir: () => '/tmp',
    },
    'node:path': { ...pathMod, default: pathMod },
    'node:process': { ...processObj, default: processObj },
    'node:url': { ...urlMod, default: urlMod },
    os: {
      EOL: '\n',
      arch: () => 'x64',
      homedir: () => '/root',
      platform: () => 'linux',
      tmpdir: () => '/tmp',
    },
    path: { ...pathMod, default: pathMod },
    playwright: { ...playwrightMod, default: playwrightMod },
    'playwright-core': { ...playwrightMod, default: playwrightMod },
    process: { ...processObj, default: processObj },
    url: { ...urlMod, default: urlMod },
  }

  const moduleCache = new Map<string, Record<string, unknown>>()
  const consoleObj = {
    error: (...a: unknown[]) => ctx.stderr.write(formatArgs(a) + '\n'),
    info: (...a: unknown[]) => ctx.stdout.write(formatArgs(a) + '\n'),
    log: (...a: unknown[]) => ctx.stdout.write(formatArgs(a) + '\n'),
    warn: (...a: unknown[]) => ctx.stderr.write(formatArgs(a) + '\n'),
  }

  const loadModule: WorkspaceJs.ModuleLoader = async (specifier, from) => {
    if (Object.hasOwn(builtins, specifier)) return builtins[specifier]!
    const resolved = specifier.startsWith('file://')
      ? urlMod.fileURLToPath(specifier)
      : specifier.startsWith('/')
        ? normalizePath(specifier)
        : resolvePath(from.startsWith('/') ? dirname(from) : ctx.cwd, specifier)
    const candidates = [resolved, resolved + '.mjs', resolved + '.js', resolved + '.cjs']
    const hit = candidates.find((c) => snap.files.has(c))
    if (!hit) throw new Error('Cannot find module ' + JSON.stringify(specifier))
    const cached = moduleCache.get(hit)
    if (cached) return cached
    const modCode = Bytes.toText(snap.files.get(hit)!)
    const modObj: { exports: Record<string, unknown> } = { exports: {} }
    const ran = await WorkspaceJs.execute(modCode, {
      filename: hit,
      globals: {
        Buffer: {
          from: (v: Uint8Array | string, enc?: string) =>
            typeof v === 'string'
              ? enc === 'base64'
                ? Bytes.fromBase64(v)
                : Bytes.fromText(v)
              : new Uint8Array(v),
        },
        console: consoleObj,
        exports: modObj.exports,
        fetch: options.fetch ?? fetch,
        module: modObj,
        process: processObj,
      },
      loadModule,
    })
    const exportsMap =
      Object.keys(ran.exports).length > 0
        ? ran.exports
        : { ...modObj.exports, default: modObj.exports }
    moduleCache.set(hit, exportsMap)
    return exportsMap
  }

  let exitCode = 0
  try {
    const code = evalCode ?? Bytes.toText(snap.files.get(scriptPath!) ?? new Uint8Array())
    if (evalCode === undefined && !snap.files.has(scriptPath!)) {
      ctx.stderr.write('node: cannot find module ' + scriptPath + '\n')
      return 1
    }
    await WorkspaceJs.execute(code, {
      filename: scriptPath ?? '<eval>',
      globals: {
        Buffer: {
          from: (v: Uint8Array | string, enc?: string) =>
            typeof v === 'string'
              ? enc === 'base64'
                ? Bytes.fromBase64(v)
                : Bytes.fromText(v)
              : new Uint8Array(v),
        },
        console: consoleObj,
        fetch: options.fetch ?? fetch,
        process: processObj,
      },
      loadModule,
    })
  } catch (error) {
    if (error instanceof ExitSignal) {
      exitCode = error.code
    } else {
      ctx.stderr.write(
        (error instanceof Error ? (error.stack ?? error.message) : String(error)) + '\n',
      )
      exitCode = 1
    }
  } finally {
    const mkdirp = async (dir: string) => {
      const parts = normalizePath(dir).split('/').filter(Boolean)
      let cur = ''
      for (const part of parts) {
        cur += '/' + part
        await ctx.fs.mkdir(cur).catch(() => {})
      }
    }
    for (const dir of [...createdDirs].sort((a, b) => a.length - b.length)) await mkdirp(dir)
    for (const file of dirty) {
      const data = snap.files.get(file)
      if (data) {
        await mkdirp(dirname(file))
        await ctx.fs.write(file, data)
      }
    }
    for (const file of deleted) await ctx.fs.remove(file).catch(() => {})
  }
  return exitCode
}

function shellQuote(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'"
}

const preinstalled = new Set([
  'contourpy',
  'cycler',
  'fonttools',
  'harbor-rewardkit',
  'kiwisolver',
  'markupsafe',
  'matplotlib',
  'msgpack',
  'numpy',
  'packaging',
  'pandas',
  'pillow',
  'pip',
  'playwright',
  'pyparsing',
  'pysha3',
  'pytest',
  'pytest-json-ctrf',
  'python-dateutil',
  'pyyaml',
  'regex',
  'setuptools',
  'six',
  'ujson',
  'uv',
  'wheel',
])

function packageNameOf(spec: string): string {
  return spec
    .replace(/[[<>=!~;].*$/, '')
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-')
}

async function runUvLike(ctx: Command.Context, mode: 'uv' | 'uvx'): Promise<number> {
  const args = ctx.args.slice()
  if (mode === 'uv') {
    if (args[0] === '--version' || args[0] === 'version') {
      ctx.stdout.write('uv 0.9.5 (virtual workspace)\n')
      return 0
    }
    if (args[0] === 'pip') {
      const rest = args.slice(1).filter((a) => a !== '--system')
      const ran = await ctx.exec('pip ' + rest.map(shellQuote).join(' '))
      if (ran.stdout) ctx.stdout.write(ran.stdout)
      return ran.status
    }
    if (args[0] === 'add') {
      const ran = await ctx.exec('pip install ' + args.slice(1).map(shellQuote).join(' '))
      if (ran.stdout) ctx.stdout.write(ran.stdout)
      return ran.status
    }
    if (args[0] === 'remove') {
      const ran = await ctx.exec('pip uninstall -y ' + args.slice(1).map(shellQuote).join(' '))
      if (ran.stdout) ctx.stdout.write(ran.stdout)
      return ran.status
    }
    if (args[0] === 'venv') {
      const target = args.slice(1).find((a) => !a.startsWith('-')) ?? '.venv'
      const base = resolvePath(ctx.cwd, target)
      const parts = (base + '/bin').split('/').filter(Boolean)
      let cur = ''
      for (const part of parts) {
        cur += '/' + part
        await ctx.fs.mkdir(cur).catch(() => {})
      }
      const py = Bytes.fromText('#!/bin/sh\nexec python3 "$@"\n')
      const pip = Bytes.fromText('#!/bin/sh\nexec pip "$@"\n')
      await ctx.fs.write(base + '/bin/python', py)
      await ctx.fs.write(base + '/bin/python3', py)
      await ctx.fs.write(base + '/bin/pip', pip)
      await ctx.fs.write(base + '/bin/pip3', pip)
      return 0
    }
    if (args[0] !== 'run') {
      ctx.stderr.write('uv: unsupported subcommand ' + (args[0] ?? '') + '\n')
      return 2
    }
    args.shift()
  }
  const withPkgs: string[] = []
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === '--') {
      i++
      break
    }
    if (
      a === '--with' ||
      a === '--from' ||
      a === '--python' ||
      a === '-p' ||
      a === '--project' ||
      a === '--directory'
    ) {
      if (a === '--with' && i + 1 < args.length) withPkgs.push(args[i + 1]!)
      i += 2
      continue
    }
    if (a.startsWith('--with=')) {
      withPkgs.push(a.slice('--with='.length))
      i++
      continue
    }
    if (a.startsWith('-')) {
      i++
      continue
    }
    break
  }
  const missing = withPkgs.filter((spec) => !preinstalled.has(packageNameOf(spec)))
  if (missing.length) {
    const inst = await ctx.exec('pip install -q ' + missing.map(shellQuote).join(' '))
    if (inst.status !== 0) {
      if (inst.stdout) ctx.stdout.write(inst.stdout)
      return inst.status
    }
  }
  const cmd = args.slice(i)
  if (!cmd.length) return 0
  const line =
    cmd[0] === 'python' || cmd[0] === 'python3'
      ? 'python3 ' + cmd.slice(1).map(shellQuote).join(' ')
      : cmd[0]!.endsWith('.py')
        ? 'python3 ' + cmd.map(shellQuote).join(' ')
        : cmd.map(shellQuote).join(' ')
  const ran = await ctx.exec(line)
  if (ran.stdout) ctx.stdout.write(ran.stdout)
  return ran.status
}

export function commands(options: { fetch?: typeof fetch } = {}): Record<string, Command.Handler> {
  const nodeHandler: Command.Handler = (ctx) => runNode(ctx, options)
  const npxHandler: Command.Handler = (ctx) => {
    const args = ctx.args.filter((a) => a !== '-y' && a !== '--yes')
    if (args[0] === 'node') return runNode({ ...ctx, args: args.slice(1) }, options)
    if (args[0] === 'playwright') {
      if (args[1] === '--version') {
        ctx.stdout.write('Version 1.52.0 (virtual workspace)\n')
        return Promise.resolve(0)
      }
      if (args[1] === 'install') return Promise.resolve(0)
    }
    ctx.stderr.write('npx: command not available in virtual workspace: ' + (args[0] ?? '') + '\n')
    return Promise.resolve(127)
  }
  const playwrightHandler: Command.Handler = (ctx) => {
    if (ctx.args[0] === '--version') {
      ctx.stdout.write('Version 1.52.0 (virtual workspace)\n')
      return Promise.resolve(0)
    }
    if (ctx.args[0] === 'install') return Promise.resolve(0)
    ctx.stderr.write(
      'playwright: use the Python or Node playwright API in this virtual workspace\n',
    )
    return Promise.resolve(0)
  }
  const idHandler: Command.Handler = (ctx) => {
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
  }
  const whoamiHandler: Command.Handler = (ctx) => {
    ctx.stdout.write('root\n')
    return Promise.resolve(0)
  }
  const pytestHandler: Command.Handler = async (ctx) => {
    const ran = await ctx.exec('python3 -m pytest ' + ctx.args.map(shellQuote).join(' '))
    if (ran.stdout) ctx.stdout.write(ran.stdout)
    return ran.status
  }
  return {
    id: idHandler,
    node: nodeHandler,
    npx: npxHandler,
    playwright: playwrightHandler,
    pytest: pytestHandler,
    uv: (ctx) => runUvLike(ctx, 'uv'),
    uvx: (ctx) => runUvLike(ctx, 'uvx'),
    whoami: whoamiHandler,
  }
}
