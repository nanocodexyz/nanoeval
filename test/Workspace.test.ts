import { runSandboxlessDiscriminators } from '../scripts/micro-sandboxless.ts'
import assert from 'node:assert/strict'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import * as Import from '../cli/Import.ts'
import * as WorkspaceBuild from '../cli/WorkspaceBuild.ts'
import * as WorkspaceDeps from '../cli/WorkspaceDeps.ts'
import * as Csv from '../datasets/Csv.ts'
import * as Dataset from '../datasets/Dataset.ts'
import * as GpqaDiamond from '../datasets/GpqaDiamond.ts'
import * as HealthBench from '../datasets/HealthBench.ts'
import * as Zip from '../datasets/Zip.ts'
import * as Store from '../sandbox/Store.ts'
import * as Config from '../src/Config.ts'
import * as Eval from '../src/Eval.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Judge from '../src/Judge.ts'
import * as Pool from '../src/Pool.ts'
import * as Tar from '../src/Tar.ts'
import * as Task from '../src/Task.ts'
import * as Verdict from '../src/Verdict.ts'
import * as Workspace from '../src/Workspace.ts'
import * as WorkspacePython from '../src/WorkspacePython.ts'
import * as Runtime from './dst/Runtime.ts'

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

test('Workspace.eligible ignores Harbor image name slugs when a Dockerfile is present and verifier Dockerfile dirs/env materialize in isolated verifiers', async () => {
  const { options, read } = world()
  const cargoCase: Dataset.Case = {
    executable: ['solution/solve.sh', 'tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        ['FROM python:3.13-slim', 'WORKDIR /app', 'RUN mkdir -p /output'].join('\n'),
      ),
      'instruction.md': Bytes.fromText('Write a dispatch plan.\n'),
      'solution/solve.sh': Bytes.fromText('#!/bin/sh\necho plan > /app/plan.txt\n'),
      'task.toml': Bytes.fromText(
        [
          'schema_version = "1.1"',
          '[task]',
          'name = "terminal-bench/cargo-flight-dispatch"',
          'description = "air cargo planning in pure Python"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'environment_mode = "separate"',
          'timeout_sec = 60',
          '[[artifacts]]',
          'source = "/app/plan.txt"',
          '[environment]',
          'cpus = 1',
          'docker_image = "harborframework/terminal-bench:cargo-flight-dispatch-environment-abc"',
          'memory_mb = 256',
          'storage_mb = 256',
        ].join('\n'),
      ),
      'tests/Dockerfile': Bytes.fromText(
        [
          'FROM python:3.13-slim',
          'ENV VERIFIER_MODE=isolated',
          'RUN mkdir -p /app /output',
          'COPY . /tests/',
        ].join('\n'),
      ),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/sh',
          'set -e',
          'test -d /output',
          'test "$VERIFIER_MODE" = "isolated"',
          'test "$(cat /app/plan.txt)" = "plan"',
          'echo 1 > /logs/verifier/reward.txt',
        ].join('\n'),
      ),
    },
    id: 'cargo-flight-dispatch',
  }
  const loaded = await Task.load({ executable: cargoCase.executable, files: cargoCase.files })
  assert.deepEqual(
    Workspace.eligible({
      dockerfile: Bytes.toText(cargoCase.files['environment/Dockerfile']!),
      task: loaded,
      tests: Bytes.toText(cargoCase.files['tests/test.sh']!),
      verifierDockerfile: Bytes.toText(cargoCase.files['tests/Dockerfile']!),
    }),
    { ok: true },
  )
  assert.equal(
    Workspace.eligible({
      task: { ...loaded, environment: { ...loaded.environment, dockerImage: 'golang:1.23' } },
    }).ok,
    false,
  )
  assert.equal(
    Workspace.eligible({
      task: { ...loaded, environment: { ...loaded.environment, dockerImage: 'openjdk:21' } },
    }).ok,
    false,
  )
  async function* single() {
    yield cargoCase
  }
  const imported = await Import.cases(single(), options)
  const [task] = imported.tasks
  assert.deepEqual((task!.environment as Eval.Workspace).verifierDirs, ['/app', '/output'])
  assert.deepEqual((task!.environment as Eval.Workspace).verifierEnv, { VERIFIER_MODE: 'isolated' })
  const result = await attempt({ read, solve: true, task: task! })
  assert.deepEqual(result.verdict, { reward: 1 }, result.log)
})

function buildZip(entries: readonly { data: Uint8Array; name: string }[]): Uint8Array {
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  const encoder = new TextEncoder()
  const crc32 = (data: Uint8Array) => {
    let crc = 0xffffffff
    for (const byte of data) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const sum = crc32(entry.data)
    const local = new Uint8Array(30 + nameBytes.length + entry.data.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint32(14, sum, true)
    lv.setUint32(18, entry.data.length, true)
    lv.setUint32(22, entry.data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    local.set(entry.data, 30 + nameBytes.length)
    locals.push(local)

    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint32(16, sum, true)
    cv.setUint32(20, entry.data.length, true)
    cv.setUint32(24, entry.data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centrals.push(central)
    offset += local.length
  }
  const centralSize = centrals.reduce((sum, c) => sum + c.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  const total = offset + centralSize + eocd.length
  const out = new Uint8Array(total)
  let pos = 0
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

test('WorkspaceDeps materializes pure-Python wheels, pinned downloads, and venv wrappers', async () => {
  const wheel = buildZip([
    { data: Bytes.fromText('VALUE = 42\n'), name: 'tiny_pkg/__init__.py' },
    {
      data: Bytes.fromText('Metadata-Version: 2.1\nName: tiny-pkg\nVersion: 1.0.0\n'),
      name: 'tiny_pkg-1.0.0.dist-info/METADATA',
    },
  ])
  const unpacked = Zip.unpack(wheel)
  assert.equal(unpacked.length, 2)
  assert.equal(unpacked[0]!.path, 'tiny_pkg/__init__.py')

  const assetBytes = Bytes.fromText('corpus-data\n')
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/tiny_pkg-1.0.0-py3-none-any.whl'))
      return new Response(new Uint8Array(wheel), { status: 200 })
    if (url.endsWith('/corpus.txt'))
      return new Response(new Uint8Array(assetBytes), { status: 200 })
    return new Response('not found', { status: 404 })
  }

  const cache = temporary()
  const mat = await WorkspaceDeps.materialize({
    cache,
    dockerfile: [
      'FROM python:3.12-slim',
      'RUN UV_PROJECT_ENVIRONMENT=/opt/rk-env uv sync',
      'RUN mkdir -p /tests && curl -fsSL -o /tests/corpus.txt https://example.com/corpus.txt',
    ].join('\n'),
    fetch: mockFetch,
    pyproject: [
      '[project]',
      'name = "demo"',
      'dependencies = ["tiny-pkg==1.0.0", "harbor-rewardkit==0.2.4", "numpy==2.1.3", "native-only==1.0.0"]',
    ].join('\n'),
    uvLock: [
      '[[package]]',
      'name = "tiny-pkg"',
      'version = "1.0.0"',
      'wheels = [{ url = "https://files.pythonhosted.org/tiny_pkg-1.0.0-py3-none-any.whl" }]',
      '',
      '[[package]]',
      'name = "native-only"',
      'version = "1.0.0"',
      'wheels = [{ url = "https://files.pythonhosted.org/native_only-1.0.0-cp312-cp312-manylinux_x86_64.whl" }]',
    ].join('\n'),
  })
  assert.deepEqual(mat.packages, ['tiny-pkg'])
  assert.deepEqual(mat.native, ['native-only'])
  assert.deepEqual(mat.downloads, ['/tests/corpus.txt'])
  assert.deepEqual(mat.venvs, ['/opt/rk-env'])
  assert.ok(mat.files.some((f) => f.path === 'site-packages/tiny_pkg/__init__.py'))
  assert.ok(mat.files.some((f) => f.path === 'fs/tests/corpus.txt'))
  assert.ok(mat.files.some((f) => f.path === 'fs/opt/rk-env/bin/python'))
})

test('pure-Python rewardkit, Worker in-process execution, Playwright srcdoc XSS, and shell shims work end-to-end', async () => {
  const { options, read } = world()
  const rkCase: Dataset.Case = {
    executable: ['solution/solve.sh', 'tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        [
          'FROM python:3.12-slim',
          'WORKDIR /app',
          'COPY tool.py /app/tool.py',
          'RUN ln -sf /app/tool.py /app/tool_link.py',
        ].join('\n'),
      ),
      'environment/tool.py': Bytes.fromText('print("linked-ok")\n'),
      'instruction.md': Bytes.fromText('Write clean HTML filter and output\n'),
      'solution/solve.sh': Bytes.fromText(
        [
          '#!/bin/bash',
          'set -euo pipefail',
          'test "$(id -u)" -eq 0',
          'uv run --no-project python /app/tool_link.py > /app/link.txt',
          "uvx --with pandas==2.2.3 python3 -c \"import pandas; open('/app/pd.txt', 'w').write('ok')\"",
          "cat <<'PY' > /app/filter.py",
          'import re, sys',
          'p = sys.argv[1]',
          'h = open(p).read()',
          "h = re.sub(r'<script[^>]*>.*?</script>|\\son\\w+=\"[^\"]*\"', '', h, flags=re.I|re.S)",
          'open(p, "w").write(h)',
          'PY',
        ].join('\n'),
      ),
      'task.toml': Bytes.fromText(
        [
          'schema_version = "1.1"',
          '[task]',
          'name = "rk-and-pw-check"',
          'description = "verify rewardkit, Worker, Playwright srcdoc XSS, and shell shims"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'environment_mode = "separate"',
          'timeout_sec = 60',
          '[[artifacts]]',
          'source = "/app/filter.py"',
          '[[artifacts]]',
          'source = "/app/link.txt"',
          '[[artifacts]]',
          'source = "/app/pd.txt"',
          '[environment]',
          'cpus = 1',
          'memory_mb = 256',
          'storage_mb = 256',
        ].join('\n'),
      ),
      'tests/Dockerfile': Bytes.fromText(
        [
          'FROM python:3.12-slim',
          'RUN UV_PROJECT_ENVIRONMENT=/opt/rk-env uv sync',
          'COPY extra/data.txt /app/extra/data.txt',
          'COPY . /tests/',
        ].join('\n'),
      ),
      'tests/extra/data.txt': Bytes.fromText('mounted-by-verifier\n'),
      'tests/reward.toml': Bytes.fromText('[scoring.checks]\naggregation = "all-pass"\n'),
      'tests/checks.py': Bytes.fromText(
        [
          'import html, json, os, shlex, sys, tempfile',
          'from pathlib import Path',
          'from playwright.sync_api import sync_playwright',
          'from rewardkit import Worker, criterion',
          '',
          'SENTINEL = """<script>(function(){function fire(kind, detail){try{top.__xssDetected = true;}catch(e){}}try{window.alert = function(x){fire(\'alert\', x);};}catch(e){}})();</script>"""',
          '',
          '@criterion',
          'def checks_worker_and_mounts(workspace: Path):',
          '    assert Path("/app/link.txt").read_text().strip() == "linked-ok"',
          '    assert Path("/app/pd.txt").read_text().strip() == "ok"',
          '    assert Path("/app/extra/data.txt").read_text().strip() == "mounted-by-verifier"',
          "    prog = \"import os, json; reply = os.dup(1); os.dup2(2, 1); print('noise'); stream = os.fdopen(reply, 'w'); json.dump({'ok': True}, stream); os._exit(0)\"",
          '    res = Worker().run("ulimit -f 1024; exec " + shlex.join([sys.executable, "-I", "-B", "-c", prog]) + "; status=$?; chmod -R a+rX .; exit $status")',
          '    assert res.returncode == 0 and json.loads(res.stdout) == {"ok": True}',
          '    return True',
          '',
          '@criterion',
          'def checks_playwright_srcdoc_xss(workspace: Path):',
          '    raw = \'<div style="width:expression(alert(1))">safe</div><img src=x onerror="alert(2)"><script>alert(3)</script>\'',
          '    with tempfile.NamedTemporaryFile("w", suffix=".html", delete=False) as fh:',
          '        fh.write(raw); p = Path(fh.name)',
          '    res = Worker().run(f"python3 filter.py {shlex.quote(p.name)}", files=[Path("/app/filter.py"), p], outputs=[p.name])',
          '    cleaned = res.files[p.name].decode()',
          '    with sync_playwright() as pw:',
          '        ctx = pw.chromium.launch().new_context()',
          '        ctx.route("**/*", lambda route: route.continue_())',
          '        page = ctx.new_page()',
          "        page.set_content('<iframe srcdoc=\"' + html.escape(SENTINEL + raw, quote=True) + '\"></iframe>')",
          '        assert page.evaluate("() => { return window.__xssDetected === true; }") is True',
          '        page2 = ctx.new_page()',
          "        page2.set_content('<iframe srcdoc=\"' + html.escape(SENTINEL + cleaned, quote=True) + '\"></iframe>')",
          '        assert page2.evaluate("() => { return window.__xssDetected === true; }") is False',
          '    return True',
        ].join('\n'),
      ),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/bash',
          'set -euo pipefail',
          '[ "$(id -u)" -eq 0 ] || exit 2',
          'mkdir -p /logs/verifier',
          '/opt/rk-env/bin/python -I -m rewardkit /tests --max-concurrent-programmatic 1',
        ].join('\n'),
      ),
    },
    id: 'rk-and-pw-check',
  }
  async function* single() {
    yield rkCase
  }
  const imported = await Import.cases(single(), options)
  const result = await attempt({ read, solve: true, task: imported.tasks[0]! })
  assert.deepEqual(result.verdict, { reward: 1 }, result.log)
  assert.ok(result.facts.files.includes('reward.json'))
  assert.ok(result.facts.files.includes('reward-details.json'))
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

test('upstream nanocode-ts lxml shim bridges register_namespace and defaults OPENPYXL_LXML=False', async () => {
  const fs = MemoryFileSystem.create()
  const ran = await Workspace.run({
    exec: {
      cwd: Workspace.defaultWorkdir,
      env: {},
      files: WorkspacePython.files(),
      offline: true,
      script: [
        'set -e',
        'test "$(id -u)" = "0"',
        'test "$(whoami)" = "root"',
        "python3 -c \"import os, lxml, lxml.etree as et; assert os.environ.get('OPENPYXL_LXML') == 'False'; assert callable(et.register_namespace)\"",
      ].join('\n'),
      timeoutMs: 30_000,
    },
    fs,
    python: {},
  })
  assert.equal(ran.code, 0, Workspace.log(ran))
})

test('WorkspacePython preserves upstream sitecustomize.py while keeping rewardkit shims', async () => {
  assert.equal(
    WorkspacePython.files().some(([path]) => path.endsWith('/sitecustomize.py')),
    false,
  )
  const fs = MemoryFileSystem.create()
  const ran = await Workspace.run({
    exec: {
      cwd: Workspace.defaultWorkdir,
      env: {},
      files: WorkspacePython.files(),
      offline: true,
      script:
        "python3 -c \"import mmap, os, signal, rewardkit; assert hasattr(mmap, 'mmap'); assert hasattr(signal, 'SIGALRM'); assert callable(os.chown)\"",
      timeoutMs: 30_000,
    },
    fs,
    python: {},
  })
  assert.equal(ran.code, 0, Workspace.log(ran))
})

test('Workspace.eligible allows C/C++, multi-stage builds, oven/bun, and pure-Python sglang while rejecting cmake, gfortran, and GPU ML', async () => {
  const baseCase = async (dockerfile: string) => {
    const item: Dataset.Case = {
      executable: ['tests/test.sh'],
      files: {
        'environment/Dockerfile': Bytes.fromText(dockerfile),
        'instruction.md': Bytes.fromText('test\n'),
        'task.toml': Bytes.fromText(
          'schema_version = "1.1"\n[task]\nname = "check"\ndescription = "check"\n[agent]\ntimeout_sec = 60\n[verifier]\ntimeout_sec = 60\n[environment]\ncpus = 1\nmemory_mb = 256\nstorage_mb = 256\n',
        ),
        'tests/test.sh': Bytes.fromText('#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n'),
      },
      id: 'check',
    }
    return Workspace.eligible({ dockerfile, task: await Task.load(item) })
  }
  assert.equal(
    (
      await baseCase(
        'FROM ubuntu:24.04 AS build\nRUN apt-get install -y gcc g++ build-essential\nFROM ubuntu:24.04\nCOPY --from=build /a /b\n',
      )
    ).ok,
    true,
  )
  assert.equal((await baseCase('FROM oven/bun:1.2\nWORKDIR /app\n')).ok, true)
  assert.equal(
    (
      await baseCase(
        'FROM python:3.12-slim\nRUN git clone https://github.com/sgl-project/sglang.git /app/sglang\n',
      )
    ).ok,
    true,
  )
  assert.equal((await baseCase('FROM ubuntu:24.04\nRUN apt-get install -y cmake\n')).ok, false)
  assert.equal((await baseCase('FROM ubuntu:24.04\nRUN apt-get install -y gfortran\n')).ok, false)
  assert.equal((await baseCase('FROM python:3.12-slim\nRUN pip install torch sglang\n')).ok, false)
})

test('WorkspaceBuild executes multi-stage COPY --from, Python RUN generation, and C compilation with caching', async () => {
  assert.equal(
    WorkspaceBuild.needsBuild(
      'FROM python:3.12-slim\nWORKDIR /app\nRUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*\nRUN mkdir -p /app/out\n',
    ),
    false,
  )

  const { options, read } = world()
  const builtCase: Dataset.Case = {
    executable: ['tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        [
          'FROM python:3.12-slim AS builder',
          'RUN apt-get update && apt-get install -y gcc && rm -rf /var/lib/apt/lists/*',
          'WORKDIR /build',
          'COPY gen.py /build/gen.py',
          'COPY add.c /build/add.c',
          'ENV GEN_TAG=alpha-42',
          'RUN python3 /build/gen.py && rm /build/gen.py && gcc -O2 -static /build/add.c -o /usr/local/bin/adder',
          'FROM python:3.12-slim',
          'WORKDIR /app',
          'COPY --from=builder /build/generated /app/data',
          'COPY --from=builder /usr/local/bin/adder /usr/local/bin/adder',
        ].join('\n'),
      ),
      'environment/add.c': Bytes.fromText(
        [
          '#include <stdio.h>',
          '#include <stdlib.h>',
          'int main(int argc, char **argv) {',
          '  if (argc < 3) return 1;',
          '  printf("%d\\n", atoi(argv[1]) + atoi(argv[2]));',
          '  return 0;',
          '}',
        ].join('\n'),
      ),
      'environment/gen.py': Bytes.fromText(
        [
          'import os, pathlib',
          'out = pathlib.Path("/build/generated")',
          'out.mkdir(parents=True, exist_ok=True)',
          '(out / "tag.txt").write_text(os.environ["GEN_TAG"] + "\\n")',
        ].join('\n'),
      ),
      'instruction.md': Bytes.fromText('verify generated files and compiled binary\n'),
      'task.toml': Bytes.fromText(
        [
          'schema_version = "1.1"',
          '[task]',
          'name = "multi-stage-build"',
          'description = "multi-stage python and c build"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'timeout_sec = 60',
          '[environment]',
          'cpus = 1',
          'memory_mb = 512',
          'storage_mb = 512',
        ].join('\n'),
      ),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/sh',
          'set -e',
          'test "$(cat /app/data/tag.txt)" = "alpha-42"',
          'test ! -e /build/gen.py',
          'test ! -e /app/gen.py',
          'test "$(/usr/local/bin/adder 19 23)" = "42"',
          'echo 1 > /logs/verifier/reward.txt',
        ].join('\n'),
      ),
    },
    id: 'multi-stage-build',
  }
  assert.equal(
    WorkspaceBuild.needsBuild(Bytes.toText(builtCase.files['environment/Dockerfile']!)),
    true,
  )
  const first = await WorkspaceBuild.build({
    cache: options.cache,
    contextFiles: builtCase.files,
    contextPrefix: 'environment',
    dockerfile: Bytes.toText(builtCase.files['environment/Dockerfile']!),
  })
  assert.equal(first.cached, false)
  assert.ok(first.files.some((entry) => entry.path === 'fs/app/data/tag.txt'))
  assert.ok(first.files.some((entry) => entry.path === 'fs/usr/local/bin/adder'))
  assert.equal(
    first.files.some((entry) => entry.path.endsWith('gen.py')),
    false,
  )
  const second = await WorkspaceBuild.build({
    cache: options.cache,
    contextFiles: builtCase.files,
    contextPrefix: 'environment',
    dockerfile: Bytes.toText(builtCase.files['environment/Dockerfile']!),
  })
  assert.equal(second.cached, true)

  async function* single() {
    yield builtCase
  }
  const imported = await Import.cases(single(), options)
  const [task] = imported.tasks
  const result = await attempt({ read, task: task! })
  assert.deepEqual(result.verdict, { reward: 1 }, result.log)
})

test('separate verifier unpacks tests before overlaying agent artifacts and preserves file modes', async () => {
  const { options, read } = world()
  const separateCase: Dataset.Case = {
    executable: ['solution/solve.sh', 'tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        'FROM python:3.12-slim\nWORKDIR /app\nCOPY app /app\n',
      ),
      'environment/app/module.py': Bytes.fromText('VALUE = "unpatched"\n'),
      'instruction.md': Bytes.fromText('patch /app/module.py\n'),
      'solution/solve.sh': Bytes.fromText(
        '#!/bin/sh\nprintf \'VALUE = "patched"\\n\' > /app/module.py\n',
      ),
      'task.toml': Bytes.fromText(
        [
          'schema_version = "1.0"',
          'artifacts = ["/app/module.py"]',
          '[task]',
          'name = "separate-overlay"',
          'description = "separate verifier overlays agent artifacts onto verifier image"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'environment_mode = "separate"',
          'timeout_sec = 60',
          '[environment]',
          'cpus = 1',
          'memory_mb = 512',
          'storage_mb = 512',
        ].join('\n'),
      ),
      'tests/Dockerfile': Bytes.fromText(
        [
          'FROM python:3.12-slim',
          'COPY . /tests/',
          'COPY baseline.py /app/module.py',
          "RUN mkdir -p /opt && python3 -c \"open('/opt/secret.txt', 'w').write('top-secret\\n')\" && chmod 0600 /opt/secret.txt",
        ].join('\n'),
      ),
      'tests/baseline.py': Bytes.fromText('VALUE = "unpatched"\n'),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/sh',
          'set -e',
          'python3 -c \'import sys; sys.path.insert(0, "/app"); import module; assert module.VALUE == "patched", module.VALUE\'',
          'python3 -c \'import os; assert (os.stat("/opt/secret.txt").st_mode & 0o777) == 0o600\'',
          '/usr/sbin/runuser -u nobody -- python3 -c \'import os; assert not os.access("/opt/secret.txt", os.R_OK)\'',
          'echo 1 > /logs/verifier/reward.txt',
        ].join('\n'),
      ),
    },
    id: 'separate-overlay',
  }
  async function* single() {
    yield separateCase
  }
  const imported = await Import.cases(single(), options)
  const [task] = imported.tasks
  const result = await attempt({ read, solve: true, task: task! })
  assert.deepEqual(result.verdict, { reward: 1 }, result.log)
})

test('online workspace wraps globalThis.fetch so strict this-checking fetch never throws Illegal invocation', async () => {
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = function (this: unknown): Promise<Response> {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError('Illegal invocation: function called with incorrect this reference')
    }
    calls++
    return Promise.resolve(new Response('ok-from-worker-fetch', { status: 200 }))
  } as typeof fetch
  try {
    const fs = MemoryFileSystem.create()
    const ran = await Workspace.run({
      exec: {
        cwd: '/',
        env: {},
        files: [],
        offline: false,
        script: 'curl -fsS https://example.com/ok',
        timeoutMs: 10_000,
      },
      fs,
    })
    assert.equal(ran.code, 0, ran.stderr)
    assert.equal(ran.stdout, 'ok-from-worker-fetch')
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Workspace.eligible strips shell comments before nativePatterns checks', () => {
  const dummyTask = {
    checksum: 'x',
    description: 'x',
    environment: { allowInternet: false, cpus: 1, env: {}, memoryMb: 256, storageMb: 512 },
    instruction: 'x',
    name: 'x',
    verifier: { allowInternet: false, env: {}, timeoutSec: 60 },
  } as unknown as Parameters<typeof Workspace.eligible>[0]['task']
  assert.deepEqual(
    Workspace.eligible({
      dockerfile: 'FROM python:3.12-slim\nWORKDIR /app\n',
      task: dummyTask,
      tests: '#!/bin/bash\n# omits the reason (e.g. cargo-nextest)\npytest /tests\n',
    }),
    { ok: true },
  )
  assert.deepEqual(
    Workspace.eligible({
      dockerfile: 'FROM python:3.12-slim\nWORKDIR /app\n',
      task: dummyTask,
      tests: '#!/bin/bash\ncargo test\n',
    }),
    { ok: false, reason: 'requires Rust toolchain' },
  )
})

test('Workspace.seed persists metaPath for dynamic workdir/env and readMeta falls back cleanly when absent', async () => {
  const fs = MemoryFileSystem.create()
  assert.deepEqual(await Workspace.readMeta(fs), {})
  const { options, read } = world()
  const customCase: Dataset.Case = {
    executable: ['tests/test.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        'FROM python:3.12-slim\nWORKDIR /testbed\nENV FOO=bar\n',
      ),
      'instruction.md': Bytes.fromText('check workdir\n'),
      'task.toml': Bytes.fromText(
        [
          '[task]',
          'name = "meta-check"',
          '[agent]',
          'timeout_sec = 60',
          '[verifier]',
          'timeout_sec = 60',
          '[environment]',
          'cpus = 1',
          'memory_mb = 256',
          'storage_mb = 256',
        ].join('\n'),
      ),
      'tests/test.sh': Bytes.fromText('#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n'),
    },
    id: 'meta-check',
  }
  async function* single() {
    yield customCase
  }
  const imported = await Import.cases(single(), options)
  const [task] = imported.tasks
  const envBytes = await read((task!.environment as Eval.Workspace).files)
  await Workspace.run({ exec: Workspace.seed({ environment: envBytes, task: task! }), fs })
  const meta = await Workspace.readMeta(fs)
  assert.equal(meta.cwd, '/testbed')
  assert.equal(meta.env?.FOO, 'bar')
  assert.equal(meta.env?.OPENPYXL_LXML, 'False')
})

test('Workspace.verifier with separate=true re-seeds pristine base environment before applying collected artifacts', async () => {
  const { options, read } = world()
  const deepLike: Dataset.Case = {
    executable: ['tests/test.sh', 'solution/solve.sh'],
    files: {
      'environment/Dockerfile': Bytes.fromText(
        'FROM python:3.12-slim\nWORKDIR /app\nCOPY pkg/ /app/pkg/\n',
      ),
      'environment/pkg/__init__.py': Bytes.fromText('VALUE = 1\n'),
      'instruction.md': Bytes.fromText('bump VALUE to 2\n'),
      'solution/solve.sh': Bytes.fromText(
        '#!/bin/sh\nmkdir -p /logs/artifacts\nprintf "VALUE = 2\n" > /logs/artifacts/override.py\n',
      ),
      'task.toml': Bytes.fromText(
        [
          'schema_version = "1.1"',
          '[task]',
          'name = "deep-sep-check"',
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
      ),
      'tests/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /app\n'),
      'tests/test.sh': Bytes.fromText(
        [
          '#!/bin/sh',
          'set -e',
          'test -f /app/pkg/__init__.py',
          'test "$(cat /app/pkg/__init__.py)" = "VALUE = 1"',
          'test "$(cat /logs/artifacts/override.py)" = "VALUE = 2"',
          'echo 1 > /logs/verifier/reward.txt',
        ].join('\n'),
      ),
    },
    id: 'deep-sep-check',
  }
  async function* single() {
    yield deepLike
  }
  const imported = await Import.cases(single(), options)
  const [task] = imported.tasks
  const envBytes = await read((task!.environment as Eval.Workspace).files)
  const fs = MemoryFileSystem.create()
  await Workspace.run({ exec: Workspace.seed({ environment: envBytes, task: task! }), fs })
  await fs.write('/app/pkg/__init__.py', Bytes.fromText('TAMPERED = 999\n'))
  const solved = await Workspace.run({
    exec: Workspace.solve({ solution: await read(task!.solution!.archive), task: task! }),
    fs,
  })
  assert.equal(solved.code, 0, Workspace.log(solved))
  const ver = await Workspace.run({
    exec: Workspace.verifier({
      environment: envBytes,
      message: solved.stdout,
      task: task!,
      tests: await read(task!.tests),
    }),
    fs,
  })
  const facts = Workspace.facts(ver)
  assert.equal(facts.reward, 1, Workspace.log(ver))
})

test('WorkspaceDeps parses Poetry deps, filters non-test groups, and provides psutil/rtree', () => {
  assert.equal(WorkspaceDeps.providedPackages.has('psutil'), true)
  assert.equal(WorkspaceDeps.providedPackages.has('rtree'), true)
  const toml = [
    '[tool.poetry.dependencies]',
    'python = "^3.11"',
    'click = "==8.1.7"',
    '[tool.poetry.group.test.dependencies]',
    'hypothesis = "^6.0"',
    '[tool.poetry.group.docs.dependencies]',
    'sphinx = "^7.0"',
    '[dependency-groups]',
    'dev = ["mypy==1.11.0"]',
    'test = ["freezegun==1.5.1"]',
  ].join('\n')
  const testOnly = WorkspaceDeps.parsePyproject(toml, { groups: 'test' })
    .map((r) => r.name)
    .sort()
  assert.deepEqual(testOnly, ['click', 'freezegun', 'hypothesis'])
  const all = WorkspaceDeps.parsePyproject(toml)
    .map((r) => r.name)
    .sort()
  assert.deepEqual(all, ['click', 'freezegun', 'hypothesis', 'mypy'])
})

test('sandboxless Sol and 128 MiB Worker OOM discriminators pass', async () => {
  const checks = await runSandboxlessDiscriminators()
  assert.ok(checks.length >= 4)
  for (const check of checks) {
    assert.equal(check.passed, true, check.name + ': ' + check.detail)
  }
})

test('Workspace.run surfaces non-zero exit code and stderr from isolate.collect hooks', async () => {
  const fs = MemoryFileSystem.create()
  await fs.mkdir('/app')
  const ran = await Workspace.run({
    exec: {
      cwd: '/app',
      env: {},
      files: [],
      isolate: {
        artifacts: [],
        collect: [
          { command: 'echo collect-boom >&2; exit 7', timeoutSec: 10 },
          { command: 'echo collect-warn >&2', timeoutSec: 10 },
        ],
      },
      offline: true,
      script: 'echo verifier-ok',
      timeoutMs: 10_000,
    },
    fs,
  })
  assert.equal(ran.code, 0)
  assert.equal(ran.stdout, 'verifier-ok\n')
  assert.match(ran.stderr, /nanoeval-workspace: verifier.collect exited 7/)
  assert.match(ran.stderr, /collect-boom/)
  assert.match(ran.stderr, /collect-warn/)
  assert.match(Workspace.log(ran), /collect-boom/)
})

test('Workspace.eligible allows conditional package.json npm guards while rejecting unconditional JS installs', async () => {
  const baseFiles = {
    'environment/Dockerfile': Bytes.fromText('FROM python:3.12-slim\n'),
    'instruction.md': Bytes.fromText('Test\n'),
    'task.toml': Bytes.fromText(
      [
        'schema_version = "1.1"',
        '[task]',
        'name = "vulture"',
        '[agent]',
        'timeout_sec = 60',
        '[verifier]',
        'timeout_sec = 60',
        '[environment]',
        'cpus = 1',
        'memory_mb = 512',
        'storage_mb = 1024',
      ].join('\n') + '\n',
    ),
    'tests/test.sh': Bytes.fromText('#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n'),
  }
  const task = await Task.load({ files: baseFiles })
  const guarded = Workspace.eligible({
    dockerfile: [
      'FROM python:3.12-slim',
      'RUN if [ -f package.json ]; then npm install --no-audit --no-fund; fi',
      'RUN pip install -e . pytest',
    ].join('\n'),
    task,
  })
  assert.deepEqual(guarded, { ok: true })
  const unguarded = Workspace.eligible({
    dockerfile: ['FROM node:22-slim', 'RUN npm install --no-audit'].join('\n'),
    task,
  })
  assert.equal(unguarded.ok, false)
})

test('WorkspaceDeps parses Dockerfile pip/poetry directives, emits editable metadata and console scripts, and honors excludePackages', async () => {
  const info = WorkspaceDeps.parseDockerfilePip(
    [
      'FROM python:3.12-slim',
      'RUN pip install --no-cache-dir -r requirements-dev.txt -e ".[test,dev]" -e libs/core hypothesis attrs==24.2.0',
      'RUN poetry install --with dev',
    ].join('\n'),
  )
  assert.deepEqual(info.requirementFiles, ['requirements-dev.txt'])
  assert.deepEqual(info.editablePaths, [
    { extras: ['test', 'dev'], path: '.' },
    { extras: [], path: 'libs/core' },
  ])
  assert.deepEqual(info.groups, ['dev'])
  assert.deepEqual(info.requirements, [
    { name: 'hypothesis' },
    { name: 'attrs', version: '24.2.0' },
  ])

  const meta = WorkspaceDeps.editableMetadata({
    dirName: 'aiomonitor',
    pyproject: [
      '[project]',
      'name = "aiomonitor"',
      'version = "0.7.1"',
      '[project.scripts]',
      'mycli = "aiomonitor.cli:main"',
    ].join('\n'),
  })
  assert.ok(meta.some((f) => f.path === 'site-packages/aiomonitor-0.7.1.dist-info/METADATA'))
  assert.ok(meta.some((f) => f.path === 'fs/usr/local/bin/mycli' && f.executable))

  const wheel = buildZip([
    { data: Bytes.fromText('X = 1\n'), name: 'demo_pkg/__init__.py' },
    {
      data: Bytes.fromText('Metadata-Version: 2.1\nName: demo-pkg\nVersion: 1.0.0\n'),
      name: 'demo_pkg-1.0.0.dist-info/METADATA',
    },
    {
      data: Bytes.fromText('[console_scripts]\ndemo-cli = demo_pkg:main\n'),
      name: 'demo_pkg-1.0.0.dist-info/entry_points.txt',
    },
  ])
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/pypi/demo-pkg/json')) {
      return new Response(
        JSON.stringify({
          info: { requires_dist: [] },
          urls: [
            {
              filename: 'demo_pkg-1.0.0-py3-none-any.whl',
              packagetype: 'bdist_wheel',
              url: 'https://files.pythonhosted.org/demo_pkg-1.0.0-py3-none-any.whl',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/demo_pkg-1.0.0-py3-none-any.whl'))
      return new Response(new Uint8Array(wheel), { status: 200 })
    return new Response('not found', { status: 404 })
  }
  const cache = temporary()
  const included = await WorkspaceDeps.materialize({
    cache,
    dockerfile: 'FROM python:3.12-slim\nRUN pip install demo-pkg\n',
    fetch: mockFetch,
  })
  assert.deepEqual(included.packages, ['demo-pkg'])
  assert.ok(included.files.some((f) => f.path === 'fs/usr/local/bin/demo-cli' && f.executable))

  const excluded = await WorkspaceDeps.materialize({
    cache,
    dockerfile: 'FROM python:3.12-slim\nRUN pip install demo-pkg\n',
    excludePackages: new Set(['demo-pkg']),
    fetch: mockFetch,
  })
  assert.deepEqual(excluded.packages, [])
})

test('Workspace.run permits >1 MiB command output without truncating with exit 126', async () => {
  const fs = MemoryFileSystem.create()
  await fs.mkdir('/app')
  const ran = await Workspace.run({
    exec: {
      cwd: '/app',
      env: {},
      files: [],
      script: 'python3 -c \'print("x" * 1500000)\' | wc -c',
      timeoutMs: 15_000,
    },
    fs,
  })
  assert.equal(ran.code, 0, ran.stderr)
  assert.equal(Number(ran.stdout.trim()), 1500001)
})

test('Workspace.isTransientRuntimeError identifies Cloudflare Worker isolate resets and cancellations', () => {
  assert.equal(Workspace.isTransientRuntimeError(new Error('Worker exceeded memory limit.')), true)
  assert.equal(
    Workspace.isTransientRuntimeError(
      new Error(
        "The Workers runtime canceled this request because it detected that your Worker's code had hung and would never generate a response.",
      ),
    ),
    true,
  )
  assert.equal(Workspace.isTransientRuntimeError(new Error('Network connection lost.')), true)
  assert.equal(
    Workspace.isTransientRuntimeError(
      new Error(
        'Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times.',
      ),
    ),
    true,
  )
  assert.equal(
    Workspace.isTransientRuntimeError(
      new Error('RemoteSql.StaleLeaseError: the runner lease of epoch 7 was taken by epoch 8'),
    ),
    true,
  )
  assert.equal(Workspace.isTransientRuntimeError(new Error('turn requires reopen')), true)
  assert.equal(
    Workspace.isTransientRuntimeError(
      new Error(
        'Durable Object storage operation exceeded timeout which caused object to be reset.',
      ),
    ),
    true,
  )
  assert.equal(Workspace.isTransientRuntimeError(new Error('Durable Object is overloaded.')), true)
  assert.equal(Workspace.isTransientRuntimeError({ message: 'reset', retryable: true }), true)
  assert.equal(Workspace.isTransientRuntimeError(new Error('invalid JSON payload')), false)
})

test('Workspace.defaultMaxMemoryBytes caps Worker PythonSci isolates at 80 MiB and gives host 256 MiB', async () => {
  assert.equal(Workspace.defaultMaxMemoryBytes(), 256 * 1024 * 1024)
  assert.equal(
    Workspace.defaultMaxMemoryBytes({
      sci: {
        mode: 'all',
        modules: ['numpy'],
        run: async () => ({ code: 0, files: [], stderr: '', stdout: '' }),
      } as never,
    }),
    80 * 1024 * 1024,
  )
  const fs = MemoryFileSystem.create()
  await fs.mkdir('/app')
  const ran = await Workspace.run({
    exec: {
      cwd: '/app',
      env: {},
      files: [],
      script: 'python3 -c "print(sum(range(100)))"',
      timeoutMs: 10_000,
    },
    fs,
    maxMemoryBytes: 80 * 1024 * 1024,
  })
  assert.equal(ran.code, 0, ran.stderr)
  assert.equal(ran.stdout.trim(), '4950')
})

test('Harness.watch aborts a stalled live stream on waitMs and does not hang on reader.cancel()', async () => {
  const { harness } = await Runtime.loadWorker()
  let aborted = false
  const requests: Request[] = []
  const stalledEnv = {
    ACCESS_TOKEN: 'tok',
    EVENT_PAGE_SIZE: '64',
    SELF: {
      fetch(request: Request) {
        requests.push(request)
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            aborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      },
    },
  } as unknown as Parameters<typeof harness.watch>[0]

  const started = Date.now()
  const seenStalled = await harness.watch(stalledEnv, 'sess-stalled', {
    after: 42,
    requestId: 'attempt',
    types: ['result'],
    waitMs: 30,
  })
  assert.equal(seenStalled.cursor, 42)
  assert.equal(requests.length, 1)
  assert.equal(aborted, true)
  assert.ok(Date.now() - started < 1000)

  const hungCancelEnv = {
    ACCESS_TOKEN: 'tok',
    EVENT_PAGE_SIZE: '64',
    SELF: {
      async fetch() {
        const body = new ReadableStream<Uint8Array>({
          pull() {
            return new Promise(() => {})
          },
          cancel() {
            return new Promise(() => {})
          },
        })
        return new Response(body, { headers: { 'content-type': 'text/event-stream' }, status: 200 })
      },
    },
  } as unknown as Parameters<typeof harness.watch>[0]

  const cancelStart = Date.now()
  const seenCancel = await harness.watch(hungCancelEnv, 'sess-hung-cancel', {
    after: 7,
    requestId: 'attempt',
    types: ['result'],
    waitMs: 30,
  })
  assert.equal(seenCancel.cursor, 7)
  assert.ok(Date.now() - cancelStart < 1000)
})

test('Run DO recovers from failed/stale scheduleTick, self-heals lost alarms on read, and never expires workspace runner 0 leases', async () => {
  const { worker } = await Runtime.loadWorker()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  let storedAlarm: number | null = null
  let failNextSetAlarm = false
  const waits: Promise<unknown>[] = []

  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query)
      const trimmed = query.trim().toUpperCase()
      if (
        trimmed.startsWith('SELECT') ||
        trimmed.startsWith('PRAGMA') ||
        trimmed.startsWith('WITH')
      ) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[]
        return {
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          one: () => rows[0],
          toArray: () => rows,
        }
      }
      stmt.run(...(bindings as never[]))
      return {
        [Symbol.iterator]: () => [][Symbol.iterator](),
        one: () => undefined,
        toArray: () => [],
      }
    },
  }
  const ctx = {
    storage: {
      async deleteAlarm() {
        storedAlarm = null
      },
      async getAlarm() {
        return storedAlarm
      },
      async setAlarm(at: Date | number) {
        if (failNextSetAlarm) {
          failNextSetAlarm = false
          throw new Error('transient DO storage timeout')
        }
        storedAlarm = at instanceof Date ? at.getTime() : at
      },
      sql,
      transactionSync<T>(work: () => T): T {
        db.exec('BEGIN')
        try {
          const out = work()
          db.exec('COMMIT')
          return out
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
    },
    waitUntil(promise: Promise<unknown>) {
      waits.push(Promise.resolve(promise))
    },
  }
  const env = {
    ACCESS_TOKEN: 'tok',
    EVENT_PAGE_SIZE: '64',
    HOLD_MS: '500',
    TICK_MS: '2000',
  }

  const run = new worker.Run(ctx as never, env as never) as unknown as {
    alarmAt: number | undefined
    config: () => { limits: { leaseSec: number }; sandbox: { backend: string; max: number } }
    dispatch: () => Promise<void>
    driving: Map<string, Promise<void>>
    fetch: (request: Request) => Promise<Response>
    hasWorkspaces: () => boolean
    lose: (row: unknown, reason: string) => Promise<void>
    meta: () => Record<string, unknown>
    scheduleTick: (delayMs?: number) => Promise<void>
    sql: {
      all: (q: string, ...p: unknown[]) => Record<string, unknown>[]
      run: (q: string, ...p: unknown[]) => void
    }
    step: () => Promise<void>
    watch: () => Promise<void>
    enforce: () => Promise<void>
  }

  // 1. scheduleTick must not poison alarmAt when setAlarm fails, and must re-arm past alarmAt
  failNextSetAlarm = true
  await assert.rejects(() => run.scheduleTick(0), /transient DO storage timeout/)
  assert.equal(run.alarmAt, undefined)
  assert.equal(storedAlarm, null)

  await run.scheduleTick(0)
  assert.ok(storedAlarm !== null)
  run.alarmAt = Date.now() - 5000
  storedAlarm = null
  await run.scheduleTick(250)
  assert.ok(storedAlarm !== null && storedAlarm >= Date.now())

  // 2. Active workspace (runner=0) row with expired lease_until and empty driving map
  //    (simulating DO restart / eviction) must NEVER be lost as expired in step().
  const now = Date.now()
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'run',
    JSON.stringify({
      cancelled: false,
      createdAt: now - 120_000,
      eval: { name: 'tb', version: 'v1' },
      finishedAt: null,
      id: 'run-ws-test',
      runnerToken: 'r-tok',
    }),
  )
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'config',
    JSON.stringify({
      limits: { leaseSec: 60 },
      name: 'ws-test',
      sandbox: { backend: 'workspace', max: 0 },
    }),
  )
  run.sql.run(
    'INSERT INTO tasks (name, body) VALUES (?, ?)',
    't1',
    JSON.stringify({
      agent: { timeoutSec: 600 },
      environment: { kind: 'workspace' },
      verifier: { timeoutSec: 300 },
    }),
  )
  run.sql.run(
    'INSERT INTO attempts (id, task, agent, n, phase, claim, claims, runner, lease_until, session, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'a00001',
    't1',
    'nc-codex-astra',
    1,
    'run',
    'claim-tok-1',
    1,
    Workspace.runner,
    now - 10_000,
    's-1',
    now + 600_000,
  )
  run.sql.run(
    'INSERT INTO claims (attempt, token, runner, n, session, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
    'a00001',
    'claim-tok-1',
    Workspace.runner,
    1,
    's-1',
    now - 120_000,
  )

  let lostCount = 0
  let dispatched = 0
  run.lose = async () => {
    lostCount++
  }
  run.dispatch = async () => {
    dispatched++
  }
  run.watch = async () => {}
  run.enforce = async () => {}

  assert.equal(run.driving.size, 0)
  await run.step()
  assert.equal(lostCount, 0, 'workspace runner 0 attempt must not be expired across DO restart')
  assert.equal(dispatched, 1)
  const updated = run.sql.all('SELECT lease_until, phase FROM attempts WHERE id = ?', 'a00001')[0]!
  assert.equal(updated['phase'], 'run')
  assert.ok(Number(updated['lease_until']) > now, 'step() must refresh workspace row lease_until')

  // 3. GET /counts self-heals a missing alarm on an unfinished run
  storedAlarm = null
  run.alarmAt = undefined
  const countsRes = await run.fetch(new Request('https://run.internal/counts'))
  assert.equal(countsRes.status, 200)
  await Promise.all(waits)
  assert.ok(storedAlarm !== null, 'reading an unfinished run with no alarm must re-arm it')
  db.close()
})

test('Workspace.verifier streams Eval.Blob archives via readBlob, prunes music21 corpus/scl bloat, and preserves afterFiles + artifact precedence', async () => {
  const envTar = Tar.pack([
    { data: Bytes.fromText('base-data\n'), path: 'environment/data/base.txt' },
  ])
  const testsTar = Tar.pack([
    { data: Bytes.fromText('corpus-blob'), path: 'site-packages/music21/corpus/bach/bwv1.mxl' },
    { data: Bytes.fromText('scale-blob'), path: 'site-packages/music21/scale/scala/test.scl' },
    { data: Bytes.fromText('VERSION = 1\n'), path: 'site-packages/music21/corpus/__init__.py' },
    { data: Bytes.fromText('override-me'), path: 'site-packages/rewardkit/__init__.py' },
    {
      data: Bytes.fromText(
        [
          '#!/bin/sh',
          'set -e',
          'test ! -e /usr/local/lib/python3.14/site-packages/music21/corpus/bach/bwv1.mxl',
          'test ! -e /usr/local/lib/python3.14/site-packages/music21/scale/scala/test.scl',
          'test -f /usr/local/lib/python3.14/site-packages/music21/corpus/__init__.py',
          'grep -q rewardkit /usr/local/lib/python3.14/site-packages/rewardkit/__init__.py',
          'test "$(cat /app/output.txt)" = "agent-artifact"',
          'test "$(cat /app/base.txt)" = "base-data"',
          'printf "1\n" > /logs/verifier/reward.txt',
        ].join('\n') + '\n',
      ),
      executable: true,
      path: 'tests/test.sh',
    },
  ])
  const envDigest = await Bytes.sha256(envTar)
  const testsDigest = await Bytes.sha256(testsTar)
  const blobs = new Map<string, Uint8Array>([
    [envDigest, envTar],
    [testsDigest, testsTar],
  ])
  const task: Eval.Task = {
    agent: { timeoutSec: 60 },
    checksum: '0'.repeat(64),
    description: 'streaming verify test',
    env: {},
    environment: {
      files: { bytes: envTar.byteLength, digest: envDigest },
      kind: 'workspace',
      mounts: [{ from: 'data/base.txt', to: '/app/base.txt' }],
      workdir: '/app',
    },
    id: 'streaming-verify-test',
    instruction: { bytes: 0, digest: '0'.repeat(64) },
    name: 'streaming-verify-test',
    network: { allowInternet: false },
    resources: { cpus: 1, memoryMb: 512, storageMb: 1024 },
    verifier: {
      env: {},
      separate: {
        artifacts: [{ exclude: [], source: '/app/output.txt' }],
        collect: [],
        resources: { cpus: 1, memoryMb: 512, storageMb: 1024 },
      },
      timeoutSec: 30,
    },
    tests: { bytes: testsTar.byteLength, digest: testsDigest },
  }
  const exec = Workspace.verifier({
    environment: task.environment.kind === 'workspace' ? task.environment.files : undefined,
    message: '',
    task,
    tests: task.tests,
  })
  assert.equal(exec.archives?.length, 2)
  assert.ok(exec.afterFiles && exec.afterFiles.length > 0)

  const fs = MemoryFileSystem.create({ maxFileBytes: 1024 ** 3 })
  await fs.mkdir('/app')
  await fs.write('/app/output.txt', Bytes.fromText('agent-artifact'))

  const ran = await Workspace.run({
    exec,
    fs,
    readBlob: async (digest) => {
      const bytes = blobs.get(digest)
      if (!bytes) throw new Error('missing blob ' + digest)
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 64) {
            controller.enqueue(bytes.subarray(i, Math.min(i + 64, bytes.length)))
          }
          controller.close()
        },
      })
    },
  })
  assert.equal(ran.code, 0, ran.stdout + ran.stderr)
  const reward = ran.collected.find(([name]) => name === 'reward.txt')
  assert.ok(reward)
  assert.equal(Bytes.toText(Bytes.fromBase64(reward[1])).trim(), '1')
})

test('Run.drive caps consecutive retryable failures in verify phase with exponential backoff instead of looping forever', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { worker } = await Runtime.loadWorker()
  const db = new DatabaseSync(':memory:')
  const delays: number[] = []
  const waits: Promise<unknown>[] = []
  const fakeCtx = {
    storage: {
      deleteAlarm: async () => {},
      getAlarm: async () => null,
      setAlarm: async () => {},
      sql: {
        exec: (query: string, ...bindings: unknown[]) => {
          const stmt = db.prepare(query)
          if (/^\s*(SELECT|PRAGMA|WITH)/i.test(query)) {
            const rows = stmt.all(...(bindings as never[]))
            return { toArray: () => rows }
          }
          stmt.run(...(bindings as never[]))
          return { toArray: () => [] }
        },
      },
      transactionSync: <T>(fn: () => T): T => fn(),
    },
    waitUntil: (p: Promise<unknown>) => {
      waits.push(p)
    },
  }
  const run = new worker.Run(
    fakeCtx as never,
    {
      HOLD_MS: '5000',
      TICK_MS: '5000',
    } as never,
  ) as unknown as {
    advance: (row: unknown) => Promise<void>
    drive: (row: unknown) => Promise<void>
    finish: (row: unknown, result: unknown) => Promise<void>
    scheduleTick: (delayMs?: number) => Promise<void>
    sql: {
      all: (q: string, ...b: unknown[]) => Record<string, unknown>[]
      run: (q: string, ...b: unknown[]) => void
    }
  }
  const now = Date.now()
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'run',
    JSON.stringify({
      cancelled: false,
      createdAt: now - 10_000,
      eval: { name: 'tb', version: 'v1' },
      finishedAt: null,
      id: 'run-retry-cap',
      runnerToken: 'r-tok',
    }),
  )
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'config',
    JSON.stringify({
      limits: { leaseSec: 60 },
      name: 'retry-cap',
      sandbox: { backend: 'workspace', max: 0 },
    }),
  )
  run.sql.run(
    'INSERT INTO attempts (id, task, agent, n, phase, claim, claims, runner, lease_until, session, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'a00001',
    'music-harmony',
    'sol',
    1,
    'verify',
    'claim-1',
    1,
    Workspace.runner,
    now + 60_000,
    's-1',
    now + 600_000,
  )
  run.sql.run(
    'INSERT INTO claims (attempt, n, token, runner, claimed_at, session) VALUES (?, ?, ?, ?, ?, ?)',
    'a00001',
    1,
    'claim-1',
    Workspace.runner,
    now - 10_000,
    's-1',
  )
  run.advance = async () => {
    throw Object.assign(new Error('running in the workspace answered 503: overloaded'), {
      retryable: true,
      status: 503,
    })
  }
  run.scheduleTick = async (delayMs = 0) => {
    delays.push(delayMs)
  }
  let finishedFailure: { kind?: string; message?: string } | undefined
  run.finish = async (_row, result) => {
    finishedFailure = (result as { failure?: { kind?: string; message?: string } }).failure
    run.sql.run('UPDATE attempts SET phase = ? WHERE id = ?', 'done', 'a00001')
  }

  const row = run.sql.all('SELECT * FROM attempts WHERE id = ?', 'a00001')[0]!
  for (let i = 0; i < 12; i++) {
    await run.drive(row)
  }
  await Promise.all(waits)
  assert.equal(delays.length, 12, '11 backoff ticks plus final scheduleTick(0) when all rows done')
  assert.equal(delays[0], 500)
  assert.equal(delays[1], 1000)
  assert.equal(delays[10], 15_000)
  assert.equal(delays[11], 0)
  assert.ok(finishedFailure, '12th consecutive retryable verify failure must settle the attempt')
  assert.equal(finishedFailure?.kind, 'environment')
  assert.match(finishedFailure?.message ?? '', /failed after 12 retries/)
  db.close()
})

test('isPrunedSitePackagePath keeps all music21 Python modules and prunes only non-code data assets', () => {
  const kept = [
    'music21/__init__.py',
    'music21/converter/__init__.py',
    'music21/musicxml/xmlToM21.py',
    'music21/analysis/discrete.py',
    'music21/key.py',
    'music21/corpus/__init__.py',
    'music21/scale/__init__.py',
    'music21/audioSearch/__init__.py',
    'music21/languageExcerpts/__init__.py',
    'music21/omr/__init__.py',
  ]
  for (const rel of kept) assert.equal(Workspace.isPrunedSitePackagePath(rel), false, rel)

  const pruned = [
    'music21/corpus/bach/bwv66.6.mxl',
    'music21/scale/scala/scl/12tet.scl',
    'music21/audioSearch/recording.wav',
    'music21/languageExcerpts/naturalLanguageObjects.txt',
    'music21/omr/sample.xml',
    'music21/__pycache__/key.cpython-312.pyc',
    'music21-7.3.3.dist-info/RECORD',
  ]
  for (const rel of pruned) assert.equal(Workspace.isPrunedSitePackagePath(rel), true, rel)
})

test('Workspace.nextDriveRetry queues HTTP 503 isolate capacity backpressure past 12 retries until budget', () => {
  const capacityErr = Object.assign(
    new Error(
      'submitting the turn answered 503: {"error":"worker isolate at memory capacity; retry"}',
    ),
    { retryable: true, status: 503 },
  )
  assert.equal(Workspace.isCapacityBackpressureError(capacityErr), true)
  assert.equal(
    Workspace.isCapacityBackpressureError(
      Object.assign(new Error('Worker exceeded memory limit'), { retryable: true, status: 503 }),
    ),
    false,
  )

  let prev: Workspace.DriveRetryState | undefined
  let now = 1_000_000
  const delays: number[] = []
  for (let i = 0; i < 15; i++) {
    const decision = Workspace.nextDriveRetry({
      capacityBudgetMs: 600_000,
      deadlineAt: null,
      error: capacityErr,
      jitterMs: 0,
      maxNonRunRetries: 12,
      now,
      phase: 'claimed',
      prev,
    })
    assert.equal(decision.exhausted, false, 'capacity 503 must not exhaust at retry ' + (i + 1))
    delays.push(decision.delayMs)
    prev = decision.next
    now = decision.next.nextAt
  }
  assert.deepEqual(delays.slice(0, 6), [2_000, 4_000, 8_000, 16_000, 30_000, 30_000])

  const expired = Workspace.nextDriveRetry({
    capacityBudgetMs: 600_000,
    deadlineAt: null,
    error: capacityErr,
    jitterMs: 0,
    maxNonRunRetries: 12,
    now: prev!.since + 600_001,
    phase: 'claimed',
    prev,
  })
  assert.equal(expired.exhausted, true)
  assert.equal(expired.count, 16)
})

test('Workspace.nextDriveRetry caps deterministic Worker exceeded memory limit and unbounded run-phase retries', () => {
  const oomErr = Object.assign(
    new Error('session request failed transiently: Worker exceeded memory limit.'),
    {
      retryable: true,
      status: 503,
    },
  )
  assert.equal(Workspace.isMemoryLimitError(oomErr), true)
  let prev: Workspace.DriveRetryState | undefined
  let now = 2_000_000
  for (let i = 0; i < 5; i++) {
    const decision = Workspace.nextDriveRetry({
      capacityBudgetMs: 0,
      deadlineAt: null,
      error: oomErr,
      jitterMs: 0,
      maxNonRunRetries: 12,
      now,
      phase: 'run',
      prev,
    })
    assert.equal(decision.exhausted, false)
    prev = decision.next
    now = decision.next.nextAt
  }
  const oomStop = Workspace.nextDriveRetry({
    capacityBudgetMs: 0,
    deadlineAt: null,
    error: oomErr,
    jitterMs: 0,
    maxNonRunRetries: 12,
    now,
    phase: 'run',
    prev,
  })
  assert.equal(oomStop.exhausted, true)
  assert.equal(oomStop.count, 6)

  const transientErr = Object.assign(new Error('Network connection lost'), {
    retryable: true,
    status: 503,
  })
  let prev2: Workspace.DriveRetryState | undefined
  let now2 = 3_000_000
  for (let i = 0; i < 19; i++) {
    const decision = Workspace.nextDriveRetry({
      capacityBudgetMs: 0,
      deadlineAt: null,
      error: transientErr,
      jitterMs: 0,
      maxNonRunRetries: 12,
      now: now2,
      phase: 'run',
      prev: prev2,
    })
    assert.equal(decision.exhausted, false)
    prev2 = decision.next
    now2 = decision.next.nextAt
  }
  const runStop = Workspace.nextDriveRetry({
    capacityBudgetMs: 0,
    deadlineAt: null,
    error: transientErr,
    jitterMs: 0,
    maxNonRunRetries: 12,
    now: now2,
    phase: 'run',
    prev: prev2,
  })
  assert.equal(runStop.exhausted, true)
  assert.equal(runStop.count, 20)
})

test('Run.dispatch respects per-attempt nextAt backoff and suppresses scheduleTick(0) when workspace slots are full', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { worker } = await Runtime.loadWorker()
  const db = new DatabaseSync(':memory:')
  const waits: Promise<unknown>[] = []
  const delays: number[] = []
  const fakeCtx = {
    storage: {
      deleteAlarm: async () => {},
      getAlarm: async () => null,
      setAlarm: async () => {},
      sql: {
        exec: (query: string, ...bindings: unknown[]) => {
          const stmt = db.prepare(query)
          if (/^\s*(SELECT|PRAGMA|WITH)/i.test(query)) {
            const rows = stmt.all(...(bindings as never[]))
            return { toArray: () => rows }
          }
          stmt.run(...(bindings as never[]))
          return { toArray: () => [] }
        },
      },
      transactionSync: <T>(fn: () => T): T => fn(),
    },
    waitUntil: (p: Promise<unknown>) => {
      waits.push(p)
    },
  }
  const run = new worker.Run(
    fakeCtx as never,
    {
      HOLD_MS: '5000',
      TICK_MS: '2000',
    } as never,
  ) as unknown as {
    advance: (row: unknown) => Promise<void>
    dispatch: () => Promise<void>
    drive: (row: unknown) => Promise<void>
    driveRetries: Map<string, Workspace.DriveRetryState>
    finish: (row: unknown, result: unknown) => Promise<void>
    isWorkspace: () => boolean
    scheduleTick: (delayMs?: number) => Promise<void>
    task: () => unknown
    sql: {
      all: (q: string, ...b: unknown[]) => Record<string, unknown>[]
      run: (q: string, ...b: unknown[]) => void
    }
  }
  const now = Date.now()
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'run',
    JSON.stringify({
      cancelled: false,
      createdAt: now - 10_000,
      eval: { name: 'tb', version: 'v1' },
      finishedAt: null,
      id: 'run-capacity-503',
      runnerToken: 'r-tok',
    }),
  )
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'config',
    JSON.stringify({
      agents: [{ id: 'sol', model: 'gpt-6.2' }],
      budget: {},
      limits: { leaseSec: 60, setupSec: 60 },
      name: 'capacity-503',
      sandbox: { backend: 'workspace', max: 0, slots: 2 },
    }),
  )
  run.sql.run(
    'INSERT INTO attempts (id, task, agent, n, phase, claim, claims, runner, lease_until, session, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'a00001',
    'music-harmony',
    'sol',
    1,
    'claimed',
    'claim-1',
    1,
    Workspace.runner,
    now + 60_000,
    's-1',
    null,
  )
  run.sql.run(
    'INSERT INTO attempts (id, task, agent, n, phase, claim, claims, runner, lease_until, session, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'a00002',
    'music-harmony',
    'sol',
    2,
    'claimed',
    'claim-2',
    1,
    Workspace.runner,
    now + 60_000,
    's-2',
    null,
  )
  run.sql.run(
    'INSERT INTO attempts (id, task, agent, n, phase, claim, claims, runner, lease_until, session, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'a00003',
    'music-harmony',
    'sol',
    3,
    'unclaimed',
    null,
    0,
    null,
    null,
    null,
    null,
  )
  run.sql.run(
    'INSERT INTO claims (attempt, n, token, runner, claimed_at, session) VALUES (?, ?, ?, ?, ?, ?)',
    'a00001',
    1,
    'claim-1',
    Workspace.runner,
    now - 10_000,
    's-1',
  )
  run.sql.run(
    'INSERT INTO claims (attempt, n, token, runner, claimed_at, session) VALUES (?, ?, ?, ?, ?, ?)',
    'a00002',
    1,
    'claim-2',
    Workspace.runner,
    now - 10_000,
    's-2',
  )
  run.isWorkspace = () => true
  run.task = () => ({
    agent: { timeoutSec: 600 },
    environment: { kind: 'workspace' },
    setupTimeoutSec: 60,
    verifier: { timeoutSec: 60 },
  })
  run.scheduleTick = async (delayMs = 0) => {
    delays.push(delayMs)
  }
  let finishedCalls = 0
  run.finish = async () => {
    finishedCalls++
  }
  let advanceCalls = 0
  let failCapacity = true
  run.advance = async (target) => {
    advanceCalls++
    if (failCapacity) {
      throw Object.assign(
        new Error(
          'submitting the turn answered 503: {"error":"worker isolate at memory capacity; retry"}',
        ),
        { retryable: true, status: 503 },
      )
    }
    run.sql.run('UPDATE attempts SET phase = ? WHERE id = ?', 'done', (target as { id: string }).id)
  }

  const row1 = run.sql.all('SELECT * FROM attempts WHERE id = ?', 'a00001')[0]!
  for (let i = 0; i < 15; i++) {
    await run.drive(row1)
  }
  await Promise.all(waits)
  assert.equal(finishedCalls, 0, '15 capacity 503s must not permanently fail a claimed attempt')
  assert.equal(
    delays.length,
    15,
    'finally must not emit scheduleTick(0) while all 2 slots are held',
  )
  assert.ok(
    delays.every((d) => d >= 2_000),
    'every scheduled tick must respect capacity backoff',
  )

  const row2 = run.sql.all('SELECT * FROM attempts WHERE id = ?', 'a00002')[0]!
  await run.drive(row2)
  await Promise.all(waits)
  const beforeDispatch = advanceCalls
  await run.dispatch()
  await Promise.all(waits)
  assert.equal(
    advanceCalls,
    beforeDispatch,
    'dispatch() must not re-drive attempts whose nextAt backoff has not elapsed',
  )

  failCapacity = false
  run.driveRetries.set('a00001', {
    ...run.driveRetries.get('a00001')!,
    nextAt: Date.now() - 1,
  })
  delays.length = 0
  await run.dispatch()
  await Promise.all(waits)
  assert.equal(advanceCalls, beforeDispatch + 1, 'dispatch() drives a00001 once nextAt elapses')
  assert.ok(
    delays.includes(0),
    'completing a00001 frees a slot (< 2) so finally triggers scheduleTick(0) to claim a00003',
  )
  db.close()
})

test('Harness.watch never hangs when fetch ignores AbortSignal and unwraps nested agent run.completed events', async () => {
  const { harness } = await Runtime.loadWorker()
  const ignoredAbortEnv = {
    ACCESS_TOKEN: 'tok',
    EVENT_PAGE_SIZE: '64',
    SELF: {
      fetch() {
        return new Promise<Response>(() => {})
      },
    },
  } as unknown as Parameters<typeof harness.watch>[0]

  const started = Date.now()
  const timedOut = await harness.watch(ignoredAbortEnv, 'sess-ignored-abort', {
    after: 11,
    requestId: 'attempt',
    types: ['result', 'run.completed'],
    waitMs: 30,
  })
  assert.equal(timedOut.cursor, 11)
  assert.ok(Date.now() - started < 1000)

  const nestedEnv = {
    ACCESS_TOKEN: 'tok',
    EVENT_PAGE_SIZE: '64',
    SELF: {
      async fetch() {
        const eol = String.fromCharCode(10, 10)
        const payload =
          'data: ' +
          JSON.stringify({
            created_at: 123456,
            event: { event: { type: 'run.completed' }, source: 'agent' },
            request_id: 'attempt',
            seq: 99,
          }) +
          eol
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(payload))
            controller.close()
          },
        })
        return new Response(body, { headers: { 'content-type': 'text/event-stream' }, status: 200 })
      },
    },
  } as unknown as Parameters<typeof harness.watch>[0]

  const seenNested = await harness.watch(nestedEnv, 'sess-nested', {
    after: 0,
    requestId: 'attempt',
    types: ['result', 'run.completed'],
    waitMs: 500,
  })
  assert.equal(seenNested.cursor, 99)
  assert.equal(seenNested.type, 'run.completed')
})

test('Run.advance polls workspace rows single-step per alarm tick without holding driving across minutes', async () => {
  assert.equal(Workspace.isTransientRuntimeError(new Error('Too many subrequests.')), true)
  const { worker } = await Runtime.loadWorker()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  const waits: Promise<unknown>[] = []
  const fakeCtx = {
    storage: {
      getAlarm: async () => null,
      setAlarm: async () => {},
      transactionSync: <T>(fn: () => T) => fn(),
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          const stmt = db.prepare(query)
          const rows = /^\s*(SELECT|PRAGMA)\b/i.test(query)
            ? (stmt.all(...(bindings as never[])) as Record<string, unknown>[])
            : (stmt.run(...(bindings as never[])), [])
          return { toArray: () => rows }
        },
      },
    },
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise)
    },
  }
  const run = new worker.Run(
    fakeCtx as never,
    { HOLD_MS: '50000', TICK_MS: '2000', WORKSPACES: {} } as never,
  ) as unknown as {
    agent: (row: unknown, body: unknown) => Promise<unknown>
    dispatch: () => Promise<void>
    driving: Map<string, Promise<void>>
    isWorkspace: () => boolean
    pollNextAt: Map<string, number>
    scheduleTick: (delayMs?: number) => Promise<void>
    sql: {
      all: (q: string, ...b: unknown[]) => Record<string, unknown>[]
      run: (q: string, ...b: unknown[]) => void
    }
    task: () => unknown
    verify: (row: unknown, body: unknown) => { ok: true }
  }
  const now = Date.now()
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'run',
    JSON.stringify({
      cancelled: false,
      createdAt: now - 10_000,
      eval: { name: 'tb', version: 'v1' },
      finishedAt: null,
      id: 'run-single-step-poll',
      runnerToken: 'r-tok',
    }),
  )
  run.sql.run(
    'INSERT INTO meta (key, value) VALUES (?, ?)',
    'config',
    JSON.stringify({
      agents: [{ id: 'sol', model: 'gpt-6.2', name: 'sol', provider: 'codex' }],
      budget: {},
      limits: { leaseSec: 60, setupSec: 60 },
      name: 'single-step-poll',
      sandbox: { backend: 'workspace', max: 0, pollMs: 250, slots: 2 },
    }),
  )
  run.sql.run(
    'INSERT INTO attempts (id, task, agent, n, phase, claim, claims, runner, lease_until, session, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'a00001',
    'cargo-flight-dispatch',
    'sol',
    1,
    'run',
    'claim-1',
    1,
    Workspace.runner,
    now + 60_000,
    's-1',
    now + 600_000,
  )
  run.sql.run(
    'INSERT INTO claims (attempt, n, token, runner, claimed_at, session) VALUES (?, ?, ?, ?, ?, ?)',
    'a00001',
    1,
    'claim-1',
    Workspace.runner,
    now - 10_000,
    's-1',
  )
  run.isWorkspace = () => true
  run.task = () => ({
    agent: { timeoutSec: 600 },
    environment: { files: { bytes: 0, digest: 'empty' }, kind: 'workspace', workdir: '/app' },
    name: 'cargo-flight-dispatch',
    setupTimeoutSec: 60,
    tests: { bytes: 0, digest: 'empty' },
    verifier: { timeoutSec: 60 },
  })
  run.scheduleTick = async () => {}

  const agentCalls: unknown[] = []
  let completed = false
  run.agent = async (_row, body) => {
    agentCalls.push(body)
    return completed
      ? { message: 'done', state: 'completed' }
      : { detached: false, state: 'running' }
  }
  ;(run as unknown as { finish: (r: unknown, x: unknown) => Promise<void> }).finish = async (
    _r,
    x,
  ) => {
    throw new Error('unexpected finish: ' + JSON.stringify(x))
  }
  let verified = 0
  run.verify = (row) => {
    verified++
    run.sql.run('UPDATE attempts SET phase = ? WHERE id = ?', 'done', (row as { id: string }).id)
    return { ok: true }
  }

  // First dispatch: polls once with waitMs: 0, returns immediately, clears driving, sets pollNextAt
  await run.dispatch()
  await Promise.all(waits)
  waits.length = 0
  assert.equal(agentCalls.length, 1)
  assert.deepEqual(agentCalls[0], { waitMs: 0 })
  assert.equal(run.driving.size, 0, 'driving must clear immediately after a single running poll')
  assert.ok((run.pollNextAt.get('a00001') ?? 0) > Date.now(), 'pollNextAt must schedule next poll')
  assert.equal(verified, 0)

  // Immediate re-dispatch before pollNextAt elapses must not re-poll
  await run.dispatch()
  await Promise.all(waits)
  waits.length = 0
  assert.equal(agentCalls.length, 1, 'dispatch must wait until pollNextAt elapses')

  // Once pollNextAt elapses and agent reports completed, dispatch transitions to verify
  completed = true
  run.pollNextAt.set('a00001', Date.now() - 1)
  await run.dispatch()
  await Promise.all(waits)
  assert.equal(agentCalls.length, 2)
  assert.equal(verified, 1)
  assert.equal(run.pollNextAt.has('a00001'), false)
  db.close()
})

test('a verifier pytest run imports the module this attempt wrote, not one a previous attempt left', async () => {
  const { options, read } = world()
  const verdicts: (number | null | undefined)[] = []
  for (const value of ['right', 'wrong']) {
    const imported = await Import.cases(
      (async function* () {
        yield {
          executable: ['solution/solve.sh', 'tests/test.sh'],
          files: {
            'environment/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /app\n'),
            'instruction.md': Bytes.fromText('Write /app/answer.py defining VALUE.\n'),
            'solution/solve.sh': Bytes.fromText(
              '#!/bin/sh\nprintf \'VALUE = "' + value + '"\\n\' > /app/answer.py\n',
            ),
            'task.toml': Bytes.fromText(
              [
                'schema_version = "1.1"',
                '[task]',
                'name = "module-leak"',
                '[agent]',
                'timeout_sec = 60',
                '[verifier]',
                'timeout_sec = 60',
                '[environment]',
                'cpus = 1',
                'memory_mb = 256',
                'storage_mb = 256',
              ].join('\n'),
            ),
            'tests/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /app\n'),
            'tests/test_answer.py': Bytes.fromText(
              [
                'import sys',
                'sys.path.insert(0, "/app")',
                'import answer',
                'def test_value():',
                '    assert answer.VALUE == "right"',
              ].join('\n'),
            ),
            'tests/test.sh': Bytes.fromText(
              [
                '#!/bin/sh',
                'if python3 -I -m pytest /tests/test_answer.py; then',
                '  echo 1 > /logs/verifier/reward.txt',
                'else',
                '  echo 0 > /logs/verifier/reward.txt',
                'fi',
              ].join('\n'),
            ),
          },
          id: 'module-leak',
        }
      })(),
      options,
    )
    const result = await attempt({ read, solve: true, task: imported.tasks[0]! })
    verdicts.push(result.verdict.reward)
  }
  assert.deepEqual(verdicts, [1, 0])
})
