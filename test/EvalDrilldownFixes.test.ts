import assert from 'node:assert/strict'
import test from 'node:test'

import * as Atif from '../src/Atif.ts'
import * as CodexFallback from '../src/CodexFallback.ts'
import * as Config from '../src/Config.ts'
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

test('Harness.events sends max_bytes and halves it alongside limit down to 256 KiB on memory limit retries', async () => {
  const { harness } = await Runtime.loadWorker()
  const requests: Array<{ limit: number; maxBytes: number }> = []
  const sampleEvents = [
    {
      created_at: 1,
      event: { event: { type: 'run.started' }, source: 'agent' },
      request_id: 'req-1',
      seq: 1,
    },
    {
      created_at: 2,
      event: { event: { type: 'turn.ended' }, source: 'agent' },
      request_id: 'req-1',
      seq: 2,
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
          const limit = Number(url.searchParams.get('limit') ?? '0')
          const maxBytes = Number(url.searchParams.get('max_bytes') ?? '0')
          requests.push({ limit, maxBytes })
          if (maxBytes > 256 * 1024 || limit > 8) throw new Error('Worker exceeded memory limit.')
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
      get: () => ({
        async fetch() {
          return Response.json([])
        },
      }),
      idFromName: (name: string) => name,
    },
  } as unknown as Parameters<typeof harness.events>[0]

  const events = await harness.events(env, 'sess-bytes', 'req-1')
  assert.equal(events.length, 2)
  assert.deepEqual(requests, [
    { limit: 128, maxBytes: 2 * 1024 * 1024 },
    { limit: 64, maxBytes: 1024 * 1024 },
    { limit: 32, maxBytes: 512 * 1024 },
    { limit: 16, maxBytes: 256 * 1024 },
    { limit: 8, maxBytes: 256 * 1024 },
  ])

  const singleLimitRequests: Array<{ limit: number; maxBytes: number }> = []
  const singleLimitEnv = {
    ...env,
    EVENT_PAGE_SIZE: '1',
    SELF: {
      async fetch(request: Request) {
        const url = new URL(request.url)
        if (url.pathname.includes('/turns/')) {
          return Response.json({ request_id: 'req-1', status: 'completed' })
        }
        if (url.pathname.endsWith('/events')) {
          const after = Number(url.searchParams.get('after') ?? '0')
          const limit = Number(url.searchParams.get('limit') ?? '0')
          const maxBytes = Number(url.searchParams.get('max_bytes') ?? '0')
          singleLimitRequests.push({ limit, maxBytes })
          if (maxBytes > 256 * 1024) throw new Error('Worker exceeded memory limit.')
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
  } as unknown as Parameters<typeof harness.events>[0]

  const singleEvents = await harness.events(singleLimitEnv, 'sess-bytes-single', 'req-1')
  assert.equal(singleEvents.length, 2)
  assert.deepEqual(singleLimitRequests, [
    { limit: 1, maxBytes: 2 * 1024 * 1024 },
    { limit: 1, maxBytes: 1024 * 1024 },
    { limit: 1, maxBytes: 512 * 1024 },
    { limit: 1, maxBytes: 256 * 1024 },
    { limit: 1, maxBytes: 256 * 1024 },
  ])
})

test('reconcileTurnRead reconciles stale running status against persisted Session DO turn_report', async () => {
  const { worker } = await Runtime.loadWorker()
  const reconcileTurnRead = (
    worker as unknown as {
      reconcileTurnRead: (
        request: Request,
        target: { env: unknown; pending: Promise<Response> },
      ) => Promise<Response>
    }
  ).reconcileTurnRead
  const readOpenCalls: Array<{ request_id?: string; scope: string }> = []
  let persistedReport: string | undefined = JSON.stringify({
    ok: { message: 'done' },
    request_id: 'attempt',
    status: 'completed',
  })
  let shouldThrow = false

  const env = {
    SESSIONS: {
      idFromName: (name: string) => name,
      get: () => ({
        async readOpen(request: { request_id?: string; scope: string }) {
          readOpenCalls.push(request)
          if (shouldThrow) throw new Error('transient do error')
          return persistedReport === undefined ? {} : { turn_report: persistedReport }
        },
      }),
    },
  }

  const req = new Request('https://nanoeval.internal/sessions/sess-zombie/turns/attempt')
  const reconciled = (await (
    await reconcileTurnRead(req, {
      env,
      pending: Promise.resolve(Response.json({ request_id: 'attempt', status: 'running' })),
    })
  ).json()) as { ok?: { message?: string }; status: string }
  assert.equal(reconciled.status, 'completed')
  assert.equal(reconciled.ok?.message, 'done')
  assert.deepEqual(readOpenCalls, [{ request_id: 'attempt', scope: 'owner' }])

  persistedReport = undefined
  const stillRunning = (await (
    await reconcileTurnRead(req, {
      env,
      pending: Promise.resolve(Response.json({ request_id: 'attempt', status: 'running' })),
    })
  ).json()) as { status: string }
  assert.equal(stillRunning.status, 'running')

  shouldThrow = true
  const fallbackRunning = (await (
    await reconcileTurnRead(req, {
      env,
      pending: Promise.resolve(Response.json({ request_id: 'attempt', status: 'running' })),
    })
  ).json()) as { status: string }
  assert.equal(fallbackRunning.status, 'running')

  const callsBeforeSkipped = readOpenCalls.length
  const directCompleted = (await (
    await reconcileTurnRead(req, {
      env,
      pending: Promise.resolve(Response.json({ request_id: 'attempt', status: 'completed' })),
    })
  ).json()) as { status: string }
  assert.equal(directCompleted.status, 'completed')

  const unauthorized = await reconcileTurnRead(req, {
    env,
    pending: Promise.resolve(Response.json({ error: 'unauthorized' }, { status: 401 })),
  })
  assert.equal(unauthorized.status, 401)
  assert.equal(readOpenCalls.length, callsBeforeSkipped)
})

test('Config.verifyBudgetSec and Config.rowSec include separate.collect hook timeouts', () => {
  const verifier = {
    env: {},
    separate: {
      artifacts: [{ exclude: [], source: '/tmp/results.json' }],
      collect: [
        { command: 'pg_dump', timeoutSec: 180 },
        { command: 'redis-cli save', timeoutSec: 60 },
        { command: 'git diff', timeoutSec: 300 },
        { command: 'hook4', timeoutSec: 60 },
        { command: 'hook5', timeoutSec: 60 },
      ],
      resources: { cpus: 2, memoryMb: 4096, storageMb: 10240 },
    },
    timeoutSec: 600,
  }
  assert.equal(Config.verifyBudgetSec(verifier), 1260)
  assert.equal(Config.verifyBudgetSec({ timeoutSec: 600 }), 600)
  assert.equal(
    Config.rowSec(
      { setupSec: 300 },
      { agent: { timeoutSec: 1800 }, setupTimeoutSec: 300, verifier },
    ),
    300 + 1800 + 1260,
  )
})

test('slot.sh preserves symlinks in carry(), avoids chmod 777 on artifact parents, forks compose, and reads reward.json', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const cp = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFile = promisify(cp.execFile)

  const slotSh = await fs.readFile(new URL('../sandbox/slot.sh', import.meta.url), 'utf8')
  assert.ok(
    !slotSh.includes('mkdir -p "$1" && chmod 777 "$1"'),
    'separate() must not chmod 777 artifact parent directories like /tmp or /app',
  )
  assert.ok(
    slotSh.includes('if [ -d "$dir/compose" ]; then cp -R "$dir/compose" "$to/compose"; fi'),
    'cmd__fork must preserve compose directory for branched compose runs',
  )

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nanoeval-slot-dd5-'))
  try {
    const srcLink = path.join(tmp, 'dangling-link')
    const dstLink = path.join(tmp, 'copied', 'dangling-link')
    await fs.symlink('/nonexistent/guest/target', srcLink)
    const verifierDir = path.join(tmp, 'slot1', 'verifier')
    await fs.mkdir(verifierDir, { recursive: true })
    await fs.writeFile(
      path.join(verifierDir, 'reward.json'),
      JSON.stringify({ passed: 29, reward: 0.75, total: 29 }),
    )

    const fnExtract = [
      slotSh.match(/carry\(\) \{[\s\S]*?\n\}/)?.[0] ?? '',
      slotSh.match(/reward\(\) \{[\s\S]*?\n\}/)?.[0] ?? '',
      'carry ' + JSON.stringify(srcLink) + ' ' + JSON.stringify(dstLink),
      'reward ' + JSON.stringify(path.join(tmp, 'slot1')),
    ].join('\n')

    const { stdout } = await execFile('bash', ['-euo', 'pipefail', '-c', fnExtract])
    assert.equal(stdout.trim(), '0.75')
    assert.equal(await fs.readlink(dstLink), '/nonexistent/guest/target')
  } finally {
    await fs.rm(tmp, { force: true, recursive: true })
  }
})
