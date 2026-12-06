import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import * as Authored from '../datasets/Authored.ts'
import * as Dataset from '../datasets/Dataset.ts'
import type * as Converter from '../sandbox/Converter.ts'
import * as Store from '../sandbox/Store.ts'
import type * as Eval from '../src/Eval.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Tar from '../src/Tar.ts'
import * as Task from '../src/Task.ts'
import * as Workspace from '../src/Workspace.ts'
import * as WorkspaceCompose from '../src/WorkspaceCompose.ts'
import * as WorkspaceBuild from './WorkspaceBuild.ts'
import * as WorkspaceDeps from './WorkspaceDeps.ts'

export type Format = Eval.Environment['kind'] | 'hybrid'

export type Timing = {
  adapterMs: number
  convertMs: number
  id: string
  packMs: number
  packedBytes: number
  reused: boolean
  uploadMs: number
}

export type Options = {
  cache: string
  converter: Converter.Converter
  format: Format
  freeDiskMb?(): Promise<number>
  jobs?: number
  log?(line: string): void
  refused?(id: string, error: Error): void
  store: Store.Store
}

type Conversion = Eval.Disk

type Image = { directory: 'environment' | 'tests'; image?: string; storageMb: number }

type Flight = { ended: Promise<void>; storageMb: number }

const flights = new Map<string, Flight>()

async function freeDiskMb(directory: string): Promise<number> {
  const stat = await Fs.statfs(directory)
  return Math.floor((stat.bavail * stat.bsize) / (1024 * 1024))
}

async function room(flight: Flight, need: { free(): Promise<number>; storageMb: number }) {
  for (;;) {
    const free = await need.free()
    const writing = [...flights.values()].filter((other) => other.storageMb)
    const reservedMb = writing.reduce((sum, other) => sum + other.storageMb, 0)
    if (!writing.length || free >= reservedMb + need.storageMb) break
    await Promise.race(writing.map((other) => other.ended))
  }
  flight.storageMb = need.storageMb
}

function archive(
  item: Dataset.Case,
  directory: string,
  options: { extra?: readonly WorkspaceDeps.FileEntry[]; skip?: readonly string[] } = {},
): Uint8Array {
  const skip = options.skip ?? []
  return Tar.pack([
    ...Object.entries(item.files)
      .filter(([path]) => path.startsWith(directory + '/') && !skip.includes(path))
      .map(([path, data]) => ({
        data,
        executable: item.executable?.includes(path) ?? false,
        path,
      })),
    ...(options.extra ?? []),
  ])
}

function dedupeEntries(entries: readonly WorkspaceDeps.FileEntry[]): WorkspaceDeps.FileEntry[] {
  const byPath = new Map<string, WorkspaceDeps.FileEntry>()
  for (const entry of entries) byPath.set(entry.path, entry)
  return [...byPath.values()]
}

async function convert(
  item: Dataset.Case,
  wanted: Image,
  options: Options,
): Promise<{
  convertMs: number
  environment: Conversion
  packMs: number
  reused: boolean
  uploadMs: number
}> {
  const { directory, image, storageMb } = wanted
  const context = image === undefined ? archive(item, directory) : undefined
  const source =
    image ?? 'dockerfile:' + Crypto.createHash('sha256').update(context!).digest('hex').slice(0, 24)
  const key = Crypto.createHash('sha256')
    .update(
      JSON.stringify({
        converter: options.converter.name,
        source,
        storageMb,
      }),
    )
    .digest('hex')
  const record = Path.join(options.cache, 'conversions', key + '.json')
  for (let same = flights.get(record); same; same = flights.get(record)) await same.ended
  let release = () => {}
  const flight: Flight = { ended: new Promise((resolve) => (release = resolve)), storageMb: 0 }
  flights.set(record, flight)
  const scratch = Path.join(options.cache, 'scratch', key + '-' + process.pid)
  try {
    const known = await Fs.readFile(record, 'utf8').then(
      (text) => JSON.parse(text) as Conversion,
      () => undefined,
    )
    if (known && (await options.store.has(known.disk.digest)))
      return { convertMs: 0, environment: known, packMs: 0, reused: true, uploadMs: 0 }

    await Fs.rm(scratch, { force: true, recursive: true })
    await Fs.mkdir(scratch, { recursive: true })
    await room(flight, {
      free: options.freeDiskMb ?? (() => freeDiskMb(scratch)),
      storageMb,
    })
    const started = Date.now()
    if (context) {
      for (const [path, data] of Object.entries(item.files)) {
        if (!path.startsWith(directory + '/')) continue
        const target = Path.join(scratch, 'context', path.slice(directory.length + 1))
        await Fs.mkdir(Path.dirname(target), { recursive: true })
        await Fs.writeFile(target, data, { mode: item.executable?.includes(path) ? 0o755 : 0o644 })
      }
    }
    const disk = Path.join(scratch, 'disk.ext4')
    const meta = await options.converter.convert(
      {
        ...(context ? { context: Path.join(scratch, 'context') } : { image: image! }),
        storageMb,
      },
      disk,
    )
    const built = Date.now()
    const packed = Path.join(scratch, 'disk.packed')
    await options.converter.pack(disk, packed)
    const converted = Date.now()
    const blob = await Store.add(options.store, packed)
    const environment: Conversion = {
      disk: blob,
      format: options.converter.format,
      kind: 'disk',
      meta,
      source,
    }
    await Fs.mkdir(Path.dirname(record), { recursive: true })
    await Fs.writeFile(record, JSON.stringify(environment))
    return {
      convertMs: built - started,
      environment,
      packMs: converted - built,
      reused: false,
      uploadMs: Date.now() - converted,
    }
  } finally {
    await Fs.rm(scratch, { force: true, recursive: true })
    flights.delete(record)
    release()
  }
}

export function trivialVerifierDockerfile(dockerfile: string, image: string): boolean {
  const lines = dockerfile
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  return (
    lines.length > 0 &&
    lines[0] === 'FROM ' + image &&
    lines
      .slice(1)
      .every(
        (line) =>
          /^COPY\s+\S+\s+\/tests(?:\/\S*)?$/.test(line) ||
          /^RUN\s+chmod\s+\+x\s+\/tests\/test\.sh$/.test(line),
      )
  )
}

export async function normalize(
  item: Dataset.Case,
  options: Options,
): Promise<{ task: Eval.Task; timing: Omit<Timing, 'adapterMs'> }> {
  const source = { ...(item.executable ? { executable: item.executable } : {}), files: item.files }
  const task = item.files['solution/solve.sh']
    ? await Task.load(source, { solution: true }).catch((error: unknown) => {
        if (error instanceof Task.InvalidError && !item.files[Task.finalMessagePath])
          return Task.load(source)
        throw error
      })
    : await Task.load(source)
  const instruction = item.files['instruction.md']!
  if (Bytes.toValidText(instruction) === undefined)
    throw new Task.InvalidError(item.id + ' has an instruction.md that is not UTF-8')

  let convertMs = 0
  let packMs = 0
  let uploadMs = 0
  let reused = false
  let environment: Eval.Environment
  let extraTestFiles: WorkspaceDeps.FileEntry[] = []
  let builtTestsArchive: Uint8Array | undefined
  const scratch = Path.join(options.cache, 'scratch')
  const upload = async (bytes: Uint8Array) => {
    const started = Date.now()
    const blob = await Store.addBytes(options.store, { bytes, scratch })
    uploadMs += Date.now() - started
    return blob
  }
  const separate = task.verifier.separate
  let own: Eval.Disk | undefined
  let compose: Eval.Task['compose']
  const dockerfileText =
    item.files['environment/Dockerfile'] && Bytes.toText(item.files['environment/Dockerfile'])
  const verifierDockerfileText =
    item.files['tests/Dockerfile'] && Bytes.toText(item.files['tests/Dockerfile'])
  const testText = item.files['tests/test.sh'] && Bytes.toText(item.files['tests/test.sh'])
  const composeKey = Object.keys(item.files).find((k) =>
    /^environment\/(?:docker-)?compose\.ya?ml$/i.test(k),
  )
  const composeYamlText = composeKey ? Bytes.toText(item.files[composeKey]!) : undefined
  const composePlan =
    task.compose && composeYamlText
      ? WorkspaceCompose.analyze({
          composeYaml: composeYamlText,
          files: item.files,
        })
      : undefined
  const chosen: Eval.Environment['kind'] =
    options.format === 'hybrid'
      ? Workspace.eligible({
          ...(composeYamlText === undefined ? {} : { composeYaml: composeYamlText }),
          ...(dockerfileText === undefined ? {} : { dockerfile: dockerfileText }),
          files: item.files,
          task,
          ...(testText === undefined ? {} : { tests: testText }),
          ...(verifierDockerfileText === undefined
            ? {}
            : { verifierDockerfile: verifierDockerfileText }),
        }).ok
        ? 'workspace'
        : 'disk'
      : options.format
  if (task.compose && chosen !== 'disk' && !composePlan?.ok)
    throw new Task.UnsupportedError(
      'a task with Compose services runs on ns slots, and --backend ' +
        options.format +
        ' keeps no disks',
    )
  if (chosen === 'disk') {
    const converted = await convert(
      item,
      {
        directory: 'environment',
        ...(task.environment.dockerImage === undefined
          ? {}
          : { image: task.environment.dockerImage }),
        storageMb: task.environment.storageMb,
      },
      options,
    )
    ;({ convertMs, environment, packMs, reused } = converted)
    uploadMs += converted.uploadMs
    if (separate) {
      if (
        separate.dockerImage === undefined &&
        task.environment.dockerImage !== undefined &&
        verifierDockerfileText !== undefined &&
        trivialVerifierDockerfile(verifierDockerfileText, task.environment.dockerImage)
      ) {
        own = environment
      } else {
        const verifier = await convert(
          item,
          {
            directory: 'tests',
            ...(separate.dockerImage === undefined ? {} : { image: separate.dockerImage }),
            storageMb: separate.storageMb,
          },
          options,
        )
        own = verifier.environment
        convertMs += verifier.convertMs
        packMs += verifier.packMs
        reused &&= verifier.reused
        uploadMs += verifier.uploadMs
      }
    }
    if (task.compose) {
      const services: Eval.Service[] = []
      for (const service of task.compose.services) {
        const converted = await convert(
          item,
          { directory: 'environment', image: service.image, storageMb: task.environment.storageMb },
          options,
        )
        services.push({ ...service, image: converted.environment })
        convertMs += converted.convertMs
        packMs += converted.packMs
        reused &&= converted.reused
        uploadMs += converted.uploadMs
      }
      compose = { main: task.compose.main, services }
    }
  } else if (chosen === 'workspace') {
    const layout = Workspace.dockerfile(dockerfileText)
    const composeFiles: WorkspaceDeps.FileEntry[] = []
    if (composePlan?.ok) {
      for (const m of composePlan.mounts) {
        const bytes = item.files[m.from]
        if (bytes)
          composeFiles.push({
            data: bytes,
            executable: item.executable?.includes(m.from) ?? false,
            path: 'fs/' + m.to.replace(/^\/+/, ''),
          })
      }
      composeFiles.push({
        data: Bytes.fromText(WorkspaceCompose.pythonVirtualNetBridge(composePlan)),
        executable: false,
        path: 'fs/usr/local/lib/python3.14/site-packages/sitecustomize.py',
      })
    }
    const envPyproject =
      item.files['environment/pyproject.toml'] &&
      Bytes.toText(item.files['environment/pyproject.toml'])
    const envUvLock =
      item.files['environment/uv.lock'] && Bytes.toText(item.files['environment/uv.lock'])
    const envReqs =
      item.files['environment/requirements.txt'] &&
      Bytes.toText(item.files['environment/requirements.txt'])
    const testPyproject =
      item.files['tests/pyproject.toml'] && Bytes.toText(item.files['tests/pyproject.toml'])
    const testUvLock = item.files['tests/uv.lock'] && Bytes.toText(item.files['tests/uv.lock'])
    const testReqs =
      item.files['tests/requirements.txt'] && Bytes.toText(item.files['tests/requirements.txt'])
    const [envDeps, testDeps] = await Promise.all([
      WorkspaceDeps.materialize({
        cache: options.cache,
        ...(dockerfileText === undefined ? {} : { dockerfile: dockerfileText }),
        ...(envPyproject === undefined ? {} : { pyproject: envPyproject }),
        ...(envReqs === undefined ? {} : { requirements: envReqs }),
        ...(envUvLock === undefined ? {} : { uvLock: envUvLock }),
      }),
      WorkspaceDeps.materialize({
        cache: options.cache,
        ...(verifierDockerfileText === undefined ? {} : { dockerfile: verifierDockerfileText }),
        ...(testPyproject === undefined ? {} : { pyproject: testPyproject }),
        ...(testReqs === undefined ? {} : { requirements: testReqs }),
        ...(testUvLock === undefined ? {} : { uvLock: testUvLock }),
      }),
    ])
    const [envBuild, testBuild] = await Promise.all([
      dockerfileText && WorkspaceBuild.needsBuild(dockerfileText)
        ? WorkspaceBuild.build({
            cache: options.cache,
            contextFiles: item.files,
            contextPrefix: 'environment',
            deps: envDeps.files,
            dockerfile: dockerfileText,
            ...(item.executable ? { executable: item.executable } : {}),
          })
        : undefined,
      verifierDockerfileText && WorkspaceBuild.needsBuild(verifierDockerfileText)
        ? WorkspaceBuild.build({
            cache: options.cache,
            contextFiles: item.files,
            contextPrefix: 'tests',
            deps: testDeps.files,
            dockerfile: verifierDockerfileText,
            ...(item.executable ? { executable: item.executable } : {}),
          })
        : undefined,
    ])
    const testMountFiles: WorkspaceDeps.FileEntry[] = []
    const verifierLayout = verifierDockerfileText
      ? Workspace.dockerfile(verifierDockerfileText)
      : undefined
    if (verifierLayout && !testBuild) {
      for (const [path, data] of Object.entries(item.files)) {
        if (!path.startsWith('tests/')) continue
        const rel = path.slice('tests/'.length)
        for (const rule of verifierLayout.mounts) {
          if (rule.to === '/tests' || rule.to.startsWith('/tests/')) continue
          const prefix = rule.from.replace(/\/+$/, '')
          const base = prefix.split('/').at(-1) ?? ''
          let target: string | undefined
          if (prefix === '') target = rule.to.replace(/\/+$/, '') + '/' + rel
          else if (rel === prefix) target = rule.to.endsWith('/') && base ? rule.to + base : rule.to
          else if (rel.startsWith(prefix + '/'))
            target = rule.to.replace(/\/+$/, '') + '/' + rel.slice(prefix.length + 1)
          if (target)
            testMountFiles.push({
              data,
              executable: item.executable?.includes(path) ?? false,
              path: 'fs/' + target.replace(/^\/+/, ''),
            })
        }
      }
    }
    if (testBuild) {
      const combinedTests = dedupeEntries([...testDeps.files, ...testBuild.files])
      if (testBuild.hasTestsScript) builtTestsArchive = Tar.pack(combinedTests)
      else extraTestFiles = combinedTests
    } else {
      extraTestFiles = [...testDeps.files, ...testMountFiles, ...composeFiles]
    }
    const envArchive = envBuild
      ? Tar.pack(dedupeEntries([...envDeps.files, ...envBuild.files, ...composeFiles]))
      : archive(item, 'environment', {
          extra: [...envDeps.files, ...composeFiles],
          skip: ['environment/Dockerfile'],
        })
    const mergedEnv = { ...(composePlan?.ok ? composePlan.mainEnv : {}), ...layout.env }
    environment = {
      ...(composePlan?.ok ? { composeSidecars: composePlan.sidecars } : {}),
      ...(layout.dirs.length ? { dirs: layout.dirs } : {}),
      ...(Object.keys(mergedEnv).length ? { env: mergedEnv } : {}),
      files: await upload(envArchive),
      kind: 'workspace',
      ...(layout.links.length ? { links: layout.links } : {}),
      ...(!envBuild && layout.mounts.length ? { mounts: layout.mounts } : {}),
      ...(verifierLayout?.dirs.length ? { verifierDirs: verifierLayout.dirs } : {}),
      ...(verifierLayout && Object.keys(verifierLayout.env).length
        ? { verifierEnv: verifierLayout.env }
        : {}),
      ...(verifierLayout?.links.length ? { verifierLinks: verifierLayout.links } : {}),
      workdir: layout.workdir,
    }
  } else {
    environment = {
      files: await upload(archive(item, 'environment', { skip: ['environment/Dockerfile'] })),
      kind: 'dir',
    }
  }

  return {
    task: {
      agent: task.agent,
      checksum: task.checksum,
      ...(compose ? { compose } : {}),
      description: task.description,
      env: task.environment.env,
      environment,
      id: item.id,
      instruction: await upload(instruction),
      ...(task.environment.mcpServers?.length ? { mcpServers: task.environment.mcpServers } : {}),
      name: task.name,
      network: {
        allowInternet: task.environment.allowInternet,
        ...(task.verifier.allowInternet === undefined
          ? {}
          : { verifierInternet: task.verifier.allowInternet }),
      },
      resources: {
        cpus: task.environment.cpus,
        ...(task.environment.gpus ? { gpus: task.environment.gpus } : {}),
        ...(task.environment.gpuTypes?.length ? { gpuTypes: task.environment.gpuTypes } : {}),
        memoryMb: task.environment.memoryMb,
        storageMb: task.environment.storageMb,
      },
      ...(task.environment.buildTimeoutSec === undefined
        ? {}
        : { setupTimeoutSec: task.environment.buildTimeoutSec }),
      ...(task.solution
        ? {
            solution: {
              archive: await upload(archive(item, 'solution')),
              env: task.solution.env,
              ...(item.files[Task.finalMessagePath] ? { finalMessage: true as const } : {}),
            },
          }
        : {}),
      tests: await upload(builtTestsArchive ?? archive(item, 'tests', { extra: extraTestFiles })),
      verifier: {
        ...(task.verifier.ctrf ? { ctrf: true as const } : {}),
        env: task.verifier.env,
        ...(task.verifier.finalMessage ? { finalMessage: true as const } : {}),
        ...(task.verifier.judge ? { judge: true as const } : {}),
        ...(separate
          ? {
              separate: {
                artifacts: separate.artifacts,
                collect: separate.collect,
                ...(own ? { environment: own } : {}),
                resources: {
                  cpus: separate.cpus,
                  ...(separate.gpus ? { gpus: separate.gpus } : {}),
                  ...(separate.gpuTypes?.length ? { gpuTypes: separate.gpuTypes } : {}),
                  memoryMb: separate.memoryMb,
                  storageMb: separate.storageMb,
                },
              },
            }
          : {}),
        timeoutSec: task.verifier.timeoutSec,
      },
    },
    timing: {
      convertMs,
      id: item.id,
      packMs,
      packedBytes:
        (environment.kind === 'disk' ? environment.disk.bytes : environment.files.bytes) +
        (own?.disk.bytes ?? 0) +
        (compose?.services ?? []).reduce((sum, service) => sum + service.image.disk.bytes, 0),
      reused,
      uploadMs,
    },
  }
}

export async function cases(
  source: AsyncIterable<Dataset.Case>,
  options: Options,
): Promise<{ tasks: Eval.Task[]; timings: Timing[] }> {
  const found: { task: Eval.Task; timing: Timing }[] = []
  const failures: Error[] = []
  const running = new Set<Promise<void>>()
  const iterator = source[Symbol.asyncIterator]()
  const read = async () => {
    for (let index = 0; !failures.length; index++) {
      const started = Date.now()
      const next = await iterator.next()
      if (next.done) return
      const adapterMs = Date.now() - started
      while (running.size >= (options.jobs ?? 1)) await Promise.race(running)
      if (failures.length) return
      const work = normalize(next.value, options)
        .then(
          ({ task, timing }) => {
            found[index] = { task, timing: { adapterMs, ...timing } }
            options.log?.(
              task.id +
                ': adapter ' +
                adapterMs +
                ' ms, convert ' +
                timing.convertMs +
                ' ms' +
                (timing.reused ? ' (reused)' : '') +
                ', pack ' +
                timing.packMs +
                ' ms, upload ' +
                timing.uploadMs +
                ' ms, environment ' +
                timing.packedBytes +
                ' bytes',
            )
          },
          (error: Error) => {
            error.message = next.value.id + ': ' + error.message
            if (options.refused) options.refused(next.value.id, error)
            else failures.push(error)
          },
        )
        .finally(() => running.delete(work))
      running.add(work)
    }
  }
  await read().catch((error: Error) => failures.push(error))
  await Promise.all(running)
  if (failures.length) throw failures[0]
  const kept = found.flat()
  return { tasks: kept.map((entry) => entry.task), timings: kept.map((entry) => entry.timing) }
}

async function walk(
  root: string,
  directory = '',
): Promise<{ executable: boolean; path: string }[]> {
  const found: { executable: boolean; path: string }[] = []
  for (const entry of await Fs.readdir(Path.join(root, directory), { withFileTypes: true })) {
    const path = directory ? directory + '/' + entry.name : entry.name
    if (entry.isDirectory()) found.push(...(await walk(root, path)))
    else if (entry.isFile())
      found.push({ executable: ((await Fs.stat(Path.join(root, path))).mode & 0o111) !== 0, path })
  }
  return found
}

export async function readDirectory(root: string): Promise<Dataset.Case> {
  const entries = await walk(root)
  const files: Record<string, Uint8Array> = {}
  for (const entry of entries) files[entry.path] = await Fs.readFile(Path.join(root, entry.path))
  const item = {
    executable: entries.filter((entry) => entry.executable).map((entry) => entry.path),
    files,
    id: Path.basename(Path.resolve(root)),
  }
  return Authored.is(files) ? Authored.task(item, await Dataset.assets('authored')) : item
}

const taskFiles = ['prompt.md', 'task.toml']

export async function taskDirectories(root: string): Promise<string[]> {
  const entries = await Fs.readdir(root, { withFileTypes: true })
  if (entries.some((entry) => entry.isFile() && taskFiles.includes(entry.name))) return [root]
  const found = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => Path.join(root, entry.name))
    .sort()
  for (const directory of found) {
    const names = await Fs.readdir(directory)
    if (!names.some((name) => taskFiles.includes(name)))
      throw new Task.InvalidError(
        directory +
          ' holds neither task.toml nor prompt.md, so ' +
          root +
          ' is no directory of tasks',
      )
  }
  if (!found.length)
    throw new Task.InvalidError(root + ' is neither a task directory nor a directory of them')
  return found
}

export async function* directories(roots: readonly string[]): AsyncIterable<Dataset.Case> {
  for (const root of roots)
    for (const directory of await taskDirectories(root)) yield await readDirectory(directory)
}

export const local = { dataset: 'local', name: 'local', source: {} as Record<string, string> }
