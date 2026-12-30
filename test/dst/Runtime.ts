import { AsyncLocalStorage } from 'node:async_hooks'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Module from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type * as Clock from './Clock.ts'
import * as Prng from './Prng.ts'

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
  modelFetches: number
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
  raw(): IterableIterator<unknown[]>
  rowsRead: number
  rowsWritten: number
  [Symbol.iterator](): IterableIterator<Record<string, unknown>>
  toArray(): Record<string, unknown>[]
}

export type SimStorage = {
  deleteAlarm(): Promise<void>
  deleteAll(): Promise<void>
  getAlarm(): Promise<number | null>
  setAlarm(at: Date | number): Promise<void>
  sql: {
    readonly databaseSize?: number
    exec(query: string, ...bindings: unknown[]): SimSqlCursor
  }
  transactionSync<T>(work: () => T): T
}

export type SimDoState = {
  acceptWebSocket?(ws: unknown, tags?: string[]): void
  blockConcurrencyWhile?<T>(work: () => Promise<T>): Promise<T>
  getWebSockets(tag?: string): unknown[]
  readonly id: SimDoId
  setWebSocketAutoResponse?(pair?: unknown): void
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
  events(env: Record<string, unknown>, name: string, requestId: string): Promise<unknown[]>
  hands(env: Record<string, unknown>, name: string): Promise<readonly string[]>
  submit(
    env: Record<string, unknown>,
    name: string,
    turn: Record<string, unknown>,
  ): Promise<{ error?: string; ok?: { message?: string }; request_id: string; status: string }>
  turn(
    env: Record<string, unknown>,
    name: string,
    requestId: string,
  ): Promise<{ error?: string; ok?: { message?: string }; request_id: string; status: string }>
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
  workspace(env: Record<string, unknown>): Record<string, unknown>
}

export type SessionsExports = {
  egress?: (env: Record<string, unknown>) => { fetch(request: Request): Promise<Response> }
}

const cloudflareEnvBox: Record<string, unknown> = {}

let hooksInstalled = false
let loadedWorker:
  | Promise<{ harness: HarnessExports; sessions: SessionsExports; worker: WorkerExports }>
  | undefined

const realMathRandom = Math.random
const realGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto)
const realRandomUuid = globalThis.crypto.randomUUID.bind(globalThis.crypto)
const realWasmInstantiate = WebAssembly.instantiate.bind(WebAssembly)
const RealWasmInstance = WebAssembly.Instance
const wasmHookStorage = new AsyncLocalStorage<{ onWasm?: () => void }>()

function fillDeterministicBytes(prng: Prng.Prng, view: ArrayBufferView): void {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = prng.int(0, 255)
  }
}

function installDeterministicRngHooks(): void {
  Math.random = () => {
    const prng = (globalThis as Record<string, unknown>)['__NANOEVAL_DST_PRNG__'] as
      | Prng.Prng
      | undefined
    return prng ? prng.next() : realMathRandom()
  }
  Object.defineProperty(globalThis.crypto, 'getRandomValues', {
    configurable: true,
    value: <T extends ArrayBufferView | null>(array: T): T => {
      const prng = (globalThis as Record<string, unknown>)['__NANOEVAL_DST_PRNG__'] as
        | Prng.Prng
        | undefined
      if (!prng || array === null) return realGetRandomValues(array as never) as T
      fillDeterministicBytes(prng, array)
      return array
    },
    writable: true,
  })
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: (): `${string}-${string}-${string}-${string}-${string}` => {
      const prng = (globalThis as Record<string, unknown>)['__NANOEVAL_DST_PRNG__'] as
        | Prng.Prng
        | undefined
      return prng
        ? (prng.uuid() as `${string}-${string}-${string}-${string}-${string}`)
        : realRandomUuid()
    },
    writable: true,
  })
}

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

  // Replace async libuv-threadpool crypto.subtle.digest with deterministic microtask Node crypto hash
  // so concurrent DO requests never race on OS worker-thread completion order.
  const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle)
  globalThis.crypto.subtle.digest = (async (
    algorithm: AlgorithmIdentifier,
    data: BufferSource,
  ): Promise<ArrayBuffer> => {
    const name =
      typeof algorithm === 'string'
        ? algorithm.toUpperCase()
        : String(algorithm?.name ?? '').toUpperCase()
    const nodeAlg =
      name === 'SHA-256'
        ? 'sha256'
        : name === 'SHA-384'
          ? 'sha384'
          : name === 'SHA-512'
            ? 'sha512'
            : name === 'SHA-1'
              ? 'sha1'
              : null
    if (!nodeAlg) return realDigest(algorithm, data)
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data)
    const buf = Crypto.createHash(nodeAlg).update(view).digest()
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  }) as typeof globalThis.crypto.subtle.digest

  // Also make HMAC-SHA256 importKey/sign synchronous microtasks so Run.modelToken never races on
  // libuv threadpool completion order across concurrent attempts.
  const realImportKey = globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle)
  const realSign = globalThis.crypto.subtle.sign.bind(globalThis.crypto.subtle)
  const hmacKeys = new WeakMap<object, Uint8Array>()
  globalThis.crypto.subtle.importKey = (async (
    format: KeyFormat,
    keyData: BufferSource | JsonWebKey,
    algorithm: AlgorithmIdentifier | HmacImportParams | EcKeyImportParams | RsaHashedImportParams,
    extractable: boolean,
    keyUsages: readonly KeyUsage[],
  ): Promise<CryptoKey> => {
    const algName =
      typeof algorithm === 'string'
        ? algorithm.toUpperCase()
        : String((algorithm as { name?: string })?.name ?? '').toUpperCase()
    const hashAlg =
      typeof algorithm === 'object' && algorithm !== null && 'hash' in algorithm
        ? typeof algorithm.hash === 'string'
          ? algorithm.hash.toUpperCase()
          : String((algorithm.hash as { name?: string })?.name ?? '').toUpperCase()
        : ''
    if (
      format === 'raw' &&
      algName === 'HMAC' &&
      hashAlg === 'SHA-256' &&
      keyUsages.every((u) => u === 'sign') &&
      (ArrayBuffer.isView(keyData) || keyData instanceof ArrayBuffer)
    ) {
      const bytes = ArrayBuffer.isView(keyData)
        ? new Uint8Array(keyData.buffer, keyData.byteOffset, keyData.byteLength).slice()
        : new Uint8Array(keyData).slice()
      const fakeKey = {
        algorithm,
        extractable,
        type: 'secret',
        usages: [...keyUsages],
      } as unknown as CryptoKey
      hmacKeys.set(fakeKey, bytes)
      return fakeKey
    }
    return realImportKey(
      format as never,
      keyData as never,
      algorithm as never,
      extractable,
      keyUsages as KeyUsage[],
    )
  }) as typeof globalThis.crypto.subtle.importKey
  globalThis.crypto.subtle.sign = (async (
    algorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams,
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer> => {
    const rawKey = hmacKeys.get(key as unknown as object)
    if (rawKey) {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data)
      const buf = Crypto.createHmac('sha256', rawKey).update(view).digest()
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    }
    return realSign(algorithm, key, data)
  }) as typeof globalThis.crypto.subtle.sign

  if (typeof (globalThis as Record<string, unknown>)['IdentityTransformStream'] === 'undefined') {
    ;(globalThis as Record<string, unknown>)['IdentityTransformStream'] = TransformStream
  }

  installDeterministicRngHooks()

  WebAssembly.instantiate = ((...args: unknown[]) => {
    wasmHookStorage.getStore()?.onWasm?.()
    return (realWasmInstantiate as (...callArgs: unknown[]) => Promise<unknown>)(...args)
  }) as typeof WebAssembly.instantiate
  WebAssembly.Instance = class DstWasmInstance extends RealWasmInstance {
    constructor(module: WebAssembly.Module, importObject?: WebAssembly.Imports) {
      wasmHookStorage.getStore()?.onWasm?.()
      super(module, importObject)
    }
  } as typeof WebAssembly.Instance

  const NativeRequest = globalThis.Request
  if (!('WebSocketRequestResponsePair' in globalThis)) {
    ;(globalThis as Record<string, unknown>).WebSocketRequestResponsePair =
      class DstWebSocketRequestResponsePair {
        readonly request: string
        readonly response: string
        constructor(request: string, response: string) {
          this.request = request
          this.response = response
        }
      }
  }
  globalThis.Request = class DstRequest extends NativeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      if (init instanceof NativeRequest) {
        super(input, {
          headers: init.headers,
          method: init.method,
          ...(init.body !== null ? { body: init.body, duplex: 'half' } : {}),
        } as RequestInit)
      } else if (init && init.body !== undefined && init.body !== null && !('duplex' in init)) {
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
            'export class RpcTarget {}',
            'export class WorkerEntrypoint {',
            '  constructor(ctx, env) {',
            '    this.ctx = ctx',
            '    this.env = env',
            '  }',
            '}',
            'export const env = globalThis.__NANOEVAL_DST_ENV__ ?? {}',
          ].join('\n'),
        }
      }
      if (url.endsWith('.wasm') && url.startsWith('file:')) {
        const wasmPath = fileURLToPath(url)
        if (Fs.existsSync(wasmPath)) {
          return {
            format: 'module',
            shortCircuit: true,
            source: [
              "import * as Fs from 'node:fs'",
              'export default new WebAssembly.Module(Fs.readFileSync(' +
                JSON.stringify(wasmPath) +
                '))',
            ].join('\n'),
          }
        }
        return {
          format: 'module',
          shortCircuit: true,
          source: 'export default {}',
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
      if (specifier === 'nanocode-ts/nanocode_wasm_front.wasm')
        return nextResolve('nanocode-ts/nanocode_wasm.wasm', context)
      if (specifier === 'cloudflare:workers') {
        return { shortCircuit: true, url: 'dst://cloudflare-workers' }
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
  modelFetches: number
  namespace: string
  peakMemoryBytes: number
  txDepth: number
  wasmInstantiations: number
}

export type World = {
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
  installDeterminism(rngPrng?: Prng.Prng): () => void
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
  selfService(
    handler: (
      request: Request,
      ctx: { waitUntil(promise: Promise<unknown>): void },
    ) => Promise<Response>,
  ): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> }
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
  const cryptoPrng = Prng.create(prng.int(1, 0x7fffffff) ^ 0x51a7c3d1)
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
    if (
      (record.namespace === 'RUNS' ||
        record.namespace === 'SESSIONS' ||
        record.namespace === 'WORKSPACES') &&
      record.wasmInstantiations > 0
    ) {
      const error =
        record.namespace +
        ' DO instantiated ' +
        record.wasmInstantiations +
        ' WASM runtime(s) in-process: ' +
        record.id.name
      recordViolation(error)
      throw new Error(error)
    }
    return bytes
  }

  const reportBackgroundError = (where: string, error: unknown): void => {
    const err = error as { evicted?: boolean; message?: string; retryable?: boolean } | null
    if (err && (err.evicted === true || err.retryable === true)) return
    const msg = error instanceof Error ? error.message : String(error)
    if (
      msg.includes('Too many subrequests') ||
      msg.includes('Subrequest depth limit exceeded') ||
      msg.includes('DO isolate OOM') ||
      msg.includes('WASM runtime') ||
      msg.includes('model fetch') ||
      msg.includes('SELF') ||
      msg.includes('in-process')
    ) {
      recordViolation(where + ': ' + msg)
    }
  }

  const trackWaitUntil = (invocation: Invocation, promise: Promise<unknown>): void => {
    const wrapped = Promise.resolve(promise).catch((error) =>
      reportBackgroundError('waitUntil', error),
    )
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
        modelFetches: 0,
        namespace,
        peakMemoryBytes: 0,
        txDepth: 0,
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
    const normalizeCell = (value: unknown): unknown =>
      value instanceof Uint8Array
        ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
        : value
    const normalizeRow = (row: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(row)) out[key] = normalizeCell(value)
      return out
    }
    const sql = {
      get databaseSize(): number {
        return 0
      },
      exec(query: string, ...bindings: unknown[]): SimSqlCursor {
        assertAlive()
        const statement = record.db.prepare(query)
        const normalized = bindings.map((value) => {
          if (value instanceof ArrayBuffer) return new Uint8Array(value)
          if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) {
            return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          }
          return value
        })
        const trimmed = query.trimStart().toUpperCase()
        if (
          trimmed.startsWith('SELECT') ||
          trimmed.startsWith('PRAGMA') ||
          trimmed.startsWith('WITH') ||
          trimmed.includes(' RETURNING ')
        ) {
          const rows = (statement.all(...(normalized as never[])) as Record<string, unknown>[]).map(
            normalizeRow,
          )
          return {
            one: () => rows[0]!,
            raw: () => rows.map((row) => Object.values(row)).values(),
            rowsRead: rows.length,
            rowsWritten: trimmed.includes(' RETURNING ') ? rows.length : 0,
            [Symbol.iterator]: () => rows.values(),
            toArray: () => rows,
          }
        }
        const info = statement.run(...(normalized as never[]))
        return {
          one: () => ({}),
          raw: () => ([] as unknown[][]).values(),
          rowsRead: 0,
          rowsWritten: Number(info.changes ?? 0),
          [Symbol.iterator]: () => ([] as Record<string, unknown>[]).values(),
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
            () =>
              wasmHookStorage.run(
                {
                  onWasm: () => {
                    record.wasmInstantiations++
                    updateMemory(record)
                  },
                },
                async () => {
                  const live = instantiate(record, ctor, getEnv())
                  if (typeof live.alarm === 'function') await live.alarm()
                  updateMemory(record)
                },
              ),
          )
          const tracked = promise.catch((error) => {
            const err = error as { evicted?: boolean; retryable?: boolean } | null
            if (
              err &&
              (err.evicted === true || err.retryable === true) &&
              record.alarmAt === null
            ) {
              // Cloudflare Durable Objects provide at-least-once alarm delivery across isolate evictions.
              scheduleAlarm(clock.now() + 100)
              return
            }
            reportBackgroundError('alarm(' + record.namespace + '/' + record.id.name + ')', error)
          })
          activeWaits.add(tracked)
          void tracked.finally(() => activeWaits.delete(tracked))
        },
        kind: 'alarm',
      })
    }

    return {
      acceptWebSocket: () => {},
      blockConcurrencyWhile: async <T>(work: () => Promise<T>): Promise<T> => work(),
      getWebSockets: () => [],
      id: record.id,
      setWebSocketAutoResponse: () => {},
      storage: {
        async deleteAlarm() {
          assertAlive()
          if (record.alarmTimerId !== undefined) {
            clock.cancel(record.alarmTimerId)
            record.alarmTimerId = undefined
          }
          record.alarmAt = null
        },
        async deleteAll() {
          assertAlive()
          if (record.alarmTimerId !== undefined) {
            clock.cancel(record.alarmTimerId)
            record.alarmTimerId = undefined
          }
          record.alarmAt = null
          const tables = record.db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .all() as { name: string }[]
          for (const row of tables) {
            record.db.exec('DROP TABLE IF EXISTS "' + row.name.replaceAll('"', '""') + '"')
          }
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
          const nested = record.txDepth > 0
          const savepoint = 'dst_sp_' + record.txDepth
          record.txDepth++
          record.db.exec(nested ? 'SAVEPOINT ' + savepoint : 'BEGIN')
          try {
            const result = work()
            record.db.exec(nested ? 'RELEASE SAVEPOINT ' + savepoint : 'COMMIT')
            return result
          } catch (error) {
            record.db.exec(
              nested
                ? 'ROLLBACK TO SAVEPOINT ' + savepoint + '; RELEASE SAVEPOINT ' + savepoint
                : 'ROLLBACK',
            )
            throw error
          } finally {
            record.txDepth--
          }
        },
      },
      waitUntil(promise) {
        const current = storage.getStore()
        if (current) trackWaitUntil(current.invocation, promise)
        else {
          const wrapped = Promise.resolve(promise).catch((error) =>
            reportBackgroundError('waitUntil(detached)', error),
          )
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
        // Each target DO isolate gets its own subrequest budget while preserving hop depth.
        const childInvocation: Invocation = {
          depth,
          id: invocationSeq++,
          rootKind: invocation.rootKind,
          rootTarget: to,
          subrequests: 0,
          waitUntil: [],
        }
        return storage.run({ actor: to, invocation: childInvocation }, () =>
          wasmHookStorage.run(
            {
              onWasm: () => {
                record.wasmInstantiations++
                updateMemory(record)
              },
            },
            async () => {
              const live = instantiate(record, ctor, currentEnv)
              const result = await work(live)
              updateMemory(record)
              return result
            },
          ),
        )
      }

      return new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'then' || typeof prop === 'symbol') return undefined
            if (prop === 'id') return id
            if (prop === 'fetch') {
              return (input: RequestInfo | URL, init?: RequestInit) => {
                const from = storage.getStore()?.actor ?? 'external'
                const request =
                  input instanceof Request
                    ? input
                    : new Request(
                        String(input),
                        init && init.body !== undefined && init.body !== null
                          ? ({ ...init, duplex: 'half' } as RequestInit)
                          : init,
                      )
                if (
                  from.startsWith('RUNS/') &&
                  (nsName === 'SESSIONS' || nsName === 'WORKSPACES')
                ) {
                  const pathname = new URL(request.url).pathname
                  const allowedWorkspace =
                    nsName === 'WORKSPACES' && pathname.startsWith('/nanoeval/workspace/')
                  const allowedDelete = pathname === '/internal/delete'
                  const allowedTelemetry = pathname === '/internal/nanoeval-telemetry'
                  if (!allowedWorkspace && !allowedDelete && !allowedTelemetry) {
                    const violation =
                      'Run DO called ' +
                      nsName +
                      ' directly instead of via SELF Worker binding: ' +
                      pathname
                    recordViolation(violation)
                    return Promise.reject(new Error(violation))
                  }
                }
                return invoke(async (instance) => {
                  if (typeof instance.fetch !== 'function')
                    throw new Error(nsName + ' has no fetch handler')
                  return instance.fetch(request)
                })
              }
            }
            if (typeof prop === 'string') {
              return (...args: unknown[]) => {
                const from = storage.getStore()?.actor ?? 'external'
                if (
                  from.startsWith('RUNS/') &&
                  (nsName === 'SESSIONS' || nsName === 'WORKSPACES')
                ) {
                  const violation =
                    'Run DO executed session harness in-process (invoked RPC ' +
                    nsName +
                    '.' +
                    prop +
                    ' from ' +
                    from +
                    ')'
                  recordViolation(violation)
                }
                return invoke(async (instance) => {
                  const fn = (instance as Record<string, unknown>)[prop]
                  if (typeof fn !== 'function')
                    throw new Error(nsName + ' has no RPC method ' + prop)
                  return (fn as (...callArgs: unknown[]) => Promise<unknown>).apply(instance, args)
                })
              }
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
    return runInInvocation({ kind: 'fetch', target: 'worker:' + pathname }, () =>
      wasmHookStorage.run({ onWasm: undefined }, async () => {
        const current = storage.getStore()!
        return worker.fetch(input.request, input.env, {
          waitUntil: (promise) => trackWaitUntil(current.invocation, promise),
        })
      }),
    )
  }

  const selfService = (
    handler: (
      request: Request,
      ctx: { waitUntil(promise: Promise<unknown>): void },
    ) => Promise<Response>,
  ): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } => ({
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const request =
        input instanceof Request
          ? input
          : new Request(
              String(input),
              init && init.body !== undefined && init.body !== null
                ? ({ ...init, duplex: 'half' } as RequestInit)
                : init,
            )
      const pathname = new URL(request.url).pathname
      const to = 'worker:' + pathname
      const { depth, invocation } = chargeSubrequest(to)
      const childInvocation: Invocation = {
        depth,
        id: invocationSeq++,
        rootKind: invocation.rootKind,
        rootTarget: to,
        subrequests: 0,
        waitUntil: [],
      }
      return storage.run({ actor: to, invocation: childInvocation }, () =>
        wasmHookStorage.run({ onWasm: undefined }, () =>
          handler(request, {
            waitUntil: (promise) => trackWaitUntil(childInvocation, promise),
          }),
        ),
      )
    },
  })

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
      const actor = storage.getStore()?.actor ?? ''
      if (
        actor.startsWith('RUNS/') ||
        actor.startsWith('SESSIONS/') ||
        actor.startsWith('WORKSPACES/')
      ) {
        const slash = actor.indexOf('/')
        const record = ensureRecord(actor.slice(0, slash), actor.slice(slash + 1))
        record.modelFetches++
        const violation = 'DO ' + actor + ' made external model fetch directly: ' + request.url
        recordViolation(violation)
        throw new Error(violation)
      }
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
        modelFetches: record.modelFetches,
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
    installDeterminism(rngPrng = cryptoPrng) {
      const prev = (globalThis as Record<string, unknown>)['__NANOEVAL_DST_PRNG__']
      ;(globalThis as Record<string, unknown>)['__NANOEVAL_DST_PRNG__'] = rngPrng
      return () => {
        ;(globalThis as Record<string, unknown>)['__NANOEVAL_DST_PRNG__'] = prev
      }
    },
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
    selfService,
    setFaults: (patch) => Object.assign(faults, patch),
    totalSubrequests: () => totalSubrequestsSeen,
    violations,
    waitPending,
  }
}
