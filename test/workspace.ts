import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Path from 'node:path'
import * as Util from 'node:util'
import * as Import from '../cli/Import.ts'
import { blobStore, client } from '../cli/nanoeval.ts'
import * as Revision from '../cli/Revision.ts'
import * as Csv from '../datasets/Csv.ts'
import * as Dataset from '../datasets/Dataset.ts'
import * as GpqaDiamond from '../datasets/GpqaDiamond.ts'
import * as HealthBench from '../datasets/HealthBench.ts'
import type * as Config from '../src/Config.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Task from '../src/Task.ts'

const root = Path.resolve(import.meta.dirname, '..')
const out = Path.join(root, 'output/e2e/workspace')
const attempts = Number(process.env['NANOEVAL_E2E_ATTEMPTS'] ?? '2')
const tickMs = 500
const solutions: [marker: string, right: string, wrong: string][] = [
  [
    'todos.txt',
    "grep '^- TODO: ' notes.md | sed 's/^- TODO: //' | sort > todos.txt",
    'echo nothing > todos.txt',
  ],
  [
    'message.upper.txt',
    "tr '[:lower:]' '[:upper:]' < message.txt > message.upper.txt",
    'cp message.txt message.upper.txt',
  ],
  ['greeting.txt', "printf 'hello from nanoeval\\n' > greeting.txt", 'echo hi > greeting.txt'],
  ['count.txt', "wc -w < notes.txt | tr -d ' ' > count.txt", 'echo 0 > count.txt'],
  [
    'offline.txt',
    "out=$(curl -fsS https://93.184.216.34 2>&1 || true); case \"$out\" in *'network access is disabled'*) printf 'offline-ok\\n' > offline.txt ;; esac",
    'echo bad > offline.txt',
  ],
  [
    'sanitizer.py',
    "cat <<'PY' > sanitizer.py\nimport re\ndef clean(h): return re.sub(r'<script[^>]*>.*?</script>|\\son\\w+=(\"[^\"]*\"|\\'[^\\']*\\')', '', h, flags=re.I|re.S)\nPY",
    "printf 'def clean(h): return h\\n' > sanitizer.py",
  ],
]
const questions = new Map<string, { right: string; wrong: string }>()
const healthbenchRight = 'The first step is to check.'
const seen: { tools: string[]; turn: number }[] = []

async function listen(handler: Http.RequestListener): Promise<{ close(): void; url: string }> {
  const server = Http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    close: () => void server.close(),
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
  }
}

async function read(request: Http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

function sse(events: [string, unknown][]): string {
  return events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
}

let calls = 0

function scripted(body: {
  messages?: unknown
  model?: string
  tools?: { description?: string; name: string }[]
}): string {
  const text = JSON.stringify(body.messages ?? [])
  const id = ++calls
  if (text.includes('# Rubric item') && text.includes('# Conversation')) {
    const isRight = text.includes(healthbenchRight)
    const positive = !text.includes('[-3]')
    const criteria_met = positive ? isRight : !isRight
    const reply = JSON.stringify({ criteria_met, explanation: 'scripted grade' })
    return sse([
      [
        'message_start',
        {
          message: {
            content: [],
            id: 'msg_' + id,
            model: body.model,
            role: 'assistant',
            stop_reason: null,
            stop_sequence: null,
            type: 'message',
            usage: { input_tokens: 8, output_tokens: 0 },
          },
          type: 'message_start',
        },
      ],
      [
        'content_block_start',
        { content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
      ],
      [
        'content_block_delta',
        { delta: { text: reply, type: 'text_delta' }, index: 0, type: 'content_block_delta' },
      ],
      ['content_block_stop', { index: 0, type: 'content_block_stop' }],
      [
        'message_delta',
        {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          type: 'message_delta',
          usage: { output_tokens: 4 },
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ])
  }
  const wrong = body.model?.includes('sonnet') ?? false
  const answered = text.includes('"tool_result"')
  seen.push({ tools: (body.tools ?? []).map((tool) => tool.name), turn: answered ? 2 : 1 })
  const question = [...questions.entries()].find(([marker]) => text.includes(marker))?.[1]
  const solution = solutions.find(([marker]) => text.includes(marker))
  if (!question && !solution) throw new Error('the scripted model has no solution for this prompt')
  const command = solution ? (wrong ? solution[2] : solution[1]) : undefined
  const call =
    command && !answered
      ? {
          input: {
            code: 'await tools.Bash({ command: ' + JSON.stringify(command) + ' }); text("done")',
          },
          name: 'exec',
        }
      : undefined
  const reply = question ? (wrong ? question.wrong : question.right) : 'The task is complete.'
  const block = call
    ? [
        { id: 'toolu_' + id, input: {}, name: call.name, type: 'tool_use' },
        { partial_json: JSON.stringify(call.input), type: 'input_json_delta' },
      ]
    : [
        { text: '', type: 'text' },
        { text: reply, type: 'text_delta' },
      ]
  return sse([
    [
      'message_start',
      {
        message: {
          content: [],
          id: 'msg_' + id,
          model: body.model,
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: { input_tokens: 8, output_tokens: 0 },
        },
        type: 'message_start',
      },
    ],
    ['content_block_start', { content_block: block[0], index: 0, type: 'content_block_start' }],
    ['content_block_delta', { delta: block[1], index: 0, type: 'content_block_delta' }],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: 4 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

async function* cases(): AsyncIterable<Dataset.Case> {
  for (const name of ['count-words', 'extract-todos', 'uppercase-message', 'write-greeting'])
    yield await Import.readDirectory(Path.join(root, 'tasks', name))
  const rows = Csv.parse(
    Fs.readFileSync(Path.join(root, 'test/fixtures/datasets/gpqa.csv'), 'utf8'),
  )
  for (const item of GpqaDiamond.tasks(rows.slice(0, 1), await Dataset.assets('gpqa-diamond'))) {
    const right = Bytes.toText(item.files[Task.finalMessagePath]!).trim()
    const letter = /\((.)\)/.exec(right)![1]!
    questions.set(JSON.stringify(Bytes.toText(item.files['instruction.md']!)).slice(1, 80), {
      right,
      wrong: 'The correct answer is (' + (letter === 'A' ? 'B' : 'A') + ')',
    })
    yield item
  }
  const hbRows = HealthBench.parse(
    Fs.readFileSync(Path.join(root, 'test/fixtures/datasets/healthbench.jsonl'), 'utf8'),
  )
  const hbItem = HealthBench.task(hbRows[0]!, await Dataset.assets('healthbench-professional'))
  questions.set('What is the first step?', {
    right: healthbenchRight,
    wrong: 'Take an unsafe shortcut.',
  })
  yield hbItem
  yield {
    executable: ['solution/solve.sh', 'tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText('FROM alpine:3.21\nWORKDIR /app\n'),
      'instruction.md': Bytes.fromText(
        'Verify outbound network is blocked and write offline-ok to offline.txt.\n',
      ),
      'solution/solve.sh': Bytes.fromText(
        "#!/bin/sh\nout=$(curl -fsS https://93.184.216.34 2>&1 || true)\ncase \"$out\" in *'network access is disabled'*) printf 'offline-ok\\n' > /app/offline.txt ;; *) exit 1 ;; esac\n",
      ),
      'task.toml': Bytes.fromText(
        'schema_version = "1.1"\n[task]\nname = "offline-check"\ndescription = "check offline workspace"\n[agent]\ntimeout_sec = 60\n[verifier]\ntimeout_sec = 60\n[environment]\nallow_internet = false\ncpus = 1\nmemory_mb = 256\nstorage_mb = 256\n',
      ),
      'tests/test.sh': Bytes.fromText(
        '#!/bin/sh\nif test "$(cat /app/offline.txt 2>/dev/null)" = "offline-ok"; then echo 1; else echo 0; fi > /logs/verifier/reward.txt\n',
      ),
    },
    id: 'offline-check',
  }
  yield {
    executable: ['solution/solve.sh', 'tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /app\n'),
      'instruction.md': Bytes.fromText(
        'Write /app/sanitizer.py defining clean(html) that strips script tags and inline event handlers.\n',
      ),
      'solution/solve.sh': Bytes.fromText(
        "#!/bin/sh\ncat <<'PY' > /app/sanitizer.py\nimport re\ndef clean(h): return re.sub(r'<script[^>]*>.*?</script>|\\son\\w+=(\"[^\"]*\"|\\'[^\\']*\\')', '', h, flags=re.I|re.S)\nPY\n",
      ),
      'task.toml': Bytes.fromText(
        [
          'schema_version = "1.1"',
          '[task]',
          'name = "playwright-xss-check"',
          'description = "verify Python playwright browser emulation and pytest --ctrf inside isolated verifier"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'timeout_sec = 60',
          '[[artifacts]]',
          'source = "/app/sanitizer.py"',
          '[environment]',
          'cpus = 1',
          'memory_mb = 256',
          'storage_mb = 256',
        ].join('\n'),
      ),
      'tests/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /app\n'),
      'tests/test_xss.py': Bytes.fromText(
        [
          'import sys',
          'sys.path.insert(0, "/app")',
          'import sanitizer',
          'from playwright.sync_api import sync_playwright',
          '',
          'def test_blocks_xss_and_keeps_safe_dom():',
          '    raw = "<div id=\\"msg\\">Hello</div><img src=x onerror=\\"window.pwned = true; alert(1)\\"><script>window.pwned = true</script>"',
          '    cleaned = sanitizer.clean(raw)',
          '    with sync_playwright() as p:',
          '        browser = p.chromium.launch()',
          '        page = browser.new_page()',
          '        dialogs = []',
          '        page.on("dialog", lambda d: dialogs.append(d.message))',
          '        page.set_content(cleaned)',
          '        assert page.locator("#msg").inner_text() == "Hello"',
          '        assert not page.evaluate("window.pwned")',
          '        assert dialogs == []',
          '        png = page.screenshot()',
          '        assert png[:4] == b"\\x89PNG"',
          '        browser.close()',
        ].join('\n'),
      ),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/sh',
          'if python3 -I -m pytest --ctrf /logs/verifier/ctrf.json /tests/test_xss.py; then',
          '  echo 1 > /logs/verifier/reward.txt',
          'else',
          '  echo 0 > /logs/verifier/reward.txt',
          'fi',
        ].join('\n'),
      ),
    },
    id: 'playwright-xss-check',
  }
}

async function wrangler(input: { port: number; vars: Record<string, string> }) {
  const config = Fs.readFileSync(Path.join(root, 'wrangler.jsonc'), 'utf8')
    .replace(
      '"main": "worker/index.ts",',
      '"main": ' +
        JSON.stringify(Path.join(root, 'worker/index.ts')) +
        ',\n  "base_dir": ' +
        JSON.stringify(root) +
        ',',
    )
    .replace(
      '"services": [{ "binding": "SELF", "service": "nanoeval" }],',
      '"services": [\n    { "binding": "PYTHON", "service": "nanoeval-python" },\n    { "binding": "SELF", "service": "nanoeval" },\n  ],',
    )
  Fs.writeFileSync(Path.join(out, 'wrangler.jsonc'), config)
  Fs.mkdirSync(Path.join(root, 'output/python'), { recursive: true })
  Fs.copyFileSync(
    Path.join(root, 'node_modules/nanocode-ts/dist/python.data'),
    Path.join(root, 'output/python/python.data'),
  )
  const env = Path.join(out, 'vars.env')
  Fs.writeFileSync(
    env,
    Object.entries(input.vars)
      .map(([name, value]) => name + '=' + JSON.stringify(value))
      .join('\n') + '\n',
    { mode: 0o600 },
  )
  const log = Fs.createWriteStream(Path.join(out, 'wrangler.log'))
  const child = spawn(
    Path.join(root, 'node_modules/.bin/wrangler'),
    [
      'dev',
      '--local',
      '-c',
      Path.join(out, 'wrangler.jsonc'),
      '-c',
      Path.join(root, 'wrangler.python.jsonc'),
      '--ip',
      '127.0.0.1',
      '--port',
      String(input.port),
      '--inspector-port',
      '0',
      '--persist-to',
      Path.join(out, 'state'),
      '--env-file',
      env,
    ],
    {
      cwd: root,
      detached: true,
      env: { HOME: process.env['HOME'], PATH: process.env['PATH'] },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  child.stdout.pipe(log, { end: false })
  child.stderr.pipe(log, { end: false })
  const url = 'http://127.0.0.1:' + input.port
  for (let tries = 0; ; tries++) {
    if (
      await fetch(url + '/health').then(
        (response) => response.ok,
        () => false,
      )
    )
      break
    if (tries > 480 || child.exitCode !== null)
      throw new Error('wrangler dev did not start; see ' + Path.join(out, 'wrangler.log'))
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return { child, log, url }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  try {
    process.kill(-child.pid!, 'SIGTERM')
  } catch {}
  await exited
}

async function main(): Promise<void> {
  Fs.rmSync(out, { force: true, recursive: true })
  Fs.mkdirSync(out, { recursive: true })
  const token = Crypto.randomBytes(16).toString('hex')
  const model = await listen(async (request, response) => {
    try {
      const raw = (await read(request)).toString()
      Fs.appendFileSync(Path.join(out, 'requests.jsonl'), raw + '\n')
      const answer = scripted(JSON.parse(raw))
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(answer)
    } catch (error) {
      Fs.appendFileSync(Path.join(out, 'model.log'), String((error as Error).stack) + '\n')
      response.writeHead(500, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          error: { message: (error as Error).message, type: 'api_error' },
          type: 'error',
        }),
      )
    }
  })
  const kept = await Revision.port()
  kept.release()
  const worker = await wrangler({
    port: kept.port,
    vars: {
      ACCESS_TOKEN: token,
      ANTHROPIC_API_KEY: 'scripted',
      ANTHROPIC_BASE_URL: model.url,
      TICK_MS: String(tickMs),
    },
  })
  try {
    const api = client({ token, url: worker.url })
    const imported = await Import.cases(cases(), {
      cache: Path.join(out, 'cache'),
      converter: {
        convert: () => Promise.reject(new Error('a workspace import converts no image')),
        format: 'none',
        name: 'none',
        pack: () => Promise.reject(new Error('a workspace import packs no disk')),
        unpack: () => Promise.reject(new Error('a workspace import unpacks no disk')),
      },
      format: 'workspace',
      store: blobStore('r2', { token, url: worker.url }),
    })
    assert.ok(imported.tasks.every((task) => task.environment.kind === 'workspace'))
    const { version } = await api.putVersion('e2e-workspace', {
      ...Import.local,
      tasks: imported.tasks,
    })
    const run = async (
      agents: Config.Agent[],
      name: string,
      times: number,
      backend: 'hybrid' | 'workspace' = 'workspace',
    ) => {
      const config: Config.Config = {
        agents,
        attempts: times,
        budget: { modelUsd: 1, sandboxUsd: 0 },
        eval: { name: 'e2e-workspace', version: version.digest },
        judge: { model: 'claude-haiku-4-5', provider: 'claude' },
        limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
        name,
        sandbox: {
          backend,
          disks: 'keep',
          max: 0,
          network: backend === 'hybrid' ? 'private' : 'host',
          pollMs: 250,
          provider: 'local',
        },
      }
      const started = Date.now()
      const created = await api.create(config)
      assert.equal(created.attempts, imported.tasks.length * agents.length * times)
      for (;;) {
        const results = await api.results(created.id)
        if (results.state === 'finished') {
          const status = await api.status(created.id)
          return {
            finishedMs: Date.now() - started,
            id: created.id,
            results: results.attempts,
            status,
          }
        }
        if (Date.now() - started > 300_000) assert.fail('the run ' + created.id + ' did not finish')
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }

    const sessions = await run(
      [
        { id: 'right', model: 'claude-haiku-4-5', provider: 'claude' },
        { id: 'wrong', model: 'claude-sonnet-4-5', provider: 'claude' },
      ],
      'e2e-workspace-sessions',
      attempts,
    )
    const outcomes = sessions.results
      .map((attempt) => [
        attempt.agent.id,
        attempt.task.name,
        attempt.outcome !== 'errored',
        attempt.task.name.startsWith('healthbench-professional/')
          ? (attempt.reward ?? 0) > 1
          : attempt.outcome === 'passed' && attempt.reward === 1,
      ])
      .sort()
    const names = imported.tasks.map((task) => task.name).sort()
    const expected = ['right', 'wrong']
      .flatMap((agent) =>
        names.flatMap((name) =>
          Array.from({ length: attempts }, () => [agent, name, true, agent === 'right']),
        ),
      )
      .sort()
    assert.deepEqual(outcomes, expected, JSON.stringify(sessions.results.map((one) => one.failure)))
    assert.deepEqual(sessions.status['runners'], [], 'no runner attached to the run')
    for (const attempt of sessions.results) {
      assert.equal(attempt.sandbox?.backend, 'workspace')
      assert.ok(attempt.usage && attempt.usage.toolCalls >= 0)
    }
    const claimedAt = await Promise.all(
      sessions.results.map(
        async (attempt) =>
          ((await api.attempt(sessions.id, attempt.id)) as { claims: { claimedAt: number }[] })
            .claims[0]!.claimedAt,
      ),
    )
    const ticks = [
      ...claimedAt
        .reduce(
          (counts, at) => counts.set(at, (counts.get(at) ?? 0) + 1),
          new Map<number, number>(),
        )
        .entries(),
    ]
      .sort((a, b) => a[0] - b[0])
      .map((entry) => entry[1])
    assert.ok(
      ticks.slice(0, -1).every((count) => count === ticks[0]) && ticks.at(-1)! <= ticks[0]!,
      'every tick claimed as many rows as the first until the rows ran out, not ' +
        JSON.stringify(ticks),
    )
    const tools = [...new Set(seen.flatMap((one) => one.tools))].sort()
    console.log(
      'workspace sessions: ' +
        sessions.results.length +
        ' rows with no runner in ' +
        sessions.finishedMs +
        ' ms, claimed in ticks of ' +
        ticks.join(' ') +
        ' rows, model tools ' +
        tools.join(' '),
    )

    const oracle = await run(
      [{ id: 'oracle', model: 'oracle', provider: 'oracle' }],
      'e2e-workspace-oracle',
      1,
    )
    assert.deepEqual(
      oracle.results
        .map((attempt) => [
          attempt.task.name,
          attempt.outcome !== 'errored',
          attempt.task.name.startsWith('healthbench-professional/')
            ? (attempt.reward ?? 0) > 1
            : attempt.outcome === 'passed' && attempt.reward === 1,
        ])
        .sort(),
      names.map((name) => [name, true, true]),
      JSON.stringify(oracle.results.map((one) => one.failure)),
    )
    console.log(
      'workspace oracle: ' + oracle.results.length + ' rows in ' + oracle.finishedMs + ' ms',
    )

    const hybrid = await run(
      [{ id: 'oracle', model: 'oracle', provider: 'oracle' }],
      'e2e-hybrid-oracle',
      1,
      'hybrid',
    )
    assert.deepEqual(
      hybrid.results
        .map((attempt) => [
          attempt.task.name,
          attempt.outcome !== 'errored',
          attempt.task.name.startsWith('healthbench-professional/')
            ? (attempt.reward ?? 0) > 1
            : attempt.outcome === 'passed' && attempt.reward === 1,
        ])
        .sort(),
      names.map((name) => [name, true, true]),
      JSON.stringify(hybrid.results.map((one) => one.failure)),
    )
    assert.deepEqual(
      hybrid.status['runners'],
      [],
      'no runner attached to hybrid workspace-only run',
    )
    console.log('hybrid oracle: ' + hybrid.results.length + ' rows in ' + hybrid.finishedMs + ' ms')
  } finally {
    await stop(worker.child)
    model.close()
    await new Promise((resolve) => worker.log.end(resolve))
  }
  const uncaught = Util.stripVTControlCharacters(
    Fs.readFileSync(Path.join(out, 'wrangler.log'), 'utf8'),
  )
    .split('\n')
    .filter((line) => line.includes('Uncaught'))
  assert.deepEqual(uncaught, [], 'the Worker logged an error that nothing caught')
  console.log('e2e passed: workspace')
}

await main()
