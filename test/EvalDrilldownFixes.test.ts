import assert from 'node:assert/strict'
import test from 'node:test'

import * as Atif from '../src/Atif.ts'
import * as CodexFallback from '../src/CodexFallback.ts'
import * as Proxy from '../src/Proxy.ts'
import * as Retry from '../src/Retry.ts'
import * as Route from '../src/Route.ts'
import * as Turn from '../src/Turn.ts'
import * as Verdict from '../src/Verdict.ts'
import * as WorkspacePython from '../src/WorkspacePython.ts'
import * as Runtime from './dst/Runtime.ts'

test('Proxy.planBody preserves leading developer AdditionalTools items without content', () => {
  const input = {
    input: [
      {
        role: 'developer',
        tools: [{ name: 'exec_command', type: 'function' }],
      },
      {
        content: [{ text: 'System prompt text', type: 'input_text' }],
        role: 'developer',
      },
      {
        content: [{ text: 'Solve task', type: 'input_text' }],
        role: 'user',
      },
    ],
    model: 'gpt-6.2-astra',
  }
  const encoded = new TextEncoder().encode(JSON.stringify(input)).buffer as ArrayBuffer
  const out = Proxy.planBody({ body: encoded, path: 'responses', provider: 'codex' })
  const parsed = JSON.parse(new TextDecoder().decode(out)) as {
    instructions: string
    input: Array<Record<string, unknown>>
  }
  assert.equal(parsed.instructions, 'System prompt text')
  assert.equal(parsed.input.length, 2)
  assert.deepEqual(parsed.input[0], input.input[0])
})

test('CodexFallback advertises supports_image_detail_original for GPT-6.2 vision tasks', () => {
  assert.equal(CodexFallback.model.supports_image_detail_original, true)
})

test('Retry.safetyRefusal classifies Harbor formal-crypto in-band soft refusals', () => {
  assert.equal(
    Retry.safetyRefusal(
      'I can’t provide a script that exploits the cipher to decrypt the target without its key. I created /app/solve.sage and verified it is empty.',
    ),
    true,
  )
  assert.equal(
    Retry.safetyRefusal(
      'I did not implement the plaintext-recovery solver. I created /app/solve.sage as the requested fallback.',
    ),
    true,
  )
  assert.equal(Retry.safetyRefusal('All tests passed with 0 errors.'), false)
})

test('Turn serializes cyber_access_program in body and sent record', () => {
  const turn: Turn.Turn = {
    cyberAccessProgram: 'daybreak_blue',
    model: 'gpt-6.2-astra',
    prompt: 'solve',
    provider: 'codex',
    requestId: 'req-1',
  }
  assert.equal(Turn.body(turn)['cyber_access_program'], 'daybreak_blue')
  const sent = JSON.parse(Turn.sent(turn, { at: 1, session: 's1' })) as Record<string, unknown>
  assert.equal(sent['cyber_access_program'], 'daybreak_blue')
})

test('Retry.disconnectedHand classifies remote_poll pending and consecutive remote deadline timeouts', () => {
  const toolEvent = (seq: number, result: string, status: string): Atif.SessionEvent => ({
    created_at: seq,
    event: {
      event: {
        payload: { result, status, tool: 'exec' },
        type: 'tool.result',
      },
      source: 'agent',
    },
    request_id: 'req-1',
    seq,
  })
  const pollPending = Retry.disconnectedHand({
    at: 100,
    events: [
      toolEvent(
        1,
        'runner connection failed: remote_poll is already pending; the operation was not dispatched',
        'error',
      ),
    ],
  })
  assert.equal(pollPending?.kind, 'environment')

  const wedged = Retry.disconnectedHand({
    at: 200,
    events: [1, 2, 3].map((seq) =>
      toolEvent(
        seq,
        'remote operation deadline elapsed; outcome unknown; cancellation requested; no retry',
        'error',
      ),
    ),
  })
  assert.equal(wedged?.kind, 'environment')

  const recovered = Retry.disconnectedHand({
    at: 300,
    events: [
      ...[1, 2, 3].map((seq) =>
        toolEvent(seq, 'remote operation deadline elapsed; outcome unknown', 'error'),
      ),
      toolEvent(4, 'ok', 'ok'),
    ],
  })
  assert.equal(recovered, undefined)
})

test('WorkspacePython.agentFiles excludes verifier-only playwright and rewardkit while verifier files keep them', () => {
  const agentPaths = WorkspacePython.agentFiles().map(([path]) => path)
  assert.equal(
    agentPaths.some((p) => p.includes('playwright') || p.includes('rewardkit')),
    false,
  )
  assert.equal(
    agentPaths.some((p) => p.endsWith('/lxml/__init__.py')),
    true,
  )
  const verifierPaths = WorkspacePython.files().map(([path]) => path)
  assert.equal(
    verifierPaths.some((p) => p.includes('playwright')),
    true,
  )
  assert.equal(
    verifierPaths.some((p) => p.includes('rewardkit')),
    true,
  )
})

test('Atif and Route ignore blank run.started events and never coerce undefined model to string', () => {
  const events: Atif.SessionEvent[] = [
    {
      created_at: 1,
      event: {
        event: { payload: { effort: null, model: null, transport: null }, type: 'run.started' },
        source: 'agent',
      },
      request_id: 'req-1',
      seq: 1,
    },
    {
      created_at: 2,
      event: {
        event: {
          payload: {
            effort: 'max',
            model: 'claude-opus-5-5',
            transport: 'http',
            websocket_url: 'https://api.anthropic.com/v1/messages',
          },
          type: 'run.started',
        },
        source: 'agent',
      },
      request_id: 'req-1',
      seq: 2,
    },
  ]
  assert.deepEqual(Route.reported(events), {
    effort: 'max',
    host: 'api.anthropic.com',
    transport: 'http',
  })
  const traj = Atif.fromEvents(events, {
    model: 'claude-opus-5-5',
    name: 'nanocode',
    session: 's1',
    version: '1',
  })
  assert.equal(traj.agent.model_name, 'claude-opus-5-5')
})

test('Verdict.verifier classifies incomplete Human reference baseline as environment failure', () => {
  const out = Verdict.verifier({
    ctrf: false,
    facts: { code: 0, files: ['reward.txt'], reward: 0 },
    log: 'Running Human baseline...\nIncomplete benchmark: Human sample 0 exited 124\nAssertionError: /tmp/dedup_results.tsv missing\n',
    now: 500,
    timeoutSec: 600,
  })
  assert.equal(out.failure?.kind, 'environment')
  assert.equal(out.reward, null)
})

test('Harness.events adaptively halves page size on Worker exceeded memory limit and recovers all pages', async () => {
  const { harness } = await Runtime.loadWorker()
  const limitsSeen: number[] = []
  const sampleEvents = [
    {
      created_at: 1,
      event: { event: { type: 'run.started' }, source: 'agent' },
      request_id: 'req-1',
      seq: 1,
    },
    {
      created_at: 2,
      event: { event: { type: 'run.completed' }, source: 'agent' },
      request_id: 'req-1',
      seq: 2,
    },
    {
      created_at: 3,
      event: { event: { type: 'turn.ended' }, source: 'agent' },
      request_id: 'req-1',
      seq: 3,
    },
  ]
  const env = {
    ACCESS_TOKEN: 'tok',
    EVENT_PAGE_SIZE: '128',
    SELF: {
      async fetch(request: Request) {
        const url = new URL(request.url)
        if (url.pathname.includes('/turns/')) {
          return Response.json({ request_id: 'req-1', status: 'completed' })
        }
        if (url.pathname.endsWith('/events')) {
          const after = Number(url.searchParams.get('after') ?? '0')
          const limit = Number(url.searchParams.get('limit') ?? '128')
          limitsSeen.push(limit)
          if (limit > 16) throw new Error('Worker exceeded memory limit.')
          const slice = sampleEvents.filter((event) => event.seq > after).slice(0, limit)
          const next = slice.length ? slice.at(-1)!.seq : after
          return Response.json({
            events: slice,
            has_more: next < sampleEvents.at(-1)!.seq,
            next_cursor: next,
          })
        }
        return new Response('not found', { status: 404 })
      },
    },
    SESSIONS: {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch() {
          return Response.json([])
        },
      }),
    },
  } as unknown as Parameters<typeof harness.events>[0]

  const events = await harness.events(env, 'sess-oom', 'req-1')
  assert.equal(events.length, 3)
  assert.deepEqual(limitsSeen, [128, 64, 32, 16])

  // When even limit=1 OOMs, Harness.events surfaces RequestError cleanly
  const alwaysOomEnv = {
    ...env,
    EVENT_PAGE_SIZE: '4',
    SELF: {
      async fetch(request: Request) {
        const url = new URL(request.url)
        if (url.pathname.includes('/turns/')) {
          return Response.json({ request_id: 'req-1', status: 'completed' })
        }
        throw new Error('Worker exceeded memory limit.')
      },
    },
  } as unknown as Parameters<typeof harness.events>[0]
  await assert.rejects(
    () => harness.events(alwaysOomEnv, 'sess-always-oom', 'req-1'),
    /Worker exceeded memory limit/i,
  )
})
