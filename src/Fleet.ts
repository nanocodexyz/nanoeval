export type Need = { cpus: number; diskMb: number; memoryMb: number; sec: number; slots: number }

export type Shape = {
  cpus: number
  diskMb: number
  memoryMb: number
  slots: number
  template: string
  usdPerSec: number
}

export type Plan = {
  rows: Record<string, number>
  sandboxes: Record<string, number>
  shortestSec: Record<string, number>
  unfit: number
}

export type Opened = {
  backend: string
  capable: boolean
  inFlight: boolean
  refused: string | null
  template: string
}

export function refused(opened: readonly Opened[], backend: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const sandbox of opened)
    if (sandbox.backend === backend && sandbox.refused !== null)
      found.set(sandbox.template, sandbox.refused)
  for (const sandbox of opened)
    if (sandbox.backend === backend && sandbox.capable) found.delete(sandbox.template)
  return found
}

export function room(
  opened: readonly Opened[],
  input: { backend: string; template: string },
): number {
  const same = opened.filter(
    (sandbox) => sandbox.backend === input.backend && sandbox.template === input.template,
  )
  if (same.some((sandbox) => sandbox.capable)) return Infinity
  if (refused(same, input.backend).has(input.template)) return 0
  return same.some((sandbox) => sandbox.inFlight) ? 0 : 1
}

export function lasting(
  needs: readonly Need[],
  reachSec: number,
): { kept: Need[]; outlived: Need[] } {
  return {
    kept: needs.filter((need) => need.sec <= reachSec),
    outlived: needs.filter((need) => need.sec > reachSec),
  }
}

export function per(need: Need, shape: Shape): number {
  if (need.memoryMb > shape.memoryMb || need.diskMb > shape.diskMb || shape.slots < 1) return 0
  const cpus = Math.min(need.cpus, shape.cpus)
  return Math.max(
    0,
    Math.min(
      need.memoryMb > 0 ? Math.floor(shape.memoryMb / need.memoryMb) : Infinity,
      cpus > 0 ? Math.floor(shape.cpus / cpus) : Infinity,
      need.diskMb > 0 ? Math.floor(shape.diskMb / need.diskMb) : Infinity,
      Math.floor(shape.slots / Math.max(1, Math.min(need.slots, shape.slots))),
    ),
  )
}

export function choose(
  need: Need,
  shapes: readonly Shape[],
  budgetUsd = Infinity,
): Shape | undefined {
  let best: { shape: Shape; usd: number } | undefined
  for (const shape of shapes) {
    const fits = per(need, shape)
    if (fits < 1 || shape.usdPerSec * need.sec > budgetUsd) continue
    const usd = shape.usdPerSec / fits
    if (!best || usd < best.usd || (usd === best.usd && shape.usdPerSec < best.shape.usdPerSec))
      best = { shape, usd }
  }
  return best?.shape
}

export function plan(needs: readonly Need[], shapes: readonly Shape[], budgetUsd = Infinity): Plan {
  const chosen = new Map<string, Need[]>()
  let unfit = 0
  for (const need of needs) {
    const shape = choose(need, shapes, budgetUsd)
    if (!shape) unfit++
    else chosen.set(shape.template, [...(chosen.get(shape.template) ?? []), need])
  }
  const rows: Record<string, number> = {}
  const sandboxes: Record<string, number> = {}
  const shortestSec: Record<string, number> = {}
  for (const shape of shapes) {
    const placed = chosen.get(shape.template)
    if (!placed) continue
    rows[shape.template] = placed.length
    sandboxes[shape.template] = pack(placed, shape)
    shortestSec[shape.template] = Math.min(...placed.map((need) => need.sec))
  }
  return { rows, sandboxes, shortestSec, unfit }
}

export function pack(needs: readonly Need[], shape: Shape): number {
  const bins: Omit<Need, 'sec'>[] = []
  const ordered = [...needs].sort(
    (left, right) => right.memoryMb - left.memoryMb || right.diskMb - left.diskMb,
  )
  for (const need of ordered) {
    const cpus = Math.min(need.cpus, shape.cpus)
    const slots = Math.max(1, Math.min(need.slots, shape.slots))
    const bin = bins.find(
      (open) =>
        open.memoryMb >= need.memoryMb &&
        open.cpus >= cpus &&
        open.diskMb >= need.diskMb &&
        open.slots >= slots,
    )
    const target =
      bin ??
      bins[
        bins.push({
          cpus: shape.cpus,
          diskMb: shape.diskMb,
          memoryMb: shape.memoryMb,
          slots: shape.slots,
        }) - 1
      ]!
    target.cpus -= cpus
    target.diskMb -= need.diskMb
    target.memoryMb -= need.memoryMb
    target.slots -= slots
  }
  return bins.length
}
