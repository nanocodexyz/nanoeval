import assert from 'node:assert/strict'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Bash, MemoryFileSystem, Node } from 'nanocode-ts/bash'
import * as Config from '../src/Config.ts'
import * as Ledger from '../src/Ledger.ts'
import type * as Sql from '../src/Sql.ts'
import * as Turn from '../src/Turn.ts'
import * as Runtime from './dst/Runtime.ts'

async function startServer(
  handler: (body: string, url: string) => { body: string; status: number },
) {
  const seen: { body: string; url: string }[] = []
  const server = Http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ body, url: request.url ?? '' })
      const out = handler(body, request.url ?? '')
      response.writeHead(out.status, { 'content-type': 'application/json' }).end(out.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    seen,
    url,
  }
}

function runsStub(handler: (pathname: string, body?: unknown) => Promise<Response> | Response) {
  return {
    get: () => ({
      fetch: async (input: Request | string, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.url)
        const text =
          typeof input === 'string'
            ? typeof init?.body === 'string'
              ? init.body
              : undefined
            : await input.text()
        return handler(url.pathname, text ? JSON.parse(text) : undefined)
      },
    }),
    idFromName: (name: string) => name,
  }
}

test('Sessions.egress strips codex web_search tools and refuses forced search tool_choice on blocklisted runs', async () => {
  const { sessions } = await Runtime.loadWorker()
  const upstream = await startServer(() => ({ body: '{"id":"ok"}', status: 200 }))
  try {
    const env = {
      OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: upstream.url,
      RUNS: runsStub((pathname, body) => {
        if (pathname.endsWith('/agent'))
          return Response.json({
            id: 'codex-arm',
            model: 'gpt-6-luna',
            provider: 'codex',
            webBlocklist: [{ host: 'github.com' }],
          })
        if (pathname === '/metered') {
          const payload = body as Record<string, unknown>
          if ('admit' in payload) return Response.json({ flight: 1 })
          return Response.json({ ok: true })
        }
        return Response.json({ ok: true })
      }),
    }
    const egress = sessions.egress!(env)
    const sessionName = '11111111-1111-4111-8111-111111111111-a00001-1'
    const dispatch = {
      authority: { session_name: sessionName },
      endpoint: upstream.url + '/responses',
      headers: { 'content-type': 'application/json' },
      kind: 'model',
      provider: 'codex',
      request_id: 'req-1',
    }
    const stripped = await egress.fetch(
      new Request('https://egress.internal/model', {
        body: JSON.stringify({
          model: 'gpt-6-luna',
          tools: [
            { name: 'bash', type: 'function' },
            { type: 'web_search' },
            { type: 'web_search_preview' },
          ],
        }),
        headers: {
          'content-type': 'application/json',
          'x-nanocode-model': JSON.stringify(dispatch),
        },
        method: 'POST',
      }),
    )
    assert.equal(stripped.status, 200)
    assert.equal(upstream.seen.length, 1)
    const forwarded = JSON.parse(upstream.seen[0]!.body) as { tools: unknown[] }
    assert.deepEqual(forwarded.tools, [{ name: 'bash', type: 'function' }])

    const refused = await egress.fetch(
      new Request('https://egress.internal/model', {
        body: JSON.stringify({
          model: 'gpt-6-luna',
          tool_choice: { type: 'web_search' },
          tools: [{ name: 'bash', type: 'function' }],
        }),
        headers: {
          'content-type': 'application/json',
          'x-nanocode-model': JSON.stringify(dispatch),
        },
        method: 'POST',
      }),
    )
    assert.equal(refused.status, 400)
    assert.equal(upstream.seen.length, 1)
  } finally {
    await upstream.close()
  }
})

test('Sessions.egress fails closed with 503 when RUNS /metered admission fails', async () => {
  const { sessions } = await Runtime.loadWorker()
  const upstream = await startServer(() => ({ body: '{"id":"should-not-hit"}', status: 200 }))
  try {
    const env = {
      OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: upstream.url,
      RUNS: runsStub((pathname, body) => {
        if (pathname === '/metered' && body && 'admit' in (body as Record<string, unknown>))
          return new Response('boom', { status: 500 })
        return Response.json({ ok: true })
      }),
    }
    const egress = sessions.egress!(env)
    const sessionName = '22222222-2222-4222-8222-222222222222-a00001-1'
    const dispatch = {
      authority: { session_name: sessionName },
      endpoint: upstream.url + '/responses',
      headers: { 'content-type': 'application/json' },
      kind: 'model',
      provider: 'codex',
      request_id: 'req-2',
    }
    const response = await egress.fetch(
      new Request('https://egress.internal/model', {
        body: JSON.stringify({ model: 'gpt-6-luna' }),
        headers: {
          'content-type': 'application/json',
          'x-nanocode-model': JSON.stringify(dispatch),
        },
        method: 'POST',
      }),
    )
    assert.equal(response.status, 503)
    assert.equal(upstream.seen.length, 0)
    const payload = (await response.json()) as { error: { type: string } }
    assert.equal(payload.error.type, 'admission_error')
  } finally {
    await upstream.close()
  }
})

test('Node.commands() respects ctx.fetch for offline workspace enforcement and Sessions.ts does not override it', async () => {
  const fs = MemoryFileSystem.create()
  let calls = 0
  const denyFetch: typeof fetch = async () => {
    calls++
    throw new Error('network access is disabled for this task')
  }
  const bash = await Bash.create({
    commands: Node.commands(),
    cwd: '/app',
    fetch: denyFetch,
    fs,
  })
  const ran = await bash.exec(
    'node -e "fetch(\'https://example.com\').catch(e => { console.error(e.message); process.exit(1) })"',
  )
  assert.equal(ran.exitCode, 1)
  assert.equal(calls, 1)
  assert.match(ran.stderr, /network access is disabled for this task/)

  const sessionsSource = Fs.readFileSync(
    Path.resolve(import.meta.dirname, '..', 'worker', 'Sessions.ts'),
    'utf8',
  )
  assert.ok(sessionsSource.includes('Node.commands()'))
  assert.ok(!sessionsSource.includes('Node.commands({ fetch })'))
})

test('Turn.initialPrompt includes non-default workspace workdir, MCP server notes, and preflight prompt', () => {
  const prompt = Turn.initialPrompt({
    facts: 'Python 3.12',
    instruction: 'Fix the bug.',
    mcpServers: [{ name: 'docs', transport: 'sse', url: 'http://127.0.0.1:9000/sse' }],
    preflight: true,
    workspaceWorkdir: '/workspace/repo',
  })
  assert.ok(prompt.startsWith('[Workspace working directory: /workspace/repo]\n\n'))
  assert.ok(
    prompt.includes(
      '[MCP servers running in this environment: docs (sse): http://127.0.0.1:9000/sse]\n\n',
    ),
  )
  assert.ok(prompt.includes('Python 3.12'))
  assert.ok(prompt.includes('Fix the bug.'))

  const defaultDir = Turn.initialPrompt({
    instruction: 'Plain task.',
    workspaceWorkdir: '/app',
  })
  assert.equal(defaultDir, 'Plain task.')
})

function makeStorage(): Runtime.SimStorage {
  const db = new DatabaseSync(':memory:')
  return {
    deleteAlarm: async () => {},
    deleteAll: async () => {},
    getAlarm: async () => null,
    setAlarm: async () => {},
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query)
        const params = bindings as (string | number | Uint8Array | null)[]
        const rows = stmt.columns().length
          ? (stmt.all(...params) as Record<string, unknown>[])
          : (stmt.run(...params), [])
        return {
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          one: () => rows[0]!,
          raw: () => rows.map((row) => Object.values(row))[Symbol.iterator](),
          rowsRead: rows.length,
          rowsWritten: 0,
          toArray: () => rows,
        }
      },
    },
    transactionSync: <T>(work: () => T) => work(),
  }
}

test('Run disables webSearch for codex under webBlocklist, shares initialPrompt across agent and branched, and cleans up hybrid workspace sessions', async () => {
  const { worker } = await Runtime.loadWorker()
  const workspaceDeletes: string[] = []
  const agentDeletes: string[] = []
  const makeNs = (seen: string[]) => ({
    get: (id: unknown) => ({
      fetch: async () => {
        seen.push(String(id))
        return Response.json({ ok: true })
      },
    }),
    idFromName: (name: string) => name,
  })
  const storage = makeStorage()
  const env = {
    REMOTE_TIMEOUT_MS: '30000',
    SESSIONS: makeNs(agentDeletes),
    WORKSPACES: makeNs(workspaceDeletes),
  }
  const ctx = {
    id: { equals: () => true, name: 'run-hybrid', toString: () => 'run-hybrid' },
    storage,
    waitUntil: () => {},
  } as unknown as Runtime.SimDoState
  const run = new worker.Run(ctx, env) as unknown as {
    complete(row: unknown, input: unknown): Promise<boolean>
    initialPrompt(row: unknown, input: { facts?: string; instruction: string }): string
    sql: Sql.Sql
    webSearch(row: unknown, provider?: string): { webSearch?: false }
  }

  const workspaceTask = {
    agent: { timeoutSec: 60 },
    checksum: 'abc',
    environment: { kind: 'workspace', workdir: '/custom/dir' },
    files: {},
    id: 't1',
    mcpServers: [{ name: 'db', transport: 'http', url: 'http://127.0.0.1:8080/mcp' }],
    name: 't1',
    network: { allowInternet: true },
    verifier: { timeoutSec: 60 },
  }
  const config = Config.parse({
    agents: [
      { id: 'cx', model: 'gpt-6-luna', provider: 'codex' },
      { id: 'cl', model: 'claude-sonnet-4-6', provider: 'claude' },
    ],
    attempts: 1,
    budget: { sandboxUsd: 1 },
    eval: { name: 'test-eval', version: 'deadbeef' },
    limits: { attachSec: 30, claims: 1, leaseSec: 60, setupSec: 60, stepRetries: 0 },
    name: 'hybrid-test',
    sandbox: {
      backend: 'hybrid',
      disks: 'remove',
      max: 1,
      network: 'host',
      pollMs: 1000,
      provider: 'local',
    },
    webBlocklist: ['github.com'],
  })
  const runId = '33333333-3333-4333-8333-333333333333'
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'run',
    JSON.stringify({ createdAt: 1000, eval: config.eval, id: runId, name: config.name }),
  )
  run.sql.run('INSERT INTO meta (key, value) VALUES (?, ?)', 'config', JSON.stringify(config))
  run.sql.run('INSERT INTO tasks (name, body) VALUES (?, ?)', 't1', JSON.stringify(workspaceTask))
  Ledger.create(run.sql, [
    { agent: 'cx', n: 1, task: 't1' },
    { agent: 'cl', n: 1, task: 't1' },
  ])
  const rows = Ledger.all(run.sql)
  const cxRow = rows.find((item) => item.agent === 'cx')!
  const clRow = rows.find((item) => item.agent === 'cl')!

  assert.deepEqual(run.webSearch(cxRow), { webSearch: false })
  assert.deepEqual(run.webSearch(clRow), {})
  assert.deepEqual(run.webSearch(clRow, 'codex'), { webSearch: false })

  const prompt = run.initialPrompt(cxRow, { instruction: 'Solve it.' })
  assert.ok(prompt.includes('[Workspace working directory: /custom/dir]'))
  assert.ok(
    prompt.includes(
      '[MCP servers running in this environment: db (http): http://127.0.0.1:8080/mcp]',
    ),
  )
  assert.ok(prompt.endsWith('Solve it.'))

  const sessionName = runId + '-' + cxRow.id + '-1'
  run.sql.run(
    'UPDATE attempts SET claim = 1, phase = ?, session = ?, started_at = ? WHERE id = ?',
    'verifying',
    sessionName,
    1000,
    cxRow.id,
  )
  const activeRow = Ledger.get(run.sql, cxRow.id)!
  const done = await run.complete(activeRow, {
    collect: false,
    reward: 1,
  })
  assert.equal(done, true)
  assert.equal(workspaceDeletes.length, 1)
  assert.ok(workspaceDeletes[0]!.includes(sessionName), workspaceDeletes[0])
  assert.deepEqual(agentDeletes, [])
})

test('Run persists ask_deadlines in SQLite across Durable Object restarts and clears them per session', async () => {
  const { worker } = await Runtime.loadWorker()
  const storage = makeStorage()
  const env = { REMOTE_TIMEOUT_MS: '30000' }
  const ctx = {
    id: { equals: () => true, name: 'run-ask-deadlines', toString: () => 'run-ask-deadlines' },
    storage,
    waitUntil: () => {},
  } as unknown as Runtime.SimDoState
  type RunWithDeadlines = {
    clearAskDeadlines(session: string): void
    readAskDeadline(session: string, requestId: string): { at: number; limitMs: number } | undefined
    rememberAskDeadline(
      session: string,
      requestId: string,
      deadline: { at: number; limitMs: number } | undefined,
    ): void
  }
  const run1 = new worker.Run(ctx, env) as unknown as RunWithDeadlines
  const deadline = { at: 1_800_000_000_000, limitMs: 600_000 }
  run1.rememberAskDeadline('sess-a', 'req-1', deadline)
  run1.rememberAskDeadline('sess-b', 'req-2', { at: 1_800_000_100_000, limitMs: 300_000 })

  // Simulate a fresh Durable Object instance backed by the same SQLite storage
  const run2 = new worker.Run(ctx, env) as unknown as RunWithDeadlines
  assert.deepEqual(run2.readAskDeadline('sess-a', 'req-1'), deadline)
  assert.deepEqual(run2.readAskDeadline('sess-b', 'req-2'), {
    at: 1_800_000_100_000,
    limitMs: 300_000,
  })

  run2.clearAskDeadlines('sess-a')
  const run3 = new worker.Run(ctx, env) as unknown as RunWithDeadlines
  assert.equal(run3.readAskDeadline('sess-a', 'req-1'), undefined)
  assert.deepEqual(run3.readAskDeadline('sess-b', 'req-2'), {
    at: 1_800_000_100_000,
    limitMs: 300_000,
  })
})
