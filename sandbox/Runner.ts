import { execFile, spawn } from 'node:child_process'
import { type FSWatcher, watch } from 'node:fs'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import * as Admission from '../src/Admission.ts'
import * as Bootstrap from '../src/Bootstrap.ts'
import * as Branch from '../src/Branch.ts'
import * as Compose from '../src/Compose.ts'
import * as Config from '../src/Config.ts'
import * as Eval from '../src/Eval.ts'
import * as Installed from '../src/Installed.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Judge from '../src/Judge.ts'
import * as Pins from '../src/Pins.ts'
import * as Picker from '../src/Picker.ts'
import * as Preflight from '../src/Preflight.ts'
import * as Protocol from '../src/Protocol.ts'
import type * as Result from '../src/Result.ts'
import * as Sandbox from '../src/Sandbox.ts'
import * as Slot from '../src/Slot.ts'
import * as Task from '../src/Task.ts'
import type * as Timeline from '../src/Timeline.ts'
import * as Verdict from '../src/Verdict.ts'
import * as Archive from './Archive.ts'
import * as Converter from './Converter.ts'
import * as Cpus from './Cpus.ts'
import * as Disks from './Disks.ts'
import * as Host from './Host.ts'
import * as Loopback from './Loopback.ts'
import * as Memory from './Memory.ts'
import * as Peers from './Peers.ts'
import * as Store from './Store.ts'

export class GoneError extends Error {
  override name = 'Runner.GoneError'
}

export class MachineError extends Error {
  override name = 'Runner.MachineError'
}

export class RefusedError extends Error {
  override name = 'Runner.RefusedError'
}

export class UnansweredError extends Error {
  override name = 'Runner.UnansweredError'
}

export type Options = {
  cache: string
  config?: Config.Runner
  home: string
  log?(line: string): void
  override?: Partial<Config.Runner>
  standing?: Standing
  store?: string
}

export type Standing = {
  backend: Config.Backend
  enroll?(): Promise<Protocol.Standing>
  leaseSec: number
  network: Slot.Network
  pollMs: number
  pool: Protocol.Standing
  setupSec: number
  url: string
}

type Ready = {
  backend: Slot.Backend
  capabilities: Sandbox.Capabilities
  threads: number[] | undefined
}

type Serving = {
  ahead(): string[]
  isolate: boolean
  rows(): Work[]
  wake(): void
  yield(): void
}

type Shared = {
  entering: { enter(): void; serving: Serving }[]
  inside?: Serving
  ready?: Ready
  relay: Loopback.Relay
  serving: Set<Serving>
  stopping: boolean
  stops: Set<() => void>
  unpacking: Map<string, Promise<void>>
}

type Stage =
  | 'agent'
  | 'attach'
  | 'cli'
  | 'fork'
  | 'judge'
  | 'prepare'
  | 'probe'
  | 'solve'
  | 'up'
  | 'verify'

type Work = {
  at: number
  busy: boolean
  changed: number
  delay: number
  diskMb?: number
  down?: Promise<void>
  errors: number
  facts?: string
  instruction?: string
  marks: Mark[]
  memoryMb?: number
  message: string
  next: number
  probing?: number[]
  round: 1 | 2
  row: Protocol.Claimed
  session?: Protocol.Session
  stage: Stage
  stir?: () => void
  watcher?: FSWatcher
}

type Saved = Pick<Work, 'at' | 'memoryMb' | 'message' | 'round' | 'row' | 'session' | 'stage'>

type Mark = { at: number; ms?: number; name: string }

export const hostUtilization = Admission.hostUtilization
const firstPollMs = 25
const script = Path.join(import.meta.dirname, 'slot.sh')

function output(command: string, env: NodeJS.ProcessEnv): Promise<Sandbox.Output> {
  return new Promise((resolve, reject) => {
    execFile(
      'bash',
      ['-c', command],
      { env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error)
        else resolve({ exitCode: error ? (error.code as number) : 0, stderr, stdout })
      },
    )
  })
}

export async function verifierReward(directory: string): Promise<number | null> {
  return Verdict.score({
    json: await text(Path.join(directory, Verdict.rewardJson)),
    text: await text(Path.join(directory, Verdict.reward)),
  })
}

async function text(file: string): Promise<string | undefined> {
  return Fs.readFile(file, 'utf8').catch(() => undefined)
}

async function exists(path: string): Promise<boolean> {
  return Fs.stat(path).then(
    () => true,
    () => false,
  )
}

async function phase(file: string): Promise<Slot.Phase> {
  return ((await text(file))?.trim() || 'none') as Slot.Phase
}

async function availableMb(): Promise<number | undefined> {
  const found = /^MemAvailable:\s+(\d+) kB$/m.exec((await text('/proc/meminfo')) ?? '')
  const limited = await Memory.limit(Memory.host)
  const machine = found ? Math.floor(Number(found[1]) / 1024) : undefined
  if (!limited) return machine
  return Math.min(machine ?? limited.headroomMb, limited.headroomMb)
}

async function busy(): Promise<{ busy: number; total: number } | undefined> {
  const line = (await text('/proc/stat'))?.split('\n')[0]
  const fields = line?.startsWith('cpu ') ? line.split(/\s+/).slice(1).map(Number) : undefined
  if (!fields || fields.length < 5 || fields.some((field) => !Number.isFinite(field)))
    return undefined
  const total = fields.reduce((sum, field) => sum + field, 0)
  return { busy: total - fields[3]! - fields[4]!, total }
}

async function used(cgroup: string | undefined, sinceMs: number) {
  if (!cgroup) return undefined
  const peak = Number(await text(Path.join(cgroup, 'memory.peak')))
  const usec = Number(
    /^usage_usec (\d+)$/m.exec((await text(Path.join(cgroup, 'cpu.stat'))) ?? '')?.[1],
  )
  const ms = Date.now() - sinceMs
  if (!Number.isFinite(peak) || !Number.isFinite(usec) || ms <= 0) return undefined
  return { cpus: usec / 1000 / ms, memoryMb: Math.ceil(peak / 2 ** 20) }
}

async function allocatedMb(file: string): Promise<number | undefined> {
  const stat = await Fs.stat(file).catch(() => undefined)
  return stat ? Math.ceil((stat.blocks * 512) / 2 ** 20) : undefined
}

async function freeDiskMb(paths: readonly string[]): Promise<number> {
  let least = Infinity
  for (const path of paths) {
    const stat = await Fs.statfs(path).catch(() => undefined)
    if (stat) least = Math.min(least, Math.floor((stat.bavail * stat.bsize) / (1024 * 1024)))
  }
  return Number.isFinite(least) ? least : 0
}

function changed(directory: string, name: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let watcher: FSWatcher | undefined
    const done = () => {
      clearTimeout(timer)
      watcher?.close()
      resolve()
    }
    const timer = setTimeout(done, ms)
    try {
      watcher = watch(directory, (_event, file) => {
        if (file === name) done()
      })
      watcher.on('error', done)
    } catch {
      watcher = undefined
    }
  })
}

function admit(shared: Shared): void {
  if (shared.inside || !shared.entering.length) return
  const next = shared.entering.reduce((least, entry) =>
    entry.serving.rows().length < least.serving.rows().length ? entry : least,
  )
  shared.entering.splice(shared.entering.indexOf(next), 1)
  shared.inside = next.serving
  next.enter()
}

function enter(shared: Shared, serving: Serving): Promise<void> {
  return new Promise((resolve) => {
    shared.entering.push({ enter: resolve, serving })
    shared.inside?.yield()
    setImmediate(() => admit(shared))
  })
}

function exit(shared: Shared, serving: Serving): void {
  if (shared.inside !== serving) return
  shared.inside = undefined
  admit(shared)
}

function rest(shared: Shared, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      shared.stops.delete(done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    shared.stops.add(done)
  })
}

async function setup(input: {
  backend: Config.Backend
  cache: string
  home: string
  network: Slot.Network
  pollMs: number
  setupSec: number
}): Promise<Ready> {
  const { home } = input
  const env: NodeJS.ProcessEnv = {
    ...Host.environment(),
    NANOEVAL_CACHE: input.cache,
    NANOEVAL_HOME: home,
  }
  const slots = Slot.create({ home })
  const shell = async (command: string): Promise<string> => {
    const result = await output(command, env)
    if (result.exitCode !== 0)
      throw new Error(
        'the slot command exited with ' +
          result.exitCode +
          ': ' +
          (result.stderr.trim() || result.stdout.trim()).slice(-2000),
      )
    return result.stdout
  }
  const placed = hand(process.env)
  placed.catch(() => {})
  await Fs.mkdir(Path.join(home, 'slots'), { recursive: true })
  await Fs.mkdir(Path.join(input.cache, 'blobs'), { recursive: true })
  await Fs.copyFile(script, slots.script)
  const unlimited = Path.join(Path.dirname(slots.script), 'no-limits')
  if (
    await Fs.stat(Path.join(import.meta.dirname, 'no-limits')).then(
      () => true,
      () => false,
    )
  )
    await Fs.writeFile(unlimited, '')
  else await Fs.rm(unlimited, { force: true })
  const backend = Config.backend(
    input.backend,
    JSON.parse(await shell(slots.probe())) as Sandbox.Capabilities,
  )
  if (!backend)
    throw new RefusedError(
      'this machine has neither /dev/kvm for the krun backend nor root for the ns backend',
    )
  const earlyPreflight = await Host.preflight({
    backend,
    network: input.network,
    paths: [home, input.cache],
  })
  const preSetupErrors = earlyPreflight.filter((item) => !item.includes('IPv4 forwarding'))
  if (preSetupErrors.length)
    throw new RefusedError('runner host preflight failed: ' + preSetupErrors.join('; '))
  await shell(slots.setup({ backend, network: input.network, runtime: Slot.runtime }))
  for (const started = Date.now(); ; ) {
    const moved = changed(home, 'setup.status', input.pollMs)
    const code = Slot.exit(await phase(Path.join(home, 'setup.status')))
    if (code === 0) break
    if (code !== undefined || Date.now() - started > input.setupSec * 1000)
      throw new RefusedError(
        (code === undefined
          ? 'sandbox setup did not finish within ' + input.setupSec + ' s'
          : 'sandbox setup exited with ' + code) +
          ': ' +
          (await shell(slots.log('-', 'setup', Protocol.logBytes))).slice(-2000),
      )
    await moved
  }
  const postPreflight = await Host.preflight({
    backend,
    network: input.network,
    paths: [home, input.cache],
  })
  if (postPreflight.length)
    throw new RefusedError('runner host preflight failed: ' + postPreflight.join('; '))
  const probed = JSON.parse(await shell(slots.probe())) as Sandbox.Capabilities
  const limited = await Memory.limit(Memory.host)
  return {
    backend,
    capabilities: {
      ...probed,
      cpus: Cpus.threads(probed.cpus, await Cpus.limit(Cpus.host)),
      hand: await placed,
      memory_mb: Math.min(probed.memory_mb, limited?.limitMb ?? probed.memory_mb),
    },
    threads: await Cpus.pinned(Cpus.host),
  }
}

export async function hand(env: Record<string, string | undefined>): Promise<string> {
  const file = env['NANOEVAL_NANOCODE']
  if (!file) return Pins.release(Slot.runtime.release)
  return env['NANOEVAL_NANOCODE_REVISION'] || Pins.file((await Store.digest(file)).digest)
}

async function ask(
  standing: Standing,
  input: { done?: string; log(line: string): void; shared: Shared },
): Promise<Config.Runner | 'closed' | undefined> {
  const { log, shared } = input
  const base = standing.url.replace(/\/+$/, '') + '/v1/pool/members/' + standing.pool.member
  const send = (path: string, body: unknown, signal?: AbortSignal) =>
    fetch(base + path, {
      body: JSON.stringify(body),
      headers: {
        authorization: 'Bearer ' + standing.pool.token,
        'content-type': 'application/json',
      },
      method: 'POST',
      ...(signal ? { signal } : {}),
    })
  const query = standing.pool.location ? '?location=' + standing.pool.location : ''
  const waitMs = Math.floor((standing.leaseSec * 1000) / 3)
  let pause = standing.pollMs
  let left: Promise<boolean> | undefined
  log('standing as member ' + standing.pool.member + ' of the pool')
  while (!shared.stopping) {
    const abort = new AbortController()
    const stop = () => {
      left = leave(standing)
      void left.then((gone) => {
        if (!gone) abort.abort()
      })
    }
    shared.stops.add(stop)
    const askedAt = Date.now()
    let answer: Protocol.Next | undefined
    try {
      const response = await send(
        '/next' + query,
        {
          capabilities: shared.ready!.capabilities,
          ...(input.done ? { done: input.done } : {}),
          waitMs,
        } satisfies Protocol.Waiting,
        abort.signal,
      )
      if (response.status === 401 || response.status === 404) {
        shared.stops.delete(stop)
        log('the pool does not know member ' + standing.pool.member + ' any more')
        return 'closed'
      }
      if (response.ok) answer = (await response.json()) as Protocol.Next
      else
        log('the pool answered ' + response.status + ': ' + (await response.text()).slice(0, 500))
    } catch (error) {
      if (!shared.stopping) log('asking the pool failed: ' + String(error))
    }
    shared.stops.delete(stop)
    if (shared.stopping) {
      if (answer?.state === 'assigned') await decline({ ...answer.config, url: standing.url })
      break
    }
    if (answer?.state === 'assigned') return answer.config
    if (answer?.state === 'closed') {
      log('the pool closed member ' + standing.pool.member)
      return 'closed'
    }
    if (answer) pause = standing.pollMs
    if (!shared.stopping && Date.now() - askedAt < waitMs) {
      await rest(shared, pause)
      if (!answer) pause = Math.min(pause * 2, Math.max(waitMs, standing.pollMs))
    }
  }
  if (!(await left)) await leave(standing)
  return undefined
}

async function decline(config: Config.Runner): Promise<void> {
  await fetch(config.url.replace(/\/+$/, '') + '/v1/runs/' + config.run + '/runner/leave', {
    body: JSON.stringify({ held: [], runner: config.runner } satisfies Protocol.Leave),
    headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
    method: 'POST',
  }).then(
    (response) => response.body?.cancel(),
    () => {},
  )
}

async function leave(standing: Standing): Promise<boolean> {
  const deadline = Date.now() + (standing.leaseSec * 1000) / 3
  for (;;) {
    const status = await fetch(
      standing.url.replace(/\/+$/, '') +
        '/v1/pool/members/' +
        standing.pool.member +
        '/leave' +
        (standing.pool.location ? '?location=' + standing.pool.location : ''),
      {
        body: '{}',
        headers: {
          authorization: 'Bearer ' + standing.pool.token,
          'content-type': 'application/json',
        },
        method: 'POST',
      },
    ).then(
      async (response) => {
        await response.body?.cancel()
        return response.status
      },
      () => undefined,
    )
    if (status !== undefined && status < 500) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, standing.pollMs))
  }
}

export async function run(options: Options): Promise<void> {
  const relay = Loopback.create()
  try {
    await runs(options, relay)
  } finally {
    relay.close()
  }
}

async function runs(options: Options, relay: Loopback.Relay): Promise<void> {
  const log = options.log ?? ((line: string) => console.log(new Date().toISOString() + ' ' + line))
  const shared: Shared = {
    entering: [],
    relay,
    serving: new Set(),
    stopping: false,
    stops: new Set(),
    unpacking: new Map(),
  }
  const stop = () => {
    shared.stopping = true
    for (const stop of shared.stops) stop()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  if (options.standing?.enroll) return stand(options, { log, shared, stop })
  let config = options.config
  let standing = options.standing
  let done: string | undefined
  for (;;) {
    if (config) {
      await serve({ ...options, config }, shared)
      if (shared.stopping || !config.pool) return
      standing = {
        backend: config.backend,
        leaseSec: config.leaseSec,
        network: config.network,
        pollMs: config.pollMs,
        pool: config.pool,
        setupSec: config.limits.setupSec,
        url: config.url,
      }
      done = config.run
    }
    if (!standing) return
    shared.ready ??= await setup({
      backend: standing.backend,
      cache: options.cache,
      home: options.home,
      network: standing.network,
      pollMs: standing.pollMs,
      setupSec: standing.setupSec,
    })
    const next = await ask(standing, { ...(done ? { done } : {}), log, shared })
    if (!next || next === 'closed') return
    config = { ...next, ...options.override, url: standing.url }
  }
}

async function stand(
  options: Options,
  input: { log(line: string): void; shared: Shared; stop(): void },
): Promise<void> {
  const { log, shared } = input
  const standing = options.standing!
  const waitMs = Math.floor((standing.leaseSec * 1000) / 3)
  const loops = new Set<Promise<void>>()
  let failure: { error: unknown } | undefined
  let standby = 0
  shared.ready = await setup({
    backend: standing.backend,
    cache: options.cache,
    home: options.home,
    network: standing.network,
    pollMs: standing.pollMs,
    setupSec: standing.setupSec,
  })
  const enroll = async (): Promise<Protocol.Standing | undefined> => {
    for (let pause = standing.pollMs; !shared.stopping; ) {
      try {
        return await standing.enroll!()
      } catch (error) {
        if (error instanceof RefusedError) throw error
        log('enrolling in the pool failed: ' + String(error))
      }
      await rest(shared, pause)
      pause = Math.min(pause * 2, Math.max(waitMs, standing.pollMs))
    }
    return undefined
  }
  const loop = async (first: Protocol.Standing | undefined) => {
    let done: string | undefined
    let pool = first
    for (;;) {
      standby++
      let next: Config.Runner | 'closed' | undefined
      try {
        pool ??= await enroll()
        if (!pool) return
        next = await ask({ ...standing, pool }, { ...(done ? { done } : {}), log, shared })
      } finally {
        standby--
      }
      done = undefined
      if (!next) return
      if (next === 'closed') {
        pool = undefined
        continue
      }
      if (!standby) start(undefined)
      const config = { ...next, ...options.override, url: standing.url }
      try {
        await serve({ ...options, config }, shared)
      } catch (error) {
        await leave({ ...standing, pool })
        throw error
      }
      if (shared.stopping || standby) {
        await leave({ ...standing, pool })
        return
      }
      done = config.run
    }
  }
  const start = (pool: Protocol.Standing | undefined) => {
    const running: Promise<void> = loop(pool)
      .catch((error) => {
        failure ??= { error }
        input.stop()
      })
      .finally(() => loops.delete(running))
    loops.add(running)
  }
  start(standing.pool)
  while (loops.size) await Promise.all(loops)
  if (failure) throw failure.error
}

async function serve(options: Options & { config: Config.Runner }, shared: Shared): Promise<void> {
  if (options.config.protocol !== Protocol.version) {
    await decline(options.config)
    throw new RefusedError(
      'this runner speaks protocol ' +
        Protocol.version +
        ' with a Worker, and the Worker of the run speaks ' +
        (options.config.protocol ?? 'the one before protocols had a number') +
        ': move both to one commit, the Worker first',
    )
  }
  const serving: Serving = {
    ahead: () => [],
    isolate: options.config.isolate === true,
    rows: () => [],
    wake() {},
    yield() {},
  }
  shared.serving.add(serving)
  try {
    await attend(options, { serving, shared })
  } finally {
    await Fs.rm(Peers.file({ cache: options.cache, pid: process.pid, run: options.config.run }), {
      force: true,
    })
    shared.serving.delete(serving)
    exit(shared, serving)
    for (const other of shared.serving) other.wake()
  }
}

async function attend(
  options: Options & { config: Config.Runner },
  input: { serving: Serving; shared: Shared },
): Promise<void> {
  const { serving, shared } = input
  const { cache, home } = options
  const startedAt = Date.now()
  const log = options.log ?? ((line: string) => console.log(new Date().toISOString() + ' ' + line))
  const env: NodeJS.ProcessEnv = {
    ...Host.environment(),
    NANOEVAL_CACHE: cache,
    NANOEVAL_HOME: home,
  }
  const base = options.config.url.replace(/\/+$/, '') + '/v1/runs/' + options.config.run + '/runner'
  const authorization = { authorization: 'Bearer ' + options.config.token }
  const slots = Slot.create({ home })
  const converter = Converter.create({
    home: Path.join(cache, 'converter'),
    layers: Converter.defaultLayers(cache),
  })
  const stores: Store.Store[] = [
    ...(options.store ? [Store.directory(options.store)] : []),
    Store.remote({ base: base + '/blobs', token: options.config.token }),
  ]
  const archived =
    process.env['NANOEVAL_PACKAGE_ARCHIVE'] !== undefined || options.config.packageArchive === true
  const archives = new Map<string, Archive.Open>()
  const work = new Map<string, Work>()
  const up = new Set<Work>()
  const unpacking = shared.unpacking
  const config = options.config
  const everything = () => [...shared.serving].flatMap((other) => other.rows())
  const byUse = () => ![...shared.serving].some((other) => other.isolate)
  const holdMs = Math.floor((config.leaseSec * 1000) / 3)
  const reported: Mark[] = []
  let claimAt = 0
  const mark = '.run-' + config.run
  const unpackedMbs = new Map<string, number>()
  const evicted = new Set<string>()
  const writes = new Map<string, number>()
  const usage = new Map<string, { cpus: number; memoryMb: number }>()
  const claimedAt = new Map<string, number>()
  let sampled = await busy()
  let fault: string | undefined
  let finished = false
  let frees = 0
  let signalled = false
  let wake = () => {}
  const signal = () => {
    signalled = true
    wake()
  }

  const shell = async (command: string): Promise<string> => {
    const result = await output(command, env)
    if (result.exitCode !== 0)
      throw new Error(
        'the slot command exited with ' +
          result.exitCode +
          ': ' +
          (result.stderr.trim() || result.stdout.trim()).slice(-2000),
      )
    return result.stdout
  }

  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const deadline = Date.now() + config.leaseSec * 1000
    for (let wait = 100; ; wait = Math.min(wait * 2, 2000)) {
      let response: Response
      try {
        const requestTimeoutMs = Math.max(config.leaseSec * 1000, 90_000)
        response = await fetch(base + path, {
          body: JSON.stringify(body),
          headers: { ...authorization, 'content-type': 'application/json' },
          method: 'POST',
          signal: AbortSignal.timeout(requestTimeoutMs),
        })
      } catch (error) {
        if (Date.now() > deadline)
          throw new UnansweredError(path + ' was not answered: ' + String(error))
        await new Promise((resolve) => setTimeout(resolve, wait))
        continue
      }
      if (response.ok) return (await response.json()) as T
      const reason = (await response.text()).slice(0, 500)
      if (response.status === 410 || response.status === 404) throw new GoneError(reason)
      if (response.status === 503 && Date.now() > deadline)
        throw new UnansweredError(path + ' answered 503: ' + reason)
      if (response.status < 500 || Date.now() > deadline)
        throw new Error(path + ' answered ' + response.status + ': ' + reason)
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }

  const rowCall = <T>(item: Work, action: string, body: Record<string, unknown> = {}) =>
    call<T>('/rows/' + item.row.id + '/' + action, {
      ...body,
      claim: item.row.claim,
      ...(item.marks.length
        ? {
            timeline: { marks: item.marks.splice(0), sentAt: Date.now() } satisfies Timeline.Report,
          }
        : {}),
    })
  const timed = async <T>(item: Work, name: string, work: () => Promise<T>): Promise<T> => {
    const at = Date.now()
    try {
      return await work()
    } finally {
      item.marks.push({ at, ms: Date.now() - at, name })
    }
  }

  const upload = async (item: Work, name: string, content: string | Uint8Array) => {
    const response = await fetch(
      base +
        '/rows/' +
        item.row.id +
        '/artifacts/' +
        encodeURIComponent(name) +
        '?claim=' +
        item.row.claim,
      {
        body: (typeof content === 'string' ? content : content) as string | Uint8Array<ArrayBuffer>,
        headers: authorization,
        method: 'PUT',
      },
    )
    if (response.status === 410) throw new GoneError(await response.text())
    if (!response.ok)
      throw new Error(
        'storing ' + name + ' answered ' + response.status + ': ' + (await response.text()),
      )
    await response.body?.cancel()
  }

  const directory = (item: Work) => Path.join(home, 'slots', item.row.slot)
  const packages = async (item: Work) => {
    if (!archived || shared.ready?.backend === 'dir' || archives.has(item.row.id)) return
    const file = slots.archiveFile(item.row.slot)
    const [address, port] = (await text(file))?.split(' ')[0]?.split(':') ?? []
    const opened = await Archive.open({
      ...(address && port ? { address, port: Number(port) } : {}),
      log: file + '.log',
    })
    archives.set(item.row.id, opened)
    if (!address)
      await Fs.writeFile(file, [opened.address, ...Object.keys(Archive.archives)].join(' ') + '\n')
  }
  const save = async (item: Work) => {
    const saved: Saved = {
      at: item.at,
      ...(item.memoryMb === undefined ? {} : { memoryMb: item.memoryMb }),
      message: item.message,
      round: item.round,
      row: item.row,
      ...(item.session ? { session: item.session } : {}),
      stage: item.stage,
    }
    const file = Path.join(directory(item), 'row.json')
    await Fs.writeFile(file + '.tmp', JSON.stringify(saved))
    await Fs.rename(file + '.tmp', file)
  }
  const move = async (item: Work, stage: Stage) => {
    const started = config.memoryOvercommit && byUse() && item.stage === 'up'
    item.stage = stage
    item.at = Date.now()
    item.delay = firstPollMs
    item.next = 0
    await save(item)
    if (started) {
      claimAt = 0
      frees++
      serving.yield()
      signal()
    }
  }
  const later = (item: Work) => {
    item.next = Date.now() + item.delay
    item.delay = Math.min(Math.ceil(item.delay * 1.6), config.pollMs)
  }
  const again = (item: Work, askedAt: number) => {
    if (Date.now() - askedAt < holdMs) return later(item)
    item.delay = firstPollMs
    item.next = 0
  }
  const pending = (item: Work) => {
    item.next = Date.now() + config.pollMs
  }
  const observe = (item: Work) => {
    try {
      item.watcher = watch(directory(item), (_event, name) => {
        if (!name?.endsWith('.status')) return
        item.changed++
        item.next = 0
        item.stir?.()
        signal()
      })
      item.watcher.on('error', (error) => log('watching ' + item.row.slot + ' failed: ' + error))
    } catch (error) {
      log('watching ' + item.row.slot + ' failed: ' + String(error))
    }
  }
  const slotLog = (item: Work, name: 'agent' | 'hand' | 'solve' | 'up' | 'verify', bytes: number) =>
    shell(slots.log(item.row.slot, name, bytes))

  const down = (item: Work, evict: boolean) => (item.down ??= takeDown(item, evict))

  const takeDown = async (item: Work, evict: boolean) => {
    archives.get(item.row.id)?.close()
    archives.delete(item.row.id)
    const disk = await text(Path.join(directory(item), 'disk'))
    const marked =
      evict &&
      disk !== undefined &&
      (await Fs.stat(disk.trim() + mark).then(
        () => true,
        () => false,
      ))
    for (const slot of branchSlots(item))
      if (slot !== item.row.slot && (await exists(Path.join(home, 'slots', slot))))
        await output(slots.down(slot, 'keep'), env)
    const written = await allocatedMb(Path.join(directory(item), 'upper.ext4'))
    if (written !== undefined)
      writes.set(item.row.task.name, Math.max(writes.get(item.row.task.name) ?? 0, written))
    const measured = await used(
      (await text(Path.join(directory(item), 'cgroup')))?.trim() || undefined,
      claimedAt.get(item.row.id) ?? item.at,
    )
    claimedAt.delete(item.row.id)
    if (measured) {
      const before = usage.get(item.row.task.name)
      usage.set(item.row.task.name, {
        cpus: Math.max(before?.cpus ?? 0, measured.cpus),
        memoryMb: Math.max(before?.memoryMb ?? 0, measured.memoryMb),
      })
    }
    await output(slots.down(item.row.slot, marked ? 'remove' : 'keep'), env)
    if (marked && !(await Disks.forget(disk!.trim()))) evicted.add(disk!.trim())
    item.watcher?.close()
    up.delete(item)
    if (work.get(item.row.id) === item) work.delete(item.row.id)
    const held = evicted.size ? needed() : new Set<string>()
    for (const prefix of evicted)
      if (!held.has(Path.basename(prefix)) && (await drop(prefix))) evicted.delete(prefix)
    claimAt = 0
    frees++
    signal()
    serving.yield()
    for (const other of shared.serving) if (other !== serving) other.wake()
  }

  const needed = () =>
    new Set([
      ...everything().flatMap((item) =>
        Eval.blobs(item.row.task, { solution: true }).map((blob) => blob.digest),
      ),
      ...[...shared.serving].flatMap((other) => other.ahead()),
      ...[...unpacking.keys()].map((prefix) => Path.basename(prefix)),
    ])

  const drop = async (prefix: string) => {
    await output(slots.drop(prefix), env)
    return Disks.forget(prefix)
  }

  const reclaim = async (floorMb: number) => {
    const held = needed()
    if (config.disks === 'remove') {
      const names = await Fs.readdir(Path.join(cache, 'disks')).catch(() => [] as string[])
      for (const digest of Disks.idle(names, { held, mark }))
        if (await drop(Path.join(cache, 'disks', digest)))
          log('removed the disk ' + digest + ', which no row here uses')
    }
    await Disks.collect({
      cache,
      drop,
      held,
      log,
      short: async () => (await freeDiskMb([cache])) < floorMb,
    })
  }

  const finish = async (item: Work, body: Protocol.Finish) => {
    const { evict } = await rowCall<Protocol.Finished>(item, 'finish', body)
    log(
      'finished ' +
        item.row.id +
        ' ' +
        item.row.task.name +
        (body.failure ? ' ' + body.failure.kind + ': ' + body.failure.message.slice(0, 200) : ''),
    )
    await down(item, evict)
  }

  const fail = (item: Work, kind: Result.FailureKind, message: string) =>
    finish(item, { failure: { kind, message } })

  const giveBack = async (item: Work, message: string) => {
    fault ??= message
    log(
      'the machine could not bring a slot up, so ' +
        item.row.id +
        ' goes back to the run and this runner claims no more rows: ' +
        message,
    )
    await rowCall(item, 'fault', { message } satisfies Protocol.Fault)
    await down(item, false)
  }

  const gone = async (item: Work): Promise<boolean> => {
    if (shared.ready?.backend === 'dir') return false
    const said = (await shell(slots.gone(item.row.slot))).trim()
    if (!said) return false
    log(
      'the slot of ' +
        item.row.id +
        ' ended under it in ' +
        item.stage +
        ', so the row goes back to the run: ' +
        said,
    )
    await rowCall(item, 'gone', { message: said } satisfies Protocol.Fault)
    await down(item, false)
    return true
  }

  const ensureDisk = async (environment: Protocol.Ahead, marks: Mark[]) => {
    const prefix = Path.join(cache, 'disks', environment.disk.digest)
    let pending = unpacking.get(prefix)
    if (!pending) {
      pending = (async () => {
        await Fs.mkdir(Path.dirname(prefix), { recursive: true })
        const present = await Fs.stat(prefix + '.ext4').then(
          () => true,
          () => false,
        )
        if (present) return
        if (environment.format !== converter.format)
          throw new Error(
            'the environment disk is packed as ' +
              environment.format +
              ', and this runner unpacks ' +
              converter.format,
          )
        const fetchAt = Date.now()
        const packed = await Store.ensure(stores, { blob: environment.disk, cache })
        const unpackAt = Date.now()
        marks.push({ at: fetchAt, ms: unpackAt - fetchAt, name: 'attempt.disk.fetch' })
        await converter.unpack(packed, prefix + '.ext4')
        await Fs.writeFile(prefix + mark, '')
        const unpacked = await allocatedMb(prefix + '.ext4')
        if (unpacked) unpackedMbs.set(environment.disk.digest, unpacked)
        marks.push({ at: unpackAt, ms: Date.now() - unpackAt, name: 'attempt.disk.unpack' })
        if (config.disks === 'remove') await Fs.rm(packed, { force: true })
      })().finally(() => unpacking.delete(prefix))
      unpacking.set(prefix, pending)
    }
    await pending
    await Host.describe(prefix, environment.meta)
    return prefix
  }

  const composed = async (
    item: Work,
    compose: Compose.Compose<Eval.Disk>,
    main: Eval.Meta,
  ): Promise<void> => {
    const file = (name: string) => Path.join(home, 'slots', item.row.slot, 'compose', name)
    const words = (argv: readonly string[]) => argv.map((word) => word + '\0').join('')
    const idleShell = (argv: readonly string[]) => {
      const [first, second, ...rest] = argv
      if (!first) return true
      if (rest.length === 0 && second === undefined)
        return first === 'sh' || first === '/bin/sh' || first === 'bash' || first === '/bin/bash'
      if (
        rest.length === 0 &&
        (first === 'sleep' || first === '/bin/sleep') &&
        second === 'infinity'
      )
        return true
      return false
    }
    const mainArgv = main.entrypoint.length
      ? [
          ...main.entrypoint,
          ...(main.cmd.length && !idleShell(main.cmd) ? main.cmd : ['sh', '-c', 'sleep infinity']),
        ]
      : main.cmd.length && !idleShell(main.cmd)
        ? [...main.cmd]
        : []
    const describe = async (
      name: string,
      needs: Record<string, Compose.Condition>,
      check: Compose.Check | undefined,
    ) => {
      await Fs.writeFile(
        file(name + '.needs'),
        Object.entries(needs)
          .map(([other, condition]) => other + ' ' + condition + '\n')
          .join(''),
      )
      if (!check) return
      await Fs.writeFile(
        file(name + '.check'),
        [check.intervalSec, check.timeoutSec, check.retries, check.startSec].join(' ') + '\n',
      )
      await Fs.writeFile(file(name + '.test'), words(check.test))
    }
    await Fs.mkdir(file(''), { recursive: true })
    const names = Compose.order(compose)
    await Fs.writeFile(file('order'), names.join('\n') + '\n')
    await Fs.writeFile(file('hosts'), names.map((name) => '127.0.0.1\t' + name + '\n').join(''))
    await describe('main', compose.main.needs, compose.main.check)
    if (compose.main.capabilities.length)
      await Fs.writeFile(file('main.caps'), compose.main.capabilities.join('\n') + '\n')
    if (compose.main.networkService)
      await Fs.writeFile(file('main.network_service'), compose.main.networkService + '\n')
    if (compose.main.shmMb !== undefined)
      await Fs.writeFile(file('main.shm'), compose.main.shmMb + '\n')
    if (mainArgv.length) await Fs.writeFile(file('main.argv'), words(mainArgv))
    for (const service of compose.services) {
      const meta = service.image.meta
      const argv = [
        ...(service.entrypoint ?? meta.entrypoint),
        ...(service.command ?? (service.entrypoint ? [] : meta.cmd)),
      ]
      if (!argv.length) throw new Error('the service ' + service.name + ' has no command to run')
      const base = await timed(item, 'attempt.disk', () => ensureDisk(service.image, item.marks))
      await describe(service.name, service.needs, service.check)
      await Fs.writeFile(file(service.name + '.disk'), base + '\n')
      await Fs.writeFile(file(service.name + '.argv'), words(argv))
      await Fs.writeFile(
        file(service.name + '.env'),
        [...meta.env, ...Object.entries(service.env).map(([name, value]) => name + '=' + value)]
          .map((line) => line + '\n')
          .join(''),
      )
      await Fs.writeFile(file(service.name + '.user'), (service.user ?? meta.user) + '\n')
      await Fs.writeFile(
        file(service.name + '.workdir'),
        (service.workdir ?? (meta.workdir || '/')) + '\n',
      )
      if (service.cpus !== undefined)
        await Fs.writeFile(file(service.name + '.cpus'), service.cpus + '\n')
      if (service.memoryMb !== undefined)
        await Fs.writeFile(file(service.name + '.memory'), service.memoryMb + '\n')
      if (service.shmMb !== undefined)
        await Fs.writeFile(file(service.name + '.shm'), service.shmMb + '\n')
    }
  }

  const prefetch = (ahead: readonly Protocol.Ahead[] | undefined) => {
    if (ahead) serving.ahead = () => ahead.map((environment) => environment.disk.digest)
    if (config.disks !== 'keep' || config.freeDiskMb !== undefined) return
    for (const environment of ahead ?? [])
      void ensureDisk(environment, reported).catch((error) =>
        log('fetching a disk ahead failed: ' + String(error)),
      )
  }

  const hostPolicy = Fs.readFile(process.env['NANOEVAL_SLOT_ENV'] ?? '').then(
    (variables) => Bytes.sha256(variables),
    () => '',
  )

  const prepare = async (item: Work) => {
    const task = item.row.task
    const target = directory(item)
    if (fault !== undefined) throw new MachineError(fault)
    try {
      await Fs.mkdir(target, { recursive: true })
      observe(item)
      await save(item)
    } catch (error) {
      throw new MachineError(error instanceof Error ? error.message : String(error))
    }
    const fetch = async (blob: Eval.Blob, name: string) => {
      const file = Path.join(target, name)
      await Fs.rm(file, { force: true })
      await Fs.copyFile(await Store.ensure(stores, { blob, cache }), file)
      await Fs.chmod(file, 0o644)
    }
    const room = (item.row.disk?.needMb ?? 0) + (config.freeDiskMb ?? 0)
    if (item.row.disk && (await freeDiskMb([home, cache])) < room) await reclaim(room)
    const environment = task.environment
    const [disk] = await Promise.all([
      environment.kind === 'disk'
        ? timed(item, 'attempt.disk', () => ensureDisk(environment, item.marks))
        : undefined,
      timed(item, 'attempt.blobs', () =>
        Promise.all([
          fetch(task.tests, 'tests.tar'),
          task.solution && item.row.agent.oracle
            ? fetch(task.solution.archive, 'solution.tar')
            : undefined,
          environment.kind === 'disk' ? undefined : fetch(environment.files, 'environment.tar'),
        ]),
      ),
      item.row.agent.oracle ? undefined : instruct(item),
      item.row.agent.cli
        ? undefined
        : rowCall<Protocol.Session>(item, 'session').then(async (session) => {
            item.session = session
            if (item.row.agent.branches) return
            const url = await reached(item, session.url)
            if (url !== session.url)
              await shared.relay.open(session.url, session.token).catch(() => undefined)
          }),
    ])
    const variables: [
      name: 'env' | 'solution.env' | 'verifier.env',
      env: Record<string, string>,
    ][] = [
      [
        'env',
        task.mcpServers?.length
          ? { ...task.env, NANOEVAL_MCP_SERVERS: JSON.stringify(task.mcpServers) }
          : task.env,
      ],
      ['verifier.env', task.verifier.env],
      ['solution.env', item.row.agent.oracle ? (task.solution?.env ?? {}) : {}],
    ]
    for (const [name, values] of variables)
      if (Object.keys(values).length)
        await Fs.writeFile(slots.envFile(item.row.slot, name), Slot.envFile(values))
    if (task.mcpServers?.length)
      await Fs.writeFile(
        slots.mcpFile(item.row.slot),
        Installed.nanocodeMcpConfig(task.mcpServers) + '\n',
      )
    const separate = task.verifier.separate
    if (separate) {
      await Fs.mkdir(slots.separateFile(item.row.slot, ''), { recursive: true })
      await Fs.writeFile(
        slots.separateFile(item.row.slot, 'artifacts'),
        separate.artifacts
          .map(
            (artifact) =>
              [artifact.service ?? 'main', artifact.source, ...artifact.exclude].join('\t') + '\n',
          )
          .join(''),
      )
      await Fs.writeFile(
        slots.separateFile(item.row.slot, 'hooks'),
        separate.collect
          .map(
            (hook, index) =>
              Math.ceil(hook.timeoutSec) + ' hook.' + index + ' ' + (hook.service ?? 'main') + '\n',
          )
          .join(''),
      )
      for (const [index, hook] of separate.collect.entries())
        await Fs.writeFile(slots.separateFile(item.row.slot, 'hook.' + index), hook.command)
    }
    if (task.compose && task.environment.kind === 'disk')
      await composed(item, task.compose, task.environment.meta)
    if (config.verifierCache && task.environment.kind === 'disk' && !separate)
      await Fs.writeFile(
        slots.verifierCacheFile(item.row.slot),
        (await Eval.verifierCache(task, await hostPolicy)) +
          (item.row.agent.oracle ? ' write\n' : ' read\n'),
      )
    const offline = Eval.offline(task)
    if (offline.length)
      await Fs.writeFile(slots.offlineFile(item.row.slot), offline.join('\n') + '\n')
    const cli = item.row.agent.cli
    const release = cli ? Installed.releases[cli.kind] : undefined
    if (cli && release?.source === 'release')
      await timed(item, 'attempt.cli', () => shell(slots.agents(cli.kind, release)))
    item.memoryMb = Admission.alone({
      availableMb: config.memoryMb === undefined ? await availableMb() : undefined,
      capacityMb: capacity.memoryMb,
      requestedMb: task.resources.memoryMb,
    })
    await packages(item)
    const up = await output(
      slots.up(item.row.slot, {
        backend,
        cpus: task.resources.cpus,
        ...(disk ? { disk } : {}),
        memoryMb: item.memoryMb,
        network: config.network,
        storageMb: task.resources.storageMb,
      }),
      env,
    )
    const said = (up.stderr.trim() || up.stdout.trim()).slice(-2000)
    if (up.exitCode === Slot.machineExit) throw new MachineError(said)
    if (up.exitCode !== 0)
      throw new Error('the slot command exited with ' + up.exitCode + ': ' + said)
    await move(item, 'up')
  }

  const instruct = async (item: Work) =>
    (item.instruction ??= await Fs.readFile(
      await Store.ensure(stores, { blob: item.row.task.instruction, cache }),
      'utf8',
    ))

  const reached = async (item: Work, url: string) =>
    Eval.offline(item.row.task).includes('agent') && !Loopback.direct(url)
      ? shared.relay.url(url)
      : url

  const startCli = async (item: Work, cli: Installed.Agent) => {
    const instruction = await instruct(item)
    const endpoint = await rowCall<Protocol.Endpoint>(item, 'endpoint')
    const url = await reached(item, endpoint.url)
    const state = await rowCall<Protocol.Agent>(item, 'agent', { instruction })
    if (state.state !== 'attached')
      throw new Error('the run answered ' + state.state + ' for an installed agent')
    const file = slots.agentFile(item.row.slot, 'token')
    await Fs.mkdir(Path.dirname(file), { recursive: true })
    await Fs.writeFile(slots.agentFile(item.row.slot, 'instruction.md'), instruction)
    await Fs.writeFile(
      slots.agentFile(item.row.slot, 'run.sh'),
      Installed.script(cli, {
        closed: Eval.offline(item.row.task).includes('agent'),
        ...(item.row.task.mcpServers?.length ? { mcpServers: item.row.task.mcpServers } : {}),
        url,
        ...(state.webBlocklist ? { blocklist: state.webBlocklist } : {}),
      }),
    )
    await Fs.writeFile(file, endpoint.token + '\n', { mode: 0o600 })
    try {
      await shell(
        slots.agent(item.row.slot, { timeoutSec: state.timeoutSec, url }) +
          ' < ' +
          Sandbox.quote(file),
      )
    } finally {
      await Fs.rm(file, { force: true })
    }
    return move(item, 'cli')
  }

  const ended = async (item: Work, code: number) => {
    if (code !== Verdict.killedCode) return undefined
    const task = item.row.task
    const target = directory(item)
    const [started, stopped] = await Promise.all([
      Fs.stat(Path.join(target, 'agent.pid')),
      Fs.stat(Path.join(target, 'agent.status')),
    ])
    const sec = (stopped.mtimeMs - started.mtimeMs) / 1000
    if (sec >= task.agent.timeoutSec) return undefined
    await shell(slots.oom(item.row.slot))
    const oomText = (await text(Path.join(target, 'oom')))?.trim()
    return Verdict.agent({
      code,
      memoryMb: item.memoryMb ?? Admission.clamp(task.resources.memoryMb, capacity),
      oom: oomText !== undefined && /^[0-9]+$/.test(oomText) ? Number(oomText) : 0,
      sec,
      taskMemoryMb: task.resources.memoryMb,
      timeoutSec: task.agent.timeoutSec,
    })
  }

  const endCli = async (item: Work, input: { cli: Installed.Agent; code: number }) => {
    const stream = await Fs.readFile(slots.agentOutput(item.row.slot)).catch(() => Buffer.alloc(0))
    const summary = Installed.summarize(input.cli.kind, stream.toString('utf8'))
    const compacted =
      stream.length <= Protocol.artifactBytes
        ? stream
        : Buffer.from(Installed.compactEvents(input.cli.kind, stream))
    const whole = compacted.length <= Protocol.artifactBytes
    const kept = whole
      ? compacted
      : compacted.subarray(0, compacted.lastIndexOf(10, Protocol.artifactBytes - 1) + 1)
    await upload(item, Installed.events, kept)
    await upload(item, Installed.summary, JSON.stringify(summary) + '\n')
    if (!whole)
      await upload(
        item,
        'agent/events-omitted.txt',
        'the event stream of the agent is ' +
          stream.length +
          ' bytes (' +
          compacted.length +
          ' bytes after compaction), and its first ' +
          kept.length +
          ' are kept\n',
      )
    const errors = await slotLog(item, 'agent', Protocol.artifactBytes)
    await upload(item, 'agent/stderr.txt', errors + '\nthe agent exited with ' + input.code + '\n')
    const early = await ended(item, input.code)
    if (early)
      return finish(item, {
        failure: {
          ...early,
          message:
            early.message +
            (early.kind === 'agent' ? ': ' + (summary.error ?? errors.slice(-2000)) : ''),
        },
      })
    const gaveUp = Installed.stopped(input.cli.kind, summary.message + '\n' + errors.slice(-2000))
    if (input.code !== 0 && !Verdict.timeoutCodes.includes(input.code) && !gaveUp)
      return fail(
        item,
        'agent',
        input.cli.kind +
          ' exited with ' +
          input.code +
          ': ' +
          (summary.error ?? errors.slice(-2000)),
      )
    if (input.code === 0 && summary.error !== undefined)
      return fail(item, 'agent', input.cli.kind + ' ended with an error: ' + summary.error)
    item.message = Verdict.timeoutCodes.includes(input.code) ? '' : summary.message
    return startVerifier(item, { code: input.code })
  }

  const verifierInput = async (item: Work, name: string, content: string) => {
    const file = slots.verifierInput(item.row.slot, name)
    await Fs.mkdir(Path.dirname(file), { recursive: true })
    await Fs.writeFile(file, content)
  }

  const attachHand = async (
    item: Work,
    input: { index: number; session: Protocol.Session; slot?: string },
  ) => {
    const slot = input.slot ?? Branch.slot(item.row.slot, input.index)
    const file = Path.join(home, 'slots', slot, 'token')
    await Fs.writeFile(file, input.session.token + '\n', { mode: 0o600 })
    try {
      const url = await reached(item, input.session.url)
      await timed(item, 'attempt.hand', () =>
        shell(slots.hand(slot, { name: input.session.name, url }) + ' < ' + Sandbox.quote(file)),
      )
    } finally {
      await Fs.rm(file, { force: true })
    }
  }

  const probeSlots = (item: Work) =>
    item.row.agent.branches && item.row.agent.picker
      ? Branch.indexes(item.row.agent.branches).map((index) =>
          Picker.slot(Branch.base(item.row.slot), index),
        )
      : []

  const branchSlots = (item: Work) =>
    item.row.agent.branches
      ? [
          ...Branch.indexes(item.row.agent.branches).map((index) =>
            Branch.slot(Branch.base(item.row.slot), index),
          ),
          ...probeSlots(item),
        ]
      : [item.row.slot]

  const graded = async (item: Work) => {
    if (!item.row.agent.picker || !item.row.agent.branches || item.row.task.verifier.finalMessage)
      return []
    const base = Branch.base(item.row.slot)
    const found: { index: number; slot: string }[] = []
    for (const index of Branch.indexes(item.row.agent.branches)) {
      const slot = Branch.slot(base, index)
      if (slot !== item.row.slot && (await exists(Path.join(home, 'slots', slot))))
        found.push({ index, slot })
    }
    return found
  }

  const gradeOthers = async (item: Work) => {
    const archive = await text(slots.archiveFile(item.row.slot))
    const up = await text(slots.separateFile(item.row.slot, 'up'))
    for (const { slot } of await graded(item)) {
      if (archive !== undefined) await Fs.writeFile(slots.archiveFile(slot), archive)
      if (up !== undefined) {
        await Fs.mkdir(slots.separateFile(slot, ''), { recursive: true })
        await Fs.writeFile(slots.separateFile(slot, 'up'), up)
      }
      await output(slots.verify(slot, item.row.task.verifier.timeoutSec), env)
    }
  }

  const othersGraded = async (item: Work, elapsed: number): Promise<boolean> => {
    const others = await graded(item)
    if (!others.length) return true
    const codes = await Promise.all(
      others.map(async ({ slot }) =>
        Slot.exit(await phase(Path.join(home, 'slots', slot, 'verify.status'))),
      ),
    )
    const timeoutMs =
      (Config.verifyBudgetSec(item.row.task.verifier) + config.limits.setupSec) * 1000
    if (codes.includes(undefined) && elapsed <= timeoutMs) return false
    const grades: {
      [index: string]: { code: number | null; reward: number | null }
    } = {}
    for (const [at, { index, slot }] of others.entries()) {
      grades[index] = {
        code: codes[at] ?? null,
        reward: await verifierReward(Path.join(home, 'slots', slot, 'verifier')),
      }
      await output(slots.down(slot, 'keep'), env)
    }
    await upload(item, Picker.grades, JSON.stringify(grades, null, 2) + '\n')
    return true
  }

  const keep = async (item: Work, branch: number | undefined) => {
    if (!item.row.agent.branches) return
    const chosen = Branch.slot(Branch.base(item.row.slot), branch ?? 0)
    const kept = new Set(
      item.row.agent.picker
        ? Branch.indexes(item.row.agent.branches).map((index) =>
            Branch.slot(Branch.base(item.row.slot), index),
          )
        : [],
    )
    for (const slot of branchSlots(item))
      if (slot !== chosen && !kept.has(slot) && (await exists(Path.join(home, 'slots', slot))))
        await output(slots.down(slot, 'keep'), env)
    if (chosen === item.row.slot) return
    item.watcher?.close()
    item.row = { ...item.row, slot: chosen }
    observe(item)
    log('kept the branch ' + chosen + ' of ' + item.row.id)
  }

  const startVerifier = async (item: Work, solve?: { code: number }) => {
    const task = item.row.task
    const separate = task.verifier.separate
    if (separate?.environment) {
      item.memoryMb = Admission.alone({
        availableMb: config.memoryMb === undefined ? await availableMb() : undefined,
        capacityMb: capacity.memoryMb,
        requestedMb: separate.resources.memoryMb,
      })
      await Fs.writeFile(
        slots.separateFile(item.row.slot, 'up'),
        [
          separate.resources.cpus,
          item.memoryMb,
          separate.resources.storageMb,
          await timed(item, 'attempt.disk', () => ensureDisk(separate.environment!, item.marks)),
        ].join(' ') + '\n',
      )
    }
    await rowCall(item, 'verify', solve ? { solve } : {})
    if (task.verifier.finalMessage) await verifierInput(item, 'final_message.txt', item.message)
    await packages(item)
    await shell(slots.verify(item.row.slot, task.verifier.timeoutSec))
    await gradeOthers(item)
    item.round = 1
    delete item.diskMb
    await move(item, 'verify')
  }

  const collect = async (item: Work, code: number) => {
    const task = item.row.task
    const target = directory(item)
    const written = Slot.parseFiles(await shell(slots.files(item.row.slot)))
    const omitted = written.filter((file) => file.bytes > Protocol.artifactBytes)
    for (const file of written)
      if (!omitted.includes(file))
        await upload(
          item,
          'verifier/' + file.path,
          await Fs.readFile(Path.join(target, 'verifier', file.path)),
        )
    if (omitted.length)
      await upload(
        item,
        'verifier-omitted.txt',
        omitted.map((file) => file.path + ' ' + file.bytes + ' bytes\n').join(''),
      )
    await upload(
      item,
      'verifier/test-stdout.txt',
      await slotLog(item, 'verify', Protocol.artifactBytes),
    )
    const packaged = await Archive.served(slots.archiveFile(item.row.slot) + '.log')
    if (packaged.length) {
      const line = Archive.line + packaged.length + ' files'
      await upload(item, 'verifier-archive.txt', line + '\n' + packaged.join('\n') + '\n')
      log(item.row.id + ': ' + line)
    }

    const reward = await verifierReward(Path.join(target, 'verifier'))
    const oomText = (await text(Path.join(target, 'oom')))?.trim()
    const oom = oomText !== undefined && /^[0-9]+$/.test(oomText) ? Number(oomText) : 0

    if (
      reward === null &&
      task.verifier.judge &&
      item.round === 1 &&
      !Verdict.timeoutCodes.includes(code)
    ) {
      const request = await shell(slots.log(item.row.slot, 'judge', Judge.requestBytes))
      if (request) {
        const judged = await rowCall<Protocol.Judgement>(item, 'judge', { request })
        if (judged.state === 'invalid' || judged.state === 'failed')
          return fail(item, 'verifier', judged.error)
        return move(item, 'judge')
      }
    }
    const declaredMb = Eval.verifierResources(task).memoryMb
    const memoryMb = item.memoryMb ?? Admission.clamp(declaredMb, capacity)
    await finish(item, {
      verifier: {
        code,
        ...(item.diskMb === undefined ? {} : { diskMb: item.diskMb }),
        files: written.map((file) => file.path),
        ...(memoryMb < declaredMb ? { memoryMb } : {}),
        ...(oom ? { oom } : {}),
        reward,
      },
    })
  }

  const advance = async (item: Work) => {
    const task = item.row.task
    const target = directory(item)
    const now = Date.now()
    const elapsed = now - item.at
    switch (item.stage) {
      case 'prepare':
        return prepare(item)
      case 'up': {
        const code = Slot.exit(await phase(Path.join(target, 'up.status')))
        if (code === undefined) {
          const setupSec = Math.max(task.setupTimeoutSec ?? 0, config.limits.setupSec)
          if (elapsed > setupSec * 1000)
            return fail(
              item,
              'environment',
              'the task environment was not ready within ' + setupSec + ' s',
            )
          return pending(item)
        }
        if (code !== 0) {
          const upLog = await slotLog(item, 'up', Protocol.logBytes)
          if (code === Slot.machineExit) throw new MachineError(upLog.trim().slice(-2000))
          await upload(item, 'environment.log', upLog)
          return fail(
            item,
            'environment',
            'the task environment failed with exit code ' + code + ': ' + upLog.slice(-2000),
          )
        }
        item.marks.push({ at: item.at, ms: now - item.at, name: 'attempt.up' })
        if (item.row.agent.cli) return startCli(item, item.row.agent.cli)
        if (item.row.agent.branches && !item.row.agent.lazy) {
          for (const index of Branch.indexes(item.row.agent.branches).slice(1))
            await shell(
              slots.fork(item.row.slot, {
                branch: Branch.slot(item.row.slot, index),
                when: 'start',
              }),
            )
          return move(item, 'fork')
        }
        item.session ??= await rowCall<Protocol.Session>(item, 'session')
        await attachHand(item, { index: 0, session: item.session })
        return move(item, 'attach')
      }
      case 'fork': {
        const forks = Branch.indexes(item.row.agent.branches!).slice(1)
        const codes = await Promise.all(
          forks.map(async (index) =>
            Slot.exit(
              await phase(Path.join(home, 'slots', Branch.slot(item.row.slot, index), 'up.status')),
            ),
          ),
        )
        const failed = codes.findIndex((code) => code !== undefined && code !== 0)
        if (failed !== -1) {
          const branch = Branch.slot(item.row.slot, forks[failed]!)
          const upLog = await shell(slots.log(branch, 'up', Protocol.logBytes))
          if (codes[failed] === Slot.machineExit) throw new MachineError(upLog.trim().slice(-2000))
          await upload(item, 'environment.log', upLog)
          return fail(
            item,
            'environment',
            'the branch ' +
              branch +
              ' failed to fork with exit code ' +
              codes[failed] +
              ': ' +
              upLog.slice(-2000),
          )
        }
        if (codes.includes(undefined)) {
          const setupSec = Math.max(task.setupTimeoutSec ?? 0, config.limits.setupSec)
          if (elapsed > setupSec * 1000)
            return fail(item, 'environment', 'the branches did not fork within ' + setupSec + ' s')
          return pending(item)
        }
        item.marks.push({ at: item.at, ms: now - item.at, name: 'attempt.fork' })
        for (const index of Branch.indexes(item.row.agent.branches!).slice(
          item.row.agent.lazy ? 1 : 0,
        )) {
          const session = await rowCall<Protocol.Session>(item, 'session', {
            branch: index,
          } satisfies Protocol.Hand)
          if (index === 0) item.session = session
          await attachHand(item, { index, session })
        }
        return move(item, 'attach')
      }
      case 'probe': {
        const probing = item.probing ?? []
        const codes = await Promise.all(
          probing.map(async (index) =>
            Slot.exit(
              await phase(Path.join(home, 'slots', Picker.slot(item.row.slot, index), 'up.status')),
            ),
          ),
        )
        const failed = codes.findIndex((code) => code !== undefined && code !== 0)
        if (failed !== -1) {
          const probe = Picker.slot(item.row.slot, probing[failed]!)
          const upLog = await shell(slots.log(probe, 'up', Protocol.logBytes))
          if (codes[failed] === Slot.machineExit) throw new MachineError(upLog.trim().slice(-2000))
          await upload(item, 'environment.log', upLog)
          return fail(
            item,
            'environment',
            'the probe slot ' +
              probe +
              ' failed to fork with exit code ' +
              codes[failed] +
              ': ' +
              upLog.slice(-2000),
          )
        }
        if (codes.includes(undefined)) {
          const setupSec = Math.max(task.setupTimeoutSec ?? 0, config.limits.setupSec)
          if (elapsed > setupSec * 1000)
            return fail(
              item,
              'environment',
              'the probe slots did not fork within ' + setupSec + ' s',
            )
          return pending(item)
        }
        const scan: Picker.ProbeScan = {}
        const forked = []
        for (const index of Branch.indexes(item.row.agent.branches ?? 1))
          if (await exists(Path.join(home, 'slots', Picker.slot(item.row.slot, index), 'hidden')))
            forked.push(index)
        for (const index of forked)
          scan[index] = (
            (await text(Path.join(home, 'slots', Picker.slot(item.row.slot, index), 'hidden'))) ??
            ''
          )
            .split('\n')
            .filter(Boolean)
        await upload(item, Picker.probeScan, JSON.stringify(scan, null, 2) + '\n')
        for (const index of probing) {
          const session = await rowCall<Protocol.Session>(item, 'session', {
            branch: index,
            verifier: true,
          } satisfies Protocol.Hand)
          await attachHand(item, {
            index,
            session,
            slot: Picker.slot(item.row.slot, index),
          })
        }
        delete item.probing
        return move(item, 'agent')
      }
      case 'attach': {
        if (!item.row.agent.oracle) await instruct(item)
        if (item.row.agent.preflight && item.facts === undefined) {
          const file = Path.join(target, 'preflight.sh')
          await Fs.writeFile(file, Preflight.script())
          item.facts = await timed(item, 'attempt.preflight', () =>
            shell(
              slots.preflight(item.row.slot, config.limits.attachSec) + ' < ' + Sandbox.quote(file),
            ),
          )
        }
        const askedAt = Date.now()
        const state = await rowCall<Protocol.Agent>(item, 'agent', {
          ...(item.facts === undefined ? {} : { facts: item.facts }),
          ...(item.instruction === undefined ? {} : { instruction: item.instruction }),
          waitMs: holdMs,
        })
        if (state.state === 'attached') {
          await shell(slots.solve(item.row.slot, state.timeoutSec))
          return move(item, 'solve')
        }
        if (state.state !== 'waiting') return move(item, 'agent')
        const code = Slot.exit(await phase(Path.join(target, 'hand.status')))
        if (code !== undefined || elapsed > config.limits.attachSec * 1000) {
          if (await gone(item)) return
          const handLog = await slotLog(item, 'hand', Protocol.logBytes)
          await upload(item, 'hand.log', handLog)
          return fail(
            item,
            'environment',
            (code === undefined
              ? 'the hand did not attach within ' + config.limits.attachSec + ' s'
              : 'the hand exited with ' + code) +
              ': ' +
              handLog.slice(-2000),
          )
        }
        return again(item, askedAt)
      }
      case 'agent': {
        const askedAt = Date.now()
        const ended = async () =>
          Slot.exit(await phase(Path.join(target, 'hand.status'))) !== undefined &&
          (await gone(item))
        if (await ended()) return
        const asked = rowCall<Protocol.Agent>(item, 'agent', { waitMs: holdMs })
        asked.catch(() => {})
        const stirred = new Promise<undefined>((resolve) => {
          item.stir = () => resolve(undefined)
        })
        if ((await Promise.race([asked, stirred])) === undefined && (await ended())) return
        const state = await asked
        if (state.state === 'fork') {
          for (const index of Branch.indexes(item.row.agent.branches!).slice(1))
            await shell(
              slots.fork(item.row.slot, {
                branch: Branch.slot(item.row.slot, index),
                when: 'live',
              }),
            )
          log('forked ' + item.row.id + ' from its trunk while its hand runs')
          return move(item, 'fork')
        }
        if (state.state === 'probe') {
          for (const index of state.branches)
            await shell(
              slots.fork(Branch.slot(item.row.slot, index), {
                branch: Picker.slot(item.row.slot, index),
                when: 'live',
              }),
            )
          item.probing = state.branches
          log('forked probe slots ' + state.branches.join(', ') + ' of ' + item.row.id)
          return move(item, 'probe')
        }
        if (state.state === 'completed' || state.state === 'timeout') {
          item.message = state.state === 'completed' ? state.message : ''
          await keep(item, state.branch)
          return startVerifier(item)
        }
        if (state.state === 'failed') {
          if (await ended()) return
          return fail(item, 'agent', state.error)
        }
        if (
          state.state === 'running' &&
          (state.detached || (item.row.agent.branches ?? 1) === 1) &&
          Slot.exit(await phase(Path.join(target, 'hand.status'))) !== undefined
        ) {
          if (await gone(item)) return
          const handLog = await slotLog(item, 'hand', Protocol.logBytes)
          await upload(item, 'hand.log', handLog)
          return fail(item, 'environment', 'the hand left during the turn: ' + handLog.slice(-2000))
        }
        return again(item, askedAt)
      }
      case 'cli': {
        const code = Slot.exit(await phase(Path.join(target, 'agent.status')))
        if (code === undefined) {
          if (elapsed > (task.agent.timeoutSec + config.limits.attachSec) * 1000)
            return fail(item, 'environment', 'the agent did not report within its deadline')
          return pending(item)
        }
        if (code !== 0 && (await gone(item))) return
        return endCli(item, { cli: item.row.agent.cli!, code })
      }
      case 'solve': {
        const code = Slot.exit(await phase(Path.join(target, 'solve.status')))
        if (code === undefined) {
          if (elapsed > (task.agent.timeoutSec + config.limits.attachSec) * 1000)
            return fail(item, 'environment', 'the solution did not report within its deadline')
          return pending(item)
        }
        if (code !== 0 && (await gone(item))) return
        await upload(
          item,
          'agent/oracle.txt',
          (await slotLog(item, 'solve', Protocol.artifactBytes)) +
            '\nsolve.sh exited with ' +
            code +
            '\n',
        )
        item.message = (await text(Path.join(target, 'task', Task.finalMessagePath))) ?? ''
        return startVerifier(item, { code })
      }
      case 'verify': {
        await packages(item)
        const code = Slot.exit(await phase(Path.join(target, 'verify.status')))
        item.diskMb = Math.min(item.diskMb ?? Infinity, await freeDiskMb([home, cache]))
        if (code === undefined) {
          if (elapsed > (Config.verifyBudgetSec(task.verifier) + config.limits.setupSec) * 1000)
            return fail(item, 'verifier_timeout', 'the verifier did not report within its deadline')
          return pending(item)
        }
        if (code !== 0 && (await gone(item))) return
        if (item.round === 1 && !(await othersGraded(item, elapsed))) return pending(item)
        item.marks.push({ at: item.at, ms: now - item.at, name: 'attempt.verifier' })
        return timed(item, 'attempt.collect', () => collect(item, code))
      }
      case 'judge': {
        const judged = await rowCall<Protocol.Judgement>(item, 'judge')
        if (judged.state === 'waiting') return later(item)
        if (judged.state === 'timeout')
          return fail(
            item,
            'verifier_timeout',
            'the judge did not answer within ' + task.verifier.timeoutSec + ' s',
          )
        if (judged.state !== 'answered') return fail(item, 'verifier', judged.error)
        await verifierInput(item, Judge.responseFile, judged.response)
        await packages(item)
        await shell(slots.reverify(item.row.slot, task.verifier.timeoutSec))
        item.round = 2
        return move(item, 'verify')
      }
    }
  }

  const step = async (item: Work) => {
    item.busy = true
    const seen = item.changed
    try {
      await advance(item)
      item.errors = 0
    } catch (error) {
      if (error instanceof GoneError) {
        log('dropped ' + item.row.id + ': ' + error.message)
        await down(item, false).catch(() => {})
        return
      }
      const dropped = async (failure: unknown) => {
        log('attempt ' + item.row.id + ' could not be finished: ' + String(failure))
        await down(item, false).catch(() => {})
      }
      if (error instanceof MachineError) {
        await giveBack(item, error.message).catch(dropped)
        return
      }
      if (await gone(item).catch(() => false)) return
      if (error instanceof UnansweredError) {
        log('attempt ' + item.row.id + ' waits for the run in ' + item.stage + ': ' + error.message)
        item.next = Date.now() + config.pollMs
        return
      }
      const reason = error instanceof Error ? error.name + ': ' + error.message : String(error)
      item.errors++
      item.marks.push({ at: Date.now(), name: 'attempt.retry' })
      log('attempt ' + item.row.id + ' stumbled in ' + item.stage + ': ' + reason)
      const final = error instanceof Store.MissingError || error instanceof Store.DigestError
      const full =
        (item.stage === 'prepare' || item.stage === 'up') &&
        (error as NodeJS.ErrnoException).code === 'ENOSPC'
      if (final || item.errors > config.limits.stepRetries)
        await (full ? giveBack(item, reason) : fail(item, 'environment', reason)).catch(dropped)
      else item.next = Date.now() + config.pollMs
    } finally {
      item.busy = false
      if (item.changed !== seen) item.next = 0
      signal()
    }
  }

  const fresh = shared.ready === undefined
  if (!shared.ready)
    try {
      shared.ready = await setup({
        backend: config.backend,
        cache,
        home,
        network: config.network,
        pollMs: config.pollMs,
        setupSec: config.limits.setupSec,
      })
    } catch (error) {
      if (error instanceof RefusedError)
        await call('/hello', { error: error.message, runner: config.runner }).catch(() => {})
      throw error
    }
  const { backend, capabilities, threads } = shared.ready
  if (archived && backend !== 'dir')
    (await Archive.open({ log: Path.join(home, 'archive.log') })).close()
  prefetch(config.ahead)
  const others = new Set(everything().flatMap((item) => branchSlots(item)))
  serving.rows = () => [...work.values()]
  for (const name of await Fs.readdir(Path.join(home, 'slots'))) {
    if (others.has(name)) continue
    const saved = await text(Path.join(home, 'slots', name, 'row.json'))
    const forked = await text(Path.join(home, 'slots', name, 'fork'))
    if (!saved && forked && (await exists(Path.join(home, 'slots', forked.trim(), 'row.json'))))
      continue
    if (!saved) {
      await output(slots.down(name, 'keep'), env)
      continue
    }
    const item: Work = {
      ...(JSON.parse(saved) as Saved),
      busy: false,
      changed: 0,
      delay: firstPollMs,
      errors: 0,
      marks: [],
      next: 0,
    }
    work.set(item.row.id, item)
    up.add(item)
    observe(item)
    log('resumed ' + item.row.id + ' in ' + item.stage)
  }

  if (fresh)
    reported.push(
      ...((await text(Path.join(home, Bootstrap.files.marks))) ?? '')
        .split('\n')
        .map((line) => line.split(' '))
        .filter((fields) => fields.length === 2 && Number.isFinite(Number(fields[1])))
        .map(([name, at]) => ({ at: Number(at), name: name! })),
      { at: startedAt, name: 'runner.start' },
      { at: startedAt, ms: Date.now() - startedAt, name: 'runner.setup' },
    )
  const share = async () =>
    Peers.held(threads, await Peers.others({ alive: Peers.alive, cache, pid: process.pid }))
  const peers = await share()
  const named = config.cpusPerThread === undefined ? Cpus.cpusPerThread : config.cpusPerThread
  const perThread =
    config.isolate && (named === null || named > Cpus.cpusPerThread) ? Cpus.cpusPerThread : named
  const whole =
    perThread === null ? undefined : Cpus.vcpus(capabilities.cpus, { held: 0, perThread })
  const vcpus =
    perThread === null ? undefined : Cpus.vcpus(capabilities.cpus, { held: peers.cpus, perThread })
  const capacity: Admission.Capacity = {
    ...(vcpus === undefined ? {} : { cpus: vcpus }),
    ...(config.freeDiskMb === undefined ? {} : { freeDiskMb: config.freeDiskMb }),
    memoryMb: config.memoryMb ?? Math.floor(capabilities.memory_mb * hostUtilization),
    slots: config.slots ?? Cpus.slots(capabilities.cpus, peers.slots),
  }
  const own = Peers.file({ cache, pid: process.pid, run: config.run })
  let published = ''
  const publish = async (held: Peers.Peer) => {
    const text = JSON.stringify({ ...held, ...(threads ? { threads } : {}) })
    if (text === published) return
    published = text
    await Peers.write(own, JSON.parse(text) as Peers.Peer)
  }
  await publish({ cpus: 0, slots: 0 })
  if (!config.ready) {
    const helloAt = Date.now()
    try {
      await call<Config.Runner>('/hello', {
        capabilities: {
          ...capabilities,
          ...(capabilities.fork_live ? { picker: true } : {}),
          slots: capacity.slots,
          ...(vcpus === undefined ? {} : { vcpus }),
        },
        held: [...work.values()].map((item) => ({ claim: item.row.claim, id: item.row.id })),
        runner: config.runner,
        ...(reported.length ? { timeline: { marks: reported.splice(0), sentAt: Date.now() } } : {}),
      } satisfies Protocol.Hello)
    } catch (error) {
      throw new RefusedError(error instanceof Error ? error.message : String(error))
    }
    reported.push({ at: helloAt, ms: Date.now() - helloAt, name: 'runner.hello.call' })
  }
  if (config.memoryOvercommit && !config.isolate && (await availableMb()) === undefined)
    throw new MachineError(
      'this machine does not say what memory it has free, which --memory-overcommit admits by',
    )
  log(
    'runner ' +
      config.runner +
      ' of run ' +
      config.run +
      ': ' +
      capacity.slots +
      ' slots' +
      (config.slots === undefined
        ? ', ' +
          (peers.slots > 0
            ? 'what the ' +
              Math.round(peers.slots) +
              ' slots of other runners on this machine leave of two'
            : 'two') +
          ' for each of the ' +
          capabilities.cpus +
          ' hardware threads this runner may use'
        : '') +
      ', ' +
      capacity.memoryMb +
      ' MB' +
      (config.memoryMb === undefined
        ? ' of the ' + capabilities.memory_mb + ' MB this runner may use'
        : '') +
      (config.memoryOvercommit && !config.isolate
        ? ' counted as the machine uses it, not as rows declare it'
        : '') +
      ', ' +
      (vcpus === undefined
        ? 'the vCPUs rows declare not counted'
        : vcpus +
          ' declared vCPUs in flight' +
          (config.cpusPerThread === undefined
            ? peers.cpus > 0
              ? ', what the ' +
                Math.round(peers.cpus) +
                ' of other runners on this machine leave of one a thread'
              : ', one a thread'
            : '')) +
      ', ' +
      backend +
      ' on the ' +
      config.network +
      ' network' +
      (archived && backend !== 'dir' ? ', verifiers reach the package archive' : '') +
      (config.endsAt === undefined
        ? ''
        : ', its sandbox ends at ' + new Date(config.endsAt).toISOString()),
  )
  const crowding = Cpus.crowding({
    peers: peers.slots,
    slots: capacity.slots,
    threads: capabilities.cpus,
  })
  if (crowding) log(crowding)
  const overcommitting = Cpus.overcommitting({
    peers: peers.cpus,
    threads: capabilities.cpus,
    vcpus,
  })
  if (overcommitting) log(overcommitting)
  if (config.isolate && (config.memoryOvercommit || config.cpuOvercommit || perThread !== named))
    log(
      'run ' +
        config.run +
        ' isolates its rows: they run on the vCPUs and memory their tasks declare, at most one vCPU a hardware thread, not on what the machine uses',
    )

  const load = async (): Promise<Admission.Load> => {
    const rows = everything()
    const availableNow =
      config.memoryOvercommit && byUse() && rows.length ? await availableMb() : undefined
    const others = await share()
    if (config.slots === undefined) capacity.slots = Cpus.slots(capabilities.cpus, others.slots)
    if (perThread !== null)
      capacity.cpus = Cpus.vcpus(capabilities.cpus, { held: others.cpus, perThread })
    const declared = (list: readonly Work[]) =>
      list.reduce(
        (total, item) =>
          total +
          Math.min(Math.ceil(Eval.peak(item.row.task).cpus), whole ?? Infinity) *
            Picker.slots(item.row.agent),
        0,
      )
    const sample = config.cpuOvercommit && byUse() ? await busy() : undefined
    const busyThreads =
      sample && sampled && sample.total > sampled.total
        ? ((sample.busy - sampled.busy) / (sample.total - sampled.total)) * capabilities.cpus
        : undefined
    if (sample) sampled = sample
    const cpus =
      busyThreads === undefined || perThread === null || !rows.length
        ? declared(rows)
        : Math.ceil(busyThreads * perThread) +
          declared(rows.filter((item) => item.stage === 'prepare' || item.stage === 'up'))
    const running = rows.reduce((total, item) => total + Picker.slots(item.row.agent), 0)
    await publish({ cpus, slots: running })
    let reserved = 0
    for (const item of rows) {
      if (item.stage === 'prepare' || item.stage === 'up') reserved += item.row.disk?.needMb ?? 0
      else
        reserved += Math.max(
          0,
          (item.row.disk?.writesMb ?? 0) -
            ((await allocatedMb(Path.join(directory(item), 'upper.ext4'))) ?? 0),
        )
    }
    const names = await Fs.readdir(Path.join(cache, 'disks')).catch(() => [] as string[])
    const cached = names
      .filter((name) => name.endsWith('.ext4'))
      .map((name) => name.slice(0, -'.ext4'.length))
      .filter((digest) => !unpacking.has(Path.join(cache, 'disks', digest)))
    let reclaimable = 0
    if (config.disks === 'remove')
      for (const digest of Disks.idle(names, { held: needed(), mark }))
        reclaimable += (await allocatedMb(Path.join(cache, 'disks', digest + '.ext4'))) ?? 0
    const disk = {
      cached,
      freeMb: Math.max(
        0,
        (await freeDiskMb([home, cache])) + reclaimable - reserved - (config.freeDiskMb ?? 0),
      ),
    }
    return {
      ...(whole === undefined ? {} : { cpus }),
      disk,
      ...(capacity.freeDiskMb === undefined ? {} : { freeDiskMb: await freeDiskMb([home, cache]) }),
      memoryMb: Admission.held(
        rows.map((item) => ({
          memoryMb:
            Admission.clamp(Eval.peak(item.row.task).memoryMb, capacity) *
            Picker.slots(item.row.agent),
          starting: item.stage === 'prepare' || item.stage === 'up',
        })),
        availableNow === undefined
          ? undefined
          : { availableMb: availableNow, memoryMb: capabilities.memory_mb },
      ),
      running,
      starting: rows.filter((item) => item.stage === 'prepare' || item.stage === 'up').length,
    }
  }
  const report = (current: Admission.Load): Protocol.Report => ({
    ...(unpackedMbs.size ? { disks: Object.fromEntries(unpackedMbs) } : {}),
    ...(writes.size ? { writes: Object.fromEntries(writes) } : {}),
    ...(usage.size ? { usage: Object.fromEntries(usage) } : {}),
    ...(current.freeDiskMb === undefined ? {} : { freeDiskMb: current.freeDiskMb }),
    offer: Admission.offer(current, capacity),
    running: current.running,
    starved: Admission.starved(current, capacity),
  })
  const held = () => [...work.values()].map((item) => ({ claim: item.row.claim, id: item.row.id }))

  let beatAt = 0
  let claiming = false
  let beating = false
  let drained = false
  let holding = false
  let idleMs = config.pollMs
  let over = false
  let yielding = false
  const beatMs = (config.leaseSec * 1000) / 3
  serving.wake = () => {
    claimAt = 0
    frees++
    idleMs = config.pollMs
    signal()
  }
  serving.yield = () => {
    if (!holding || yielding) return
    yielding = true
    void (async () => {
      try {
        while (holding && !shared.stopping) {
          const { yielded } = await call<Protocol.Yielded>('/yield', {
            runner: config.runner,
          } satisfies Protocol.Yield)
          if (yielded) break
          await rest(shared, config.pollMs)
        }
      } catch (error) {
        log('the held claim was not ended: ' + String(error))
      } finally {
        yielding = false
      }
    })()
  }
  shared.stops.add(signal)
  while (!shared.stopping && !((finished || drained || fault !== undefined) && !work.size)) {
    const now = Date.now()
    for (const item of work.values()) if (!item.busy && now >= item.next) void step(item)

    if (!beating && now - beatAt > beatMs) {
      beating = true
      beatAt = now
      void (async () => {
        try {
          const answer = await call<Protocol.HeartbeatResponse>('/heartbeat', {
            held: held(),
            report: report(await load()),
            runner: config.runner,
          } satisfies Protocol.Heartbeat)
          finished = answer.finished
          prefetch(answer.ahead)
          for (const id of answer.lost) {
            const item = work.get(id)
            if (item && !item.busy) {
              log('lost ' + id)
              item.busy = true
              await down(item, false).catch(() => {})
            }
          }
        } catch (error) {
          log('heartbeat failed: ' + String(error))
        } finally {
          beating = false
          signal()
        }
      })()
    }

    if (!claiming && !finished && !drained && fault === undefined && now >= claimAt) {
      claiming = true
      const freed = frees
      void (async () => {
        let next = Date.now() + config.pollMs
        await enter(shared, serving)
        try {
          if (shared.stopping || over) return
          let current = await load()
          if (
            capacity.freeDiskMb !== undefined &&
            (current.freeDiskMb ?? 0) < capacity.freeDiskMb
          ) {
            await reclaim(capacity.freeDiskMb)
            current = await load()
          }
          const offer = Admission.offer(current, capacity)
          if (offer.slots > 0 || Admission.starved(current, capacity)) {
            const sentAt = Date.now()
            const waitMs = shared.serving.size > 1 || shared.entering.length ? 0 : holdMs
            holding = waitMs > 0
            const answer = await call<Protocol.ClaimResponse>('/claims', {
              offer,
              report: report(current),
              runner: config.runner,
              ...(reported.length ? { timeline: { marks: reported.splice(0), sentAt } } : {}),
              waitMs,
            } satisfies Protocol.ClaimRequest)
            holding = false
            const claimed: Mark = { at: sentAt, ms: Date.now() - sentAt, name: 'attempt.claim' }
            finished = answer.finished
            if (answer.drained !== undefined) {
              drained = true
              log('claims no more rows: ' + answer.drained)
            }
            for (const row of answer.rows) {
              if (shared.stopping) {
                log('not started ' + row.id + ': the runner is stopping')
                continue
              }
              const earlier = work.get(row.id)
              const item: Work = {
                at: Date.now(),
                busy: false,
                changed: 0,
                delay: firstPollMs,
                errors: 0,
                marks: [claimed],
                message: '',
                next: 0,
                round: 1,
                row,
                stage: 'prepare',
              }
              work.set(row.id, item)
              claimedAt.set(row.id, item.at)
              up.add(item)
              log('claimed ' + row.id + ' ' + row.task.name)
              if (earlier && !earlier.busy) {
                log('lost ' + row.id + ': the run handed the row out again')
                earlier.busy = true
                void down(earlier, false).catch(() => {})
              }
            }
            prefetch(answer.ahead)
            if (answer.rows.length || (waitMs > 0 && Date.now() - sentAt >= holdMs)) next = 0
            else if (!waitMs) {
              next = Date.now() + idleMs
              idleMs = Math.min(idleMs * 2, Math.max(holdMs, config.pollMs))
            }
            if (answer.rows.length) idleMs = config.pollMs
          }
        } catch (error) {
          log('claim failed: ' + String(error))
        } finally {
          holding = false
          exit(shared, serving)
          claiming = false
          claimAt = frees === freed ? next : 0
          signal()
        }
      })()
    }

    if (!signalled) {
      const due = Math.min(
        beating ? Infinity : beatAt + beatMs + 1,
        claiming || finished || drained || fault !== undefined ? Infinity : claimAt,
        ...[...work.values()].filter((item) => !item.busy).map((item) => item.next),
      )
      await new Promise<void>((resolve) => {
        const timer = Number.isFinite(due)
          ? setTimeout(resolve, Math.max(0, due - Date.now()))
          : undefined
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    signalled = false
  }
  over = true
  shared.stops.delete(signal)

  if (shared.stopping) {
    log('stopping: releasing ' + work.size + ' attempts')
    await call('/leave', { held: held(), runner: config.runner } satisfies Protocol.Leave).catch(
      () => {},
    )
    for (const item of up) await down(item, false).catch(() => {})
  } else {
    await call('/leave', { held: [], runner: config.runner } satisfies Protocol.Leave).catch(
      () => {},
    )
    if (finished && !config.pool && !options.standing && !work.size) {
      for (const name of ['setup.for', 'setup.status', 'setup.status.pid', 'rt'])
        await Fs.rm(Path.join(home, name), { force: true, recursive: true })
      log('removed the runtime of ' + home + ', whose run is finished')
    }
  }
  log('runner ' + config.runner + ' left')
  if (fault !== undefined && !shared.stopping)
    throw new MachineError('the machine could not bring a slot up: ' + fault)
}

export async function detach(options: {
  arguments: readonly string[]
  home: string
}): Promise<number> {
  await Fs.mkdir(options.home, { recursive: true })
  const log = await Fs.open(Path.join(options.home, 'runner.log'), 'a')
  const child = spawn(process.execPath, [...process.execArgv, ...options.arguments], {
    cwd: options.home,
    detached: true,
    stdio: ['ignore', log.fd, log.fd],
  })
  await Fs.writeFile(Path.join(options.home, 'runner.pid'), String(child.pid) + '\n')
  child.unref()
  await log.close()
  return child.pid!
}
