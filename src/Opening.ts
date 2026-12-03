import * as Bootstrap from './Bootstrap.ts'
import * as Budget from './Budget.ts'
import * as E2b from './E2b.ts'
import * as Gateway from './Gateway.ts'

export const strikes = 2

export type Limits = { leaseSec: number; setupSec: number }

export type Failed = {
  alone?: number
  failures: number
  lastAt: number
  message: string
  pauses: number
  retryAt?: number
  since: number
  strikes: number
}

export type Action = 'end' | 'open' | 'wait'

export type View = {
  closed: boolean
  endsAt: number | null
  failures: number
  lastAt: number
  message: string
  nextAt: number | null
  since: number
}

const passingStatuses: readonly number[] = [402, 408, 429]

export function passing(error: unknown): boolean {
  if (Budget.isExceeded(error)) return false
  if (
    !(
      error instanceof E2b.RefusedError ||
      error instanceof Gateway.RefusedError ||
      error instanceof Gateway.UnpricedError
    )
  )
    return false
  return passingStatuses.includes(error.status) || error.status >= 500
}

export function fatal(error: unknown): boolean {
  if (error instanceof Bootstrap.UnreachableError)
    return (
      error.status === 403 ||
      error.status === 530 ||
      (error.status !== undefined && error.status >= 300 && error.status < 400)
    )
  const text =
    typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
  return /\b(?:returned error|answered|HTTP)\s*:?\s*(403|530)\b/i.test(text)
}

export type RenewalRetry = { nextAt: number; tries: number }

export type RenewalOutcome =
  | { action: 'back_off'; retry: RenewalRetry }
  | { action: 'ending'; unrenewed: boolean }
  | { action: 'fail' }
  | { action: 'shorten'; endsAt: number }

export function renewal(
  error: unknown,
  input: {
    createdAt: number
    expiresAt: number
    now: number
    pollMs: number
    previous?: RenewalRetry
    stepRetries: number
  },
): RenewalOutcome {
  const ends = Gateway.endsAt(error)
  if (ends !== undefined && ends < input.expiresAt && ends > input.createdAt)
    return { action: 'shorten', endsAt: ends }
  const refused =
    error instanceof Gateway.RefusedError || error instanceof E2b.RefusedError
      ? error.status
      : undefined
  const isPassing = refused !== undefined && (refused === 429 || refused >= 500)
  if (isPassing) {
    const tries = (input.previous?.tries ?? 0) + 1
    if (tries >= input.stepRetries) return { action: 'ending', unrenewed: false }
    const waitMs = Math.max(input.pollMs * 2 ** (tries - 1), (retryAfterSec(error) ?? 0) * 1000)
    return {
      action: 'back_off',
      retry: { nextAt: input.now + waitMs, tries },
    }
  }
  const unsold =
    Budget.isExceeded(error) ||
    (refused !== undefined && refused !== 404) ||
    error instanceof Gateway.UnpricedError ||
    (error instanceof Gateway.RequestError && !(error instanceof Gateway.RefusedError))
  if (unsold) return { action: 'ending', unrenewed: refused !== undefined && refused !== 404 }
  return { action: 'fail' }
}

export function retryAfterSec(error: unknown): number | undefined {
  return error instanceof Gateway.RefusedError || error instanceof Gateway.UnpricedError
    ? error.retryAfterSec
    : undefined
}

export function failed(
  state: Failed | undefined,
  input: {
    askedAt?: number
    at: number
    fatal?: boolean
    message: string
    passing: boolean
    retryAfterSec?: number
  },
): Failed {
  const fresh = !state || input.askedAt === undefined || input.askedAt > state.lastAt
  return {
    ...(state?.alone === undefined ? {} : { alone: state.alone }),
    failures: (state?.failures ?? 0) + 1,
    lastAt: input.at,
    message: input.message,
    pauses: (state?.pauses ?? 0) + (fresh ? 1 : 0),
    ...(input.retryAfterSec === undefined
      ? {}
      : { retryAt: input.at + input.retryAfterSec * 1000 }),
    since: state?.since ?? input.at,
    strikes: input.fatal
      ? Math.max((state?.strikes ?? 0) + (fresh ? 1 : 0), strikes)
      : input.passing
        ? 0
        : (state?.strikes ?? 0) + (fresh ? 1 : 0),
  }
}

export function seen(
  state: Failed | undefined,
  input: { now: number; stranded: boolean },
): Failed | undefined {
  if (!state) return undefined
  if (!input.stranded) {
    if (state.alone === undefined) return state
    const { alone: _, ...rest } = state
    return rest
  }
  if (state.alone !== undefined) return state
  return { ...state, alone: input.now, pauses: Math.min(state.pauses, 1) }
}

export function pauseMs(pauses: number, limits: Limits): number {
  if (pauses <= 1) return 0
  return Math.min(limits.leaseSec * 2 ** (pauses - 2), limits.setupSec) * 1000
}

export function closed(state: Failed, input: { limits: Limits; now: number }): boolean {
  return state.strikes >= strikes && input.now - state.lastAt <= input.limits.setupSec * 1000
}

export function nextAt(state: Failed, limits: Limits): number {
  return Math.max(state.lastAt + pauseMs(state.pauses, limits), state.retryAt ?? 0)
}

export function endsAt(state: Failed, limits: Limits): number | undefined {
  return state.alone === undefined ? undefined : state.alone + limits.setupSec * 1000
}

export function next(state: Failed | undefined, input: { limits: Limits; now: number }): Action {
  if (!state) return 'open'
  if (closed(state, input)) return state.alone === undefined ? 'wait' : 'end'
  const end = endsAt(state, input.limits)
  if (end !== undefined && input.now > end) return 'end'
  return input.now < nextAt(state, input.limits) ? 'wait' : 'open'
}

export function room(state: Failed | undefined, starting: number): number {
  return state ? Math.max(0, 1 - starting) : Infinity
}

export function ended(state: Failed, input: { limits: Limits; now: number }): string {
  if (closed(state, input)) return state.message
  return (
    'no sandbox could be opened for ' +
    input.limits.setupSec +
    ' s with no other left to take the row, in ' +
    state.failures +
    (state.failures === 1 ? ' try' : ' tries') +
    ', the last of which ended with: ' +
    state.message
  )
}

export function view(state: Failed, input: { limits: Limits; now: number }): View {
  const shut = closed(state, input)
  return {
    closed: shut,
    endsAt: endsAt(state, input.limits) ?? null,
    failures: state.failures,
    lastAt: state.lastAt,
    message: state.message,
    nextAt: shut ? null : nextAt(state, input.limits),
    since: state.since,
  }
}
