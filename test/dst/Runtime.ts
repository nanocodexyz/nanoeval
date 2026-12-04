import { AsyncLocalStorage } from 'node:async_hooks'
import * as Crypto from 'node:crypto'
import * as Module from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import type * as Clock from './Clock.ts'
import type * as Prng from './Prng.ts'

export const maxIsolateBytes = 128 * 1024 * 1024
export const defaultMaxSubrequestDepth = 16
export const defaultMaxSubrequestsPerInvocation = 1_000
export const wasmInstanceBytes = 32 * 1024 * 1024

export type Invocation = {
  depth: number
  id: number
  rootKind: 'alarm' | 'fetch' | 'rpc'
  rootTarget: string
  subrequests: number
  waitUntil: Promise<unknown>[]
}

export type DoStats = {
  evictions: number
  fetches: number
  id: string
  namespace: string
  peakMemoryBytes: number
  wasmInstantiations: number
}

export type SimDoId = {
  equals(other: SimDoId): boolean
  readonly name: string
  toString(): string
}

export type SimSqlCursor = {
  one(): Record<string, unknown>
  raw(): unknown[][]
  toArray(): Record<string, unknown>[]
}

export type SimStorage = {
  deleteAlarm(): Promise<void>
  getAlarm(): Promise<number | null>
  setAlarm(at: Date | number): Promise<void>
  sql: {
    exec(query: string, ...bindings: unknown[]): SimSqlCursor
  }
  transactionSync<T>(work: () => T): T
}

export type SimDoState = {
  getWebSockets(): unknown[]
  readonly id: SimDoId
  readonly storage: SimStorage
  waitUntil(promise: Promise<unknown>): void
}

export type SimDoInstance = {
  alarm?(): Promise<void>
  fetch?(request: Request): Promise<Response>
}

export type SimDoClass = new (ctx: SimDoState, env: Record<string, unknown>) => SimDoInstance

export type WorkerExports = {
  AgentSession: SimDoClass
  Evals: SimDoClass
  PlanVault: SimDoClass
  Pool: SimDoClass
  Run: SimDoClass
  WorkspaceSession: SimDoClass
  default: {
    fetch(
      request: Request,
      env: Record<string, unknown>,
      ctx: { waitUntil(promise: Promise<unknown>): void },
    ): Promise<Response>
  }
}

export type HarnessExports = {
  hands(env: Record<string, unknown>, name: string): Promise<readonly string[]>
  watch(
    env: Record<string, unknown>,
    name: string,
    input: {
      after: number
      released?: Promise<undefined>
      requestId: string
      types: readonly string[]
      waitMs: number
    },
  ): Promise<{ at?: number; cursor: number; type?: string }>
}

export type SessionsExports = {
  egress?: (env: Record<string, unknown>) => { fetch(request: Request): Promise<Response> }
}

const cloudflareEnvBox: Record<string, unknown> = {}

let hooksInstalled = false
let loadedWorker:
  | Promise<{ harness: HarnessExports; sessions: SessionsExports; worker: WorkerExports }>
  | undefined

export function installEnvironmentHooks(): void {
  if (hooksInstalled) return
  hooksInstalled = true

  const subtle = globalThis.crypto.subtle as unknown as {
    timingSafeEqual?: (
      left: ArrayBufferView | ArrayBuffer,
      right: ArrayBufferView | ArrayBuffer,
    ) => boolean
  }
  if (typeof subtle.timingSafeEqual !== 'function') {
    subtle.timingSafeEqual = (left, right) => {
      const a = ArrayBuffer.isView(left)
        ? new Uint8Array(left.buffer, left.byteOffset, left.byteLength)
        : new Uint8Array(left)
      const b = ArrayBuffer.isView(right)
        ? new Uint8Array(right.buffer, right.byteOffset, right.byteLength)
        : new Uint8Array(right)
      if (a.byteLength !== b.byteLength) return false
      return Crypto.timingSafeEqual(a, b)
    }
  }

  if (typeof (globalThis as Record<string, unknown>)['IdentityTransformStream'] === 'undefined') {
    ;(globalThis as Record<string, unknown>)['IdentityTransformStream'] = TransformStream
  }

  const NativeRequest = globalThis.Request
  globalThis.Request = class DstRequest extends NativeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      if (init && init.body !== undefined && init.body !== null && !('duplex' in init)) {
        super(input, { ...init, duplex: 'half' } as RequestInit)
      } else {
        super(input, init)
      }
    }
  } as typeof Request

  Module.registerHooks({
    load(url, context, nextLoad) {
      if (url === 'dst://cloudflare-workers') {
        return {
          format: 'module',
          shortCircuit: true,
          source: [
            'export class DurableObject {',
            '  constructor(ctx, env) {',
            '    this.ctx = ctx',
            '    this.env = env',
            '  }',
            '}',
            'export const env = globalThis.__NANOEVAL_DST_ENV__ ?? {}',
          ].join('\n'),
        }
      }
      if (url === 'dst://wasm-stub') {
        return {
          format: 'module',
          shortCircuit: true,
          source: [
            'export default {',
            '  __dstWasmModule: true,',
            '  onInstantiate() {',
            '    globalThis.__NANOEVAL_DST_ON_WASM__?.()',
            '  },',
            '}',
          ].join('\n'),
        }
      }
      if (url === 'dst://cloudflare-containers') {
        return {
          format: 'module',
          shortCircuit: true,
          source: [
            'export class Container {',
            '  constructor(ctx, env) { this.ctx = ctx; this.env = env }',
            '  async fetch() { return new Response(null, { status: 501 }) }',
            '  async destroy() {}',
            '}',
            'export function getContainer(ns, name) { return ns.getByName(name) }',
          ].join('\n'),
        }
      }
      return nextLoad(url, context)
    },
    resolve(specifier, context, nextResolve) {
      if (specifier === '@cloudflare/containers') {
        return { shortCircuit: true, url: 'dst://cloudflare-containers' }
      }
      if (specifier === 'cloudflare:workers') {
        return { shortCircuit: true, url: 'dst://cloudflare-workers' }
      }
      if (specifier.endsWith('.wasm')) {
        return { shortCircuit: true, url: 'dst://wasm-stub' }
      }
      return nextResolve(specifier, context)
    },
  })
  ;(globalThis as Record<string, unknown>)['__NANOEVAL_DST_ENV__'] = cloudflareEnvBox
}

export async function loadWorker(): Promise<{
  harness: HarnessExports
  sessions: SessionsExports
  worker: WorkerExports
}> {
  installEnvironmentHooks()
  loadedWorker ??= (async () => {
    const workerPath = '../../worker/index.ts'
    const harnessPath = '../../worker/Harness.ts'
    const sessionsPath = '../../worker/Sessions.ts'
    const [worker, harness, sessions] = await Promise.all([
      import(workerPath),
      import(harnessPath),
      import(sessionsPath),
    ])
    return {
      harness: harness as unknown as HarnessExports,
      sessions: sessions as unknown as SessionsExports,
      worker: worker as unknown as WorkerExports,
    }
  })()
  return loadedWorker
}

export type FaultConfig = {
  evictProbability?: number
  maxSubrequestDepth?: number
  maxSubrequestsPerInvocation?: number
  networkDropProbability?: number
  partition?: (from: string, to: string) => boolean
}

type PersistedDo = {
  alarmAt: number | null
  alarmTimerId: number | undefined
  db: DatabaseSync
  evictions: number
  fetches: number
  generation: number
  id: SimDoId
  instance: SimDoInstance | undefined
  namespace: string
  peakMemoryBytes: number
  wasmInstantiations: number
}

export type World = {
  chargeWasm(namespace: string, id: string): void
  readonly clock: Clock.Clock
  createEnv(overrides?: Record<string, unknown>): Record<string, unknown>
  evict(namespace: string, id: string): boolean
  evictAll(namespace?: string): number
  evictRandom(probability?: number): number
  readonly faults: FaultConfig
  fetchWorker(
    worker: WorkerExports['default'],
    input: { env: Record<string, unknown>; request: Request },
  ): Promise<Response>
  getDoDatabase(namespace: string, name: string): DatabaseSync | undefined
  getDoInstance(namespace: string, name: string): SimDoInstance | undefined
  getStats(namespace?: string): DoStats[]
  installFetch(handler: (request: Request) => Promise<Response>): () => void
  maxDepth(): number
  maxSubrequests(): number
  measureMemory(namespace: string, name: string): number
  namespace(name: string, ctor: SimDoClass): Record<string, unknown>
  readonly prng: Prng.Prng
  putBlob(bytes: Uint8Array): Promise<{ bytes: number; digest: string }>
  r2(): Record<string, unknown>
  recordViolation(message: string): void
  runInInvocation<T>(
    input: { kind: Invocation['rootKind']; target: string },
    work: () => Promise<T>,
  ): Promise<T>
  setFaults(patch: Partial<FaultConfig>): void
  totalSubrequests(): number
  readonly violations: string[]
  waitPending(): Promise<void>
}

function estimateInstanceMemory(instance: SimDoInstance, wasmCount: number): number {
  let bytes = 4 * 1024 * 1024 + wasmCount * wasmInstanceBytes
  const record = instance as Record<string, unknown>
  if (typeof record['blobCacheBytes'] === 'number') bytes += record['blobCacheBytes'] as number
  for (const field of ['cursors', 'driving', 'evidenced', 'specs', 'warmed']) {
    const value = record[field]
    if (value instanceof Map) bytes += value.size * 512
    else if (value instanceof Set) bytes += value.size * 256
  }
  return bytes
}

export function createWorld(options: {
  clock: Clock.Clock
  faults?: FaultConfig
  prng: Prng.Prng
}): World {
  const { clock, prng } = options
  const faults: FaultConfig = {
    evictProbability: 0,
    maxSubrequestDepth: defaultMaxSubrequestDepth,
    maxSubrequestsPerInvocation: defaultMaxSubrequestsPerInvocation,
    networkDropProbability: 0,
    ...options.faults,
  }
  const storage = new AsyncLocalStorage<{ actor: string; invocation: Invocation }>()
  const objects = new Map<string, PersistedDo>()
  const blobs = new Map<string, Uint8Array>()
  const violations: string[] = []
  const activeWaits = new Set<Promise<unknown>>()
  let invocationSeq = 1
  let maxDepthSeen = 0
  let maxSubrequestsSeen = 0
  let totalSubrequestsSeen = 0

  const recordViolation = (message: string): void => {
    if (!violations.includes(message)) violations.push(message)
  }

  const keyOf = (namespace: string, name: string) => namespace + ':' + name

  const makeId = (name: string): SimDoId => ({
    equals(other) {
      return other.toString() === name
    },
    name,
    toString() {
      return name
    },
  })

  const chargeSubrequest = (to: string): { depth: number; invocation: Invocation } => {
    totalSubrequestsSeen++
    const current = storage.getStore()
    if (!current) {
      const created: Invocation = {
        depth: 1,
        id: invocationSeq++,
        rootKind: 'fetch',
        rootTarget: to,
        subrequests: 1,
        waitUntil: [],
      }
      maxDepthSeen = Math.max(maxDepthSeen, 1)
      maxSubrequestsSeen = Math.max(maxSubrequestsSeen, 1)
      return { depth: 1, invocation: created }
    }
    const { invocation } = current
    invocation.subrequests++
    const nextDepth = invocation.depth + 1
    maxSubrequestsSeen = Math.max(maxSubrequestsSeen, invocation.subrequests)
    maxDepthSeen = Math.max(maxDepthSeen, nextDepth)
    const maxSubs = faults.maxSubrequestsPerInvocation ?? defaultMaxSubrequestsPerInvocation
    if (invocation.subrequests > maxSubs) {
      const error =
        'Too many subrequests in invocation ' +
        invocation.rootKind +
        '(' +
        invocation.rootTarget +
        '): ' +
        invocation.subrequests +
        ' > ' +
        maxSubs
      recordViolation(error)
      throw new Error(error)
    }
    const maxDepth = faults.maxSubrequestDepth ?? defaultMaxSubrequestDepth
    if (nextDepth > maxDepth) {
      const error =
        'Subrequest depth limit exceeded at ' +
        to +
        ' from ' +
        current.actor +
        ': depth ' +
        nextDepth +
        ' > ' +
        maxDepth
      recordViolation(error)
      throw new Error(error)
    }
    return { depth: nextDepth, invocation }
  }

  const runInInvocation = async <T>(
    input: { kind: Invocation['rootKind']; target: string },
    work: () => Promise<T>,
  ): Promise<T> => {
    const invocation: Invocation = {
      depth: 0,
      id: invocationSeq++,
      rootKind: input.kind,
      rootTarget: input.target,
      subrequests: 0,
      waitUntil: [],
    }
    return storage.run({ actor: input.target, invocation }, work)
  }

  const updateMemory = (record: PersistedDo): number => {
    const bytes = record.instance
      ? estimateInstanceMemory(record.instance, record.wasmInstantiations)
      : 0
    if (bytes > record.peakMemoryBytes) record.peakMemoryBytes = bytes
    if (bytes > maxIsolateBytes) {
      const error =
        'DO isolate OOM in ' +
        record.namespace +
        '/' +
        record.id.name +
        ': ' +
        Math.round(bytes / (1024 * 1024)) +
        ' MiB > 128 MiB'
      recordViolation(error)
      throw new Error(error)
    }
    if (record.namespace === 'RUNS' && record.wasmInstantiations > 0) {
      const error =
        'Run DO instantiated ' +
        record.wasmInstantiations +
        ' WASM runtime(s) in-process: ' +
        record.id.name
      recordViolation(error)
      throw new Error(error)
    }
    return bytes
  }

  const trackWaitUntil = (invocation: Invocation, promise: Promise<unknown>): void => {
    const wrapped = Promise.resolve(promise).catch(() => undefined)
    invocation.waitUntil.push(wrapped)
    activeWaits.add(wrapped)
    void wrapped.finally(() => activeWaits.delete(wrapped))
  }

  const ensureRecord = (namespace: string, name: string): PersistedDo => {
    const key = keyOf(namespace, name)
    let record = objects.get(key)
    if (!record) {
      record = {
        alarmAt: null,
        alarmTimerId: undefined,
        db: new DatabaseSync(':memory:'),
        evictions: 0,
        fetches: 0,
        generation: 1,
        id: makeId(name),
        instance: undefined,
        namespace,
        peakMemoryBytes: 0,
        wasmInstantiations: 0,
      }
      objects.set(key, record)
    }
    return record
  }

  const evictRecord = (record: PersistedDo): boolean => {
    if (!record.instance) return false
    record.instance = undefined
    record.generation++
    record.evictions++
    return true
  }

  const makeState = (
    record: PersistedDo,
    ctor: SimDoClass,
    getEnv: () => Record<string, unknown>,
  ): SimDoState => {
    const myGeneration = record.generation
    const assertAlive = (): void => {
      if (record.generation !== myGeneration) {
        throw Object.assign(
          new Error('DO isolate evicted: ' + record.namespace + '/' + record.id.name),
          {
            evicted: true,
            retryable: true,
          },
        )
      }
    }
    const sql = {
      exec(query: string, ...bindings: unknown[]): SimSqlCursor {
        assertAlive()
        const statement = record.db.prepare(query)
        const trimmed = query.trimStart().toUpperCase()
        if (
          trimmed.startsWith('SELECT') ||
          trimmed.startsWith('PRAGMA') ||
          trimmed.startsWith('WITH')
        ) {
          const rows = statement.all(...(bindings as never[])) as Record<string, unknown>[]
          return {
            one: () => rows[0]!,
            raw: () => rows.map((row) => Object.values(row)),
            toArray: () => rows,
          }
        }
        statement.run(...(bindings as never[]))
        return {
          one: () => ({}),
          raw: () => [],
          toArray: () => [],
        }
      },
    }

    const scheduleAlarm = (at: number): void => {
      if (record.alarmTimerId !== undefined) {
        clock.cancel(record.alarmTimerId)
        record.alarmTimerId = undefined
      }
      record.alarmAt = at
      record.alarmTimerId = clock.schedule(at, {
        callback: () => {
          record.alarmAt = null
          record.alarmTimerId = undefined
          const promise = runInInvocation(
            { kind: 'alarm', target: record.namespace + '/' + record.id.name },
            async () => {
              const live = instantiate(record, ctor, getEnv())
              if (typeof live.alarm === 'function') await live.alarm()
              updateMemory(record)
            },
          )
          const tracked = promise.catch(() => undefined)
          activeWaits.add(tracked)
          void tracked.finally(() => activeWaits.delete(tracked))
        },
        kind: 'alarm',
      })
    }

    return {
      getWebSockets: () => [],
      id: record.id,
      storage: {
        async deleteAlarm() {
          assertAlive()
          if (record.alarmTimerId !== undefined) {
            clock.cancel(record.alarmTimerId)
            record.alarmTimerId = undefined
          }
          record.alarmAt = null
        },
        async getAlarm() {
          assertAlive()
          return record.alarmAt
        },
        async setAlarm(at) {
          assertAlive()
          const timestamp = at instanceof Date ? at.getTime() : at
          scheduleAlarm(timestamp)
        },
        sql,
        transactionSync<T>(work: () => T): T {
          assertAlive()
          record.db.exec('BEGIN')
          try {
            const result = work()
            record.db.exec('COMMIT')
            return result
          } catch (error) {
            record.db.exec('ROLLBACK')
            throw error
          }
        },
      },
      waitUntil(promise) {
        const current = storage.getStore()
        if (current) trackWaitUntil(current.invocation, promise)
        else {
          const wrapped = Promise.resolve(promise).catch(() => undefined)
          activeWaits.add(wrapped)
          void wrapped.finally(() => activeWaits.delete(wrapped))
        }
      },
    }
  }

  let currentEnv: Record<string, unknown> = {}

  const instantiate = (
    record: PersistedDo,
    ctor: SimDoClass,
    env: Record<string, unknown>,
  ): SimDoInstance => {
    if (!record.instance) {
      record.instance = new ctor(
        makeState(record, ctor, () => currentEnv),
        env,
      )
      updateMemory(record)
    }
    return record.instance
  }

  const namespace = (nsName: string, ctor: SimDoClass): Record<string, unknown> => {
    const stubFor = (id: SimDoId): Record<string, unknown> => {
      const record = ensureRecord(nsName, id.name)
      const invoke = async <T>(work: (instance: SimDoInstance) => Promise<T>): Promise<T> => {
        const from = storage.getStore()?.actor ?? 'external'
        const to = nsName + '/' + id.name
        const { depth, invocation } = chargeSubrequest(to)
        if (faults.partition?.(from, to)) {
          throw Object.assign(new Error('network partition: ' + from + ' -> ' + to), {
            retryable: true,
          })
        }
        if (
          faults.evictProbability &&
          faults.evictProbability > 0 &&
          record.instance &&
          prng.bool(faults.evictProbability)
        ) {
          evictRecord(record)
        }
        record.fetches++
        const childInvocation: Invocation = {
          ...invocation,
          depth,
        }
        return storage.run({ actor: to, invocation: childInvocation }, async () => {
          const prevWasmHook = (globalThis as Record<string, unknown>)['__NANOEVAL_DST_ON_WASM__']
          ;(globalThis as Record<string, unknown>)['__NANOEVAL_DST_ON_WASM__'] = () => {
            record.wasmInstantiations++
            updateMemory(record)
          }
          try {
            const live = instantiate(record, ctor, currentEnv)
            const result = await work(live)
            invocation.subrequests = Math.max(invocation.subrequests, childInvocation.subrequests)
            updateMemory(record)
            return result
          } finally {
            ;(globalThis as Record<string, unknown>)['__NANOEVAL_DST_ON_WASM__'] = prevWasmHook
          }
        })
      }

      return new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'then' || typeof prop === 'symbol') return undefined
            if (prop === 'id') return id
            if (prop === 'fetch') {
              return (input: RequestInfo | URL, init?: RequestInit) => {
                const request =
                  input instanceof Request
                    ? input
                    : new Request(
                        String(input),
                        init && init.body !== undefined && init.body !== null
                          ? ({ ...init, duplex: 'half' } as RequestInit)
                          : init,
                      )
                return invoke(async (instance) => {
                  if (typeof instance.fetch !== 'function')
                    throw new Error(nsName + ' has no fetch handler')
                  return instance.fetch(request)
                })
              }
            }
            if (typeof prop === 'string') {
              return (...args: unknown[]) =>
                invoke(async (instance) => {
                  const fn = (instance as Record<string, unknown>)[prop]
                  if (typeof fn !== 'function')
                    throw new Error(nsName + ' has no RPC method ' + prop)
                  return (fn as (...callArgs: unknown[]) => Promise<unknown>).apply(instance, args)
                })
            }
            return undefined
          },
        },
      )
    }

    return {
      get: (id: SimDoId) => stubFor(id),
      getByName: (name: string) => stubFor(makeId(name)),
      idFromName: (name: string) => makeId(name),
      idFromString: (name: string) => makeId(name),
      jurisdiction: () => namespace(nsName, ctor),
      newUniqueId: () => makeId(prng.uuid()),
    }
  }

  const r2 = (): Record<string, unknown> => ({
    async get(key: string, options?: { range?: { length?: number; offset?: number } }) {
      chargeSubrequest('R2/' + key)
      const data = blobs.get(key)
      if (!data) return null
      const offset = options?.range?.offset ?? 0
      if (offset < 0 || offset > data.byteLength) throw new Error('range out of bounds')
      const slice = data.subarray(offset)
      return {
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(slice))
            controller.close()
          },
        }),
        key,
        size: data.byteLength,
      }
    },
    async head(key: string) {
      chargeSubrequest('R2/' + key)
      const data = blobs.get(key)
      return data ? { key, size: data.byteLength } : null
    },
    async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | string | null) {
      chargeSubrequest('R2/' + key)
      let bytes: Uint8Array
      if (body === null) bytes = new Uint8Array()
      else if (typeof body === 'string') bytes = new TextEncoder().encode(body)
      else if (body instanceof Uint8Array) bytes = new Uint8Array(body)
      else {
        const reader = body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        for (;;) {
          const read = await reader.read()
          if (read.done) break
          chunks.push(read.value)
          total += read.value.byteLength
        }
        bytes = new Uint8Array(total)
        let cursor = 0
        for (const chunk of chunks) {
          bytes.set(chunk, cursor)
          cursor += chunk.byteLength
        }
      }
      blobs.set(key, bytes)
      return { key, size: bytes.byteLength }
    },
  })

  const putBlob = async (bytes: Uint8Array): Promise<{ bytes: number; digest: string }> => {
    const hash = Crypto.createHash('sha256').update(bytes).digest('hex')
    blobs.set(hash, new Uint8Array(bytes))
    return { bytes: bytes.byteLength, digest: hash }
  }

  const createEnv = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
    const env: Record<string, unknown> = {
      ACCESS_TOKEN: 'dst-access-token',
      BLOBS: r2(),
      EVENT_COALESCE_MS: '10',
      EVENT_PAGE_SIZE: '64',
      EVENT_STREAM_KEEPALIVE_MS: '5000',
      EVENT_TAIL_BYTES: '4194304',
      HAND_LIST_MS: '25',
      HOLD_MS: '1000',
      MODEL_AUTH: 'api_key',
      MODEL_SOCKET_LINGER_MS: '5000',
      PLAN_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      RECOVERY_BACKOFF_MS: '60000',
      RECOVERY_DELAY_MS: '500',
      REMOTE_MAX_FRAME_BYTES: '1048576',
      REMOTE_TIMEOUT_MS: '1000',
      RUNTIME_MEMORY_BUDGET_BYTES: '67108864',
      TICK_MS: '200',
      ...overrides,
    }
    currentEnv = env
    Object.assign(cloudflareEnvBox, env)
    return env
  }

  const fetchWorker = async (
    worker: WorkerExports['default'],
    input: { env: Record<string, unknown>; request: Request },
  ): Promise<Response> => {
    currentEnv = input.env
    const pathname = new URL(input.request.url).pathname
    return runInInvocation({ kind: 'fetch', target: 'worker:' + pathname }, async () => {
      const current = storage.getStore()!
      return worker.fetch(input.request, input.env, {
        waitUntil: (promise) => trackWaitUntil(current.invocation, promise),
      })
    })
  }

  const installFetch = (handler: (request: Request) => Promise<Response>): (() => void) => {
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request
          ? input
          : new Request(
              String(input),
              init && init.body !== undefined && init.body !== null
                ? ({ ...init, duplex: 'half' } as RequestInit)
                : init,
            )
      chargeSubrequest('http:' + new URL(request.url).origin)
      if (faults.networkDropProbability && prng.bool(faults.networkDropProbability)) {
        throw new Error('simulated network drop for ' + request.url)
      }
      return handler(request)
    }) as typeof fetch
    return () => {
      globalThis.fetch = original
    }
  }

  const evict = (nsName: string, name: string): boolean => {
    const record = objects.get(keyOf(nsName, name))
    return record ? evictRecord(record) : false
  }

  const evictAll = (nsName?: string): number => {
    let count = 0
    for (const record of objects.values()) {
      if (nsName && record.namespace !== nsName) continue
      if (evictRecord(record)) count++
    }
    return count
  }

  const evictRandom = (probability = 0.2): number => {
    let count = 0
    for (const record of objects.values()) {
      if (record.instance && prng.bool(probability) && evictRecord(record)) count++
    }
    return count
  }

  const chargeWasm = (nsName: string, name: string): void => {
    const record = ensureRecord(nsName, name)
    record.wasmInstantiations++
    updateMemory(record)
  }

  const getDoDatabase = (nsName: string, name: string): DatabaseSync | undefined =>
    objects.get(keyOf(nsName, name))?.db

  const getDoInstance = (nsName: string, name: string): SimDoInstance | undefined =>
    objects.get(keyOf(nsName, name))?.instance

  const measureMemory = (nsName: string, name: string): number => {
    const record = objects.get(keyOf(nsName, name))
    return record ? updateMemory(record) : 0
  }

  const getStats = (nsName?: string): DoStats[] =>
    [...objects.values()]
      .filter((record) => !nsName || record.namespace === nsName)
      .map((record) => ({
        evictions: record.evictions,
        fetches: record.fetches,
        id: record.id.name,
        namespace: record.namespace,
        peakMemoryBytes: record.peakMemoryBytes,
        wasmInstantiations: record.wasmInstantiations,
      }))

  const waitPending = async (): Promise<void> => {
    for (let round = 0; round < 20; round++) {
      await clock.drain()
      if (activeWaits.size === 0) break
      await Promise.race([Promise.all(activeWaits), clock.drain(4)])
    }
  }

  return {
    chargeWasm,
    clock,
    createEnv,
    evict,
    evictAll,
    evictRandom,
    faults,
    fetchWorker,
    getDoDatabase,
    getDoInstance,
    getStats,
    installFetch,
    maxDepth: () => maxDepthSeen,
    maxSubrequests: () => maxSubrequestsSeen,
    measureMemory,
    namespace,
    prng,
    putBlob,
    r2,
    recordViolation,
    runInInvocation,
    setFaults: (patch) => Object.assign(faults, patch),
    totalSubrequests: () => totalSubrequestsSeen,
    violations,
    waitPending,
  }
}
