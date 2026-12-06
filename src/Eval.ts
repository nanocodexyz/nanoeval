import * as Compose from './Compose.ts'
import type * as WorkspaceCompose from './WorkspaceCompose.ts'
import * as Bytes from './internal/Bytes.ts'
import type * as Sql from './Sql.ts'
import type * as TaskSpec from './Task.ts'

export class InvalidError extends Error {
  override name = 'Eval.InvalidError'
}

export class NotFoundError extends Error {
  override name = 'Eval.NotFoundError'
}

export type Blob = { bytes: number; digest: string }

export type Meta = {
  architecture: string
  cmd: readonly string[]
  digest: string
  entrypoint: readonly string[]
  env: readonly string[]
  user: string
  workdir: string
}

export type Disk = { disk: Blob; format: string; kind: 'disk'; meta: Meta; source: string }

export type Workspace = {
  composeSidecars?: readonly WorkspaceCompose.SidecarSpec[]
  dirs?: readonly string[]
  env?: Record<string, string>
  files: Blob
  kind: 'workspace'
  links?: readonly { from: string; to: string }[]
  mounts?: readonly { from: string; to: string }[]
  verifierDirs?: readonly string[]
  verifierEnv?: Record<string, string>
  verifierLinks?: readonly { from: string; to: string }[]
  workdir: string
}

export type Environment = Disk | Workspace | { files: Blob; kind: 'dir' }

export type Resources = {
  cpus: number
  gpus?: number
  gpuTypes?: readonly string[]
  memoryMb: number
  storageMb: number
}

export type Separate = {
  artifacts: readonly { exclude: readonly string[]; service?: string; source: string }[]
  collect: readonly { command: string; service?: string; timeoutSec: number }[]
  environment?: Disk
  resources: Resources
}

export type Service = Compose.Service<Disk>

export type Task = {
  agent: { timeoutSec: number }
  checksum: string
  compose?: Compose.Compose<Disk>
  description: string
  env: Record<string, string>
  environment: Environment
  id: string
  instruction: Blob
  mcpServers?: readonly TaskSpec.McpServer[]
  name: string
  network: { allowInternet: boolean; verifierInternet?: boolean }
  resources: Resources
  setupTimeoutSec?: number
  solution?: { archive: Blob; env: Record<string, string>; finalMessage?: true }
  tests: Blob
  verifier: {
    ctrf?: true
    env: Record<string, string>
    finalMessage?: true
    judge?: true
    separate?: Separate
    timeoutSec: number
  }
}

export type Phase = 'agent' | 'verifier'

export type Entry = { digest: string; id: string; name: string }

export type Version = {
  createdAt: number
  dataset: string
  digest: string
  parent: string | null
  source: Record<string, string>
  tasks: number
}

export type Reference = { name: string; version?: string }

export type Selection = { limit?: number; only?: readonly string[] }

export const schema = 'nanoeval-eval-v1'
export const taskSchema = 'nanoeval-eval-task-v1'
export const verifierCacheSchema = 'nanoeval-verifier-cache-v1'

export const tables = [
  `CREATE TABLE IF NOT EXISTS tasks (digest TEXT PRIMARY KEY, id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS versions (
    digest TEXT PRIMARY KEY,
    n INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    dataset TEXT NOT NULL,
    source TEXT NOT NULL,
    parent TEXT,
    tasks INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS version_tasks (
    version TEXT NOT NULL,
    id TEXT NOT NULL,
    task TEXT NOT NULL,
    PRIMARY KEY (version, id)
  )`,
]

const digestPattern = /^[0-9a-f]{64}$/
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const namePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null)
    return (
      '{' +
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, entry]) => JSON.stringify(key) + ':' + canonical(entry))
        .join(',') +
      '}'
    )
  return JSON.stringify(value)
}

export function taskDigest(task: Task): Promise<string> {
  return Bytes.sha256(Bytes.fromText(taskSchema + '\0' + canonical(task)))
}

export function versionDigest(input: {
  dataset: string
  entries: readonly Pick<Entry, 'digest' | 'id'>[]
  source: Record<string, string>
}): Promise<string> {
  const entries = [...input.entries]
    .sort((left, right) => (left.id < right.id ? -1 : 1))
    .map((entry) => ({ digest: entry.digest, id: entry.id }))
  return Bytes.sha256(
    Bytes.fromText(
      schema + '\0' + canonical({ dataset: input.dataset, source: input.source, tasks: entries }),
    ),
  )
}

export function validName(name: string): boolean {
  return namePattern.test(name)
}

export function reference(text: string): Reference {
  const [name, version, ...rest] = text.split('@')
  if (!name || !validName(name) || rest.length)
    throw new InvalidError('an eval is NAME or NAME@DIGEST, not ' + text)
  if (version !== undefined && !/^[0-9a-f]{8,64}$/.test(version))
    throw new InvalidError('an eval version is at least 8 hex digits of its digest, not ' + version)
  return { name, ...(version ? { version } : {}) }
}

function blob(value: unknown, name: string): Blob {
  const candidate = value as Blob
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    typeof candidate.digest !== 'string' ||
    !digestPattern.test(candidate.digest) ||
    !Number.isSafeInteger(candidate.bytes) ||
    candidate.bytes < 0
  )
    throw new InvalidError(name + ' is not a blob with a SHA-256 digest and a size')
  return { bytes: candidate.bytes, digest: candidate.digest }
}

function variables(value: unknown, name: string): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new InvalidError(name + ' is not a table of variables')
  for (const [key, entry] of Object.entries(value))
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof entry !== 'string' || /[\r\n]/.test(entry))
      throw new InvalidError(name + '.' + key + ' is not a single-line environment variable')
  return { ...(value as Record<string, string>) }
}

function positive(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new InvalidError(name + ' must be a positive number')
  return value
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string'))
    throw new InvalidError(name + ' is not a list of strings')
  return [...(value as string[])]
}

function flag(value: unknown, name: string): true | undefined {
  if (value !== undefined && value !== true) throw new InvalidError(name + ' is true or absent')
  return value
}

function resources(value: Partial<Resources>, name: string): Resources {
  if (!Number.isSafeInteger(value.memoryMb) || !Number.isSafeInteger(value.storageMb))
    throw new InvalidError(name + ' needs memory and storage in whole MB')
  const gpus =
    value.gpus === undefined
      ? 0
      : (() => {
          if (typeof value.gpus !== 'number' || !Number.isSafeInteger(value.gpus) || value.gpus < 0)
            throw new InvalidError(name + '.gpus must be a whole number >= 0')
          return value.gpus
        })()
  const gpuTypes =
    value.gpuTypes === undefined ? undefined : strings(value.gpuTypes, name + '.gpuTypes')
  return {
    cpus: positive(value.cpus, name + '.cpus'),
    ...(gpus > 0 ? { gpus } : {}),
    ...(gpus > 0 && gpuTypes?.length ? { gpuTypes } : {}),
    memoryMb: positive(value.memoryMb, name + '.memoryMb'),
    storageMb: positive(value.storageMb, name + '.storageMb'),
  }
}

const mcpTransports = new Set(['http', 'sse', 'streamable-http'])

function httpHeaders(value: unknown, name: string): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new InvalidError(name + ' must be an object')
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (
      !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key) ||
      typeof entry !== 'string' ||
      /[\r\n]/.test(entry)
    )
      throw new InvalidError(name + '.' + key + ' is not a single-line HTTP header')
    result[key] = entry
  }
  return result
}

function mcpServers(value: unknown, name: string): TaskSpec.McpServer[] {
  if (!Array.isArray(value)) throw new InvalidError(name + ' must be a list')
  return value.map((entry, index) => {
    const server = entry as Partial<TaskSpec.McpServer>
    if (
      typeof server !== 'object' ||
      server === null ||
      typeof server.name !== 'string' ||
      !server.name ||
      typeof server.transport !== 'string' ||
      !mcpTransports.has(server.transport) ||
      typeof server.url !== 'string' ||
      (!server.url.startsWith('http://') && !server.url.startsWith('https://'))
    )
      throw new InvalidError(name + '[' + index + '] is not a valid MCP server')
    const headers =
      server.headers === undefined ? undefined : httpHeaders(server.headers, name + '.headers')
    return {
      ...(headers && Object.keys(headers).length ? { headers } : {}),
      name: server.name,
      transport: server.transport,
      url: server.url,
    }
  })
}

function separate(task: Task): Separate {
  const value = task.verifier.separate!
  const own = value.environment === undefined ? undefined : environment(value.environment)
  if (own?.kind !== (task.environment?.kind === 'disk' ? 'disk' : undefined))
    throw new InvalidError(task.id + ' has a separate verifier whose environment is not its kind')
  if (!Array.isArray(value.artifacts) || !Array.isArray(value.collect))
    throw new InvalidError(task.id + ' has a separate verifier without artifacts and collect hooks')
  const limits = resources(value.resources ?? {}, 'verifier.separate.resources')
  if (task.verifier.finalMessage || task.verifier.judge)
    throw new InvalidError(task.id + ' has a separate verifier with a final message or a judge')
  return {
    artifacts: value.artifacts.map((artifact) => {
      const exclude = strings(artifact?.exclude, 'verifier.separate.artifacts.exclude')
      if (
        typeof artifact.source !== 'string' ||
        !artifact.source.startsWith('/') ||
        artifact.source.split('/').includes('..') ||
        [artifact.source, ...exclude].some((text) => text === '' || /[\t\r\n]/.test(text))
      )
        throw new InvalidError(
          task.id + ' has an artifact that is not an absolute single-line path',
        )
      return { exclude, ...served(task, artifact.service), source: artifact.source }
    }),
    collect: value.collect.map((hook) => {
      if (typeof hook?.command !== 'string')
        throw new InvalidError(task.id + ' has a collect hook without a command')
      return {
        command: hook.command,
        ...served(task, hook.service),
        timeoutSec: positive(hook.timeoutSec, 'verifier.separate.collect.timeoutSec'),
      }
    }),
    ...(own?.kind === 'disk' ? { environment: own } : {}),
    resources: limits,
  }
}

function served(task: Task, service: unknown): { service?: string } {
  if (service === undefined) return {}
  if (typeof service !== 'string' || !task.compose?.services.some((one) => one.name === service))
    throw new InvalidError(
      task.id + ' collects from a service that its Compose file does not declare',
    )
  return { service }
}

function compose(task: Task): Compose.Compose<Disk> {
  const value = task.compose!
  if (task.environment?.kind !== 'disk')
    throw new InvalidError(task.id + ' has Compose services and no environment disk')
  if (!Array.isArray(value.services) || !value.services.length || typeof value.main !== 'object')
    throw new InvalidError(task.id + ' has a Compose file without services')
  const conditions = ['completed', 'healthy', 'started']
  const needs = (wanted: unknown, key: string): Record<string, Compose.Condition> => {
    if (typeof wanted !== 'object' || wanted === null)
      throw new InvalidError(task.id + ' has ' + key + ' that is not a table')
    for (const condition of Object.values(wanted))
      if (!conditions.includes(condition))
        throw new InvalidError(task.id + ' has ' + key + ' with an unknown condition')
    return { ...(wanted as Record<string, Compose.Condition>) }
  }
  const check = (value: Compose.Check | undefined, key: string) => {
    if (value === undefined) return {}
    if (
      !Number.isSafeInteger(value.retries) ||
      value.retries < 1 ||
      ![value.intervalSec, value.startSec, value.timeoutSec].every(
        (seconds) => Number.isFinite(seconds) && seconds >= 0,
      )
    )
      throw new InvalidError(task.id + ' has ' + key + ' that is not a healthcheck')
    return { check: { ...value, test: strings(value.test, key + '.test') } }
  }
  const optional = (words: unknown, key: string) =>
    words === undefined ? undefined : strings(words, key)
  const optionalPositive = (value: unknown, key: string) =>
    value === undefined ? undefined : positive(value, key)
  const optionalWholeMb = (value: unknown, key: string) => {
    if (value === undefined) return undefined
    if (!Number.isSafeInteger(value) || (value as number) <= 0)
      throw new InvalidError(key + ' must be a positive whole MB')
    return value as number
  }
  const networkService =
    value.main.networkService === undefined
      ? undefined
      : (() => {
          if (
            typeof value.main.networkService !== 'string' ||
            !value.services.some((service) => service?.name === value.main.networkService)
          )
            throw new InvalidError(
              task.id + ' has a compose.main.networkService that names no service',
            )
          return value.main.networkService
        })()
  const mainShmMb = optionalWholeMb(value.main.shmMb, 'compose.main.shmMb')
  const checked: Compose.Compose<Disk> = {
    main: {
      capabilities: strings(value.main.capabilities, 'compose.main.capabilities').map(
        (capability) => {
          if (capability !== 'SYS_PTRACE')
            throw new InvalidError(task.id + ' adds a capability other than SYS_PTRACE')
          return capability
        },
      ),
      ...check(value.main.check, 'compose.main.check'),
      needs: needs(value.main.needs, 'compose.main.needs'),
      ...(networkService === undefined ? {} : { networkService }),
      ...(mainShmMb === undefined ? {} : { shmMb: mainShmMb }),
    },
    services: value.services.map((service) => {
      if (
        typeof service?.name !== 'string' ||
        !/^[a-z0-9][a-z0-9_.-]*$/.test(service.name) ||
        service.name === 'main'
      )
        throw new InvalidError(task.id + ' has a Compose service without a name')
      const at = 'compose.' + service.name
      const image = environment(service.image)
      if (image.kind !== 'disk') throw new InvalidError(task.id + ' has a service without a disk')
      const command = optional(service.command, at + '.command')
      const cpus = optionalPositive(service.cpus, at + '.cpus')
      const entrypoint = optional(service.entrypoint, at + '.entrypoint')
      const memoryMb = optionalWholeMb(service.memoryMb, at + '.memoryMb')
      const shmMb = optionalWholeMb(service.shmMb, at + '.shmMb')
      if (
        (service.user !== undefined && typeof service.user !== 'string') ||
        (service.workdir !== undefined && typeof service.workdir !== 'string')
      )
        throw new InvalidError(
          task.id + ' has ' + at + ' with a user or directory that is not text',
        )
      return {
        ...check(service.check, at + '.check'),
        ...(command ? { command } : {}),
        ...(cpus === undefined ? {} : { cpus }),
        ...(entrypoint ? { entrypoint } : {}),
        env: variables(service.env ?? {}, at + '.env'),
        image,
        ...(memoryMb === undefined ? {} : { memoryMb }),
        name: service.name,
        needs: needs(service.needs, at + '.needs'),
        ...(shmMb === undefined ? {} : { shmMb }),
        ...(service.user === undefined ? {} : { user: service.user }),
        ...(service.workdir === undefined ? {} : { workdir: service.workdir }),
      }
    }),
  }
  try {
    Compose.order(checked)
  } catch (error) {
    throw new InvalidError(task.id + ': ' + (error as Error).message)
  }
  return checked
}

function absolute(path: string): boolean {
  return path.startsWith('/') && !path.split('/').includes('..') && !/[\r\n]/.test(path)
}

function environment(value: unknown): Environment {
  const candidate = value as Environment
  if (candidate?.kind === 'dir')
    return { files: blob(candidate.files, 'environment.files'), kind: 'dir' }
  if (candidate?.kind === 'workspace') {
    if (typeof candidate.workdir !== 'string' || !absolute(candidate.workdir))
      throw new InvalidError('environment.workdir is an absolute path without .. segments')
    const parseDirs = (value: unknown, field: string) =>
      value === undefined
        ? undefined
        : strings(value, field).map((dir) => {
            if (!absolute(dir))
              throw new InvalidError(field + ' holds absolute paths without .. segments')
            return dir
          })
    const parseEnvMap = (value: unknown, field: string) => {
      if (value === undefined) return undefined
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new InvalidError(field + ' is a map of strings')
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(value)) {
        if (typeof v !== 'string') throw new InvalidError(field + '.' + k + ' is not text')
        out[k] = v
      }
      return out
    }
    const parseLinks = (value: unknown, field: string) => {
      if (value === undefined) return undefined
      if (!Array.isArray(value)) throw new InvalidError(field + ' is a list of symlink rules')
      return value.map((entry) => {
        if (
          typeof entry !== 'object' ||
          entry === null ||
          typeof entry.from !== 'string' ||
          typeof entry.to !== 'string' ||
          !absolute(entry.from) ||
          !absolute(entry.to)
        )
          throw new InvalidError(field + ' entries hold absolute from and to')
        return { from: entry.from, to: entry.to }
      })
    }
    const dirs = parseDirs(candidate.dirs, 'environment.dirs')
    const env = parseEnvMap(candidate.env, 'environment.env')
    const mounts =
      candidate.mounts === undefined
        ? undefined
        : (() => {
            if (!Array.isArray(candidate.mounts))
              throw new InvalidError('environment.mounts is a list of copy rules')
            return candidate.mounts.map((entry) => {
              if (
                typeof entry !== 'object' ||
                entry === null ||
                typeof entry.from !== 'string' ||
                typeof entry.to !== 'string' ||
                !absolute(entry.to)
              )
                throw new InvalidError('environment.mounts entries hold from and an absolute to')
              return { from: entry.from, to: entry.to }
            })
          })()
    const links = parseLinks(candidate.links, 'environment.links')
    const verifierDirs = parseDirs(candidate.verifierDirs, 'environment.verifierDirs')
    const verifierEnv = parseEnvMap(candidate.verifierEnv, 'environment.verifierEnv')
    const verifierLinks = parseLinks(candidate.verifierLinks, 'environment.verifierLinks')
    return {
      ...(dirs?.length ? { dirs } : {}),
      ...(env && Object.keys(env).length ? { env } : {}),
      files: blob(candidate.files, 'environment.files'),
      ...(Array.isArray(candidate.composeSidecars) && candidate.composeSidecars.length
        ? { composeSidecars: candidate.composeSidecars as WorkspaceCompose.SidecarSpec[] }
        : {}),
      kind: 'workspace',
      ...(links?.length ? { links } : {}),
      ...(mounts?.length ? { mounts } : {}),
      ...(verifierDirs?.length ? { verifierDirs } : {}),
      ...(verifierEnv && Object.keys(verifierEnv).length ? { verifierEnv } : {}),
      ...(verifierLinks?.length ? { verifierLinks } : {}),
      workdir: candidate.workdir,
    }
  }
  if (candidate?.kind !== 'disk')
    throw new InvalidError('environment.kind is disk, dir or workspace')
  const meta = candidate.meta
  if (
    typeof meta !== 'object' ||
    meta === null ||
    typeof meta.architecture !== 'string' ||
    typeof meta.digest !== 'string' ||
    typeof meta.user !== 'string' ||
    typeof meta.workdir !== 'string' ||
    typeof candidate.format !== 'string' ||
    typeof candidate.source !== 'string'
  )
    throw new InvalidError('environment.meta does not describe an image')
  return {
    disk: blob(candidate.disk, 'environment.disk'),
    format: candidate.format,
    kind: 'disk',
    meta: {
      architecture: meta.architecture,
      cmd: strings(meta.cmd, 'environment.meta.cmd'),
      digest: meta.digest,
      entrypoint: strings(meta.entrypoint, 'environment.meta.entrypoint'),
      env: strings(meta.env, 'environment.meta.env'),
      user: meta.user,
      workdir: meta.workdir,
    },
    source: candidate.source,
  }
}

export function parse(value: unknown): Task {
  const task = value as Task
  if (typeof task !== 'object' || task === null) throw new InvalidError('a task is an object')
  if (typeof task.id !== 'string' || !idPattern.test(task.id))
    throw new InvalidError('a task id is letters, digits, dots, dashes and underscores')
  if (typeof task.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(task.name))
    throw new InvalidError(task.id + ' names no task')
  if (typeof task.checksum !== 'string') throw new InvalidError(task.id + ' has no checksum')
  const limits = task.resources ?? {}
  if (!Number.isSafeInteger(limits.memoryMb) || !Number.isSafeInteger(limits.storageMb))
    throw new InvalidError(task.id + ' needs memory and storage in whole MB')
  const finalMessage = flag(task.verifier?.finalMessage, 'verifier.finalMessage')
  const judge = flag(task.verifier?.judge, 'verifier.judge')
  const ctrf = flag(task.verifier?.ctrf, 'verifier.ctrf')
  const answered = flag(task.solution?.finalMessage, 'solution.finalMessage')
  const allowInternet = task.network?.allowInternet !== false
  const verifierInternet = task.network?.verifierInternet
  if (verifierInternet !== undefined && typeof verifierInternet !== 'boolean')
    throw new InvalidError(task.id + ' has a network.verifierInternet that is not true or false')
  if (task.solution && finalMessage && !answered)
    throw new InvalidError(task.id + ' answers with its final message and its solution has none')
  return {
    agent: { timeoutSec: positive(task.agent?.timeoutSec, 'agent.timeoutSec') },
    checksum: task.checksum,
    ...(task.compose ? { compose: compose(task) } : {}),
    description: typeof task.description === 'string' ? task.description : '',
    env: variables(task.env ?? {}, 'env'),
    environment: environment(task.environment),
    id: task.id,
    instruction: blob(task.instruction, 'instruction'),
    ...(task.mcpServers?.length ? { mcpServers: mcpServers(task.mcpServers, 'mcpServers') } : {}),
    name: task.name,
    network: {
      allowInternet,
      ...(verifierInternet === undefined || verifierInternet === allowInternet
        ? {}
        : { verifierInternet }),
    },
    resources: resources(limits, 'resources'),
    ...(task.setupTimeoutSec === undefined
      ? {}
      : { setupTimeoutSec: positive(task.setupTimeoutSec, 'setupTimeoutSec') }),
    ...(task.solution
      ? {
          solution: {
            archive: blob(task.solution.archive, 'solution.archive'),
            env: variables(task.solution.env ?? {}, 'solution.env'),
            ...(answered ? { finalMessage: answered } : {}),
          },
        }
      : {}),
    tests: blob(task.tests, 'tests'),
    verifier: {
      ...(ctrf ? { ctrf } : {}),
      env: variables(task.verifier?.env ?? {}, 'verifier.env'),
      ...(finalMessage ? { finalMessage } : {}),
      ...(judge ? { judge } : {}),
      ...(task.verifier?.separate ? { separate: separate(task) } : {}),
      timeoutSec: positive(task.verifier?.timeoutSec, 'verifier.timeoutSec'),
    },
  }
}

export function offline(task: Pick<Task, 'network'>): Phase[] {
  const { allowInternet, verifierInternet = allowInternet } = task.network
  return [
    ...(allowInternet ? [] : ['agent' as const]),
    ...(verifierInternet ? [] : ['verifier' as const]),
  ]
}

export function verifierCache(task: Task, host: string): Promise<string> {
  const { environment } = task
  return Bytes.sha256(
    Bytes.fromText(
      verifierCacheSchema +
        '\0' +
        canonical({
          env: task.verifier.env,
          environment:
            environment.kind === 'disk' ? environment.disk.digest : environment.files.digest,
          host,
          tests: task.tests.digest,
        }),
    ),
  )
}

export function blobs(task: Task, options: { solution: boolean }): Blob[] {
  return [
    task.instruction,
    task.tests,
    task.environment.kind === 'disk' ? task.environment.disk : task.environment.files,
    ...(task.compose?.services ?? []).map((service) => service.image.disk),
    ...(task.verifier.separate?.environment ? [task.verifier.separate.environment.disk] : []),
    ...(options.solution && task.solution ? [task.solution.archive] : []),
  ]
}

export function disks(task: Task): { bytes: number; digest: string; storageMb: number }[] {
  const separate = task.verifier.separate
  return [
    ...(task.environment.kind === 'disk'
      ? [{ ...task.environment.disk, storageMb: task.resources.storageMb }]
      : []),
    ...(task.compose?.services ?? []).map((service) => ({
      ...service.image.disk,
      storageMb: task.resources.storageMb,
    })),
    ...(separate?.environment
      ? [{ ...separate.environment.disk, storageMb: separate.resources.storageMb }]
      : []),
  ]
}

export function peak(task: Task): {
  cpus: number
  gpus?: number
  gpuTypes?: readonly string[]
  memoryMb: number
} {
  const verifier = verifierResources(task)
  const sidecarCpus = (task.compose?.services ?? []).reduce(
    (total, service) => total + (service.cpus ?? 0),
    0,
  )
  const sidecarMemoryMb = (task.compose?.services ?? []).reduce(
    (total, service) => total + (service.memoryMb ?? 0),
    0,
  )
  const gpus = Math.max(task.resources.gpus ?? 0, verifier.gpus ?? 0)
  const gpuTypes = [...new Set([...(task.resources.gpuTypes ?? []), ...(verifier.gpuTypes ?? [])])]
  return {
    cpus: Math.max(task.resources.cpus + sidecarCpus, verifier.cpus),
    ...(gpus > 0 ? { gpus } : {}),
    ...(gpus > 0 && gpuTypes.length ? { gpuTypes } : {}),
    memoryMb: Math.max(task.resources.memoryMb + sidecarMemoryMb, verifier.memoryMb),
  }
}

export function verifierResources(task: Task): Resources {
  return task.verifier.separate?.environment ? task.verifier.separate.resources : task.resources
}

export function withoutSolution(task: Task): Task {
  const { solution: _, ...rest } = task
  return rest
}

export function select<T extends { id: string }>(tasks: readonly T[], selection: Selection): T[] {
  const known = new Set(tasks.map((task) => task.id))
  for (const id of selection.only ?? [])
    if (!known.has(id)) throw new NotFoundError('the eval has no task ' + id)
  const chosen = selection.only?.length
    ? tasks.filter((task) => selection.only!.includes(task.id))
    : [...tasks]
  return selection.limit === undefined ? chosen : chosen.slice(0, selection.limit)
}

function versionOf(row: Sql.Row): Version {
  return {
    createdAt: row['created_at'] as number,
    dataset: row['dataset'] as string,
    digest: row['digest'] as string,
    parent: row['parent'] as string | null,
    source: JSON.parse(row['source'] as string) as Record<string, string>,
    tasks: row['tasks'] as number,
  }
}

export function versions(sql: Sql.Sql): Version[] {
  return sql.all('SELECT * FROM versions ORDER BY n DESC').map(versionOf)
}

export function version(sql: Sql.Sql, digest?: string): Version | undefined {
  if (digest === undefined) return versions(sql)[0]
  const found = sql
    .all('SELECT * FROM versions WHERE digest >= ? AND digest < ? ORDER BY n', digest, digest + 'g')
    .map(versionOf)
  if (found.length > 1)
    throw new InvalidError(digest + ' is the start of ' + found.length + ' versions of this eval')
  return found[0]
}

export function entries(sql: Sql.Sql, digest: string): Entry[] {
  return sql
    .all(
      'SELECT version_tasks.id AS id, tasks.digest AS digest, tasks.name AS name FROM version_tasks JOIN tasks ON tasks.digest = version_tasks.task WHERE version = ? ORDER BY version_tasks.id',
      digest,
    )
    .map((row) => ({
      digest: row['digest'] as string,
      id: row['id'] as string,
      name: row['name'] as string,
    }))
}

export function tasks(sql: Sql.Sql, digest: string, selection: Selection = {}): Task[] {
  const chosen = new Set(select(entries(sql, digest), selection).map((entry) => entry.id))
  return sql
    .all(
      'SELECT tasks.body AS body FROM version_tasks JOIN tasks ON tasks.digest = version_tasks.task WHERE version = ? ORDER BY version_tasks.id',
      digest,
    )
    .map((row) => JSON.parse(row['body'] as string) as Task)
    .filter((task) => chosen.has(task.id))
}

export async function put(sql: Sql.Sql, input: put.Input): Promise<Version> {
  const parent = input.base === null ? undefined : version(sql, input.base)
  if (input.base && !parent) throw new NotFoundError('the eval has no version ' + input.base)
  if (
    parent &&
    (parent.dataset !== input.dataset || canonical(parent.source) !== canonical(input.source))
  )
    throw new InvalidError(
      'the eval holds ' + parent.dataset + ' from another source: import under a new name',
    )
  const added: (Entry & { body: string })[] = []
  for (const value of input.tasks) {
    const task = parse(value)
    added.push({
      body: JSON.stringify(task),
      digest: await taskDigest(task),
      id: task.id,
      name: task.name,
    })
  }
  if (new Set(added.map((entry) => entry.id)).size !== added.length)
    throw new InvalidError('task ids must be unique')
  const merged = new Map<string, Pick<Entry, 'digest' | 'id'>>()
  for (const entry of parent ? entries(sql, parent.digest) : []) merged.set(entry.id, entry)
  for (const entry of added) merged.set(entry.id, entry)
  if (!merged.size) throw new InvalidError('a version has at least one task')
  const digest = await versionDigest({
    dataset: input.dataset,
    entries: [...merged.values()],
    source: input.source,
  })

  return sql.transaction(() => {
    const existing = version(sql, digest)
    if (existing) return existing
    for (const entry of added)
      sql.run(
        'INSERT OR IGNORE INTO tasks (digest, id, name, body) VALUES (?, ?, ?, ?)',
        entry.digest,
        entry.id,
        entry.name,
        entry.body,
      )
    for (const entry of merged.values())
      sql.run(
        'INSERT INTO version_tasks (version, id, task) VALUES (?, ?, ?)',
        digest,
        entry.id,
        entry.digest,
      )
    const n = (sql.all('SELECT COALESCE(MAX(n), 0) AS n FROM versions')[0]!['n'] as number) + 1
    sql.run(
      'INSERT INTO versions (digest, n, created_at, dataset, source, parent, tasks) VALUES (?, ?, ?, ?, ?, ?, ?)',
      digest,
      n,
      input.now,
      input.dataset,
      JSON.stringify(input.source),
      parent?.digest ?? null,
      merged.size,
    )
    return version(sql, digest)!
  })
}

export declare namespace put {
  type Input = {
    base?: string | null
    dataset: string
    now: number
    source: Record<string, string>
    tasks: readonly unknown[]
  }
}
