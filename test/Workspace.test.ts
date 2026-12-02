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
import * as Store from '../sandbox/Store.ts'
import * as Config from '../src/Config.ts'
import * as Eval from '../src/Eval.ts'
import * as Bytes from '../src/internal/Bytes.ts'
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

function config(extra: { agents?: Config.Agent[]; max?: number; slots?: number } = {}) {
  return Config.parse({
    agents: extra.agents ?? [{ id: 'haiku', model: 'claude-haiku-4-5', provider: 'claude' }],
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'samples' },
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
    name: 'workspace',
    sandbox: {
      backend: 'workspace',
      disks: 'keep',
      max: extra.max ?? 0,
      network: 'host',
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

test('a workspace run opens no sandbox and runs only single-session agents and tasks without a judge or an environment of their own', async () => {
  assert.equal(config().sandbox.backend, 'workspace')
  assert.equal(config().sandbox.network, 'host')
  assert.equal(Config.kind('workspace'), 'workspace')
  assert.equal(Config.network({ backend: 'workspace' }), 'host')
  assert.equal(Config.backend('workspace', { kvm: true, ns: true }), undefined)
  assert.throws(() => config({ max: 1 }), /opens no sandbox: sandbox.max is 0/)
  const { options } = world()
  const imported = await Import.cases(
    Import.directories([Path.join(root, 'tasks/write-greeting')]),
    options,
  )
  const task = imported.tasks[0]!
  Config.check(config(), [task])
  Config.check(config({ agents: [{ id: 'oracle', model: 'oracle', provider: 'oracle' }] }), [task])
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
    /graded by a model/,
  )
  assert.throws(
    () =>
      Config.check(config(), [
        { ...task, environment: { ...(task.environment as Eval.Workspace), workdir: '/srv' } },
      ]),
    /works in \/srv, and a workspace session starts in \/app/,
  )
  assert.throws(
    () => Config.check(config(), [{ ...task, environment: { files: task.tests, kind: 'dir' } }]),
    /imported with a dir environment, and the workspace backend runs workspace environments/,
  )
  assert.throws(
    () => Config.check(config(), [{ ...task, network: { allowInternet: false } }]),
    /closes the network/,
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
