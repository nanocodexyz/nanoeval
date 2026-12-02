import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import * as Toml from 'smol-toml'
import * as Import from '../cli/Import.ts'
import * as Authored from '../datasets/Authored.ts'
import * as Dataset from '../datasets/Dataset.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Task from '../src/Task.ts'

const assets = await Dataset.assets('authored')

const authored = (files: Record<string, string>, executable: string[] = []): Dataset.Case => ({
  executable,
  files: Object.fromEntries(
    Object.entries(files).map(([path, text]) => [path, Bytes.fromText(text)]),
  ),
  id: 'example',
})

const manifest = (item: Dataset.Case) => Toml.parse(Bytes.toText(item.files['task.toml']!))

async function verify(
  item: Dataset.Case,
  workspace: Record<string, string>,
  inputs: Record<string, string> = {},
) {
  const root = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'authored-'))
  const write = async (path: string, data: Uint8Array | string) => {
    await Fs.mkdir(Path.dirname(path), { recursive: true })
    await Fs.writeFile(path, data)
  }
  for (const [path, data] of Object.entries(item.files))
    if (path.startsWith('tests/')) await write(Path.join(root, 'task', path), data)
  for (const [path, text] of Object.entries(workspace))
    await write(Path.join(root, 'work', path), text)
  for (const [name, text] of Object.entries(inputs))
    await write(Path.join(root, 'task/tests/.nanoeval', name), text)
  await Fs.mkdir(Path.join(root, 'work'), { recursive: true })
  const logs = Path.join(root, 'logs')
  const result = spawnSync('sh', [Path.join(root, 'task/tests/test.sh')], {
    cwd: Path.join(root, 'work'),
    encoding: 'utf8',
    env: { ...process.env, NANOEVAL_VERIFIER_LOGS: logs },
  })
  const read = (name: string) => Fs.readFile(Path.join(logs, name), 'utf8').catch(() => undefined)
  const outcome = {
    checks: await read('checks.json'),
    request: await read('judge-request.json'),
    reward: await read('reward.txt'),
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  }
  await Fs.rm(root, { force: true, recursive: true })
  return outcome
}

test('the starter becomes a Harbor task that answers with its final message and loads with its solution', async () => {
  const item = Authored.task(authored(Authored.starter()), assets)
  assert.deepEqual(Object.keys(item.files).sort(), [
    'environment/Dockerfile',
    'environment/fixtures/message.txt',
    'instruction.md',
    'solution/final_message.txt',
    'solution/solve.sh',
    'task.toml',
    'tests/check.mjs',
    'tests/checks.mjs',
    'tests/prompt.md',
    'tests/test.sh',
  ])
  assert.equal(
    Bytes.toText(item.files['environment/Dockerfile']!),
    'FROM node:24-alpine\nWORKDIR /app\nCOPY ["fixtures","./fixtures"]\n',
  )
  const task = await Task.load(item, { solution: true })
  assert.equal(task.name, 'example')
  assert.equal(task.agent.timeoutSec, Authored.defaults.agent.timeout_sec)
  assert.equal(task.verifier.finalMessage, true)
  assert.equal(task.verifier.judge, undefined)
  assert.ok(task.executable.includes('tests/test.sh'))
  assert.equal(
    (await Task.load(Authored.task(authored(Authored.starter({ rubric: true })), assets))).verifier
      .judge,
    true,
  )
})

test('task.toml of an authored task overrides the defaults, and its image is the base of the Dockerfile', () => {
  const item = Authored.task(
    authored(
      {
        'checks.mjs': 'export default () => {}\n',
        'prompt.md': 'Do it.\n',
        'task.toml':
          '[task]\nname = "mine/example"\n[agent]\ntimeout_sec = 30\n[environment]\ndocker_image = "node:24-bookworm"\nmemory_mb = 2048\n',
        'workspace/bin/run.sh': 'echo\n',
        'workspace/notes.md': 'notes\n',
      },
      ['workspace/bin/run.sh'],
    ),
    assets,
  )
  const toml = manifest(item) as Record<string, Record<string, unknown>>
  assert.equal(toml['task']!['name'], 'mine/example')
  assert.equal(toml['agent']!['timeout_sec'], 30)
  assert.equal(toml['environment']!['memory_mb'], 2048)
  assert.equal(toml['environment']!['docker_image'], undefined)
  assert.equal(toml['environment']!['cpus'], Authored.defaults.environment.cpus)
  assert.equal(
    Bytes.toText(item.files['environment/Dockerfile']!),
    'FROM node:24-bookworm\nWORKDIR /app\nCOPY ["bin","./bin"]\nCOPY ["notes.md","./notes.md"]\n',
  )
  assert.ok(item.executable!.includes('environment/bin/run.sh'))
  assert.equal(item.files['solution/solve.sh'], undefined)
})

test('an authored task that cannot be converted is refused by name', () => {
  const refused = (files: Record<string, string>, pattern: RegExp) =>
    assert.throws(() => Authored.task(authored(files), assets), pattern)
  refused({ 'prompt.md': 'x' }, /neither checks.mjs nor rubric.md/)
  refused(
    { 'checks.mjs': '', 'instruction.md': 'x', 'prompt.md': 'x' },
    /both prompt.md and instruction.md/,
  )
  refused({ 'checks.mjs': '', 'notes.md': 'x', 'prompt.md': 'x' }, /has notes.md/)
  refused({ 'checks.mjs': '', 'prompt.md': 'x', 'workspace/fixtures/a': 'x' }, /places two files/)
  refused({ 'checks.mjs': '', 'prompt.md': 'x', 'workspace/Dockerfile': 'x' }, /Dockerfile/)
  refused(
    { 'checks.mjs': '', 'prompt.md': 'x', 'task.toml': 'agent = 1\n' },
    /agent is not a table/,
  )
})

test('code checks write a reward and every check, and an advisory check does not decide it', async () => {
  const item = Authored.task(
    authored({
      'checks.mjs': [
        'export default (run) => {',
        "  run.expect.fileEquals('answer.txt', 'yes\\n')",
        "  run.expect.replyIncludes('done')",
        "  run.check({ advisory: true, id: 'tidy', passed: !run.exists('scratch.txt') })",
        '}',
      ].join('\n'),
      'prompt.md': 'Answer.\n',
    }),
    assets,
  )
  const passed = await verify(
    item,
    { 'answer.txt': 'yes\n', 'scratch.txt': '' },
    { 'final_message.txt': 'done' },
  )
  assert.equal(passed.status, 0, passed.stderr)
  assert.equal(passed.reward, '1\n')
  assert.match(passed.stdout, /^fail tidy \(advisory\)/m)
  assert.deepEqual(
    JSON.parse(passed.checks!).checks.map((entry: { id: string }) => entry.id),
    ['equals-answer.txt', 'reply-includes-2', 'tidy'],
  )
  const failed = await verify(item, { 'answer.txt': 'no\n' }, { 'final_message.txt': 'done' })
  assert.equal(failed.status, 0, failed.stderr)
  assert.equal(failed.reward, '0\n')
  assert.match(failed.stdout, /^fail equals-answer.txt/m)
})

test('a judged task asks the judge once, with the files its checks read, and scores its answer', async () => {
  const item = Authored.task(
    authored({
      'checks.mjs': "export default (run) => { run.expect.file('essay.md') }\n",
      'prompt.md': 'Write an essay.\n',
      'rubric.md': 'Pass when the essay is about microVMs.\n',
    }),
    assets,
  )
  const first = await verify(
    item,
    { 'essay.md': 'MicroVMs boot fast.\n' },
    { 'final_message.txt': 'Wrote it.' },
  )
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.reward, undefined)
  const [request] = JSON.parse(first.request!).requests
  assert.equal(request.id, 'rubric')
  assert.match(request.prompt, /# Task\nWrite an essay\./)
  assert.match(request.prompt, /## essay\.md\nMicroVMs boot fast\./)
  assert.match(request.prompt, /Wrote it\./)
  assert.match(request.prompt, /# Rubric\nPass when the essay is about microVMs\./)

  const answer = (text: string) =>
    verify(
      item,
      { 'essay.md': 'MicroVMs boot fast.\n' },
      {
        'final_message.txt': 'Wrote it.',
        'judge-response.json': JSON.stringify({ responses: [{ id: 'rubric', text }] }),
      },
    )
  const judged = await answer('{"passed": true, "explanation": "It is."}')
  assert.equal(judged.reward, '1\n')
  assert.equal(JSON.parse(judged.checks!).judge.passed, true)
  assert.equal((await answer('{"passed": false, "explanation": "No."}')).reward, '0\n')
  const malformed = await answer('PASS')
  assert.notEqual(malformed.status, 0)
  assert.equal(malformed.reward, undefined)

  const skipped = await verify(item, {}, { 'final_message.txt': '' })
  assert.equal(skipped.reward, '0\n')
  assert.equal(skipped.request, undefined)
  assert.equal(JSON.parse(skipped.checks!).judge.skipped, true)
})

test('a task with only a rubric is judged on its final message', async () => {
  const item = Authored.task(
    authored({ 'prompt.md': 'Say hi.\n', 'rubric.md': 'Pass when it greets.\n' }),
    assets,
  )
  const first = await verify(item, {}, { 'final_message.txt': 'Hello!' })
  assert.equal(first.status, 0, first.stderr)
  assert.match(JSON.parse(first.request!).requests[0].prompt, /final message\nHello!/)
})

test('a check that throws, or makes no required check, is an error of the verifier and no score', async () => {
  for (const source of [
    "export default (run) => { run.file('/etc/passwd') }\n",
    'export default () => {}\n',
    "export default (run) => { run.check({ id: 'a', passed: 1 }) }\n",
  ]) {
    const result = await verify(
      Authored.task(authored({ 'checks.mjs': source, 'prompt.md': 'x\n' }), assets),
      {},
      { 'final_message.txt': '' },
    )
    assert.notEqual(result.status, 0)
    assert.equal(result.reward, undefined)
  }
})

test('a directory of tasks is read as each of its tasks, and anything else in it is refused', async () => {
  assert.deepEqual(await Import.taskDirectories('tasks/count-words'), ['tasks/count-words'])
  assert.deepEqual(
    (await Import.taskDirectories('tasks')).map((directory) => Path.basename(directory)),
    ['count-words', 'extract-todos', 'uppercase-message', 'write-greeting'],
  )
  const ids = []
  for await (const item of Import.directories(['tasks'])) ids.push(item.id)
  assert.equal(ids.length, 4)
  await assert.rejects(Import.taskDirectories('datasets'), /holds neither task.toml nor prompt.md/)
})

test('the example authored task passes with its own solution', async () => {
  const item = await Import.readDirectory('tasks/count-words')
  const root = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'count-words-'))
  for (const [path, data] of Object.entries(item.files))
    if (path.startsWith('environment/') && path !== 'environment/Dockerfile') {
      const target = Path.join(root, path.slice('environment/'.length))
      await Fs.mkdir(Path.dirname(target), { recursive: true })
      await Fs.writeFile(target, data)
    }
  const solved = spawnSync('sh', ['-c', Bytes.toText(item.files['solution/solve.sh']!)], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(solved.status, 0, solved.stderr)
  const workspace: Record<string, string> = {}
  for (const name of await Fs.readdir(root))
    workspace[name] = await Fs.readFile(Path.join(root, name), 'utf8')
  await Fs.rm(root, { force: true, recursive: true })
  const result = await verify(item, workspace, {
    'final_message.txt': Bytes.toText(item.files['solution/final_message.txt']!),
  })
  assert.equal(result.reward, '1\n', result.stdout + result.stderr)
})
