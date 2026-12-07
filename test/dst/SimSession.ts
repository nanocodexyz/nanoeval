import * as Crypto from 'node:crypto'
import { SqlFileSystem } from 'nanocode-ts/bash'
import type { Sql as CfSql } from 'nanocode-ts/cloudflare'
import * as Bytes from '../../src/internal/Bytes.ts'
import * as Proxy from '../../src/Proxy.ts'
import * as Workspace from '../../src/Workspace.ts'
import type * as Runtime from './Runtime.ts'

export type SessionFaults = {
  corruptSseProbability?: number
  disconnectedHandMode?: (sessionName: string) => 'disconnected' | 'none' | 'recovered'
  dropSseProbability?: number
  events503Probability?: number
  forgottenProbability?: number
  handsAsObjects?: boolean
  midStreamResetProbability?: number
  onSubmitWithoutHand?: (sessionName: string, hand: string) => void
  recordToolCalls?: boolean
  slowHandAttachMs?: number
  turnDurationMs?: [min: number, max: number]
  useSqlFileSystem?: boolean
  workspaceExecErrorProbability?: number
  workspaceVerifierErrorMode?: (sessionName: string, callIndex: number) => number | undefined
}

export type SessionStats = {
  directCalls: number
  selfCalls: number
}

export type SessionState = {
  detached: boolean
  events: Array<{
    created_at: number
    event: Record<string, unknown>
    request_id: string
    seq: number
  }>
  fileHashes: Record<string, string>
  files: Record<string, string>
  hands: string[]
  handsMinted: number
  nextSeq: number
  sqlFsVerified: number
  turns: Record<
    string,
    {
      completeAt: number
      error?: string
      kind?: string
      message: string
      model: string
      request_id: string
      startedAt: number
      status: 'cancelled' | 'completed' | 'failed' | 'queued' | 'running'
    }
  >
}

const simStorePath = '/_sim_store/state'
const telemetryPath = '/internal/nanoeval-telemetry'

function emptyState(): SessionState {
  return {
    detached: false,
    events: [],
    fileHashes: {},
    files: {},
    hands: [],
    handsMinted: 0,
    nextSeq: 1,
    sqlFsVerified: 0,
    turns: {},
  }
}

export function createSessionClass(options: {
  faults: SessionFaults
  namespace: 'SESSIONS' | 'WORKSPACES'
  stats?: SessionStats
  world: Runtime.World
}): Runtime.SimDoClass {
  const { faults, stats, world } = options
  const { prng } = world
  const verifierExecCounts = new Map<string, number>()

  return class SimSession {
    private readonly ctx: Runtime.SimDoState

    constructor(ctx: Runtime.SimDoState, _env: Record<string, unknown>) {
      this.ctx = ctx
      this.ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS sim_session (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      )
    }

    private load(): SessionState {
      const rows = this.ctx.storage.sql
        .exec('SELECT value FROM sim_session WHERE key = ?', 'state')
        .toArray()
      if (rows[0]) return JSON.parse(rows[0]['value'] as string) as SessionState
      return emptyState()
    }

    private save(state: SessionState): void {
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO sim_session (key, value) VALUES (?, ?)',
        'state',
        JSON.stringify(state),
      )
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const state = this.load()

      if (url.pathname === '/internal/delete' && request.method === 'POST') {
        state.detached = true
        this.save(state)
        return Response.json({ deleted: true })
      }
      if (state.detached) return Response.json({ error: 'session deleted' }, { status: 410 })

      if (url.pathname === telemetryPath && request.method === 'GET') {
        return Response.json([])
      }

      if (url.pathname === simStorePath && request.method === 'GET') {
        return Response.json(state)
      }

      if (url.pathname === simStorePath && request.method === 'PUT') {
        const next = (await request.json()) as SessionState
        this.save(next)
        return Response.json({ ok: true })
      }

      if (url.pathname === Workspace.execPath && request.method === 'POST') {
        if (
          faults.workspaceExecErrorProbability &&
          prng.bool(faults.workspaceExecErrorProbability)
        ) {
          return new Response('transient workspace error', { status: 503 })
        }
        const exec = (await request.json()) as Workspace.Exec
        if (exec.collect !== undefined && faults.workspaceVerifierErrorMode) {
          const nextCount = (verifierExecCounts.get(this.ctx.id.name) ?? 0) + 1
          verifierExecCounts.set(this.ctx.id.name, nextCount)
          const status = faults.workspaceVerifierErrorMode(this.ctx.id.name, nextCount)
          if (status !== undefined) {
            return Response.json({ error: 'transient verifier error #' + nextCount }, { status })
          }
        }
        const collected: [string, string][] = []
        if (faults.useSqlFileSystem) {
          const { Sql } = await import('nanocode-ts/cloudflare')
          const sqlHost = Sql.create({
            sql: {
              exec: (query, ...bindings) => {
                const cursor = this.ctx.storage.sql.exec(query, ...bindings)
                return {
                  raw: () =>
                    (cursor.raw() as unknown as ReturnType<CfSql.Cursor['raw']>)[Symbol.iterator](),
                  rowsRead: cursor.rowsRead,
                  rowsWritten: cursor.rowsWritten,
                }
              },
            },
            transactionSync: (closure) => this.ctx.storage.transactionSync(closure),
          })
          const sqlFs = SqlFileSystem.create(sqlHost, { scope: 'workspace' })
          for (const [existingPath, expectedHash] of Object.entries(state.fileHashes)) {
            const actual = await sqlFs.read(existingPath).catch(() => undefined)
            if (!actual) {
              world.recordViolation(
                'SqlFileSystem missing file after persistence/eviction in ' +
                  this.ctx.id.name +
                  ': ' +
                  existingPath,
              )
            } else {
              const actualHash = Crypto.createHash('sha256').update(actual).digest('hex')
              if (actualHash !== expectedHash) {
                world.recordViolation(
                  'SqlFileSystem corruption in ' +
                    this.ctx.id.name +
                    ' at ' +
                    existingPath +
                    ': expected ' +
                    expectedHash +
                    ' got ' +
                    actualHash,
                )
              } else {
                state.sqlFsVerified++
              }
            }
          }
          const allExecFiles = [...(exec.files ?? []), ...(exec.afterFiles ?? [])]
          if (allExecFiles.length > 0) {
            for (const [filePath, data] of allExecFiles) {
              const raw = Bytes.fromBase64(data)
              const norm = filePath.startsWith('/') ? filePath : '/' + filePath
              const parts = norm.split('/').filter(Boolean)
              let dir = ''
              for (let idx = 0; idx < parts.length - 1; idx++) {
                dir += '/' + parts[idx]!
                await sqlFs.mkdir(dir).catch(() => {})
              }
              await sqlFs.write(norm, raw)
              const roundtrip = await sqlFs.read(norm)
              const expectedHash = Crypto.createHash('sha256').update(raw).digest('hex')
              const roundtripHash = Crypto.createHash('sha256').update(roundtrip).digest('hex')
              if (roundtripHash !== expectedHash) {
                world.recordViolation(
                  'SqlFileSystem write/read mismatch in ' + this.ctx.id.name + ': ' + norm,
                )
              }
              state.fileHashes[norm] = expectedHash
              state.sqlFsVerified++
            }
          }
          if (exec.collect !== undefined) {
            await sqlFs.mkdir('/logs').catch(() => {})
            await sqlFs.mkdir('/logs/verifier').catch(() => {})
            const rewardBytes = Bytes.fromText('1\n')
            await sqlFs.write('/logs/verifier/reward.txt', rewardBytes)
            const readBack = await sqlFs.read('/logs/verifier/reward.txt')
            collected.push(['reward.txt', Bytes.toBase64(readBack)])
            state.fileHashes['/logs/verifier/reward.txt'] = Crypto.createHash('sha256')
              .update(rewardBytes)
              .digest('hex')
            state.sqlFsVerified++
          }
          this.save(state)
        } else {
          const allExecFiles = [...(exec.files ?? []), ...(exec.afterFiles ?? [])]
          if (allExecFiles.length > 0) {
            for (const [filePath, data] of allExecFiles) state.files[filePath] = data
            this.save(state)
          }
          if (exec.collect !== undefined) {
            collected.push(['reward.txt', Buffer.from('1\n').toString('base64')])
          }
        }
        return Response.json({
          code: 0,
          collected,
          stderr: '',
          stdout: 'ok\n',
        } satisfies Workspace.Ran)
      }

      if (stats) stats.directCalls++
      world.recordViolation(
        'Session DO called directly instead of stateless Worker SELF: ' + url.pathname,
      )
      return Response.json({ error: 'direct session call disallowed' }, { status: 400 })
    }
  }
}

export function createSelfHandler(options: {
  env: () => Record<string, unknown>
  faults: SessionFaults
  onTurn?: (body: Record<string, unknown>) => void
  stats?: SessionStats
  world: Runtime.World
}): (request: Request, ctx: { waitUntil(promise: Promise<unknown>): void }) => Promise<Response> {
  const { env: getEnv, faults, onTurn, stats, world } = options
  const { clock, prng } = world

  type Stub = { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> }
  type Ns = { get(id: unknown): Stub; idFromName(name: string): unknown }

  const pushEvent = (
    state: SessionState,
    input: { event: Record<string, unknown>; requestId: string },
  ): void => {
    state.events.push({
      created_at: clock.now(),
      event: input.event,
      request_id: input.requestId,
      seq: state.nextSeq++,
    })
  }

  const advanceTurn = (state: SessionState, requestId: string, sessionName: string): boolean => {
    const turn = state.turns[requestId]
    if (!turn) return false
    if (turn.status === 'running' && clock.now() >= turn.completeAt) {
      turn.status = 'completed'
      const handMode = faults.disconnectedHandMode?.(sessionName) ?? 'none'
      if (faults.recordToolCalls && handMode === 'none' && state.hands.length > 0) {
        pushEvent(state, {
          event: {
            event: {
              payload: {
                call_id: 'call_ok_1',
                result: 'Exit code: 0\nOutput:\nok',
                status: 'ok',
                tool: 'exec',
              },
              type: 'tool.result',
            },
            source: 'agent',
          },
          requestId,
        })
      }
      if (handMode === 'disconnected' || handMode === 'recovered') {
        pushEvent(state, {
          event: {
            event: {
              payload: {
                call_id: 'call_disc_1',
                result:
                  'hand `slot` selected for this session is not connected; nothing was dispatched',
                status: 'error',
                tool: 'exec',
              },
              type: 'tool.result',
            },
            source: 'agent',
          },
          requestId,
        })
      }
      if (handMode === 'recovered') {
        pushEvent(state, {
          event: {
            event: {
              payload: {
                call_id: 'call_ok_2',
                result: 'Exit code: 0\nOutput:\nok',
                status: 'ok',
                tool: 'exec',
              },
              type: 'tool.result',
            },
            source: 'agent',
          },
          requestId,
        })
      }
      pushEvent(state, {
        event: {
          input_tokens: 120,
          model: turn.model,
          output_tokens: 45,
          type: 'model.call.completed',
        },
        requestId,
      })
      pushEvent(state, {
        event: { cost_usd: 0.001, type: 'run.completed' },
        requestId,
      })
      pushEvent(state, {
        event: { message: turn.message, type: 'result' },
        requestId,
      })
      return true
    }
    return false
  }

  const reportMetered = async (
    env: Record<string, unknown>,
    sessionName: string,
  ): Promise<void> => {
    const parsed = Proxy.session(sessionName)
    const runs = env['RUNS'] as Ns | undefined
    if (!parsed || !runs) return
    const stub = runs.get(runs.idFromName(parsed.run))
    const agentResponse = await stub.fetch(
      'https://run.internal/attempts/' + parsed.attempt + '/agent',
    )
    await agentResponse.body?.cancel()
    const metered = await stub.fetch('https://run.internal/metered', {
      body: JSON.stringify({
        ...parsed,
        outcome: {
          at: clock.now(),
          ms: 25,
          status: 200,
          usage: {
            cacheWriteTokens: 0,
            cachedTokens: 0,
            costUsd: 0.001,
            inputTokens: 120,
            outputTokens: 45,
          },
        },
        path: 'v1/messages',
        provider: 'claude',
      }),
      method: 'POST',
    })
    await metered.body?.cancel()
  }

  return async (request) => {
    const env = getEnv()
    const url = new URL(request.url)
    let nsKey: 'SESSIONS' | 'WORKSPACES'
    let stripped: string
    if (url.pathname.startsWith('/workspaces/sessions/')) {
      nsKey = 'WORKSPACES'
      stripped = url.pathname.slice('/workspaces'.length)
    } else if (url.pathname.startsWith('/sessions/')) {
      nsKey = 'SESSIONS'
      stripped = url.pathname
    } else {
      return Response.json({ error: 'self route not found: ' + url.pathname }, { status: 404 })
    }

    if (stats) stats.selfCalls++

    const auth = request.headers.get('authorization')
    if (auth !== 'Bearer ' + String(env['ACCESS_TOKEN'] ?? '')) {
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }

    const parts = stripped.split('/').filter(Boolean)
    const sessionName = decodeURIComponent(parts[1] ?? '')
    const resource = parts[2]
    const item = parts[3] ? decodeURIComponent(parts[3]) : undefined
    const action = parts[4]

    const ns = env[nsKey] as Ns
    const stub = ns.get(ns.idFromName(JSON.stringify(['nanoeval', sessionName])))

    const loadState = async (): Promise<SessionState | null> => {
      const res = await stub.fetch('https://sim-session.internal' + simStorePath)
      if (res.status === 410) {
        await res.body?.cancel()
        return null
      }
      return (await res.json()) as SessionState
    }

    const saveState = async (state: SessionState): Promise<boolean> => {
      const res = await stub.fetch('https://sim-session.internal' + simStorePath, {
        body: JSON.stringify(state),
        headers: { 'content-type': 'application/json' },
        method: 'PUT',
      })
      await res.body?.cancel()
      return res.ok
    }

    const state = await loadState()
    if (!state) return Response.json({ error: 'session deleted' }, { status: 410 })

    if (resource === 'hands' && request.method === 'POST') {
      state.handsMinted++
      const delay = faults.slowHandAttachMs ?? 0
      if (delay > 0) {
        await saveState(state)
        clock.schedule(clock.now() + delay, {
          callback: () => {
            void (async () => {
              const latest = await loadState()
              if (latest && !latest.hands.includes('slot')) {
                latest.hands.push('slot')
                await saveState(latest)
              }
            })().catch(() => {})
          },
        })
      } else {
        if (!state.hands.includes('slot')) state.hands.push('slot')
        await saveState(state)
      }
      return Response.json({ token: 'hand-token-' + state.handsMinted })
    }

    if (resource === 'hands' && request.method === 'GET') {
      const hands = faults.handsAsObjects
        ? state.hands.map((name) => ({ connected: true, name }))
        : state.hands
      return Response.json({ hands })
    }

    if (resource === 'warm' && request.method === 'POST') {
      return new Response(null, { status: 204 })
    }

    if (resource === 'turns' && !item && request.method === 'POST') {
      const body = (await request.json()) as Record<string, unknown> & {
        hand?: string
        model?: string
        request_id: string
      }
      if (typeof body.hand === 'string' && !state.hands.includes(body.hand)) {
        faults.onSubmitWithoutHand?.(sessionName, body.hand)
      }
      onTurn?.(body)
      const existing = state.turns[body.request_id]
      if (existing) {
        if (advanceTurn(state, body.request_id, sessionName)) await saveState(state)
        return Response.json({ request_id: existing.request_id, status: existing.status })
      }
      const [minMs, maxMs] = faults.turnDurationMs ?? [40, 120]
      const duration = prng.int(minMs, maxMs)
      const now = clock.now()
      state.turns[body.request_id] = {
        completeAt: now + duration,
        message: 'completed ' + sessionName,
        model: body.model ?? 'claude-haiku-4-5',
        request_id: body.request_id,
        startedAt: now,
        status: 'running',
      }
      pushEvent(state, {
        event: { type: 'turn.started' },
        requestId: body.request_id,
      })
      await saveState(state)
      await reportMetered(env, sessionName).catch(() => undefined)
      return Response.json({ request_id: body.request_id, status: 'running' })
    }

    if (resource === 'turns' && item && !action && request.method === 'GET') {
      if (faults.forgottenProbability && prng.bool(faults.forgottenProbability)) {
        return Response.json({ error: 'turn forgotten' }, { status: 404 })
      }
      if (advanceTurn(state, item, sessionName)) await saveState(state)
      const turn = state.turns[item]
      if (!turn) return Response.json({ error: 'turn not found' }, { status: 404 })
      return Response.json({
        ...(turn.error ? { error: turn.error } : {}),
        ...(turn.kind ? { kind: turn.kind } : {}),
        ...(turn.status === 'completed'
          ? { ok: { message: turn.message, model: turn.model, session_id: sessionName } }
          : {}),
        request_id: turn.request_id,
        status: turn.status,
      })
    }

    if (resource === 'turns' && item && action === 'cancel' && request.method === 'POST') {
      const turn = state.turns[item]
      if (turn && turn.status === 'running') {
        turn.status = 'cancelled'
        await saveState(state)
      }
      return Response.json({ cancelled: true })
    }

    if (resource === 'events' && request.method === 'GET') {
      let changed = false
      for (const reqId of Object.keys(state.turns)) {
        if (advanceTurn(state, reqId, sessionName)) changed = true
      }
      if (changed) await saveState(state)
      const after = Number(url.searchParams.get('after') ?? '0')
      const limit = Number(url.searchParams.get('limit') ?? '64')
      const accept = request.headers.get('accept') ?? ''
      const live = url.searchParams.get('live') === '1'

      if (accept.includes('text/event-stream')) {
        if (!live) {
          world.recordViolation('Harness.watch called /events without &live=1')
          return Response.json({
            events: state.events.filter((event) => event.seq > after),
            has_more: false,
            next_cursor: state.nextSeq - 1,
          })
        }
        if (faults.events503Probability && prng.bool(faults.events503Probability)) {
          return new Response('temporary session overload', { status: 503 })
        }
        const encoder = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            const pending = state.events.filter((event) => event.seq > after)
            for (const event of pending) {
              if (faults.dropSseProbability && prng.bool(faults.dropSseProbability)) continue
              if (faults.corruptSseProbability && prng.bool(faults.corruptSseProbability)) {
                controller.enqueue(encoder.encode('data: {"truncated":\n\n'))
                continue
              }
              controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
            }
            if (faults.midStreamResetProbability && prng.bool(faults.midStreamResetProbability)) {
              clock.schedule(clock.now() + prng.int(5, 20), {
                callback: () => {
                  try {
                    controller.error(new Error('simulated SSE mid-stream reset'))
                  } catch {}
                },
              })
              return
            }
            const latestTurn = Object.values(state.turns).find((turn) => turn.status === 'running')
            if (!latestTurn) {
              controller.close()
              return
            }
            const waitAt = Math.min(latestTurn.completeAt, clock.now() + 200)
            clock.schedule(waitAt, {
              callback: () => {
                void (async () => {
                  try {
                    const refreshed = await loadState()
                    if (!refreshed) {
                      controller.close()
                      return
                    }
                    if (advanceTurn(refreshed, latestTurn.request_id, sessionName))
                      await saveState(refreshed)
                    const fresh = refreshed.events.filter(
                      (event) => event.seq > (pending.at(-1)?.seq ?? after),
                    )
                    for (const event of fresh) {
                      if (faults.dropSseProbability && prng.bool(faults.dropSseProbability)) {
                        continue
                      }
                      if (faults.corruptSseProbability && prng.bool(faults.corruptSseProbability)) {
                        controller.enqueue(encoder.encode('data: {bad json\n\n'))
                        continue
                      }
                      controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
                    }
                    controller.close()
                  } catch {}
                })()
              },
            })
          },
        })
        return new Response(stream, {
          headers: { 'content-type': 'text/event-stream' },
          status: 200,
        })
      }

      const slice = state.events.filter((event) => event.seq > after).slice(0, limit)
      const nextCursor = slice.length ? slice.at(-1)!.seq : after
      const hasMore = state.events.some((event) => event.seq > nextCursor)
      return Response.json({
        events: slice,
        has_more: hasMore,
        next_cursor: nextCursor,
      })
    }

    return Response.json({ error: 'session route not found: ' + stripped }, { status: 404 })
  }
}
