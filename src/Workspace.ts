import { Bash, type FileSystem, type Python } from 'nanocode-ts/bash'
import type * as Eval from './Eval.ts'
import * as Bytes from './internal/Bytes.ts'
import * as Tar from './Tar.ts'
import * as Task from './Task.ts'
import * as Verdict from './Verdict.ts'

export class InvalidError extends Error {
  override name = 'Workspace.InvalidError'
}

export type Exec = {
  collect?: string
  cwd: string
  env: Record<string, string>
  files: readonly (readonly [path: string, base64: string])[]
  script: string
  timeoutMs: number
}

export type Ran = {
  code: number
  collected: readonly (readonly [name: string, base64: string])[]
  stderr: string
  stdout: string
}

export const defaultWorkdir = '/app'
export const execPath = '/nanoeval/workspace/exec'
export const logs = '/logs/verifier'
export const runner = 0
export const solutionRoot = '/solution'
export const testsRoot = '/tests'

export function workdir(dockerfile: string | undefined): string {
  let found = defaultWorkdir
  for (const line of (dockerfile ?? '').split('\n')) {
    const match = /^\s*WORKDIR\s+(\S+)\s*$/i.exec(line)
    if (!match) continue
    const path = match[1]!.replace(/^["']|["']$/g, '')
    if (path.includes('$'))
      throw new InvalidError('a WORKDIR with a variable has no fixed path in a workspace: ' + path)
    found = path.startsWith('/') ? path : found.replace(/\/+$/, '') + '/' + path
  }
  const parts: string[] = []
  for (const part of found.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

export function placed(archive: Uint8Array, input: { from: string; to: string }): Exec['files'] {
  return Tar.unpack(archive).flatMap((entry) =>
    entry.path.startsWith(input.from)
      ? [[join(input.to, entry.path.slice(input.from.length)), Bytes.toBase64(entry.data)] as const]
      : [],
  )
}

export function seed(input: { environment: Uint8Array; task: Eval.Task }): Exec {
  const { workdir } = environment(input.task)
  return {
    cwd: '/',
    env: {},
    files: placed(input.environment, { from: 'environment/', to: workdir }),
    script: 'mkdir -p ' + quote(workdir),
    timeoutMs: input.task.agent.timeoutSec * 1000,
  }
}

export function solve(input: { solution: Uint8Array; task: Eval.Task }): Exec {
  const { workdir } = environment(input.task)
  return {
    cwd: workdir,
    env: { ...input.task.env, ...input.task.solution?.env },
    files: placed(input.solution, { from: 'solution/', to: solutionRoot }),
    script: 'bash ' + solutionRoot + '/solve.sh',
    timeoutMs: input.task.agent.timeoutSec * 1000,
  }
}

export function verifier(input: { message: string; task: Eval.Task; tests: Uint8Array }): Exec {
  const { workdir } = environment(input.task)
  return {
    collect: logs,
    cwd: workdir,
    env: { ...input.task.env, ...input.task.verifier.env, NANOEVAL_VERIFIER_LOGS: logs },
    files: [
      ...placed(input.tests, { from: 'tests/', to: testsRoot }),
      ...(input.task.verifier.finalMessage
        ? [
            [
              testsRoot + Task.verifierInputs.slice('tests'.length) + '/final_message.txt',
              Bytes.toBase64(Bytes.fromText(input.message)),
            ] as const,
          ]
        : []),
    ],
    script: 'rm -rf ' + logs + ' && mkdir -p ' + logs + ' && bash ' + testsRoot + '/test.sh',
    timeoutMs: input.task.verifier.timeoutSec * 1000,
  }
}

export function facts(ran: Ran): Verdict.Verifier {
  const files = new Map(ran.collected.map(([name, data]) => [name, Bytes.fromBase64(data)]))
  const text = (name: string) => {
    const data = files.get(name)
    return data === undefined ? undefined : Bytes.toText(data)
  }
  return {
    code: ran.code,
    files: [...files.keys()].sort(),
    reward: Verdict.score({ json: text(Verdict.rewardJson), text: text(Verdict.reward) }),
  }
}

export async function run(input: run.Input): Promise<Ran> {
  const { exec } = input
  const shell = await Bash.create({
    cwd: exec.cwd,
    fs: input.fs,
    limits: { timeoutMs: exec.timeoutMs },
    ...(input.python ? { python: input.python } : {}),
  })
  for (const [path, data] of exec.files) await shell.writeFile(path, Bytes.fromBase64(data))
  const ran = await shell.exec(exec.script, {
    cwd: exec.cwd,
    env: exec.env,
    timeoutMs: exec.timeoutMs,
  })
  return {
    code: ran.exitCode,
    collected: exec.collect === undefined ? [] : await gather(input.fs, exec.collect),
    stderr: ran.stderr,
    stdout: ran.stdout,
  }
}

export declare namespace run {
  type Input = { exec: Exec; fs: FileSystem.FileSystem; python?: Python.Options }
}

async function gather(
  fs: FileSystem.FileSystem,
  root: string,
  prefix = '',
): Promise<Ran['collected']> {
  const directory = prefix ? root + '/' + prefix : root
  if ((await fs.stat(directory))?.kind !== 'directory') return []
  const found: (readonly [string, string])[] = []
  for (const name of (await fs.list(directory)).sort()) {
    const relative = prefix ? prefix + '/' + name : name
    const stat = await fs.stat(root + '/' + relative)
    if (stat?.kind === 'directory') found.push(...(await gather(fs, root, relative)))
    else if (stat) found.push([relative, Bytes.toBase64(await fs.read(root + '/' + relative))])
  }
  return found
}

export function log(ran: Pick<Ran, 'stderr' | 'stdout'>): string {
  return ran.stdout + ran.stderr
}

function environment(task: Eval.Task): Eval.Workspace {
  if (task.environment.kind !== 'workspace')
    throw new InvalidError(task.name + ' has a ' + task.environment.kind + ' environment')
  return task.environment
}

function join(root: string, path: string): string {
  return root.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
}

function quote(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'"
}
