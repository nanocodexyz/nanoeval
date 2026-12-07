import * as Bytes from './internal/Bytes.ts'

export class PathError extends Error {
  override name = 'Tar.PathError'
}

export type Entry = {
  data: Uint8Array
  executable?: boolean
  mode?: number
  path: string
}

const block = 512

export function pack(entries: readonly Entry[]): Uint8Array {
  const chunks: Uint8Array[] = []
  for (const entry of [...entries].sort((left, right) => (left.path < right.path ? -1 : 1))) {
    const parts = split(entry.path)
    if (!parts) {
      const records = Bytes.fromText(paxRecord('path', entry.path))
      chunks.push(header(records.length, { name: '././@PaxHeader', prefix: '' }, { type: 'x' }))
      chunks.push(records, padding(records.length))
    }
    chunks.push(
      header(entry.data.length, parts ?? { name: shortened(entry.path), prefix: '' }, {
        executable: entry.executable,
        mode: entry.mode,
        type: '0',
      }),
    )
    chunks.push(entry.data, padding(entry.data.length))
  }
  chunks.push(new Uint8Array(block * 2))

  const archive = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    archive.set(chunk, offset)
    offset += chunk.length
  }
  return archive
}

export function unpack(archive: Uint8Array): Entry[] {
  const entries: Entry[] = []
  const text = (offset: number, length: number) => {
    const field = archive.subarray(offset, offset + length)
    const end = field.indexOf(0)
    return Bytes.toText(end === -1 ? field : field.subarray(0, end))
  }
  let long: string | undefined
  for (let offset = 0; offset + block <= archive.length; ) {
    if (archive.subarray(offset, offset + block).every((byte) => byte === 0)) break
    if (archive[offset + 124]! & 0x80)
      throw new PathError('the archive holds an entry too large for an octal size')
    const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(archive[offset + 156]!)
    const data = archive.subarray(offset + block, offset + block + size)
    if (!Number.isSafeInteger(size) || data.length !== size)
      throw new PathError('the archive is truncated')
    const prefix = text(offset + 345, 155)
    const path = long ?? (prefix ? prefix + '/' : '') + text(offset, 100)
    const mode = Number.parseInt(text(offset + 100, 8).trim() || '0', 8)
    offset += block + Math.ceil(size / block) * block

    if (type === 'x') {
      long = paxPath(Bytes.toText(data)) ?? long
      continue
    }
    if (type === 'L') {
      const end = data.indexOf(0)
      long = Bytes.toText(end === -1 ? data : data.subarray(0, end))
      continue
    }
    long = undefined
    if (type === 'g' || type === '5') continue
    if (type !== '0' && type !== '\0')
      throw new PathError(path + ' is neither a file nor a directory')
    const clean = path.replace(/^(\.\/)+/, '')
    relative(clean)
    const executable = (mode & 0o111) !== 0
    const perm = mode & 0o777
    entries.push({
      data: data.slice(),
      executable,
      ...(perm === (executable ? 0o755 : 0o644) ? {} : { mode: perm }),
      path: clean,
    })
  }
  return entries
}

class StreamReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly chunks: Uint8Array[] = []
  private headOffset = 0
  private available = 0
  private done = false

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader()
  }

  private async fill(needed: number): Promise<boolean> {
    while (this.available < needed && !this.done) {
      const { done, value } = await this.reader.read()
      if (done) {
        this.done = true
        break
      }
      if (value && value.byteLength > 0) {
        this.chunks.push(value)
        this.available += value.byteLength
      }
    }
    return this.available >= needed
  }

  async readExact(length: number, allowCleanEof = false): Promise<Uint8Array | null> {
    if (length === 0) return new Uint8Array(0)
    const ok = await this.fill(length)
    if (!ok) {
      if (allowCleanEof && this.available === 0) return null
      throw new PathError('the archive is truncated')
    }
    const first = this.chunks[0]!
    if (first.byteLength - this.headOffset >= length) {
      const slice = first.subarray(this.headOffset, this.headOffset + length).slice()
      this.headOffset += length
      this.available -= length
      if (this.headOffset === first.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
      return slice
    }
    const out = new Uint8Array(length)
    let written = 0
    while (written < length) {
      const chunk = this.chunks[0]!
      const take = Math.min(length - written, chunk.byteLength - this.headOffset)
      out.set(chunk.subarray(this.headOffset, this.headOffset + take), written)
      written += take
      this.headOffset += take
      this.available -= take
      if (this.headOffset === chunk.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
    }
    return out
  }

  async skipExact(length: number): Promise<void> {
    let remaining = length
    while (remaining > 0) {
      if (this.available === 0) {
        const ok = await this.fill(1)
        if (!ok) throw new PathError('the archive is truncated')
      }
      const chunk = this.chunks[0]!
      const take = Math.min(remaining, chunk.byteLength - this.headOffset)
      remaining -= take
      this.headOffset += take
      this.available -= take
      if (this.headOffset === chunk.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
    }
  }

  async close(): Promise<void> {
    try {
      if (!this.done) await this.reader.cancel()
    } catch {
      // ignore stream cancel errors on cleanup
    } finally {
      this.reader.releaseLock()
    }
  }
}

export async function unpackStream(
  stream: ReadableStream<Uint8Array>,
  onEntry: (entry: Entry) => Promise<void> | void,
  options?: { filter?: (path: string) => boolean },
): Promise<void> {
  const reader = new StreamReader(stream)
  const fieldText = (hdr: Uint8Array, offset: number, length: number) => {
    const field = hdr.subarray(offset, offset + length)
    const end = field.indexOf(0)
    return Bytes.toText(end === -1 ? field : field.subarray(0, end))
  }
  let long: string | undefined
  try {
    for (;;) {
      const hdr = await reader.readExact(block, true)
      if (!hdr) break
      if (hdr.every((byte) => byte === 0)) break
      if (hdr[124]! & 0x80)
        throw new PathError('the archive holds an entry too large for an octal size')
      const size = Number.parseInt(fieldText(hdr, 124, 12).trim() || '0', 8)
      if (!Number.isSafeInteger(size) || size < 0) throw new PathError('the archive is truncated')
      const type = String.fromCharCode(hdr[156]!)
      const prefix = fieldText(hdr, 345, 155)
      const path = long ?? (prefix ? prefix + '/' : '') + fieldText(hdr, 0, 100)
      const mode = Number.parseInt(fieldText(hdr, 100, 8).trim() || '0', 8)
      const padded = Math.ceil(size / block) * block
      const pad = padded - size

      if (type === 'x') {
        const data = (await reader.readExact(size))!
        if (pad > 0) await reader.skipExact(pad)
        long = paxPath(Bytes.toText(data)) ?? long
        continue
      }
      if (type === 'L') {
        const data = (await reader.readExact(size))!
        if (pad > 0) await reader.skipExact(pad)
        const end = data.indexOf(0)
        long = Bytes.toText(end === -1 ? data : data.subarray(0, end))
        continue
      }
      long = undefined
      if (type === 'g' || type === '5') {
        if (padded > 0) await reader.skipExact(padded)
        continue
      }
      if (type !== '0' && type !== '\0')
        throw new PathError(path + ' is neither a file nor a directory')
      const clean = path.replace(/^(\.\/)+/, '')
      relative(clean)
      if (options?.filter && !options.filter(clean)) {
        if (padded > 0) await reader.skipExact(padded)
        continue
      }
      const data = (await reader.readExact(size))!
      if (pad > 0) await reader.skipExact(pad)
      const executable = (mode & 0o111) !== 0
      const perm = mode & 0o777
      await onEntry({
        data,
        executable,
        ...(perm === (executable ? 0o755 : 0o644) ? {} : { mode: perm }),
        path: clean,
      })
    }
  } finally {
    await reader.close()
  }
}

function paxPath(records: string): string | undefined {
  let path: string | undefined
  for (let rest = records; rest; ) {
    const space = rest.indexOf(' ')
    const length = Number.parseInt(rest.slice(0, space), 10)
    if (space === -1 || !Number.isSafeInteger(length) || length <= space)
      throw new PathError('the archive holds a malformed pax header')
    const encoded = Bytes.fromText(rest)
    const record = Bytes.toText(encoded.subarray(space + 1, length - 1))
    if (record.startsWith('path=')) path = record.slice('path='.length)
    rest = Bytes.toText(encoded.subarray(length))
  }
  return path
}

function header(
  size: number,
  parts: { name: string; prefix: string },
  options: { executable?: boolean | undefined; mode?: number | undefined; type: '0' | 'x' },
): Uint8Array {
  const bytes = new Uint8Array(block)
  const field = (text: string, offset: number, length: number) => {
    const encoded = Bytes.fromText(text)
    if (encoded.length > length) throw new PathError(parts.name + ' does not fit a ustar header')
    bytes.set(encoded, offset)
  }
  const octal = (value: number, offset: number, length: number) =>
    field(value.toString(8).padStart(length - 1, '0'), offset, length - 1)

  field(parts.name, 0, 100)
  octal(options.mode ?? (options.executable ? 0o755 : 0o644), 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(size, 124, 12)
  octal(0, 136, 12)
  bytes.fill(0x20, 148, 156)
  bytes[156] = options.type.charCodeAt(0)
  field('ustar', 257, 6)
  field('00', 263, 2)
  field(parts.prefix, 345, 155)

  let sum = 0
  for (const byte of bytes) sum += byte
  field(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return bytes
}

function padding(size: number): Uint8Array {
  return new Uint8Array((block - (size % block)) % block)
}

function paxRecord(key: string, value: string): string {
  const body = ' ' + key + '=' + value + '\n'
  const size = Bytes.fromText(body).length
  let digits = String(size).length
  while (String(size + digits).length !== digits) digits += 1
  return String(size + digits) + body
}

function shortened(path: string): string {
  let name = path.slice(path.lastIndexOf('/') + 1)
  while (Bytes.fromText(name).length > 100) name = name.slice(0, -1)
  return name
}

function relative(path: string): void {
  if (!path || path.startsWith('/') || path.split('/').some((part) => !part || part === '..'))
    throw new PathError(path + ' is not a relative path inside the archive')
}

function split(path: string): { name: string; prefix: string } | undefined {
  relative(path)
  if (Bytes.fromText(path).length <= 100) return { name: path, prefix: '' }

  for (let index = path.indexOf('/'); index !== -1; index = path.indexOf('/', index + 1)) {
    const prefix = path.slice(0, index)
    const name = path.slice(index + 1)
    if (Bytes.fromText(prefix).length <= 155 && Bytes.fromText(name).length <= 100)
      return { name, prefix }
  }
  return undefined
}
