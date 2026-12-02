export class ExceededError extends Error {
  override name = 'Budget.ExceededError'
}

export function isExceeded(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (
      current instanceof ExceededError ||
      (current instanceof Error && current.name === 'Budget.ExceededError')
    )
      return true
    current = current instanceof Error ? current.cause : undefined
  }
  return false
}

export type Reservation = {
  readonly budget: Budget
  readonly usd: number
  release(): void
}

export type Budget = {
  readonly limitUsd: number
  readonly reservedUsd: number
  readonly spentUsd: number
  charge(usd: number, purpose: string): void
  refund(usd: number, purpose: string): void
  remaining(): number
  reserve(usd: number, purpose: string): Reservation
}

export function create(options: create.Options): Budget {
  const limit = () => {
    const value = options.limit ? options.limit() : options.limitUsd
    if (!Number.isFinite(value) || value < 0)
      throw new Error('a budget limit must be a nonnegative amount in USD')
    return value
  }
  limit()

  let spent = microUsd(options.spentUsd ?? 0)
  let reserved = 0

  const exceeded = (usd: number, purpose: string) =>
    new ExceededError(
      purpose +
        ' costs $' +
        usd +
        ', and $' +
        (spent + reserved) / 1e6 +
        ' of the $' +
        limit() +
        ' budget is spent',
    )

  const reserve = (usd: number, purpose: string): Reservation => {
    if (!Number.isFinite(usd) || usd < 0) throw new Error(purpose + ' has an invalid price: ' + usd)
    const amount = microUsd(usd)
    if (spent + reserved + amount > microUsd(limit())) throw exceeded(usd, purpose)
    reserved += amount
    let held = amount
    let released = false
    const budget: Budget = {
      get limitUsd() {
        return limit()
      },
      get reservedUsd() {
        return reserved / 1e6
      },
      get spentUsd() {
        return spent / 1e6
      },
      charge(chargeUsd, chargePurpose) {
        if (!Number.isFinite(chargeUsd) || chargeUsd < 0)
          throw new Error(chargePurpose + ' has an invalid price: ' + chargeUsd)
        const need = microUsd(chargeUsd)
        const fromHold = Math.min(held, need)
        const extra = need - fromHold
        if (spent + reserved + extra > microUsd(limit())) throw exceeded(chargeUsd, chargePurpose)
        held -= fromHold
        reserved -= fromHold
        spent += need
      },
      refund(refundUsd, refundPurpose) {
        if (!Number.isFinite(refundUsd) || refundUsd < 0 || microUsd(refundUsd) > spent)
          throw new Error(refundPurpose + ' refunds an amount that was not charged: ' + refundUsd)
        spent -= microUsd(refundUsd)
      },
      remaining() {
        return (microUsd(limit()) - spent - (reserved - held)) / 1e6
      },
      reserve,
    }
    return {
      budget,
      usd: amount / 1e6,
      release() {
        if (released) return
        released = true
        reserved -= held
        held = 0
      },
    }
  }

  return {
    get limitUsd() {
      return limit()
    },
    get reservedUsd() {
      return reserved / 1e6
    },
    get spentUsd() {
      return spent / 1e6
    },
    charge(usd, purpose) {
      if (!Number.isFinite(usd) || usd < 0)
        throw new Error(purpose + ' has an invalid price: ' + usd)
      const amount = microUsd(usd)
      if (spent + reserved + amount > microUsd(limit())) throw exceeded(usd, purpose)
      spent += amount
    },
    refund(usd, purpose) {
      if (!Number.isFinite(usd) || usd < 0 || microUsd(usd) > spent)
        throw new Error(purpose + ' refunds an amount that was not charged: ' + usd)
      spent -= microUsd(usd)
    },
    remaining() {
      return (microUsd(limit()) - spent - reserved) / 1e6
    },
    reserve,
  }
}

export declare namespace create {
  type Options = {
    limit?(): number
    limitUsd: number
    spentUsd?: number
  }
}

export type Admission =
  | { state: 'admitted' }
  | { reason: 'held' | 'spent'; state: 'refused' }
  | { state: 'waiting' }

export function held(input: held.Input): boolean {
  return (
    input.flights > 0 &&
    input.largestUsd !== undefined &&
    microUsd(input.spentUsd) + input.flights * microUsd(input.largestUsd) >=
      microUsd(input.limitUsd)
  )
}

export declare namespace held {
  type Input = {
    flights: number
    largestUsd: number | undefined
    limitUsd: number
    spentUsd: number
  }
}

export type Flight = { claim: number; instance: string }

export function flying(
  flight: Flight,
  holder: { claim: number | undefined; instance: string },
): boolean {
  return flight.instance === holder.instance && flight.claim === holder.claim
}

export function admit(input: admit.Input): Admission {
  if (microUsd(input.spentUsd) >= microUsd(input.limitUsd))
    return { reason: 'spent', state: 'refused' }
  if (!input.flights) return { state: 'admitted' }
  const waits = input.waitedMs < input.waitMs
  if (input.largestUsd === undefined) return { state: waits ? 'waiting' : 'admitted' }
  if (!held(input)) return { state: 'admitted' }
  return waits ? { state: 'waiting' } : { reason: 'held', state: 'refused' }
}

export declare namespace admit {
  type Input = held.Input & {
    waitMs: number
    waitedMs: number
  }
}

function microUsd(usd: number): number {
  return Math.round(usd * 1e6)
}
