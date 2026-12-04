export type Prng = {
  bool(probability?: number): boolean
  bytes(length: number): Uint8Array
  int(min: number, max: number): number
  next(): number
  pick<T>(items: readonly T[]): T
  readonly seed: number
  shuffle<T>(items: readonly T[]): T[]
  uuid(): string
}

export function create(seed: number): Prng {
  let state = seed >>> 0
  if (state === 0) state = 0x9e3779b9
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return (value ^ (value >>> 14)) >>> 0
  }
  const next = (): number => nextUint32() / 0x1_0000_0000
  const int = (min: number, max: number): number => {
    if (max <= min) return min
    return min + (nextUint32() % (max - min + 1))
  }
  const bool = (probability = 0.5): boolean => next() < probability
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!
  const shuffle = <T>(items: readonly T[]): T[] => {
    const copy = [...items]
    for (let index = copy.length - 1; index > 0; index--) {
      const swap = int(0, index)
      const held = copy[index]!
      copy[index] = copy[swap]!
      copy[swap] = held
    }
    return copy
  }
  const bytes = (length: number): Uint8Array => {
    const out = new Uint8Array(length)
    for (let index = 0; index < length; index++) out[index] = nextUint32() & 0xff
    return out
  }
  const uuid = (): string => {
    const raw = bytes(16)
    raw[6] = (raw[6]! & 0x0f) | 0x40
    raw[8] = (raw[8]! & 0x3f) | 0x80
    const hex = Array.from(raw, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return (
      hex.slice(0, 8) +
      '-' +
      hex.slice(8, 12) +
      '-' +
      hex.slice(12, 16) +
      '-' +
      hex.slice(16, 20) +
      '-' +
      hex.slice(20)
    )
  }
  return { bool, bytes, int, next, pick, seed, shuffle, uuid }
}
