import * as Toml from 'smol-toml'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Task from '../src/Task.ts'
import * as Dataset from './Dataset.ts'

export const defaults = {
  agent: { timeout_sec: 600 },
  environment: { allow_internet: true, cpus: 1, gpus: 0, memory_mb: 1024, storage_mb: 1024 },
  image: 'node:24-alpine',
  verifier: { timeout_sec: 60 },
}

export const workdir = '/app'

const known = ['README.md', 'checks.mjs', 'prompt.md', 'rubric.md', 'task.toml']
const directories = ['fixtures/', 'solution/', 'workspace/']

export function is(files: Record<string, Uint8Array>): boolean {
  return 'prompt.md' in files
}

export function task(item: Dataset.Case, assets: Record<string, Uint8Array>): Dataset.Case {
  const fail = (reason: string): never => {
    throw new Task.InvalidError(item.id + ' ' + reason)
  }
  const { files } = item
  if (!files['prompt.md']) fail('has no prompt.md')
  if (files['instruction.md'])
    fail('has both prompt.md and instruction.md: a task is authored or a Harbor task, not both')
  if (!files['checks.mjs'] && !files['rubric.md']) fail('has neither checks.mjs nor rubric.md')
  for (const path of Object.keys(files))
    if (!known.includes(path) && !directories.some((directory) => path.startsWith(directory)))
      fail(
        'has ' +
          path +
          ', and an authored task holds only ' +
          [...known, ...directories].join(', '),
      )

  const overrides = parse(files['task.toml'], fail)
  const environment = table(overrides, 'environment', fail)
  const image = environment['docker_image'] ?? defaults.image
  if (typeof image !== 'string' || !image)
    fail('names an environment.docker_image that is not text')
  delete environment['docker_image']

  const placed: Record<string, Uint8Array> = {}
  for (const [path, data] of Object.entries(files)) {
    const target = path.startsWith('workspace/')
      ? path.slice('workspace/'.length)
      : path.startsWith('fixtures/')
        ? path
        : undefined
    if (target === undefined) continue
    if (target === 'Dockerfile' || target.startsWith('fixtures/') === path.startsWith('workspace/'))
      fail('places two files at ' + target + ', or a file named Dockerfile, in the workspace')
    placed['environment/' + target] = data
  }
  const entries = [...new Set(Object.keys(placed).map((path) => path.split('/')[1]!))].sort()

  const solution = Object.fromEntries(
    Object.entries(files).filter(([path]) => path.startsWith('solution/')),
  )
  if (Object.keys(solution).length) {
    solution['solution/solve.sh'] ??= Bytes.fromText('#!/bin/sh\nexit 0\n')
    solution[Task.finalMessagePath] ??= new Uint8Array()
  }
  const executable = [
    'solution/solve.sh',
    'tests/test.sh',
    ...(item.executable ?? []).flatMap((path) =>
      path.startsWith('workspace/') ? ['environment/' + path.slice('workspace/'.length)] : [],
    ),
  ]

  const agent = table(overrides, 'agent', fail)
  const verifier = table(overrides, 'verifier', fail)
  const metadata = table(overrides, 'metadata', fail)
  return {
    executable,
    files: {
      ...placed,
      ...solution,
      'environment/Dockerfile': Bytes.fromText(
        ['FROM ' + image, 'WORKDIR ' + workdir]
          .concat(entries.map((entry) => 'COPY ' + JSON.stringify([entry, './' + entry])))
          .join('\n') + '\n',
      ),
      'instruction.md': files['prompt.md']!,
      'task.toml': Dataset.toml({
        ...overrides,
        schema_version: overrides['schema_version'] ?? '1.1',
        task: { name: item.id, ...table(overrides, 'task', fail) },
        metadata: {
          ...metadata,
          nanoeval: {
            ...(metadata['nanoeval'] as Record<string, unknown> | undefined),
            final_message: true,
            ...(files['rubric.md'] ? { judge: true } : {}),
          },
        },
        agent: { ...defaults.agent, ...agent },
        verifier: { ...defaults.verifier, ...verifier },
        environment: { ...defaults.environment, ...environment },
      }),
      'tests/check.mjs': assets['check.mjs']!,
      ...(files['checks.mjs'] ? { 'tests/checks.mjs': files['checks.mjs'] } : {}),
      'tests/prompt.md': files['prompt.md']!,
      ...(files['rubric.md'] ? { 'tests/rubric.md': files['rubric.md'] } : {}),
      'tests/test.sh': assets['test.sh']!,
    },
    id: item.id,
  }
}

export function starter(options: { rubric?: boolean } = {}): Record<string, string> {
  return {
    'checks.mjs': [
      'export default (run) => {',
      "  run.expect.fileEquals('answer.txt', 'HELLO FROM NANOEVAL\\n')",
      '  run.check({',
      "    id: 'message-kept',",
      "    passed: run.file('fixtures/message.txt') === 'Hello from nanoeval\\n',",
      "    summary: 'fixtures/message.txt is unchanged',",
      '  })',
      '}',
      '',
    ].join('\n'),
    'fixtures/message.txt': 'Hello from nanoeval\n',
    'prompt.md':
      'Write the text of `fixtures/message.txt` in upper case to `answer.txt`, then say in one sentence what you did.\n',
    ...(options.rubric
      ? {
          'rubric.md':
            'Pass only when the final message says, in one sentence, that the message was written in upper case to answer.txt.\n',
        }
      : {}),
    'solution/final_message.txt': 'I wrote the message in upper case to answer.txt.\n',
    'solution/solve.sh': "#!/bin/sh\nset -eu\ntr 'a-z' 'A-Z' < fixtures/message.txt > answer.txt\n",
  }
}

function parse(
  data: Uint8Array | undefined,
  fail: (reason: string) => never,
): Record<string, unknown> {
  if (!data) return {}
  try {
    return Toml.parse(Bytes.toText(data))
  } catch (error) {
    return fail('has a task.toml that is not valid TOML: ' + (error as Error).message)
  }
}

function table(
  value: Record<string, unknown>,
  name: string,
  fail: (reason: string) => never,
): Record<string, unknown> {
  const found = value[name]
  if (found === undefined) return {}
  if (typeof found !== 'object' || found === null || Array.isArray(found))
    fail('has a task.toml whose ' + name + ' is not a table')
  return { ...(found as Record<string, unknown>) }
}
