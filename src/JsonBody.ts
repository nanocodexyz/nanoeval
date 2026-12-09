const decoder = new TextDecoder()
const encoder = new TextEncoder()

export type Span = { end: number; start: number }

export type Scan = {
  duplicates: Set<string>
  empty: boolean
  fields: Map<string, Span>
  openBrace: number
}

function isWs(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function skipWs(bytes: Uint8Array, pos: number): number {
  const len = bytes.length
  while (pos < len && isWs(bytes[pos]!)) pos++
  return pos
}

function skipString(bytes: Uint8Array, pos: number): number {
  const len = bytes.length
  pos++ // opening quote
  while (pos < len) {
    const byte = bytes[pos]!
    if (byte === 0x22) return pos + 1
    if (byte === 0x5c) {
      pos += 2
      if (pos > len) return -1
      continue
    }
    pos++
  }
  return -1
}

function skipValue(bytes: Uint8Array, pos: number): number {
  const len = bytes.length
  if (pos >= len) return -1
  const first = bytes[pos]!
  if (first === 0x22) return skipString(bytes, pos)
  if (first === 0x7b || first === 0x5b) {
    let depth = 1
    pos++
    while (pos < len && depth > 0) {
      const byte = bytes[pos]!
      if (byte === 0x22) {
        pos = skipString(bytes, pos)
        if (pos < 0) return -1
        continue
      }
      if (byte === 0x7b || byte === 0x5b) depth++
      else if (byte === 0x7d || byte === 0x5d) depth--
      pos++
    }
    return depth === 0 ? pos : -1
  }
  const start = pos
  while (pos < len) {
    const byte = bytes[pos]!
    if (isWs(byte) || byte === 0x2c || byte === 0x7d || byte === 0x5d) break
    pos++
  }
  return pos > start ? pos : -1
}

function decodeKey(
  bytes: Uint8Array,
  start: number,
  end: number,
  maxKeyLen: number,
): string | undefined {
  const innerStart = start + 1
  const innerEnd = end - 1
  let hasEscape = false
  for (let i = innerStart; i < innerEnd; i++) {
    if (bytes[i] === 0x5c) {
      hasEscape = true
      break
    }
  }
  if (!hasEscape) {
    if (innerEnd - innerStart > maxKeyLen) return undefined
    return decoder.decode(bytes.subarray(innerStart, innerEnd))
  }
  if (innerEnd - innerStart > maxKeyLen * 6) return undefined
  try {
    const parsed = JSON.parse(decoder.decode(bytes.subarray(start, end))) as unknown
    return typeof parsed === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Scan top-level fields of a UTF-8 JSON object without decoding or parsing
 * skipped values (such as multi-megabyte `messages` or `input` arrays).
 */
export function scanTopLevel(bytes: Uint8Array, wanted: ReadonlySet<string>): Scan | undefined {
  const len = bytes.length
  let pos = skipWs(bytes, 0)
  if (pos >= len || bytes[pos] !== 0x7b) return undefined
  const openBrace = pos
  pos = skipWs(bytes, pos + 1)
  const fields = new Map<string, Span>()
  const duplicates = new Set<string>()
  if (pos < len && bytes[pos] === 0x7d) {
    pos = skipWs(bytes, pos + 1)
    return pos === len ? { duplicates, empty: true, fields, openBrace } : undefined
  }
  let maxKeyLen = 0
  for (const name of wanted) if (name.length > maxKeyLen) maxKeyLen = name.length
  for (;;) {
    if (pos >= len || bytes[pos] !== 0x22) return undefined
    const keyStart = pos
    const keyEnd = skipString(bytes, keyStart)
    if (keyEnd < 0) return undefined
    const key = decodeKey(bytes, keyStart, keyEnd, maxKeyLen)
    pos = skipWs(bytes, keyEnd)
    if (pos >= len || bytes[pos] !== 0x3a) return undefined
    pos = skipWs(bytes, pos + 1)
    const valueStart = pos
    const valueEnd = skipValue(bytes, valueStart)
    if (valueEnd < 0) return undefined
    if (key !== undefined && wanted.has(key)) {
      if (fields.has(key)) duplicates.add(key)
      fields.set(key, { end: valueEnd, start: valueStart })
    }
    pos = skipWs(bytes, valueEnd)
    if (pos >= len) return undefined
    const sep = bytes[pos]!
    if (sep === 0x2c) {
      pos = skipWs(bytes, pos + 1)
      continue
    }
    if (sep === 0x7d) {
      pos = skipWs(bytes, pos + 1)
      return pos === len ? { duplicates, empty: false, fields, openBrace } : undefined
    }
    return undefined
  }
}

export function parseSpan<T = unknown>(bytes: Uint8Array, span: Span): T {
  return JSON.parse(decoder.decode(bytes.subarray(span.start, span.end))) as T
}

export function replaceSpan(bytes: Uint8Array, span: Span, replacement: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(bytes.byteLength - (span.end - span.start) + replacement.byteLength)
  out.set(bytes.subarray(0, span.start), 0)
  out.set(replacement, span.start)
  out.set(bytes.subarray(span.end), span.start + replacement.byteLength)
  return out.buffer
}

export function insertField(
  bytes: Uint8Array,
  scan: Scan,
  name: string,
  valueJson: Uint8Array,
): ArrayBuffer {
  const prefix = encoder.encode(JSON.stringify(name) + ':')
  const comma = scan.empty ? 0 : 1
  const at = scan.openBrace + 1
  const added = prefix.byteLength + valueJson.byteLength + comma
  const out = new Uint8Array(bytes.byteLength + added)
  out.set(bytes.subarray(0, at), 0)
  out.set(prefix, at)
  out.set(valueJson, at + prefix.byteLength)
  if (comma) out[at + prefix.byteLength + valueJson.byteLength] = 0x2c
  out.set(bytes.subarray(at), at + added)
  return out.buffer
}
