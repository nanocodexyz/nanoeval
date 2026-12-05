import * as Proxy from '../src/Proxy.ts'

export type Variables = {
  CHATGPT_RELAY?: Namespace
  CHATGPT_RELAY_INSTANCES?: string
  CHATGPT_RELAY_TIMEOUT_MS?: string
  CHATGPT_RELAY_URL?: string
  PLAN_SECRET?: string
}

export type Namespace = {
  get(id: never): { fetch(request: Request): Promise<Response> }
  idFromName(name: string): unknown
}

export type Health = {
  failures: number
  probing: boolean
  unhealthyUntil: number
}

export type Pool = Map<string, Health>

export type Options = {
  baseBackoffMs?: number
  env: Variables
  key: string
  maxBackoffMs?: number
  now?: () => number
  pool?: Pool
  timeoutMs?: number
}

export type GuardianOptions = {
  cooldownMs?: number
  destroy(): Promise<void>
  failureThreshold?: number
  now?: () => number
  waitUntil(promise: Promise<unknown>): void
}

export const defaultBaseBackoffMs = 5_000

export const defaultMaxBackoffMs = 300_000

export const defaultRecycleCooldownMs = 10_000

export const defaultRecycleThreshold = 2

export const errorHeader = 'x-nanoeval-relay-error'

export const most = 64

export const origin = 'http://relay.internal'

const defaultPool: Pool = new Map()

const containerErrorMarkers = [
  'container is taking too long to accept the connection',
  'container suddenly disconnected',
  'error proxying request to container:',
  'failed to start container:',
  'there is no container instance available',
  'you are requesting too many containers per second',
]

const immediateRecycleMarkers = [
  'container is taking too long to accept the connection',
  'network connection lost',
]

const nonRecyclableMarkers = [
  'there is no container instance available',
  'you are requesting too many containers per second',
]

function hash(key: string): number {
  let value = 0x811c9dc5
  for (let index = 0; index < key.length; index++)
    value = Math.imul(value ^ key.charCodeAt(index), 0x01000193) >>> 0
  return value
}

export function bound(env: Variables): boolean {
  return !env.CHATGPT_RELAY_URL && env.CHATGPT_RELAY !== undefined
}

export function instances(env: Variables): number {
  const count = Number(env.CHATGPT_RELAY_INSTANCES ?? 1)
  return Number.isInteger(count) && count > 0 ? Math.min(count, most) : 1
}

export function name(env: Variables, key: string): string {
  return 'relay-' + (hash(key) % instances(env))
}

export function reset(pool: Pool = defaultPool): void {
  pool.clear()
}

export function containerFailure(status: number, body: string): boolean {
  if (status !== 429 && status !== 500 && status !== 503) return false
  const lower = body.toLowerCase()
  return containerErrorMarkers.some((marker) => lower.includes(marker))
}

function shouldRecycle(input: { body: string; failures: number; threshold: number }): boolean {
  const lower = input.body.toLowerCase()
  if (nonRecyclableMarkers.some((marker) => lower.includes(marker))) return false
  return (
    input.failures >= input.threshold ||
    immediateRecycleMarkers.some((marker) => lower.includes(marker))
  )
}

export function guardian(
  options: GuardianOptions,
): (request: Request, next: (request: Request) => Promise<Response>) => Promise<Response> {
  const clock = options.now ?? Date.now
  const cooldownMs = options.cooldownMs ?? defaultRecycleCooldownMs
  const threshold = options.failureThreshold ?? defaultRecycleThreshold
  let consecutiveFailures = 0
  let lastRecycleAt = -Infinity
  let recycling: Promise<void> | undefined

  const recycle = () => {
    const now = clock()
    if (recycling || now - lastRecycleAt < cooldownMs) return
    lastRecycleAt = now
    recycling = Promise.resolve()
      .then(() => options.destroy())
      .catch(() => undefined)
      .finally(() => {
        recycling = undefined
      })
    options.waitUntil(recycling)
  }

  return async (request, next) => {
    let response: Response
    try {
      response = await next(request)
    } catch (error) {
      if (request.signal?.aborted) throw error
      consecutiveFailures = 0
      recycle()
      const message = error instanceof Error ? error.message : String(error)
      return new Response('Error proxying request to container: ' + message, {
        headers: { [errorHeader]: 'container' },
        status: 500,
      })
    }
    const hasSocket =
      'webSocket' in response && (response as { webSocket?: unknown }).webSocket != null
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (
      hasSocket ||
      (response.status !== 429 && response.status !== 500 && response.status !== 503) ||
      contentType.includes('application/json') ||
      contentType.includes('text/event-stream')
    ) {
      consecutiveFailures = 0
      return response
    }
    const body = await response.text()
    if (!containerFailure(response.status, body)) {
      consecutiveFailures = 0
      return new Response(body, { headers: response.headers, status: response.status })
    }
    consecutiveFailures++
    if (shouldRecycle({ body, failures: consecutiveFailures, threshold })) {
      consecutiveFailures = 0
      recycle()
    }
    const headers = new Headers(response.headers)
    headers.set(errorHeader, 'container')
    return new Response(body, { headers, status: response.status })
  }
}

function configuredTimeoutMs(env: Variables, explicit?: number): number | undefined {
  const value =
    explicit ?? (env.CHATGPT_RELAY_TIMEOUT_MS ? Number(env.CHATGPT_RELAY_TIMEOUT_MS) : undefined)
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
}

function backoffMs(input: {
  baseBackoffMs: number
  failures: number
  maxBackoffMs: number
}): number {
  const exponent = Math.min(Math.max(input.failures - 1, 0), 16)
  return Math.min(input.maxBackoffMs, input.baseBackoffMs * 2 ** exponent)
}

function markUnhealthy(input: {
  baseBackoffMs: number
  maxBackoffMs: number
  now: number
  pool: Pool
  target: string
}): void {
  const previous = input.pool.get(input.target)?.failures ?? 0
  const failures = previous + 1
  const delay = backoffMs({
    baseBackoffMs: input.baseBackoffMs,
    failures,
    maxBackoffMs: input.maxBackoffMs,
  })
  input.pool.set(input.target, {
    failures,
    probing: false,
    unhealthyUntil: input.now + delay,
  })
}

function order(input: { env: Variables; key: string; now: number; pool: Pool }): string[] {
  const count = instances(input.env)
  const start = hash(input.key) % count
  const ready: string[] = []
  const cooling: { name: string; offset: number; until: number }[] = []
  for (let offset = 0; offset < count; offset++) {
    const candidate = 'relay-' + ((start + offset) % count)
    const entry = input.pool.get(candidate)
    if (!entry || (input.now >= entry.unhealthyUntil && !entry.probing)) {
      ready.push(candidate)
    } else {
      cooling.push({ name: candidate, offset, until: entry.unhealthyUntil })
    }
  }
  cooling.sort((left, right) => left.until - right.until || left.offset - right.offset)
  return [...ready, ...cooling.map((item) => item.name)]
}

function retryableResponse(response: Response): boolean {
  return response.status >= 500 || response.headers.get(errorHeader) === 'container'
}

async function sendAttempt(input: {
  body: ArrayBuffer | undefined
  headers: Headers
  method: string
  namespace: Namespace
  signal: AbortSignal | undefined
  target: string
  timeoutMs: number | undefined
  url: URL
}): Promise<Response> {
  const { body, headers, method, namespace, signal, target, timeoutMs, url } = input
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  let attemptSignal = signal
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  if (timeoutMs !== undefined) {
    const controller = new AbortController()
    attemptSignal = controller.signal
    if (signal) {
      onAbort = () => controller.abort(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => controller.abort(new Error('relay request timed out')), timeoutMs)
  }
  const forwarded = new Request(url, {
    ...(body === undefined ? {} : { body }),
    headers: new Headers(headers),
    method,
    ...(attemptSignal ? { signal: attemptSignal } : {}),
  })
  try {
    return await namespace.get(namespace.idFromName(target) as never).fetch(forwarded)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export function create(options: Options): ((request: Request) => Promise<Response>) | undefined {
  const { env, key } = options
  const namespace = env.CHATGPT_RELAY
  if (!bound(env) || !namespace) return undefined
  const baseBackoffMs = options.baseBackoffMs ?? defaultBaseBackoffMs
  const clock = options.now ?? Date.now
  const maxBackoffMs = options.maxBackoffMs ?? defaultMaxBackoffMs
  const pool = options.pool ?? defaultPool
  const timeoutMs = configuredTimeoutMs(env, options.timeoutMs)

  return async (request) => {
    if (!env.PLAN_SECRET) throw new Error('set PLAN_SECRET for the ChatGPT relay container')
    const source = new URL(request.url)
    const targetUrl = new URL(source.pathname + source.search, origin)
    const token = await secret(env.PLAN_SECRET)
    const headers = new Headers(request.headers)
    headers.set(Proxy.relaySecretHeader, token)
    const body = request.body === null ? undefined : await request.arrayBuffer()
    const candidates = order({ env, key, now: clock(), pool })

    for (let position = 0; position < candidates.length; position++) {
      const target = candidates[position]!
      const existing = pool.get(target)
      if (existing?.probing && position < candidates.length - 1) continue
      let probed: Health | undefined
      if (existing && clock() >= existing.unhealthyUntil && !existing.probing) {
        existing.probing = true
        probed = existing
      }
      try {
        const response = await sendAttempt({
          body,
          headers,
          method: request.method,
          namespace,
          signal: request.signal,
          target,
          timeoutMs,
          url: targetUrl,
        })
        if (request.signal?.aborted) {
          void response.body?.cancel().catch(() => undefined)
          throw request.signal.reason ?? new DOMException('Aborted', 'AbortError')
        }
        if (retryableResponse(response)) {
          markUnhealthy({ baseBackoffMs, maxBackoffMs, now: clock(), pool, target })
          if (position < candidates.length - 1) {
            void response.body?.cancel().catch(() => undefined)
            continue
          }
          return response
        }
        pool.delete(target)
        return response
      } catch (error) {
        if (request.signal?.aborted) throw error
        markUnhealthy({ baseBackoffMs, maxBackoffMs, now: clock(), pool, target })
        if (position === candidates.length - 1) throw error
      } finally {
        if (probed && pool.get(target) === probed) probed.probing = false
      }
    }
    throw new Error('no ChatGPT relay container was reachable')
  }
}

export function fetcher(
  env: Variables,
  key: string,
): ((request: Request) => Promise<Response>) | undefined {
  return create({ env, key })
}

export async function secret(planSecret: string): Promise<string> {
  if (planSecret.length < 32) throw new Error('PLAN_SECRET needs at least 32 characters')
  const encoder = new TextEncoder()
  const material = await crypto.subtle.importKey('raw', encoder.encode(planSecret), 'HKDF', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    {
      hash: 'SHA-256',
      info: encoder.encode('relay secret v1'),
      name: 'HKDF',
      salt: encoder.encode('nanocode-egress'),
    },
    material,
    256,
  )
  return btoa(String.fromCharCode(...new Uint8Array(bits)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}
