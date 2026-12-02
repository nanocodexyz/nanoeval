export type Capacity = {
  cpus?: number
  freeDiskMb?: number
  memoryMb: number
  slots: number
}

export type Load = {
  cpus?: number
  disk?: Offer['disk']
  freeDiskMb?: number
  memoryMb: number
  running: number
  starting?: number
}

export type Offer = {
  capacityMb: number
  cpus?: { capacity: number; free: number }
  disk?: { cached: readonly string[]; freeMb: number }
  memoryMb: number
  slots: number
}

export type Disk = { bytes: number; digest: string; storageMb: number }

export type Sizes = { ratio?: number; unpackedMb: ReadonlyMap<string, number> }

export function unpackedMb(disk: Disk, sizes: Sizes): number {
  const measured = sizes.unpackedMb.get(disk.digest)
  if (measured !== undefined) return measured
  if (sizes.ratio === undefined) return disk.storageMb
  return Math.min(disk.storageMb, Math.ceil((disk.bytes * sizes.ratio) / 2 ** 20))
}

export function ratio(
  measured: readonly { bytes: number; unpackedMb: number }[],
): number | undefined {
  const ratios = measured
    .filter((entry) => entry.bytes > 0)
    .map((entry) => (entry.unpackedMb * 2 ** 20) / entry.bytes)
  return ratios.length ? Math.max(...ratios) : undefined
}

export function diskMb(input: {
  cached?: readonly string[]
  disks: readonly Disk[]
  sizes: Sizes
  writesMb: number
}): number {
  const seen = new Set(input.cached ?? [])
  let total = input.writesMb
  for (const disk of input.disks) {
    if (seen.has(disk.digest)) continue
    seen.add(disk.digest)
    total += unpackedMb(disk, input.sizes) + Math.ceil(disk.bytes / 2 ** 20)
  }
  return total
}

export type Life = {
  endsAt: number
  startedAt: number
}

export type Share = {
  holders: number
  otherSec: number
  runners: number
  wholeSec: number
}

export const cpusPerThread = 1

export const hostUtilization = 0.8

export const slotsPerThread = 2

export function clamp(requestedMemoryMb: number, capacity: Pick<Capacity, 'memoryMb'>): number {
  return Math.min(requestedMemoryMb, capacity.memoryMb)
}

export function alone(input: {
  availableMb: number | undefined
  capacityMb: number
  requestedMb: number
}): number {
  if (input.requestedMb <= input.capacityMb || input.availableMb === undefined)
    return Math.min(input.requestedMb, input.capacityMb)
  return Math.min(input.requestedMb, Math.max(input.capacityMb, input.availableMb))
}

export function held(
  rows: readonly { memoryMb: number; starting: boolean }[],
  machine?: { availableMb: number; memoryMb: number },
): number {
  const declared = (list: typeof rows) => list.reduce((total, row) => total + row.memoryMb, 0)
  if (!machine || !rows.length) return declared(rows)
  return (
    Math.max(0, machine.memoryMb - machine.availableMb) +
    declared(rows.filter((row) => row.starting))
  )
}

export function admits(load: Load, capacity: Capacity, requestedMemoryMb: number): boolean {
  return (
    load.running < capacity.slots &&
    load.memoryMb + clamp(requestedMemoryMb, capacity) <= capacity.memoryMb &&
    (capacity.freeDiskMb === undefined ||
      (!load.starting && (load.freeDiskMb ?? 0) >= capacity.freeDiskMb))
  )
}

export function place<S extends { load: Load; capacity: Capacity }>(
  sandboxes: readonly S[],
  requestedMemoryMb: number,
): S | undefined {
  return sandboxes.find((sandbox) => admits(sandbox.load, sandbox.capacity, requestedMemoryMb))
}

export function starved(load: Load, capacity: Capacity): boolean {
  return (
    capacity.freeDiskMb !== undefined &&
    !load.running &&
    (load.freeDiskMb ?? 0) < capacity.freeDiskMb
  )
}

export function offer(load: Load, capacity: Capacity): Offer {
  const blocked =
    capacity.freeDiskMb !== undefined &&
    (Boolean(load.starting) || (load.freeDiskMb ?? 0) < capacity.freeDiskMb)
  const cpus =
    capacity.cpus === undefined
      ? undefined
      : { capacity: capacity.cpus, free: Math.max(0, capacity.cpus - (load.cpus ?? 0)) }
  const free = Math.min(
    Math.max(0, capacity.slots - load.running),
    cpus ? Math.ceil(cpus.free) : Infinity,
  )
  return {
    capacityMb: capacity.memoryMb,
    ...(cpus ? { cpus } : {}),
    ...(load.disk ? { disk: load.disk } : {}),
    memoryMb: Math.max(0, capacity.memoryMb - load.memoryMb),
    slots: blocked ? 0 : capacity.freeDiskMb === undefined ? free : Math.min(free, 1),
  }
}

export function fits(input: {
  life: Life | undefined
  now: number
  rowSec: number
  setupSec: number
}): boolean {
  const { life } = input
  if (!life) return true
  if (input.now + input.rowSec * 1000 <= life.endsAt) return true
  return (
    life.startedAt + input.rowSec * 1000 > life.endsAt &&
    input.now - life.startedAt <= input.setupSec * 1000
  )
}

export function sandboxEnd(
  sandbox: { createdAt: number; expiresAt: number | null; paidUntil: number | null },
  extension: { longestSec?: number; renews: boolean },
): number | null {
  if (sandbox.paidUntil === null) return sandbox.expiresAt
  if (!extension.renews) return Math.min(sandbox.paidUntil, sandbox.expiresAt ?? Infinity)
  if (extension.longestSec === undefined) return sandbox.expiresAt
  return Math.max(sandbox.expiresAt ?? 0, sandbox.createdAt + extension.longestSec * 1000)
}

export function outlives(life: Life, rowSec: number): boolean {
  return life.startedAt + rowSec * 1000 > life.endsAt
}

export function wholeFirst(share: Share): boolean {
  const total = share.wholeSec + share.otherSec
  return total > 0 && share.holders < Math.ceil((share.runners * share.wholeSec) / total)
}

export function fill<T>(
  candidates: readonly {
    cpus: number
    diskMb?: number
    item: T
    memoryMb: number
    slots?: number
  }[],
  offered: Offer & { wholeLast?: boolean },
): T[] {
  const chosen: T[] = []
  let cpus = offered.cpus?.free ?? 0
  let diskMb = offered.disk?.freeMb ?? Infinity
  let memoryMb = offered.memoryMb
  let slots = 0
  const idle = offered.memoryMb >= offered.capacityMb
  const whole = (candidate: { memoryMb: number }) => candidate.memoryMb >= offered.capacityMb
  const rest = candidates.filter((candidate) => !whole(candidate))
  const ordered =
    offered.memoryMb >= offered.capacityMb
      ? offered.wholeLast
        ? [...rest, ...candidates.filter(whole)]
        : [...candidates.filter(whole), ...rest]
      : candidates
  for (const candidate of ordered) {
    if (slots >= offered.slots) break
    const weight = Math.max(1, candidate.slots ?? 1)
    const alone = weight > offered.slots && idle && !chosen.length && offered.slots > 0
    if (slots + weight > offered.slots && !alone) continue
    const needed = Math.min(candidate.memoryMb * weight, offered.capacityMb)
    if (needed > memoryMb) continue
    const threads = offered.cpus ? Math.min(candidate.cpus * weight, offered.cpus.capacity) : 0
    if (threads > cpus) continue
    const disk = offered.disk ? (candidate.diskMb ?? 0) : 0
    if (disk > diskMb && !(idle && !chosen.length)) continue
    diskMb -= disk
    cpus -= threads
    memoryMb -= needed
    slots += alone ? offered.slots : weight
    chosen.push(candidate.item)
  }
  return chosen
}
