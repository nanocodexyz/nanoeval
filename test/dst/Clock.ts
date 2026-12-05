type Entry = {
  at: number
  callback: () => void
  cancelled: boolean
  id: number
  intervalMs: number | undefined
  kind: 'alarm' | 'timer'
  seq: number
}

export type Clock = {
  advance(ms: number): Promise<void>
  cancel(id: number): void
  drain(rounds?: number): Promise<void>
  install(): () => void
  nextAt(): number | undefined
  now(): number
  pending(): number
  runUntil(
    done: () => boolean,
    options?: { maxMs?: number; maxSteps?: number; onStep?: () => Promise<void> | void },
  ): Promise<boolean>
  schedule(at: number, options: { callback: () => void; kind?: 'alarm' | 'timer' }): number
  step(): Promise<boolean>
}

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const realSetImmediate = globalThis.setImmediate
const realDateNow = Date.now

export function create(startMs = 1_700_000_000_000): Clock {
  let current = startMs
  let nextId = 1
  let nextSeq = 1
  const queue: Entry[] = []
  const byId = new Map<number, Entry>()

  const push = (entry: Entry): number => {
    byId.set(entry.id, entry)
    let index = queue.length
    while (index > 0) {
      const prev = queue[index - 1]!
      if (prev.at < entry.at || (prev.at === entry.at && prev.seq < entry.seq)) break
      index--
    }
    queue.splice(index, 0, entry)
    return entry.id
  }

  const popNext = (): Entry | undefined => {
    while (queue.length > 0) {
      const head = queue.shift()!
      if (head.cancelled) continue
      byId.delete(head.id)
      return head
    }
    return undefined
  }

  const peekNext = (): Entry | undefined => {
    while (queue.length > 0 && queue[0]!.cancelled) queue.shift()
    return queue[0]
  }

  const cancel = (id: number): void => {
    const entry = byId.get(id)
    if (!entry) return
    entry.cancelled = true
    byId.delete(id)
  }

  const schedule = (
    at: number,
    options: { callback: () => void; intervalMs?: number; kind?: 'alarm' | 'timer' },
  ): number =>
    push({
      at: Math.max(current, Math.floor(at)),
      callback: options.callback,
      cancelled: false,
      id: nextId++,
      intervalMs: options.intervalMs,
      kind: options.kind ?? 'timer',
      seq: nextSeq++,
    })

  const drain = async (rounds = 12): Promise<void> => {
    for (let round = 0; round < rounds; round++) {
      await new Promise<void>((resolve) => queueMicrotask(resolve))
    }
    for (let tick = 0; tick < 4; tick++) {
      await new Promise<void>((resolve) => realSetImmediate(resolve))
      for (let round = 0; round < 4; round++) {
        await new Promise<void>((resolve) => queueMicrotask(resolve))
      }
    }
  }

  const fire = async (entry: Entry): Promise<void> => {
    if (entry.at > current) current = entry.at
    if (entry.intervalMs !== undefined) {
      push({
        at: current + entry.intervalMs,
        callback: entry.callback,
        cancelled: false,
        id: entry.id,
        intervalMs: entry.intervalMs,
        kind: entry.kind,
        seq: nextSeq++,
      })
    }
    entry.callback()
    await drain()
  }

  const step = async (): Promise<boolean> => {
    await drain()
    const next = popNext()
    if (!next) return false
    await fire(next)
    return true
  }

  const advance = async (ms: number): Promise<void> => {
    const target = current + Math.max(0, Math.floor(ms))
    await drain()
    for (;;) {
      const next = peekNext()
      if (!next || next.at > target) break
      const entry = popNext()!
      await fire(entry)
    }
    if (target > current) current = target
    await drain()
  }

  const runUntil = async (
    done: () => boolean,
    options: { maxMs?: number; maxSteps?: number; onStep?: () => Promise<void> | void } = {},
  ): Promise<boolean> => {
    const maxAt = current + (options.maxMs ?? 3_600_000)
    const maxSteps = options.maxSteps ?? 100_000
    let idleYields = 0
    await drain()
    for (let count = 0; count < maxSteps; count++) {
      if (done()) return true
      const next = peekNext()
      if (!next || next.at > maxAt) {
        if (options.onStep) {
          await options.onStep()
          await drain()
          if (done()) return true
        }
        const refreshed = peekNext()
        if (!refreshed || refreshed.at > maxAt) {
          if (idleYields < 30) {
            idleYields++
            await new Promise<void>((resolve) =>
              idleYields <= 10 ? realSetImmediate(resolve) : realSetTimeout(resolve, 1),
            )
            await drain()
            continue
          }
          return done()
        }
      }
      idleYields = 0
      const entry = popNext()
      if (!entry) return done()
      await fire(entry)
      if (options.onStep) {
        await options.onStep()
        await drain()
      }
    }
    return done()
  }

  const install = (): (() => void) => {
    Date.now = () => current
    const handle = (id: number) => ({
      hasRef: () => false,
      id,
      ref() {
        return this
      },
      refresh() {
        return this
      },
      [Symbol.toPrimitive]: () => id,
      unref() {
        return this
      },
    })
    const timerId = (value: unknown): number | undefined => {
      if (typeof value === 'number') return value
      if (typeof value === 'object' && value !== null && 'id' in value) {
        const id = (value as { id?: unknown }).id
        if (typeof id === 'number') return id
      }
      return undefined
    }
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const ms = typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? delay : 0
      return handle(
        schedule(current + ms, {
          callback: () => fn(...args),
          kind: 'timer',
        }),
      ) as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      const resolved = timerId(id)
      if (resolved !== undefined) cancel(resolved)
    }) as typeof clearTimeout
    globalThis.setInterval = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const ms = typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? delay : 1
      return handle(
        schedule(current + ms, {
          callback: () => fn(...args),
          intervalMs: ms,
          kind: 'timer',
        }),
      ) as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval
    globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
      const resolved = timerId(id)
      if (resolved !== undefined) cancel(resolved)
    }) as typeof clearInterval

    return () => {
      Date.now = realDateNow
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
    }
  }

  return {
    advance,
    cancel,
    drain,
    install,
    nextAt: () => peekNext()?.at,
    now: () => current,
    pending: () => byId.size,
    runUntil,
    schedule,
    step,
  }
}
