import type * as Atif from '../src/Atif.ts'
import * as Sse from '../src/Sse.ts'
import * as Telemetry from '../src/Telemetry.ts'
import * as Turn from '../src/Turn.ts'
import * as Workspace from '../src/Workspace.ts'
import { account, type Env } from './Env.ts'
import { nanocode, telemetryPath, workspaces } from './Sessions.ts'

export class LostError extends Error {
  override name = 'Harness.LostError'
}

export class RequestError extends Error {
  override name = 'Harness.RequestError'
  readonly retryable: boolean
  readonly status?: number

  constructor(message: string, options: { retryable?: boolean; status?: number } = {}) {
    super(message)
    this.retryable = options.retryable ?? false
    if (options.status !== undefined) this.status = options.status
  }
}

export type Report = {
  error?: string
  kind?: string
  ok?: { message?: string; model?: string; session_id?: string }
  request_id: string
  status: 'cancelled' | 'completed' | 'failed' | 'queued' | 'running'
}

const workspaced = new WeakSet<Env>()

export function workspace(env: Env): Env {
  if (!env.WORKSPACES) throw new RequestError('this deployment binds no WORKSPACES namespace')
  const target: Env = { ...env, SESSIONS: env.WORKSPACES }
  delete target.SESSION_POOL
  workspaced.add(target)
  return target
}

function app(env: Env) {
  return workspaced.has(env) ? workspaces : nanocode
}

function stubOf(env: Env, name: string): DurableObjectStub {
  return env.SESSIONS.get(env.SESSIONS.idFromName(JSON.stringify([account, name])))
}

const defaultCallTimeoutMs = 60_000

async function call(
  env: Env,
  name: string,
  suffix: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('authorization', 'Bearer ' + env.ACCESS_TOKEN)
  // Always route session turns and reads through the stateless Worker (SELF service binding)
  // so AgentRuntime runs in horizontally-scaled Worker isolates while the Session DO
  // remains thin and SQLite-only (zero WASM, zero model fetches in DOs).
  const prefix = workspaced.has(env) ? '/workspaces' : ''
  const controller = init.signal ? undefined : new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  if (controller) {
    timer = setTimeout(() => controller.abort(), defaultCallTimeoutMs)
  }
  try {
    return await env.SELF.fetch(
      new Request('https://nanoeval.internal' + prefix + session(name) + suffix, {
        ...init,
        headers,
        ...(controller ? { signal: controller.signal } : {}),
      }),
    )
  } catch (error) {
    if (controller?.signal.aborted) {
      throw new RequestError('session request timed out', {
        retryable: true,
        status: 504,
      })
    }
    if (Workspace.isTransientRuntimeError(error)) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new RequestError('session request failed transiently: ' + detail, {
        retryable: true,
        status: 503,
      })
    }
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

async function json<T>(response: Response, action: string): Promise<T> {
  if (!response.ok)
    throw new RequestError(
      action + ' answered ' + response.status + ': ' + (await response.text()).slice(0, 500),
      { retryable: isRetryableStatus(response.status), status: response.status },
    )
  return (await response.json()) as T
}

const session = (name: string) => '/sessions/' + encodeURIComponent(name)

export async function token(env: Env, name: string): Promise<string> {
  const minted = await json<{ token: string }>(
    await call(env, name, '/hands', { method: 'POST' }),
    'minting a hand token',
  )
  return minted.token
}

export async function warm(env: Env, name: string, turn: Turn.Turn): Promise<void> {
  const { prompt: _prompt, request_id: _requestId, ...preview } = Turn.body(turn)
  const response = await call(env, name, '/warm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(preview),
  })
  await response.body?.cancel()
}

export async function hands(env: Env, name: string): Promise<readonly string[]> {
  const listed = await json<{ hands: Array<string | { name: string }> }>(
    await call(env, name, '/hands'),
    'listing hands',
  )
  return listed.hands.map((entry) => (typeof entry === 'string' ? entry : entry.name))
}

export async function submit(env: Env, name: string, turn: Turn.Turn): Promise<Report> {
  const body = JSON.stringify(Turn.body(turn))
  return retryable(
    async () =>
      json<Report>(
        await call(env, name, '/turns', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
        'submitting the turn',
      ),
    (error) => error.status === 503 && !isMemoryLimitError(error),
  )
}

export async function turn(env: Env, name: string, requestId: string): Promise<Report> {
  const response = await retryable(
    () => call(env, name, '/turns/' + encodeURIComponent(requestId)),
    (error) => error.status === 503 && !isMemoryLimitError(error),
  )
  if (response.status === 404)
    throw new LostError(
      'the session ' +
        name +
        ' answered 404 for the turn ' +
        requestId +
        ': ' +
        (await response.text()).slice(0, 500),
    )
  return json<Report>(response, 'reading the turn')
}

export async function cancel(env: Env, name: string, requestId: string): Promise<void> {
  const response = await call(env, name, '/turns/' + encodeURIComponent(requestId) + '/cancel', {
    method: 'POST',
  })
  await response.body?.cancel()
}

const defaultEventPageBytes = 2 * 1024 * 1024
const memoryLimitPattern = /Worker exceeded memory limit/i
const minEventPageBytes = 64 * 1024

function isMemoryLimitError(error: unknown): boolean {
  return error instanceof Error && memoryLimitPattern.test(error.message)
}

async function retryable<T>(
  run: () => Promise<T>,
  shouldRetry?: (error: RequestError) => boolean,
): Promise<T> {
  let last: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await run()
    } catch (error) {
      last = error
      if (
        !(error instanceof RequestError) ||
        !error.retryable ||
        (shouldRetry && !shouldRetry(error)) ||
        attempt === 2
      )
        throw error
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)))
    }
  }
  throw last
}

export async function events(
  env: Env,
  name: string,
  requestId: string,
): Promise<Atif.SessionEvent[]> {
  await retryable(() => turn(env, name, requestId))
  const all: Atif.SessionEvent[] = []
  let after = 0
  let pageSize = Math.max(1, Number(env.EVENT_PAGE_SIZE) || 128)
  let pageBytes = defaultEventPageBytes
  for (;;) {
    let page: {
      events: Atif.SessionEvent[]
      has_more: boolean
      next_cursor: number
    }
    for (;;) {
      const limit = pageSize
      const maxBytes = pageBytes
      const canShrink = limit > 1 || maxBytes > minEventPageBytes
      try {
        page = await retryable(
          async () =>
            json<{
              events: Atif.SessionEvent[]
              has_more: boolean
              next_cursor: number
            }>(
              await call(
                env,
                name,
                '/events?after=' + after + '&limit=' + limit + '&max_bytes=' + maxBytes,
              ),
              'reading events',
            ),
          (error) => !(isMemoryLimitError(error) && canShrink),
        )
        break
      } catch (error) {
        if (!isMemoryLimitError(error) || !canShrink) throw error
        pageSize = Math.max(1, Math.floor(pageSize / 2))
        pageBytes = Math.max(minEventPageBytes, Math.floor(pageBytes / 2))
      }
    }
    const telemetry = await retryable(async () =>
      json<Telemetry.Row[]>(
        await stubOf(env, name).fetch(
          'https://session.internal' +
            telemetryPath +
            '?after=' +
            after +
            '&through=' +
            page.next_cursor +
            '&last=' +
            (page.has_more ? '0' : '1'),
        ),
        'reading telemetry',
      ),
    )
    all.push(...(telemetry.length ? Telemetry.merge(page.events, telemetry) : page.events))
    if (!page.has_more || page.next_cursor <= after) return all
    after = page.next_cursor
  }
}

export async function watch(env: Env, name: string, input: watch.Input): Promise<watch.Seen> {
  let cursor = input.after
  const controller = new AbortController()
  let stop = () => {}
  const expired = new Promise<undefined>((resolve) => {
    const timer = setTimeout(() => {
      controller.abort()
      resolve(undefined)
    }, input.waitMs)
    stop = () => clearTimeout(timer)
  })
  void input.released?.then(() => {
    controller.abort()
  })
  let response: Response | undefined
  try {
    const pending = call(
      env,
      name,
      '/events?after=' + input.after + '&limit=' + env.EVENT_PAGE_SIZE + '&live=1',
      { headers: { accept: 'text/event-stream' }, signal: controller.signal },
    )
    pending.catch(() => {})
    response = await Promise.race(
      input.released ? [pending, input.released, expired] : [pending, expired],
    )
    if (!response) {
      stop()
      controller.abort()
      void pending.then((late) => late.body?.cancel().catch(() => {})).catch(() => {})
      return { cursor }
    }
  } catch (error) {
    stop()
    if (controller.signal.aborted) return { cursor }
    throw error
  }
  if (!response.ok || !response.body) {
    stop()
    controller.abort()
    throw new RequestError(
      'watching events answered ' + response.status + ': ' + (await response.text()).slice(0, 500),
      { retryable: isRetryableStatus(response.status), status: response.status },
    )
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let rest = ''
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array> | undefined
      try {
        chunk = await Promise.race(
          input.released ? [reader.read(), input.released, expired] : [reader.read(), expired],
        )
      } catch {
        return { cursor }
      }
      if (!chunk || chunk.done) return { cursor }
      const parsed = Sse.parse(rest + decoder.decode(chunk.value, { stream: true }))
      rest = parsed.rest
      for (const message of parsed.messages) {
        if (message.data === undefined || message.event !== undefined) continue
        let event: Atif.SessionEvent
        try {
          event = JSON.parse(message.data) as Atif.SessionEvent
        } catch {
          continue
        }
        cursor = Math.max(cursor, event.seq)
        const raw = event.event as { event?: { type?: string }; type?: string }
        const type = raw.type ?? raw.event?.type
        if (
          event.request_id === input.requestId &&
          type !== undefined &&
          input.types.includes(type)
        )
          return { at: event.created_at, cursor, type }
      }
    }
  } finally {
    stop()
    controller.abort()
    await Promise.race([
      reader.cancel().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ])
  }
}

export declare namespace watch {
  type Input = {
    after: number
    released?: Promise<undefined>
    requestId: string
    types: readonly string[]
    waitMs: number
  }
  type Seen = { at?: number; cursor: number; type?: string }
}

export async function remove(env: Env, name: string): Promise<void> {
  const hosted = app(env)
  await hosted.evictSession({ account, name })
  await hosted.deleteSession(env, { account, name })
}

export async function exec(
  env: Env,
  input: { exec: Workspace.Exec; name: string },
): Promise<Workspace.Ran> {
  if (!workspaced.has(env)) throw new RequestError('only a workspace session runs commands itself')
  const stub = env.SESSIONS.get(env.SESSIONS.idFromName(JSON.stringify([account, input.name])))
  const timeoutMs = Math.max(180_000, (input.exec.timeoutMs ?? 60_000) + 60_000)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await stub.fetch('https://workspace.internal' + Workspace.execPath, {
      body: JSON.stringify(input.exec),
      method: 'POST',
      signal: controller.signal,
    })
  } catch (error) {
    if (controller.signal.aborted) {
      throw new RequestError('running in the workspace timed out after ' + timeoutMs + ' ms', {
        retryable: true,
        status: 504,
      })
    }
    if (Workspace.isTransientRuntimeError(error)) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new RequestError('running in the workspace failed transiently: ' + detail, {
        retryable: true,
        status: 503,
      })
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
  return json<Workspace.Ran>(response, 'running in the workspace')
}
