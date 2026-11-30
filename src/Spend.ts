export type Claim = { attempt: string; endedAt: number | null; claimedAt: number; runner: number }

export type Paid = { sandbox: number; usd: number }

export type Shares = { attempts: Record<string, number>; tiedUsd: number }

export function sandboxes(input: {
  claims: readonly Claim[]
  now: number
  paid: readonly Paid[]
  sandboxOf: ReadonlyMap<number, number>
}): Shares {
  const spent = new Map<number, number>()
  for (const entry of input.paid)
    spent.set(entry.sandbox, (spent.get(entry.sandbox) ?? 0) + entry.usd)
  const held = new Map<number, { attempt: string; ms: number }[]>()
  for (const claim of input.claims) {
    const sandbox = input.sandboxOf.get(claim.runner)
    if (sandbox === undefined || !spent.has(sandbox)) continue
    const ms = Math.max(1, (claim.endedAt ?? input.now) - claim.claimedAt)
    held.set(sandbox, [...(held.get(sandbox) ?? []), { attempt: claim.attempt, ms }])
  }
  const attempts: Record<string, number> = {}
  let tiedUsd = 0
  for (const [sandbox, claims] of held) {
    const usd = spent.get(sandbox)!
    const total = claims.reduce((sum, claim) => sum + claim.ms, 0)
    tiedUsd += usd
    for (const claim of claims)
      attempts[claim.attempt] = (attempts[claim.attempt] ?? 0) + (usd * claim.ms) / total
  }
  return { attempts, tiedUsd }
}
