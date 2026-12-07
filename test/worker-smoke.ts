import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Net from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = Net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('could not allocate a local port'))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

async function waitForHealth(
  base: string,
  options: { child: ReturnType<typeof spawn>; logs: string[] },
): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (options.child.exitCode !== null)
      throw new Error(
        'wrangler dev exited early with ' + options.child.exitCode + '\n' + options.logs.join(''),
      )
    try {
      const response = await fetch(base + '/health')
      if (response.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('wrangler dev did not become healthy\n' + options.logs.join(''))
}

async function main(): Promise<void> {
  const started = Date.now()
  const port = await freePort()
  const base = 'http://127.0.0.1:' + port
  const token = 'smoke-secret'
  const persist = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-worker-smoke-'))
  const logs: string[] = []
  const wrangler = Path.resolve('node_modules/.bin/wrangler')
  const child = spawn(
    wrangler,
    [
      'dev',
      '-c',
      'wrangler.jsonc',
      '--local',
      '--port',
      String(port),
      '--persist-to',
      persist,
      '--var',
      'ACCESS_TOKEN:' + token,
      '--var',
      'ANTHROPIC_API_KEY:sk-ant-smoke',
      '--var',
      'PLAN_SECRET:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      '--var',
      'REMOTE_TIMEOUT_MS:300',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  child.stdout?.on('data', (chunk) => logs.push(String(chunk)))
  child.stderr?.on('data', (chunk) => logs.push(String(chunk)))

  const request = async <T>(
    path: string,
    options: {
      body?: unknown
      headers?: Record<string, string>
      method?: string
      token?: string
    } = {},
  ): Promise<{ json: T; status: number }> => {
    const response = await fetch(base + path, {
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      headers: {
        authorization: 'Bearer ' + (options.token ?? token),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      method: options.method ?? 'GET',
    })
    const text = await response.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {}
    return { json: parsed as T, status: response.status }
  }

  try {
    await waitForHealth(base, { child, logs })

    const version = await request<{ protocol: number }>('/v1/version')
    assert.equal(version.status, 200)
    assert.equal(version.json.protocol, 2)

    const routes = await request<Record<string, unknown>>('/v1/routes')
    assert.equal(routes.status, 200)

    const plans = await request<Record<string, unknown>>('/v1/plans')
    assert.equal(plans.status, 200)

    const handsMint = await request<{ token: string }>('/sessions/smoke-check/hands', {
      method: 'POST',
    })
    assert.equal(handsMint.status, 200)
    assert.ok(handsMint.json.token)

    const handsList = await request<{ hands: unknown[] }>('/sessions/smoke-check/hands')
    assert.equal(handsList.status, 200)
    assert.ok(Array.isArray(handsList.json.hands))

    const env = { ...process.env, NANOEVAL_TOKEN: token, NANOEVAL_URL: base }
    const imported = spawnSync(
      process.execPath,
      [
        'cli/nanoeval.ts',
        'import',
        '--task',
        'test/fixtures/background-process',
        '--eval',
        'smoke-eval',
        '--backend',
        'dir',
        '--store',
        'r2',
      ],
      { encoding: 'utf8', env },
    )
    assert.equal(imported.status, 0, imported.stderr || imported.stdout)

    const created = spawnSync(
      process.execPath,
      [
        'cli/nanoeval.ts',
        'run',
        '--eval',
        'smoke-eval',
        '--agent',
        'smoke=claude:claude-sonnet-4-6',
        '--backend',
        'dir',
        '--sandboxes',
        '0',
      ],
      { encoding: 'utf8', env, timeout: 4000 },
    )
    const runMatch = /run ([0-9a-f-]{36}):/.exec((created.stdout ?? '') + (created.stderr ?? ''))
    assert.ok(runMatch?.[1], 'run id missing: ' + created.stdout + created.stderr)
    const runId = runMatch[1]

    const registered = await request<{ runner: number; token: string }>(
      '/v1/runs/' + runId + '/runners',
      {
        body: { name: 'smoke-runner' },
        method: 'POST',
      },
    )
    assert.equal(registered.status, 201)
    const runnerToken = registered.json.token
    const runnerId = registered.json.runner

    const hello = await request('/v1/runs/' + runId + '/runner/hello', {
      body: {
        capabilities: { backend: 'dir', network: 'host' },
        capacity: { cpus: 4, memoryMb: 4096 },
        runner: runnerId,
      },
      method: 'POST',
      token: runnerToken,
    })
    assert.equal(hello.status, 200)

    const claimed = await request<{ rows: Array<{ claim: string; id: string }> }>(
      '/v1/runs/' + runId + '/runner/claims',
      {
        body: {
          offer: { cpus: 4, disk: 100_000, memory: 4096, memoryMb: 4096, slots: 2 },
          report: { active: 0, claims: [] },
          runner: runnerId,
          waitMs: 500,
        },
        method: 'POST',
        token: runnerToken,
      },
    )
    assert.equal(claimed.status, 200)
    const row = claimed.json.rows[0]
    assert.ok(row, 'expected one claimed row')

    const instruction = Fs.readFileSync('test/fixtures/background-process/instruction.md', 'utf8')
    const submit = await request<{ state: string }>(
      '/v1/runs/' + runId + '/runner/rows/' + row.id + '/agent',
      {
        body: { claim: row.claim, instruction, runner: runnerId, waitMs: 500 },
        method: 'POST',
        token: runnerToken,
      },
    )
    assert.equal(submit.status, 200, JSON.stringify(submit.json))
    assert.equal(submit.json.state, 'waiting')

    const poll = await request<{ state: string }>(
      '/v1/runs/' + runId + '/runner/rows/' + row.id + '/agent',
      {
        body: { claim: row.claim, instruction, runner: runnerId, waitMs: 500 },
        method: 'POST',
        token: runnerToken,
      },
    )
    assert.equal(poll.status, 200, JSON.stringify(poll.json))
    assert.equal(poll.json.state, 'waiting')

    const deepDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-deepswe-smoke-'))
    try {
      Fs.mkdirSync(Path.join(deepDir, 'environment', 'pkg'), { recursive: true })
      Fs.mkdirSync(Path.join(deepDir, 'solution'), { recursive: true })
      Fs.mkdirSync(Path.join(deepDir, 'tests'), { recursive: true })
      Fs.writeFileSync(
        Path.join(deepDir, 'environment', 'Dockerfile'),
        'FROM python:3.12-slim\nWORKDIR /testbed\nCOPY pkg/ /testbed/pkg/\n',
      )
      Fs.writeFileSync(Path.join(deepDir, 'environment', 'pkg', '__init__.py'), 'VALUE = 1\n')
      Fs.writeFileSync(Path.join(deepDir, 'instruction.md'), 'produce override.py\n')
      Fs.writeFileSync(
        Path.join(deepDir, 'solution', 'solve.sh'),
        '#!/bin/sh\nset -e\nmkdir -p /logs/artifacts\nprintf "VALUE = 2\n" > /logs/artifacts/override.py\n',
        { mode: 0o755 },
      )
      Fs.writeFileSync(
        Path.join(deepDir, 'tests', 'Dockerfile'),
        'FROM python:3.12-slim\nWORKDIR /testbed\n',
      )
      Fs.writeFileSync(
        Path.join(deepDir, 'tests', 'test.sh'),
        '#!/bin/sh\nset -e\ntest "$(cat /testbed/pkg/__init__.py)" = "VALUE = 1"\ntest "$(cat /logs/artifacts/override.py)" = "VALUE = 2"\necho 1 > /logs/verifier/reward.txt\n',
        { mode: 0o755 },
      )
      Fs.writeFileSync(
        Path.join(deepDir, 'task.toml'),
        [
          'schema_version = "1.1"',
          '[task]',
          'name = "deepswe-smoke"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'environment_mode = "separate"',
          'timeout_sec = 60',
          '[[artifacts]]',
          'source = "/logs/artifacts/override.py"',
          '[environment]',
          'cpus = 1',
          'memory_mb = 256',
          'storage_mb = 256',
        ].join('\n'),
      )
      const deepImport = spawnSync(
        process.execPath,
        [
          'cli/nanoeval.ts',
          'import',
          '--task',
          deepDir,
          '--eval',
          'deepswe-smoke',
          '--backend',
          'workspace',
          '--store',
          'r2',
        ],
        { encoding: 'utf8', env },
      )
      assert.equal(deepImport.status, 0, deepImport.stderr || deepImport.stdout)
      const deepRun = spawnSync(
        process.execPath,
        [
          'cli/nanoeval.ts',
          'run',
          '--eval',
          'deepswe-smoke',
          '--oracle',
          '--backend',
          'workspace',
          '--sandboxes',
          '0',
        ],
        { encoding: 'utf8', env, timeout: 30_000 },
      )
      assert.equal(deepRun.status, 0, deepRun.stderr || deepRun.stdout)
      const deepMatch = /run ([0-9a-f-]{36}):/.exec((deepRun.stdout ?? '') + (deepRun.stderr ?? ''))
      assert.ok(deepMatch?.[1], 'deepswe run id missing: ' + deepRun.stdout + deepRun.stderr)
      const deepSummary = await request<{ attempts: Array<{ state: string; reward?: number }> }>(
        '/v1/runs/' + deepMatch[1] + '/results',
      )
      assert.equal(deepSummary.status, 200, JSON.stringify(deepSummary.json))
      assert.equal(deepSummary.json.attempts?.[0]?.reward, 1, JSON.stringify(deepSummary.json))
    } finally {
      Fs.rmSync(deepDir, { force: true, recursive: true })
    }

    console.log('worker smoke passed in ' + (Date.now() - started) + ' ms')
  } finally {
    child.kill('SIGTERM')
    Fs.rmSync(persist, { force: true, recursive: true })
  }
}

await main()
