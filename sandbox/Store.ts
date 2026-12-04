import { spawn } from 'node:child_process'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as FsPromises from 'node:fs/promises'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type * as Eval from '../src/Eval.ts'

export class DigestError extends Error {
  override name = 'Store.DigestError'
}

export class LockError extends Error {
  override name = 'Store.LockError'
}

export class LockedError extends Error {
  override name = 'Store.LockedError'
}

export class MissingError extends Error {
  override name = 'Store.MissingError'
}

export class RequestError extends Error {
  override name = 'Store.RequestError'
}

export type Held = { release(): Promise<void> }

export type Store = {
  readonly name: string
  fetch(digest: string, file: string): Promise<boolean>
  has(digest: string): Promise<boolean>
  hold(): Promise<Held>
  put(digest: string, file: string): Promise<void>
}

const flockConflict = 1

export const partBytes = 64 * 1024 * 1024
export const resumes = 6
export const resumeMs = 1000

export function defaultRoot(env: Record<string, string | undefined> = process.env): string {
  return (
    env['NANOEVAL_STORE'] ??
    Path.join(
      env['XDG_DATA_HOME'] ?? Path.join(Os.homedir(), '.local', 'share'),
      'nanoeval',
      'store',
    )
  )
}

export function defaultCache(env: Record<string, string | undefined> = process.env): string {
  return (
    env['NANOEVAL_CACHE'] ??
    Path.join(env['XDG_CACHE_HOME'] ?? Path.join(Os.homedir(), '.cache'), 'nanoeval')
  )
}

export async function digest(file: string): Promise<Eval.Blob> {
  const hash = Crypto.createHash('sha256')
  let bytes = 0
  for await (const chunk of Fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk as Buffer)
    bytes += (chunk as Buffer).length
  }
  return { bytes, digest: hash.digest('hex') }
}

async function place(source: string, target: string): Promise<void> {
  await FsPromises.mkdir(Path.dirname(target), { recursive: true })
  const staged = target + '.' + process.pid + '-' + Crypto.randomBytes(4).toString('hex')
  try {
    await FsPromises.link(source, staged).catch(() => FsPromises.copyFile(source, staged))
    await FsPromises.rename(staged, target)
  } finally {
    await FsPromises.rm(staged, { force: true })
  }
}

export async function lock(root: string, mode: 'exclusive' | 'shared'): Promise<Held> {
  await FsPromises.mkdir(root, { recursive: true })
  const child = spawn(
    'flock',
    [
      ...(mode === 'exclusive' ? ['--exclusive', '--nonblock'] : ['--shared']),
      Path.join(root, 'lock'),
      'sh',
      '-c',
      'echo held && exec cat',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  let errors = ''
  child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()))
  const ended = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
    child.once('error', () => resolve())
  })
  const failure = await new Promise<Error | undefined>((resolve) => {
    child.stdout.once('data', () => resolve(undefined))
    child.once('error', (error) =>
      resolve(new LockError('flock of util-linux did not start: ' + error.message)),
    )
    child.once('close', (code) =>
      resolve(
        code === flockConflict
          ? new LockedError('the store ' + root + ' is held by an import or by a prune')
          : new LockError(
              'the store ' +
                root +
                ' was not locked: ' +
                (errors.trim() || 'flock exited with ' + code),
            ),
      ),
    )
  })
  if (failure) throw failure
  let lost = false
  let released = false
  void ended.then(() => (lost = !released))
  return {
    async release() {
      released = true
      child.stdin.end()
      await ended
      if (lost) throw new LockError('the lock of the store ' + root + ' was lost while it was held')
    },
  }
}

export function directory(root: string): Store {
  const path = (name: string) => Path.join(root, 'sha256', name.slice(0, 2), name)
  const exists = (name: string) =>
    FsPromises.stat(path(name)).then(
      (stat) => stat.isFile(),
      () => false,
    )
  return {
    name: 'directory ' + root,
    async fetch(name, file) {
      if (!(await exists(name))) return false
      await place(path(name), file)
      return true
    },
    has: exists,
    hold: () => lock(root, 'shared'),
    async put(name, file) {
      if (await exists(name)) return
      await place(file, path(name))
      await FsPromises.chmod(path(name), 0o444)
    },
  }
}

export const secretHeader = 'x-nanoeval-store-secret'

export type Served = { close(): Promise<void>; vars: { STORE_SECRET: string; STORE_URL: string } }

export async function serve(root: string): Promise<Served> {
  const secret = Crypto.randomBytes(32).toString('hex')
  const expected = Crypto.createHash('sha256').update(secret).digest()
  const server = Http.createServer((request, response) => {
    const answer = (status: number, error: string) =>
      void response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error }))
    const presented = Crypto.createHash('sha256')
      .update(String(request.headers[secretHeader] ?? ''))
      .digest()
    if (!Crypto.timingSafeEqual(presented, expected))
      return answer(403, 'the store secret is missing or wrong')
    const match = /^\/blobs\/([0-9a-f]{64})$/.exec(request.url ?? '')
    if (!match || request.method !== 'GET') return answer(404, 'no route ' + request.url)
    const file = Path.join(root, 'sha256', match[1]!.slice(0, 2), match[1]!)
    const range = /^bytes=(\d+)-$/.exec(String(request.headers.range ?? ''))
    if (request.headers.range !== undefined && !range)
      return answer(416, 'a blob is read from one offset to its end')
    FsPromises.stat(file).then(
      (stat) => {
        const from = range ? Number(range[1]) : 0
        if (from > stat.size) return answer(416, 'the offset is past the end of the blob')
        response.writeHead(from ? 206 : 200, {
          'accept-ranges': 'bytes',
          'content-length': String(stat.size - from),
          'content-type': 'application/octet-stream',
          ...(from
            ? { 'content-range': 'bytes ' + from + '-' + (stat.size - 1) + '/' + stat.size }
            : {}),
        })
        Fs.createReadStream(file, { start: from }).pipe(response)
      },
      () => answer(404, 'blob not found'),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
    vars: {
      STORE_SECRET: secret,
      STORE_URL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    },
  }
}

export function remote(options: remote.Options): Store {
  const send = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  const base = options.base.replace(/\/+$/, '')
  const call = async (path: string, init: RequestInit, accept: readonly number[] = []) => {
    const response = await send(base + path, {
      ...init,
      headers: {
        ...init.headers,
        ...(options.token ? { authorization: 'Bearer ' + options.token } : {}),
      },
    })
    if (!response.ok && !accept.includes(response.status))
      throw new RequestError(
        (init.method ?? 'GET') +
          ' ' +
          path +
          ' answered ' +
          response.status +
          ': ' +
          (await response.text()).slice(0, 500),
      )
    return response
  }
  return {
    name: 'remote ' + base,
    async fetch(name, file) {
      await FsPromises.mkdir(Path.dirname(file), { recursive: true })
      for (let failures = 0, offset = 0; ; ) {
        try {
          const response = await call(
            '/' + name,
            offset ? { headers: { range: 'bytes=' + offset + '-' } } : {},
            [404],
          )
          if (response.status === 404 || !response.body) {
            await response.body?.cancel()
            return false
          }
          const resumed = offset > 0 && response.status === 206
          await pipeline(
            Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
            Fs.createWriteStream(file, { flags: resumed ? 'a' : 'w' }),
          )
          return true
        } catch (error) {
          if (++failures > resumes) throw error
          offset = await FsPromises.stat(file).then(
            (stat) => stat.size,
            () => 0,
          )
          await new Promise((resolve) =>
            setTimeout(resolve, (options.resumeMs ?? resumeMs) * 2 ** (failures - 1)),
          )
        }
      }
    },
    async has(name) {
      const response = await call('/' + name, { method: 'HEAD' }, [404])
      return response.ok
    },
    hold: async () => ({ release: async () => {} }),
    async put(name, file) {
      const { size } = await FsPromises.stat(file)
      if (size <= partBytes) {
        await call('/' + name, {
          body: (await FsPromises.readFile(file)) as Uint8Array<ArrayBuffer>,
          method: 'PUT',
        })
        return
      }
      const { upload } = (await (
        await call('/' + name + '/uploads', { method: 'POST' })
      ).json()) as { upload: string }
      const handle = await FsPromises.open(file, 'r')
      const parts: { etag: string; part: number }[] = []
      try {
        for (let offset = 0, part = 1; offset < size; offset += partBytes, part++) {
          const buffer = Buffer.alloc(Math.min(partBytes, size - offset))
          await handle.read(buffer, 0, buffer.length, offset)
          parts.push(
            (await (
              await call('/' + name + '/uploads/' + encodeURIComponent(upload) + '/' + part, {
                body: buffer as Uint8Array<ArrayBuffer>,
                method: 'PUT',
              })
            ).json()) as { etag: string; part: number },
          )
        }
      } finally {
        await handle.close()
      }
      await call('/' + name + '/uploads/' + encodeURIComponent(upload), {
        body: JSON.stringify({ parts }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
    },
  }
}

export declare namespace remote {
  type Options = {
    base: string
    fetch?(input: string, init?: RequestInit): Promise<Response>
    resumeMs?: number
    token?: string
  }
}

export async function add(store: Store, file: string): Promise<Eval.Blob> {
  const blob = await digest(file)
  if (!(await store.has(blob.digest))) await store.put(blob.digest, file)
  return blob
}

export async function addBytes(
  store: Store,
  input: { bytes: Uint8Array; scratch: string },
): Promise<Eval.Blob> {
  const name = Crypto.createHash('sha256').update(input.bytes).digest('hex')
  if (!(await store.has(name))) {
    await FsPromises.mkdir(input.scratch, { recursive: true })
    const file = Path.join(
      input.scratch,
      name + '.' + process.pid + '-' + Crypto.randomBytes(4).toString('hex'),
    )
    await FsPromises.writeFile(file, input.bytes)
    try {
      await store.put(name, file)
    } finally {
      await FsPromises.rm(file, { force: true })
    }
  }
  return { bytes: input.bytes.length, digest: name }
}

const fetching = new Map<string, Promise<string>>()

export function ensure(
  stores: readonly Store[],
  input: { blob: Eval.Blob; cache: string },
): Promise<string> {
  const file = Path.join(input.cache, 'blobs', input.blob.digest)
  let pending = fetching.get(file)
  if (!pending) {
    pending = obtain(stores, { blob: input.blob, file }).finally(() => fetching.delete(file))
    fetching.set(file, pending)
  }
  return pending
}

async function obtain(
  stores: readonly Store[],
  input: { blob: Eval.Blob; file: string },
): Promise<string> {
  const file = input.file
  const now = new Date()
  const present = await FsPromises.utimes(file, now, now).then(
    () => true,
    () => false,
  )
  if (present) return file
  const staged = file + '.' + process.pid + '-' + Crypto.randomBytes(4).toString('hex')
  try {
    let found: Store | undefined
    for (const store of stores)
      if (await store.fetch(input.blob.digest, staged)) {
        found = store
        break
      }
    if (!found)
      throw new MissingError(
        'no store holds the blob ' +
          input.blob.digest +
          ': asked ' +
          stores.map((store) => store.name).join(', '),
      )
    const actual = await digest(staged)
    if (actual.digest !== input.blob.digest)
      throw new DigestError(
        'the blob ' +
          input.blob.digest +
          ' from the ' +
          found.name +
          ' store hashes to ' +
          actual.digest,
      )
    await FsPromises.rename(staged, file)
  } finally {
    await FsPromises.rm(staged, { force: true })
  }
  return file
}
