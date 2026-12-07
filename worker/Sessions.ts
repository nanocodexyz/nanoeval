import { env as bound } from 'cloudflare:workers'
import type { Contracts } from 'nanocode-ts'
import { Node, type Python, PythonSci, SqlFileSystem } from 'nanocode-ts/bash'
import { App, Forward } from 'nanocode-ts/cloudflare'
import manifest from '../package.json' with { type: 'json' }
import type * as Atif from '../src/Atif.ts'
import * as Blocklist from '../src/Blocklist.ts'
import * as Config from '../src/Config.ts'
import * as Logins from '../src/Logins.ts'
import * as Pins from '../src/Pins.ts'
import * as Plans from '../src/Plans.ts'
import * as Picker from '../src/Picker.ts'
import * as Proxy from '../src/Proxy.ts'
import * as Sql from '../src/Sql.ts'
import * as Telemetry from '../src/Telemetry.ts'
import * as Workspace from '../src/Workspace.ts'
import * as WorkspacePython from '../src/WorkspacePython.ts'
import { account, type Env } from './Env.ts'
import * as Blobs from './Blobs.ts'
import * as Meter from './Meter.ts'
import * as Relay from './Relay.ts'
import * as Storage from './Storage.ts'
import * as WorkersAi from './WorkersAi.ts'
import * as Vault from './Vault.ts'

export async function authorized(request: Request, env: Env): Promise<boolean> {
  const header = request.headers.get('authorization') ?? ''
  if (!env.ACCESS_TOKEN || !header.startsWith('Bearer ')) return false

  const encoder = new TextEncoder()
  const [actual, expected] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(header.slice('Bearer '.length))),
    crypto.subtle.digest('SHA-256', encoder.encode(env.ACCESS_TOKEN)),
  ])
  return crypto.subtle.timingSafeEqual(actual, expected)
}

function refuse(message: string): Response {
  return Response.json(
    { type: 'error', error: { type: 'authentication_error', message } },
    { status: 401 },
  )
}

type Opened = App.create.Limits &
  Pick<Contracts.AgentConfiguration, 'cell_yield_ms' | 'headless' | 'hedge'>

const attemptAgentCache = new Map<string, Config.Agent>()
const attemptNetworkCache = new Map<string, boolean>()
const maxAttemptCacheEntries = 512

function cacheSet<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= maxAttemptCacheEntries) {
    const first = map.keys().next().value
    if (first !== undefined) map.delete(first)
  }
  map.set(key, value)
}

async function agentOf(env: Env, session: Proxy.Session): Promise<Config.Agent> {
  const key = session.run + ':' + session.attempt
  const cached = attemptAgentCache.get(key)
  if (cached) return cached
  const answer = await env.RUNS.get(env.RUNS.idFromName(session.run)).fetch(
    'https://run.internal/attempts/' + session.attempt + '/agent',
  )
  if (!answer.ok) throw new Error('the run answered ' + answer.status)
  const agent = await answer.json<Config.Agent>()
  cacheSet(attemptAgentCache, key, agent)
  return agent
}

export function subscriptionWireProvider(
  provider: 'claude' | 'codex' | 'pi',
  model?: string,
): Proxy.Provider | undefined {
  if (model) {
    return Config.wireProvider({
      model,
      provider: provider === 'pi' ? 'nanocode-pi' : provider,
    })
  }
  return provider === 'pi' ? undefined : provider
}

export const revision =
  (bound as Env).NANOCODE_TS_REVISION || Pins.pinned(manifest.dependencies['nanocode-ts'])

export const egress: NonNullable<App.create.Options<Env>['egress']> = (env) =>
  Forward.create({
    fetch: async (request, dispatch) => {
      const requested = dispatch.provider ?? 'claude'
      if (requested === 'antigravity') return refuse('no ' + requested + ' credential is set')
      const headers = new Headers(request.headers)
      const source = new URL(request.url)
      const name: Proxy.Provider = Proxy.egressProvider(requested, source)
      const planOnly = dispatch.payer === 'plan'
      const planVault =
        name === 'claude' &&
        (planOnly ||
          (dispatch.subscription &&
            !env.CLAUDE_LOGIN_URL &&
            ((await Plans.defaultClaudePlan(env)) || (await Plans.ready(env)))))
      const login =
        (dispatch.subscription || (planOnly && name === 'codex')) &&
        !planVault &&
        Logins.held(env, name)
      const signed = (planOnly && !login) || (dispatch.subscription && !login)
      let target = request.url
      const workersAi = Proxy.workersAi(request.url, env.WORKERS_AI_GATEWAY_URL)

      const binding =
        workersAi && !env.WORKERS_AI_TOKEN && env.AI
          ? WorkersAi.fetcher(
              env.AI,
              env.WORKERS_AI_GATEWAY ? { gateway: env.WORKERS_AI_GATEWAY } : {},
            )
          : undefined

      if (workersAi) {
        if (env.WORKERS_AI_TOKEN)
          Proxy.authorize(headers, { key: env.WORKERS_AI_TOKEN, kind: 'key', scheme: 'bearer' })
        else if (!binding) return refuse('no Workers AI binding or credential is set')
        target = workersAi
      } else if (signed) {
        if (name !== 'claude' || request.method !== 'POST')
          return refuse('no ' + name + ' plan login is set')
      } else if (login) {
        headers.delete('x-api-key')
        if (name === 'claude') target = Plans.target(request.url, env.CLAUDE_PLAN_URL)
        if (name === 'codex' && env.CHATGPT_RELAY_URL) {
          target = env.CHATGPT_RELAY_URL.replace(/\/+$/, '') + source.pathname + source.search
          headers.set(Proxy.relaySecretHeader, env.CHATGPT_RELAY_SECRET ?? '')
        } else if (name === 'codex' && Relay.bound(env))
          target = Relay.origin + source.pathname + source.search
      } else {
        const held = Proxy.key(env, name)
        if (!held) return refuse('no ' + name + ' credential is set')
        Proxy.authorize(headers, held)
        if (held.base) target = held.base.replace(/\/+$/, '') + source.pathname + source.search
      }

      const session = Proxy.session(dispatch.authority.session_name ?? '')
      const relayed =
        login && name === 'codex'
          ? Relay.fetcher(env, dispatch.authority.session_name ?? crypto.randomUUID())
          : undefined
      const path =
        (session?.judge !== undefined
          ? 'judge/'
          : session?.verifier !== undefined
            ? Picker.path
            : '') + new URL(target).pathname.replace(/^\/+/, '')
      const tell = async (body: Record<string, unknown>): Promise<Meter.Admission> => {
        const answer = await env.RUNS.get(env.RUNS.idFromName(session!.run)).fetch(
          'https://run.internal/metered',
          { body: JSON.stringify({ ...session, ...body }), method: 'POST' },
        )
        if (!answer.ok) throw new Error('the run answered ' + answer.status)
        return (await answer.json()) as Meter.Admission
      }
      const hooks: Meter.Hooks = {
        ...(session
          ? {
              admit: (waitedMs: number) =>
                tell({ admit: { waitedMs } }).catch((error) => ({
                  error:
                    'model admission failed: ' +
                    (error instanceof Error ? error.message : String(error)),
                })),
              pace: () =>
                tell({ pace: true, path }).then(
                  (answer) => answer.pauseMs,
                  () => undefined,
                ),
              refused: (refused: Meter.Refused) =>
                tell({ refused }).then(
                  (answer) => answer.pauseMs,
                  () => undefined,
                ),
              release: (flight: number) =>
                tell({ released: flight }).then(
                  () => {},
                  () => {},
                ),
            }
          : {}),
        settle: async (outcome) => {
          if (session) await tell({ outcome, path, provider: name }).catch(() => {})
        },
      }
      const unpaid = async (error: unknown): Promise<Response> => {
        if (!(error instanceof Plans.UnusableError) && !(error instanceof Logins.RefusedError))
          throw error
        await hooks.settle({ at: Date.now(), ms: 0, refusal: 'plan', status: 401 })
        await hooks.refused?.({ kind: 'plan', text: error.message, tries: 0 })
        return refuse(error.message)
      }
      const credential = (rejected?: string) =>
        Logins.headers(env, { provider: name, ...(rejected === undefined ? {} : { rejected }) })
      const carrying = (held: Logins.Headers): Headers => {
        const sent = new Headers(headers)
        for (const [header, value] of Object.entries(held)) {
          if (header.toLowerCase() === 'anthropic-beta') {
            const existing = sent.get('anthropic-beta')
            const merged = [existing, value]
              .filter((part): part is string => Boolean(part))
              .flatMap((part) => part.split(','))
              .map((beta) => beta.trim())
              .filter(Boolean)
            sent.set('anthropic-beta', [...new Set(merged)].join(','))
            continue
          }
          sent.set(header, value)
        }
        return sent
      }
      if (binding && (request.method !== 'POST' || headers.has('upgrade')))
        return refuse('the Workers AI binding serves chat completions only')
      if (request.method !== 'POST' || headers.has('upgrade')) {
        const metered =
          session && headers.get('upgrade')?.toLowerCase() === 'websocket'
            ? signed || login
              ? Meter.rejecting(hooks)
              : hooks
            : undefined
        const plain = async (sent: Headers) => {
          const upstream = await (relayed ?? fetch)(
            new Request(target, {
              method: request.method,
              headers: sent,
              body: request.body,
              signal: request.signal,
            }),
          )
          return metered ? Meter.socket({ hooks: metered, provider: name, upstream }) : upstream
        }
        if (!login) return plain(headers)
        try {
          if (request.body) return await plain(carrying(await credential()))
          return await Logins.send({ attempt: (held) => plain(carrying(held)), credential })
        } catch (error) {
          return unpaid(error)
        }
      }
      let body = await request.arrayBuffer()
      if ((name === 'claude' || name === 'codex') && session && session.judge === undefined) {
        let value: Record<string, unknown> | undefined
        try {
          const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown
          if (typeof parsed === 'object' && parsed !== null)
            value = parsed as Record<string, unknown>
        } catch {}
        if (
          value &&
          (name === 'claude' ? Blocklist.searches(value) : Blocklist.codexSearches(value))
        ) {
          const held = (await agentOf(env, session)) as Config.Agent & {
            webBlocklist?: Blocklist.List
          }
          if (held.webBlocklist) {
            const filtered =
              name === 'claude'
                ? Blocklist.anthropic(value, held.webBlocklist)
                : Blocklist.codex(value, held.webBlocklist)
            if ('refusal' in filtered)
              return Response.json(
                {
                  type: 'error',
                  error: { type: 'invalid_request_error', message: filtered.refusal },
                },
                { status: 400 },
              )
            body = new TextEncoder().encode(JSON.stringify(filtered.body)).buffer as ArrayBuffer
          }
        }
      }
      if ((signed || login) && (name === 'claude' || name === 'codex')) {
        body = Proxy.planBody({
          body,
          path: source.pathname.replace(/^\/+/, ''),
          provider: name,
        })
      }
      const relay = (to: { headers: Headers; retry?: boolean; url: string }) =>
        Meter.relay({
          body,
          ...(workersAi ? { cost: false as const } : {}),
          ...(binding
            ? { fetch: binding }
            : relayed
              ? { fetch: (url: string, init: RequestInit) => relayed(new Request(url, init)) }
              : {}),
          headers: to.headers,
          hooks:
            signed || login ? (to.retry ? Meter.retrying(hooks) : Meter.rejecting(hooks)) : hooks,
          method: request.method,
          provider: name,
          signal: request.signal,
          url: to.url,
        })
      if (!signed && !login) return relay({ headers, url: target })
      try {
        if (login)
          return await Logins.send({
            attempt: (held, retry) =>
              relay({ headers: carrying(held), ...(retry ? { retry } : {}), url: target }),
            credential,
          })
        return await Plans.send(Vault.vault(env), {
          endpoint: request.url,
          headers: dispatch.headers,
          relay,
          ...(env.CLAUDE_PLAN_URL ? { url: env.CLAUDE_PLAN_URL } : {}),
        })
      } catch (error) {
        return unpaid(error)
      }
    },
  })

const options: App.create.Options<Env> = {
  authenticate: async (request, env) => ((await authorized(request, env)) ? account : null),
  durableSubagents: true,
  egress,
  limits: async (opened, env): Promise<Opened> => {
    const session = Proxy.session(opened.authority.session_name ?? '')
    const agent = session && session.judge === undefined ? await agentOf(env, session) : undefined
    const ms = Config.cellYield(agent, env.CELL_YIELD_MS ?? (bound as Env).CELL_YIELD_MS)
    const headless =
      agent?.codesign !== false ||
      Boolean(
        agent?.finishCheck ||
        agent?.foldFinish ||
        agent?.briefFinish ||
        agent?.persistFinish ||
        agent?.finishAmbiguity ||
        agent?.finishRetries !== undefined ||
        agent?.lateFinishCheckMs !== undefined,
      )
    return {
      ...(headless ? { headless } : {}),
      ...(ms === undefined ? {} : { cell_yield_ms: ms }),
      ...(agent?.hedgeCapPercent === undefined
        ? {}
        : { hedge: { cap_percent: agent.hedgeCapPercent } }),
    }
  },
  subscription: async (_account, env, provider, model?: string) => {
    if (provider === 'antigravity') return false
    const wire = subscriptionWireProvider(provider, model)
    if (!wire)
      return Logins.held(env, 'claude') || Logins.held(env, 'codex') || (await Plans.ready(env))
    return wire === 'claude'
      ? Logins.held(env, 'claude') || (await Plans.ready(env))
      : Logins.held(env, 'codex')
  },
}

const unbound = () =>
  Promise.reject(
    new Error('python3 runs on the PYTHON service of the Worker, and this deployment binds none'),
  )

export function python(env: Env): Python.Options {
  const service = env.PYTHON
  const sci = service
    ? typeof service.run === 'function'
      ? PythonSci.rpc(service as PythonSci.Service)
      : PythonSci.remote(service)
    : undefined
  return {
    module: unbound,
    ...(sci ? { sci: { ...sci, mode: 'all' as const } } : {}),
  }
}

export const nanocode = App.create<Env>({ ...options, hands: 'always', workspace: false })

export const workspaces = App.create<Env>({
  ...options,
  selfPathPrefix: '/workspaces',
  codeMode: {
    fetch: (authority, env) => async (input, init) => {
      const parsed = authority.session_name ? Proxy.session(authority.session_name) : undefined
      if (parsed) {
        const key = parsed.run + ':' + parsed.attempt
        let allowed = attemptNetworkCache.get(key)
        if (allowed === undefined) {
          const response = await env.RUNS.get(env.RUNS.idFromName(parsed.run)).fetch(
            'https://run.internal/attempts/' + parsed.attempt + '/network',
          )
          if (response.ok) {
            allowed = (await response.json<{ allowInternet: boolean }>()).allowInternet
            cacheSet(attemptNetworkCache, key, allowed)
          }
        }
        if (allowed === false) throw new Error('network access is disabled for this task')
      }
      return fetch(input, init)
    },
  },
  hands: 'attached',
  workspace: {
    cwd: Workspace.defaultWorkdir,
    files: WorkspacePython.agentRawFiles(),
    limits: { maxMemoryBytes: 64 * 1024 * 1024 },
    pythonCpuMs: 120_000,
    pythonModule: unbound,
    pythonSci: (env) => python(env).sci,
    ...({
      commands: { ...Node.commands(), ...Workspace.rootCommands },
      env: { OPENPYXL_LXML: 'False' },
      resolve: ({ fs }: { fs: Parameters<typeof Workspace.readMeta>[0] }) => Workspace.readMeta(fs),
    } as Record<string, unknown>),
  },
})

type Destroy = () => Promise<Response>

type Published = (scope: string, events: Atif.SessionEvent[], bytes: number[]) => void

type Hosted = (typeof nanocode)['AgentSession']

function inherited<Method>(hosted: Hosted, input: { missing: string; name: string }): Method {
  const method = (hosted.prototype as unknown as Record<string, unknown>)[input.name]
  if (typeof method !== 'function')
    throw new Error('this nanocode-ts build does not ' + input.missing)
  return method as Method
}

const removed = { code: 1000, reason: 'session deleted' }

const owner = 'owner'

export const telemetryPath = '/internal/nanoeval-telemetry'

function sessionOf(hosted: Hosted) {
  const destroy = inherited<Destroy>(hosted, {
    missing: 'delete a session in its object',
    name: 'destroy',
  })
  const publish = inherited<Published>(hosted, {
    missing: 'hand the events of a session to its object',
    name: 'published',
  })
  return class extends hosted {
    private readonly closing = new Map<WebSocket, () => void>()
    private detached: Promise<void> | undefined
    private open = true
    private readonly sql: Sql.Sql
    private readonly streams = new Set<() => Promise<void>>()

    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env)
      this.sql = Storage.sql(ctx)
      Sql.setup(this.sql, Telemetry.tables)
    }

    async destroy(): Promise<Response> {
      this.detached ??= this.detach()
      await this.detached
      return destroy.call(this)
    }

    private async detach(): Promise<void> {
      await Promise.all([...this.streams].map((end) => end()))
      const closed = this.ctx.getWebSockets().map(
        (socket) =>
          new Promise<void>((resolve) => {
            this.closing.set(socket, resolve)
            try {
              socket.close(removed.code, removed.reason)
            } catch {
              resolve()
            }
          }),
      )
      let stop = () => {}
      const expired = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Number(this.env.REMOTE_TIMEOUT_MS))
        stop = () => clearTimeout(timer)
      })
      await Promise.race([Promise.all(closed), expired])
      stop()
    }

    published(scope: string, events: Atif.SessionEvent[], bytes: number[]): void {
      if (scope === Telemetry.scope)
        this.open = Telemetry.record(this.sql, { events, open: this.open })
      const logged = events.flatMap((event, index) => (Telemetry.live(event) ? [] : [index]))
      publish.call(
        this,
        scope,
        logged.map((index) => events[index]!),
        logged.map((index) => bytes[index]!),
      )
    }

    override async fetch(request: Request): Promise<Response> {
      if (this.detached) return Storage.json({ error: removed.reason }, 410)
      const url = new URL(request.url)
      if (url.pathname === telemetryPath && request.method === 'GET') {
        return Storage.json(
          Telemetry.read(this.sql, {
            after: Number(url.searchParams.get('after') ?? '0'),
            last: url.searchParams.get('last') === '1',
            through: Number(url.searchParams.get('through') ?? '0'),
          }),
        )
      }
      const response = await super.fetch(request)
      if (response.body && response.headers.get('content-type') === 'text/event-stream')
        return this.streamed(response)
      return response
    }

    private streamed(response: Response): Response {
      const { readable, writable } = new IdentityTransformStream()
      const reader = response.body!.getReader()
      const writer = writable.getWriter()
      const end = () => reader.cancel().catch(() => {})
      const copy = async () => {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) return writer.close()
          await writer.write(chunk.value)
        }
      }
      this.streams.add(end)
      void copy()
        .catch((error) => Promise.all([end(), writer.abort(error)]))
        .catch(() => {})
        .finally(() => this.streams.delete(end))
      return new Response(readable, response)
    }

    override async webSocketClose(
      socket: WebSocket,
      code: number,
      reason: string,
      wasClean: boolean,
    ): Promise<void> {
      await super.webSocketClose?.(socket, code, reason, wasClean)
      this.closing.get(socket)?.()
    }

    override async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
      await super.webSocketError?.(socket, error)
      this.closing.get(socket)?.()
    }
  }
}

export const AgentSession = sessionOf(nanocode.AgentSession)

export class WorkspaceSession extends sessionOf(workspaces.AgentSession) {
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== Workspace.execPath) return super.fetch(request)
    const exec = (await request.json()) as Workspace.Exec
    const store = (this as unknown as { store: Contracts.SqlHost }).store
    try {
      return Response.json(
        await Workspace.run({
          exec,
          fs: SqlFileSystem.create(store, { scope: owner }),
          python: python(this.env),
          readBlob: async (digest) => {
            const response = await Blobs.serve(
              new Request('https://blobs.internal/' + digest),
              this.env,
              digest,
            )
            if (!response.ok || !response.body) {
              throw new Error(
                'the blob ' +
                  digest +
                  ' answered ' +
                  response.status +
                  ': ' +
                  (await response.text()),
              )
            }
            return response.body
          },
        }),
      )
    } catch (error) {
      const status = Workspace.isTransientRuntimeError(error) ? 503 : 500
      return Storage.json({ error: Storage.message(error) }, status)
    }
  }
}
