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
  slowHandAttachMs?: number
  turnDurationMs?: [min: number, max: number]
  useSqlFileSystem?: boolean
  workspaceExecErrorProbability?: number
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
  sqlFsVerified: number
  hands: string[]
  handsMinted: number
  nextSeq: number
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

export function createSessionClass(options: {
  faults: SessionFaults
  namespace: 'SESSIONS' | 'WORKSPACES'
  onTurn?: (body: Record<string, unknown>) => void
  stats?: { directCalls: number; proxyCalls: number }
  world: Runtime.World
}): Runtime.SimDoClass {
  const { faults, namespace, onTurn, stats, world } = options
  const { clock, prng } = world

  return class SimSession {
    private readonly ctx: Runtime.SimDoState
    private readonly env: Record<string, unknown>
    private initialized = false

    constructor(ctx: Runtime.SimDoState, env: Record<string, unknown>) {
      this.ctx = ctx
      this.env = env
      this.ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS sim_session (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      )
    }

    private load(): SessionState {
      const rows = this.ctx.storage.sql
        .exec('SELECT value FROM sim_session WHERE key = ?', 'state')
        .toArray()
      if (rows[0]) return JSON.parse(rows[0]['value'] as string) as SessionState
      return {
        detached: false,
        events: [],
        fileHashes: {},
        files: {},
        sqlFsVerified: 0,
        hands: [],
        handsMinted: 0,
        nextSeq: 1,
        turns: {},
      }
    }

    private save(state: SessionState): void {
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO sim_session (key, value) VALUES (?, ?)',
        'state',
        JSON.stringify(state),
      )
    }

    private pushEvent(
      state: SessionState,
      input: { event: Record<string, unknown>; requestId: string },
    ): void {
      state.events.push({
        created_at: clock.now(),
        event: input.event,
        request_id: input.requestId,
        seq: state.nextSeq++,
      })
    }

    private advanceTurn(state: SessionState, requestId: string, sessionName: string): void {
      const turn = state.turns[requestId]
      if (!turn) return
      if (turn.status === 'running' && clock.now() >= turn.completeAt) {
        turn.status = 'completed'
        const handMode = faults.disconnectedHandMode?.(sessionName) ?? 'none'
        if (handMode === 'disconnected' || handMode === 'recovered') {
          this.pushEvent(state, {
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
          this.pushEvent(state, {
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
        this.pushEvent(state, {
          event: {
            input_tokens: 120,
            model: turn.model,
            output_tokens: 45,
            type: 'model.call.completed',
          },
          requestId,
        })
        this.pushEvent(state, {
          event: { cost_usd: 0.001, type: 'run.completed' },
          requestId,
        })
        this.pushEvent(state, {
          event: { message: turn.message, type: 'result' },
          requestId,
        })
        this.save(state)
      }
    }

    private async reportMetered(sessionName: string): Promise<void> {
      const parsed = Proxy.session(sessionName)
      const runs = this.env['RUNS'] as
        | {
            get(id: unknown): { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> }
            idFromName(name: string): unknown
          }
        | undefined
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

    async fetch(request: Request): Promise<Response> {
      if (!this.initialized) {
        this.initialized = true
        world.chargeWasm(namespace, this.ctx.id.name)
      }
      const url = new URL(request.url)
      const state = this.load()
      if (url.pathname === '/internal/delete' && request.method === 'POST') {
        state.detached = true
        this.save(state)
        return Response.json({ deleted: true })
      }
      if (state.detached) return Response.json({ error: 'session deleted' }, { status: 410 })

      if (url.pathname === Workspace.execPath && request.method === 'POST') {
        if (
          faults.workspaceExecErrorProbability &&
          prng.bool(faults.workspaceExecErrorProbability)
        ) {
          return new Response('transient workspace error', { status: 503 })
        }
        const exec = (await request.json()) as Workspace.Exec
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
                  rowsRead: 0,
                  rowsWritten: 0,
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
          if (exec.files) {
            for (const [filePath, data] of exec.files) {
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
          if (exec.files) {
            for (const [filePath, data] of exec.files) state.files[filePath] = data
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

      if (!url.pathname.startsWith('/session-proxy/sessions/')) {
        if (stats) stats.directCalls++
        world.recordViolation(
          'Session called without /session-proxy prefix (would run inside Run DO): ' + url.pathname,
        )
        return Response.json({ error: 'missing session-proxy prefix' }, { status: 400 })
      }
      if (stats) stats.proxyCalls++

      const auth = request.headers.get('authorization')
      if (auth !== 'Bearer ' + String(this.env['ACCESS_TOKEN'] ?? '')) {
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      }

      const stripped = url.pathname.slice('/session-proxy'.length)
      const parts = stripped.split('/').filter(Boolean)
      const sessionName = decodeURIComponent(parts[1] ?? '')
      const resource = parts[2]
      const item = parts[3] ? decodeURIComponent(parts[3]) : undefined
      const action = parts[4]

      if (resource === 'hands' && request.method === 'POST') {
        state.handsMinted++
        this.save(state)
        const delay = faults.slowHandAttachMs ?? 0
        if (delay > 0) {
          clock.schedule(clock.now() + delay, {
            callback: () => {
              const latest = this.load()
              if (!latest.hands.includes('slot')) {
                latest.hands.push('slot')
                this.save(latest)
              }
            },
          })
        } else if (!state.hands.includes('slot')) {
          state.hands.push('slot')
          this.save(state)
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
          model?: string
          request_id: string
        }
        onTurn?.(body)
        const existing = state.turns[body.request_id]
        if (existing) {
          this.advanceTurn(state, body.request_id, sessionName)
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
        this.pushEvent(state, {
          event: { type: 'turn.started' },
          requestId: body.request_id,
        })
        this.save(state)
        await this.reportMetered(sessionName).catch(() => undefined)
        return Response.json({ request_id: body.request_id, status: 'running' })
      }

      if (resource === 'turns' && item && !action && request.method === 'GET') {
        if (faults.forgottenProbability && prng.bool(faults.forgottenProbability)) {
          return Response.json({ error: 'turn forgotten' }, { status: 404 })
        }
        this.advanceTurn(state, item, sessionName)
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
          this.save(state)
        }
        return Response.json({ cancelled: true })
      }

      if (resource === 'events' && request.method === 'GET') {
        for (const reqId of Object.keys(state.turns)) this.advanceTurn(state, reqId, sessionName)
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
              const latestTurn = Object.values(state.turns).find(
                (turn) => turn.status === 'running',
              )
              if (!latestTurn) {
                controller.close()
                return
              }
              const waitAt = Math.min(latestTurn.completeAt, clock.now() + 200)
              clock.schedule(waitAt, {
                callback: () => {
                  try {
                    const refreshed = this.load()
                    this.advanceTurn(refreshed, latestTurn.request_id, sessionName)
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
}
