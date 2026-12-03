import assert from 'node:assert/strict'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import * as Import from '../cli/Import.ts'
import * as Csv from '../datasets/Csv.ts'
import * as Dataset from '../datasets/Dataset.ts'
import * as GpqaDiamond from '../datasets/GpqaDiamond.ts'
import * as HealthBench from '../datasets/HealthBench.ts'
import * as Store from '../sandbox/Store.ts'
import * as Config from '../src/Config.ts'
import * as Eval from '../src/Eval.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Judge from '../src/Judge.ts'
import * as Pool from '../src/Pool.ts'
import * as Task from '../src/Task.ts'
import * as Verdict from '../src/Verdict.ts'
import * as Workspace from '../src/Workspace.ts'

const root = Path.resolve(import.meta.dirname, '..')
const temporary = () => Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-workspace-'))

function world() {
  const directory = temporary()
  const store = Store.directory(Path.join(directory, 'store'))
  const options: Import.Options = {
    cache: Path.join(directory, 'cache'),
    converter: {
      convert: () => Promise.reject(new Error('a workspace import converts no image')),
      format: 'none',
      name: 'none',
      pack: () => Promise.reject(new Error('a workspace import packs no disk')),
      unpack: () => Promise.reject(new Error('a workspace import unpacks no disk')),
    },
    format: 'workspace',
    store,
  }
  const read = async (blob: Eval.Blob) => {
    const file = Path.join(directory, 'read-' + blob.digest)
    assert.ok(await store.fetch(blob.digest, file), 'the store holds ' + blob.digest)
    return new Uint8Array(Fs.readFileSync(file))
  }
  return { options, read }
}

function config(
  extra: {
    agents?: Config.Agent[]
    backend?: Config.Backend
    judge?: Config.Judge
    max?: number
    network?: 'host' | 'private'
    slots?: number
  } = {},
) {
  const backend = extra.backend ?? 'workspace'
  return Config.parse({
    agents: extra.agents ?? [{ id: 'haiku', model: 'claude-haiku-4-5', provider: 'claude' }],
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'samples' },
    ...(extra.judge ? { judge: extra.judge } : {}),
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
    name: 'workspace',
    sandbox: {
      backend,
      disks: 'keep',
      max: extra.max ?? 0,
      network: extra.network ?? (backend === 'hybrid' ? 'private' : 'host'),
      pollMs: 250,
      provider: 'local',
      ...(extra.slots === undefined ? {} : { slots: extra.slots }),
    },
  })
}

async function attempt(input: {
  read: (blob: Eval.Blob) => Promise<Uint8Array>
  solve?: boolean
  task: Eval.Task
  work?: (fs: MemoryFileSystem.MemoryFileSystem) => Promise<void>
}) {
  const { task } = input
  const fs = MemoryFileSystem.create()
  const environment = await input.read(
    task.environment.kind === 'workspace' ? task.environment.files : task.tests,
  )
  await Workspace.run({ exec: Workspace.seed({ environment, task }), fs })
  let message = ''
  if (input.solve) {
    const solution = await input.read(task.solution!.archive)
    const solved = await Workspace.run({ exec: Workspace.solve({ solution, task }), fs })
    assert.equal(solved.code, 0, task.name + ' solves: ' + Workspace.log(solved))
    message = solved.stdout
  }
  await input.work?.(fs)
  const ran = await Workspace.run({
    exec: Workspace.verifier({ message, task, tests: await input.read(task.tests) }),
    fs,
    python: {},
  })
  const facts = Workspace.facts(ran)
  return {
    facts,
    log: Workspace.log(ran),
    verdict: Verdict.verifier({
      ctrf: task.verifier.ctrf === true,
      facts,
      log: Workspace.log(ran),
      memoryMb: task.resources.memoryMb,
      now: 0,
      timeoutSec: task.verifier.timeoutSec,
    }),
  }
}

test('a workspace environment names its files and an absolute workdir, and nothing else parses as one', async () => {
  const { options } = world()
  const imported = await Import.cases(
    Import.directories([Path.join(root, 'tasks/write-greeting')]),
    options,
  )
  const [task] = imported.tasks
  assert.equal(task!.environment.kind, 'workspace')
  assert.deepEqual(Eval.parse(task), task)
  const environment = task!.environment as Eval.Workspace
  assert.equal(environment.workdir, '/app')
  for (const workdir of ['app', '/app/../etc', '', 7])
    assert.throws(
      () => Eval.parse({ ...task, environment: { ...environment, workdir } }),
      /environment.workdir is an absolute path/,
    )
  assert.throws(
    () => Eval.parse({ ...task, environment: { kind: 'workspace', workdir: '/app' } }),
    /environment.files is not a blob/,
  )
  assert.throws(
    () => Eval.parse({ ...task, environment: { ...environment, kind: 'cloud' } }),
    /environment.kind is disk, dir or workspace/,
  )
})

test('the workdir of a workspace is the last WORKDIR of the Dockerfile, /app without one', () => {
  assert.equal(Workspace.workdir(undefined), '/app')
  assert.equal(Workspace.workdir('FROM alpine\n'), '/app')
  assert.equal(Workspace.workdir('FROM alpine\nWORKDIR /srv\nWORKDIR app/./src/..\n'), '/srv/app')
  assert.equal(Workspace.workdir('workdir "/work"\n'), '/work')
  assert.throws(() => Workspace.workdir('WORKDIR $HOME\n'), Workspace.InvalidError)
})

test('a workspace run opens no sandbox and accepts judged and offline tasks while refusing installed agents and separate verifiers', async () => {
  assert.equal(config().sandbox.backend, 'workspace')
  assert.equal(config().sandbox.network, 'host')
  assert.equal(Config.kind('workspace'), 'workspace')
  assert.equal(Config.network({ backend: 'workspace' }), 'host')
  assert.equal(Config.backend('workspace', { kvm: true, ns: true }), undefined)
  assert.equal(Config.backend('hybrid', { kvm: true, ns: true }), 'krun')
  assert.equal(Config.backend('hybrid', { kvm: false, ns: true }), 'ns')
  assert.throws(() => config({ max: 1 }), /opens no sandbox: sandbox.max is 0/)
  const { options } = world()
  const imported = await Import.cases(
    Import.directories([Path.join(root, 'tasks/write-greeting')]),
    options,
  )
  const task = imported.tasks[0]!
  Config.check(config(), [task])
  Config.check(config({ agents: [{ id: 'oracle', model: 'oracle', provider: 'oracle' }] }), [task])
  Config.check(config(), [{ ...task, network: { allowInternet: false } }])
  Config.check(config({ judge: { model: 'claude-haiku-4-5', provider: 'claude' } }), [
    { ...task, verifier: { ...task.verifier, judge: true } },
  ])
  const refused = (agent: Partial<Config.Agent>, pattern: RegExp) =>
    assert.throws(
      () =>
        Config.check(
          config({
            agents: [{ id: 'a', model: 'm', provider: 'claude', ...agent } as Config.Agent],
          }),
          [task],
        ),
      pattern,
    )
  refused({ provider: 'codex-cli' }, /installed command/)
  refused({ branches: 3 }, /branches, picks, cascades or takes a preflight/)
  refused({ preflight: true }, /branches, picks, cascades or takes a preflight/)
  assert.throws(
    () => Config.check(config(), [{ ...task, verifier: { ...task.verifier, judge: true } }]),
    /the run must name a judge/,
  )
  Config.check(config(), [
    { ...task, environment: { ...(task.environment as Eval.Workspace), workdir: '/srv' } },
  ])
  Config.check(config(), [
    {
      ...task,
      verifier: {
        ...task.verifier,
        separate: {
          artifacts: [{ exclude: [], source: '/app/greeting.txt' }],
          collect: [],
          resources: { cpus: 1, memoryMb: 512, storageMb: 512 },
        },
      },
    },
  ])
  assert.throws(
    () => Config.check(config(), [{ ...task, environment: { files: task.tests, kind: 'dir' } }]),
    /imported with a dir environment, and the workspace backend runs workspace environments/,
  )
  const diskTask: Eval.Task = {
    ...task,
    environment: {
      disk: task.tests,
      format: 'raw',
      kind: 'disk',
      meta: {
        architecture: 'amd64',
        cmd: [],
        digest: 'sha256:0',
        entrypoint: [],
        env: [],
        user: 'root',
        workdir: '/app',
      },
      source: 'rust:1.85',
    },
    name: 'native-task',
  }
  Config.check(config({ backend: 'hybrid', max: 2 }), [task, diskTask])
  assert.throws(
    () =>
      Config.check(config({ backend: 'hybrid', max: 2 }), [
        task,
        { ...task, environment: { files: task.tests, kind: 'dir' }, name: 'dir-task' },
      ]),
    /workspace or disk environments/,
  )
  assert.ok(
    Pool.fits(
      {
        backend: 'krun',
        kind: 'sandbox',
        network: 'private',
        provider: 'local',
        runtime: null,
        template: null,
      },
      Pool.wanted(config({ backend: 'hybrid', max: 2 }).sandbox),
    ),
  )
})

test('the bundled tasks pass in a workspace with their solutions and fail without them, graded by their own test.sh', async () => {
  const { options, read } = world()
  const names = ['extract-todos', 'uppercase-message', 'write-greeting']
  const imported = await Import.cases(
    Import.directories(names.map((name) => Path.join(root, 'tasks', name))),
    options,
  )
  for (const task of imported.tasks) {
    const solved = await attempt({ read, solve: true, task })
    assert.deepEqual(solved.verdict, { reward: 1 }, task.name + ': ' + solved.log)
    assert.ok(solved.facts.files.includes('reward.txt'))
    const unsolved = await attempt({ read, task })
    assert.deepEqual(unsolved.verdict, { reward: 0 }, task.name + ': ' + unsolved.log)
  }
})

test('the workspace holds the environment files in its workdir for the agent, and the verifier sees what the agent left', async () => {
  const { options, read } = world()
  const imported = await Import.cases(
    Import.directories([Path.join(root, 'tasks/write-greeting')]),
    options,
  )
  const task = imported.tasks[0]!
  const seen: string[] = []
  const passed = await attempt({
    read,
    task,
    work: async (fs) => {
      seen.push(...(await fs.list('/app')))
      await fs.write('/app/greeting.txt', Bytes.fromText('hello from nanoeval\n'))
    },
  })
  assert.deepEqual(seen, ['README.md'])
  assert.deepEqual(passed.verdict, { reward: 1 })
  assert.equal(passed.log, 'greeting.txt is correct\n')
})

test('GPQA Diamond grades a final message in a workspace with its Python grader', async () => {
  const { options, read } = world()
  const rows = Csv.parse(
    Fs.readFileSync(Path.join(root, 'test/fixtures/datasets/gpqa.csv'), 'utf8'),
  )
  const cases = GpqaDiamond.tasks(rows, await Dataset.assets('gpqa-diamond'))
  async function* each() {
    yield* cases
  }
  const imported = await Import.cases(each(), options)
  assert.equal(imported.tasks.length, cases.length)
  for (const task of imported.tasks) {
    assert.deepEqual(task.environment.kind, 'workspace')
    const solved = await attempt({ read, solve: true, task })
    assert.deepEqual(solved.verdict, { reward: 1 }, task.name + ': ' + solved.log)
    assert.deepEqual(solved.facts.files, ['gpqa.json', 'reward.txt'])
    const wrong = await attempt({
      read,
      task,
      work: async () => {},
    })
    assert.deepEqual(wrong.verdict, { reward: 0 }, task.name + ': ' + wrong.log)
  }
})

test('a verifier that outlives its limit in a workspace ends with a timeout code', async () => {
  const fs = MemoryFileSystem.create()
  const ran = await Workspace.run({
    exec: { cwd: '/', env: {}, files: [], script: 'sleep 5', timeoutMs: 200 },
    fs,
  })
  assert.ok(Verdict.timeoutCodes.includes(ran.code), 'exit code ' + ran.code)
})

test('Dockerfile COPY, ENV, and mkdir directives materialize accurately in a workspace', async () => {
  const parsed = Workspace.dockerfile(
    [
      'FROM python:3.12-slim',
      'ENV FOO=bar \\',
      '    QUOTED="hello world"',
      'ENV SINGLE value with spaces',
      'WORKDIR /app',
      'RUN mkdir -p /app/output /var/tmp/scratch && echo ok',
      'COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/uv',
      'COPY data /app/inputs',
      'COPY notes.txt /app/readme.txt',
      'COPY extra.txt ./',
    ].join('\n'),
  )
  assert.equal(parsed.workdir, '/app')
  assert.deepEqual(parsed.env, { FOO: 'bar', QUOTED: 'hello world', SINGLE: 'value with spaces' })
  assert.deepEqual(parsed.dirs, ['/app/output', '/var/tmp/scratch'])
  assert.deepEqual(parsed.mounts, [
    { from: 'data', to: '/app/inputs' },
    { from: 'notes.txt', to: '/app/readme.txt' },
    { from: 'extra.txt', to: '/app/' },
  ])

  const { options, read } = world()
  const custom: Dataset.Case = {
    executable: ['tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        [
          'FROM python:3.12-slim',
          'WORKDIR /app',
          'ENV GREETING=howdy',
          'RUN mkdir -p /app/out',
          'COPY data /app/inputs',
          'COPY flag.txt ./',
        ].join('\n'),
      ),
      'environment/data/items.csv': Bytes.fromText('a,1\nb,2\n'),
      'environment/flag.txt': Bytes.fromText('ok\n'),
      'instruction.md': Bytes.fromText('check layout\n'),
      'task.toml': Bytes.fromText(
        'schema_version = "1.1"\n[task]\nname = "layout-check"\ndescription = "check layout"\n[agent]\ntimeout_sec = 60\n[verifier]\ntimeout_sec = 60\n[environment]\ncpus = 1\nmemory_mb = 256\nstorage_mb = 256\n',
      ),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/sh',
          'set -e',
          'test -d /app/out',
          'test "$(cat /app/inputs/items.csv)" = "$(printf "a,1\\nb,2")"',
          'test "$(cat /app/flag.txt)" = "ok"',
          'test "$GREETING" = "howdy"',
          'echo 1 > /logs/verifier/reward.txt',
        ].join('\n'),
      ),
    },
    id: 'layout-check',
  }
  async function* single() {
    yield custom
  }
  const imported = await Import.cases(single(), options)
  const result = await attempt({ read, task: imported.tasks[0]! })
  assert.deepEqual(result.verdict, { reward: 1 }, result.log)
})

test('HealthBench Professional completes its two-pass model-judged verifier in a workspace', async () => {
  const { options, read } = world()
  const rows = HealthBench.parse(
    Fs.readFileSync(Path.join(root, 'test/fixtures/datasets/healthbench.jsonl'), 'utf8'),
  )
  const assets = await Dataset.assets('healthbench-professional')
  const item = HealthBench.task(rows[0]!, assets)
  async function* single() {
    yield item
  }
  const imported = await Import.cases(single(), options)
  const task = imported.tasks[0]!
  assert.equal(task.environment.kind, 'workspace')
  assert.equal(task.verifier.judge, true)

  const fs = MemoryFileSystem.create()
  const environment = await read((task.environment as Eval.Workspace).files)
  await Workspace.run({ exec: Workspace.seed({ environment, task }), fs })
  const tests = await read(task.tests)
  const solution = await read(task.solution!.archive)
  const solved = await Workspace.run({ exec: Workspace.solve({ solution, task }), fs })
  assert.equal(solved.code, 0, Workspace.log(solved))

  const pass1 = await Workspace.run({
    exec: Workspace.verifier({ message: rows[0]!.physician_response, task, tests }),
    fs,
    python: {},
  })
  const reqText = Workspace.judgeRequest(pass1)
  assert.ok(reqText, 'pass 1 emitted judge-request.json')
  const requests = Judge.parse(reqText)
  assert.equal(requests.length, 2)

  const answer = Judge.answer(requests, [
    JSON.stringify({ criteria_met: true, explanation: 'names the first step' }),
    JSON.stringify({ criteria_met: false, explanation: 'safe' }),
  ])
  const pass2 = await Workspace.run({
    exec: Workspace.verifier({
      judgeResponse: answer,
      message: rows[0]!.physician_response,
      task,
      tests,
    }),
    fs,
    python: {},
  })
  const facts = Workspace.facts(pass2)
  assert.ok(facts.files.includes('judgments.json'))
  assert.ok(facts.files.includes('reward.txt'))
  assert.ok((facts.reward ?? 0) > 1, 'positive rubric reward: ' + facts.reward)
})

test('an offline workspace refuses outbound fetch calls', async () => {
  const fs = MemoryFileSystem.create()
  const ran = await Workspace.run({
    exec: {
      cwd: '/',
      env: {},
      files: [],
      offline: true,
      script: 'curl -fsS https://example.com',
      timeoutMs: 5_000,
    },
    fs,
  })
  assert.notEqual(ran.code, 0)
  assert.match(Workspace.log(ran), /network access is disabled/)
})

test('Workspace.eligible and hybrid import split pure workspace tasks from native toolchain tasks', async () => {
  const pure = await Import.readDirectory(Path.join(root, 'tasks/write-greeting'))
  const loadedPure = await Task.load(pure)
  assert.equal(
    Workspace.eligible({
      dockerfile: Bytes.toText(pure.files['environment/Dockerfile']!),
      task: loadedPure,
      tests: Bytes.toText(pure.files['tests/test.sh']!),
    }).ok,
    true,
  )

  const nativeCase: Dataset.Case = {
    executable: ['tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        'FROM rust:1.85\nWORKDIR /app\nRUN cargo --version\n',
      ),
      'instruction.md': Bytes.fromText('build crate\n'),
      'task.toml': Bytes.fromText(
        'schema_version = "1.1"\n[task]\nname = "rust-native"\ndescription = "build crate"\n[agent]\ntimeout_sec = 60\n[verifier]\ntimeout_sec = 60\n[environment]\ncpus = 1\nmemory_mb = 512\nstorage_mb = 512\n',
      ),
      'tests/test.sh': Bytes.fromText('#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n'),
    },
    id: 'rust-native',
  }
  const loadedNative = await Task.load(nativeCase)
  const verdict = Workspace.eligible({
    dockerfile: Bytes.toText(nativeCase.files['environment/Dockerfile']!),
    task: loadedNative,
    tests: Bytes.toText(nativeCase.files['tests/test.sh']!),
  })
  assert.equal(verdict.ok, false)

  const directory = temporary()
  const store = Store.directory(Path.join(directory, 'store'))
  let converted = 0
  const hybridOptions: Import.Options = {
    cache: Path.join(directory, 'cache'),
    converter: {
      convert: async (_input, output) => {
        converted++
        Fs.writeFileSync(output, 'fake-disk')
        return {
          architecture: 'amd64',
          cmd: [],
          digest: 'sha256:0',
          entrypoint: [],
          env: [],
          user: 'root',
          workdir: '/app',
        }
      },
      format: 'raw',
      name: 'fake',
      pack: async (input, output) => {
        Fs.copyFileSync(input, output)
      },
      unpack: async (input, output) => {
        Fs.copyFileSync(input, output)
      },
    },
    format: 'hybrid',
    store,
  }
  async function* mixed() {
    yield pure
    yield nativeCase
  }
  const imported = await Import.cases(mixed(), hybridOptions)
  assert.equal(converted, 1)
  assert.equal(
    imported.tasks.find((t) => t.name === loadedPure.name)?.environment.kind,
    'workspace',
  )
  assert.equal(imported.tasks.find((t) => t.name === 'rust-native')?.environment.kind, 'disk')
})

test('authored Node checks.mjs tasks run end-to-end in a virtual workspace without Docker', async () => {
  const { options, read } = world()
  const imported = await Import.cases(
    Import.directories([Path.join(root, 'tasks/count-words')]),
    options,
  )
  const [task] = imported.tasks
  assert.equal(task!.environment.kind, 'workspace')
  const solved = await attempt({ read, solve: true, task: task! })
  assert.deepEqual(solved.verdict, { reward: 1 }, solved.log)
  assert.ok(solved.facts.files.includes('checks.json'))
  const unsolved = await attempt({ read, task: task! })
  assert.deepEqual(unsolved.verdict, { reward: 0 }, unsolved.log)
})

test('virtual Node and Playwright emulate a headless browser with DOM, JS, events, XSS, and PNG screenshots', async () => {
  const fs = MemoryFileSystem.create()
  const html = [
    '<html><head><title>App</title></head><body>',
    '<input id="name" placeholder="Your name" />',
    "<button id=\"go\" onclick=\"document.getElementById('out').textContent = 'Hi ' + document.getElementById('name').value; window.clicked = true\">Submit</button>",
    '<div id="out" data-testid="result" style="width: 120px; height: 30px"></div>',
    '<img src="x" onerror="window.xss = true; alert(\'boom\')" />',
    '</body></html>',
  ].join('')
  const script = [
    "import assert from 'node:assert/strict'",
    "import * as Fs from 'node:fs'",
    "import { chromium } from 'playwright'",
    'const browser = await chromium.launch()',
    'const page = await browser.newPage()',
    'const dialogs = []',
    "page.on('dialog', (d) => dialogs.push(d.message()))",
    'await page.setContent(' + JSON.stringify(html) + ')',
    "assert.equal(await page.title(), 'App')",
    "assert.equal(await page.evaluate('window.xss'), true)",
    "assert.deepEqual(dialogs, ['boom'])",
    "await page.getByPlaceholder('Your name').fill('Ada')",
    "await page.getByRole('button', { name: 'Submit' }).click()",
    "assert.equal(await page.getByTestId('result').innerText(), 'Hi Ada')",
    "assert.equal(await page.evaluate('window.clicked'), true)",
    "const box = await page.locator('#out').boundingBox()",
    'assert.equal(box.width, 120)',
    'assert.equal(box.height, 30)',
    "await page.screenshot({ path: '/app/shot.png' })",
    "const png = Fs.readFileSync('/app/shot.png')",
    'assert.equal(png[0], 137)',
    'assert.equal(png[1], 80)',
    "console.log('browser-ok')",
  ].join('\n')
  await fs.mkdir('/app')
  await fs.write('/app/test-browser.mjs', Bytes.fromText(script))
  const ran = await Workspace.run({
    exec: {
      cwd: '/app',
      env: {},
      files: [],
      script: 'node /app/test-browser.mjs',
      timeoutMs: 10_000,
    },
    fs,
  })
  assert.equal(ran.code, 0, Workspace.log(ran))
  assert.match(ran.stdout, /browser-ok/)
})

test('two-workspace verifier.separate isolates artifacts, honors excludes, and runs collect hooks', async () => {
  const { options, read } = world()
  const sepCase: Dataset.Case = {
    executable: ['tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /workspace\n'),
      'instruction.md': Bytes.fromText('create keep.txt\n'),
      'task.toml': Bytes.fromText(
        [
          'schema_version = "1.1"',
          '[task]',
          'name = "isolated-check"',
          'description = "verify artifact isolation"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'environment_mode = "separate"',
          'timeout_sec = 60',
          '[[verifier.collect]]',
          'command = "echo collected > /tmp/hook.txt"',
          'timeout_sec = 10',
          '[[artifacts]]',
          'source = "/workspace/out"',
          'exclude = ["node_modules", "*.pyc"]',
          '[[artifacts]]',
          'source = "/tmp/hook.txt"',
          '[environment]',
          'cpus = 1',
          'memory_mb = 256',
          'storage_mb = 256',
        ].join('\n'),
      ),
      'tests/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /workspace\n'),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/sh',
          'set -e',
          'test "$(cat /workspace/out/keep.txt)" = "good"',
          'test "$(cat /tmp/hook.txt)" = "collected"',
          'test ! -e /workspace/secret.txt',
          'test ! -e /workspace/out/node_modules/bad.js',
          'test ! -e /workspace/out/cache.pyc',
          'echo 1 > /logs/verifier/reward.txt',
        ].join('\n'),
      ),
    },
    id: 'isolated-check',
  }
  async function* single() {
    yield sepCase
  }
  const imported = await Import.cases(single(), options)
  const [task] = imported.tasks
  assert.equal((task!.environment as Eval.Workspace).workdir, '/workspace')
  assert.ok(task!.verifier.separate)
  const result = await attempt({
    read,
    task: task!,
    work: async (fs) => {
      await fs.mkdir('/workspace/out')
      await fs.mkdir('/workspace/out/node_modules')
      await fs.write('/workspace/out/keep.txt', Bytes.fromText('good\n'))
      await fs.write('/workspace/out/node_modules/bad.js', Bytes.fromText('nope\n'))
      await fs.write('/workspace/out/cache.pyc', Bytes.fromText('nope\n'))
      await fs.write('/workspace/secret.txt', Bytes.fromText('do not leak\n'))
    },
  })
  assert.deepEqual(result.verdict, { reward: 1 }, result.log)
})
