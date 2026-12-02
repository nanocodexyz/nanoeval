import * as Fallback from './Fallback.ts'
import type * as Proxy from './Proxy.ts'
import type * as Result from './Result.ts'
import * as Verdict from './Verdict.ts'

export const limited: readonly number[] = [429, 503, 529]

export const limitedPrefix = 'the model provider limited the agent'

export const queued = 'the turn never started'

export const refusedPrefix = 'the run ended the turn'

export const refusing: readonly number[] = [401, 402, 403, 404]

export const rejectedPrefix = 'the model provider rejected the plan login of the run'

export const stalledPrefix = 'the agent never reached its model'

export const unansweredPrefix = 'the model endpoint never answered the agent'

export const unreached: readonly number[] = [502, 530]

export const unservedPrefix = 'the run refused a model that the agent asked for'

export function after(header: string | null, now: number): number | undefined {
  if (header === null || header.trim() === '') return undefined
  const seconds = Number(header)
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now
  return ms > 0 ? ms : undefined
}

export function pause(input: pause.Input): number | undefined {
  const ms = Math.max(
    input.paceMs ?? input.pollMs * 2 ** Math.min(input.tries, input.stepRetries),
    input.retryAfterMs ?? 0,
  )
  return input.now + ms < input.deadlineAt ? ms : undefined
}

export declare namespace pause {
  type Input = {
    deadlineAt: number
    now: number
    paceMs?: number
    pollMs: number
    retryAfterMs?: number
    stepRetries: number
    tries: number
  }
}

export function throttled(input: {
  failure?: Result.Failure
  requests: readonly { again?: boolean; status: number; waitMs?: number }[]
}): Result.Failure | undefined {
  const { failure, requests } = input
  if (failure?.kind !== 'agent' && failure?.kind !== 'agent_timeout') return undefined
  const tail = requests.slice(
    requests.findLastIndex((request) => !limited.includes(request.status)) + 1,
  )
  if (!tail.length) return undefined
  if (failure.kind === 'agent_timeout' && tail.every((request) => request.again)) return undefined
  return {
    at: failure.at,
    kind: 'environment',
    message:
      limitedPrefix +
      ': its last ' +
      tail.length +
      ' model requests were answered ' +
      [...new Set(tail.map((request) => request.status))].join(', ') +
      ', and the run waited ' +
      Math.round(tail.reduce((sum, request) => sum + (request.waitMs ?? 0), 0) / 1000) +
      ' s before it asked again: ' +
      failure.message,
  }
}

export function refused(input: {
  now: number
  requests: readonly { at: number; refusal?: Proxy.Refusal; status: number }[]
  spent?: { at: number; message: string }
  waitSec: number
}): Result.Failure | undefined {
  const { requests, spent } = input
  const tail = requests.slice(
    requests.findLastIndex((request) => !refusing.includes(request.status)) + 1,
  )
  const first = tail[0]
  const last = tail.at(-1)
  if (!first || !last) return undefined
  const waitMs = input.waitSec * 1000
  if (last.refusal === 'spent' && spent && input.now - spent.at >= waitMs)
    return {
      at: input.now,
      kind: 'budget',
      message:
        refusedPrefix +
        ': its model request was answered 402 after the payment was refused for ' +
        input.waitSec +
        ' s: ' +
        spent.message,
    }
  if (last.at - first.at < waitMs) return undefined
  return {
    at: input.now,
    kind: 'agent',
    message:
      refusedPrefix +
      ': its last ' +
      tail.length +
      ' model requests were answered ' +
      [...new Set(tail.map((request) => request.status))].join(', ') +
      ' and nothing else for ' +
      Math.floor((last.at - first.at) / 1000) +
      ' s',
  }
}

export function rejected(input: {
  failure: Result.Failure
  requests: readonly { refusal?: Proxy.Refusal }[]
}): Result.Failure | undefined {
  const { failure } = input
  if (failure.kind !== 'agent' || input.requests.at(-1)?.refusal !== 'login') return undefined
  return { at: failure.at, kind: 'environment', message: rejectedPrefix + ': ' + failure.message }
}

export function unserved(input: {
  failure: Result.Failure
  requests: readonly { refusal?: Proxy.Refusal }[]
}): Result.Failure | undefined {
  const { failure } = input
  if (failure.kind !== 'agent' || input.requests.at(-1)?.refusal !== 'model') return undefined
  return { at: failure.at, kind: 'environment', message: unservedPrefix + ': ' + failure.message }
}

export function modelRefused(failure: Pick<Result.Failure, 'kind' | 'message'>): boolean {
  return failure.kind === 'environment'
    ? failure.message.startsWith(unservedPrefix)
    : failure.kind === 'agent' && Fallback.refused(failure.message)
}

export function safetyRefusal(message: string): boolean {
  return /\bstop_reason=refusal\b/i.test(message) || /provider refused the request/i.test(message)
}

export function stalled(input: {
  failure: Result.Failure
  oomKills?: number
  statuses: readonly number[]
}): Result.Failure | undefined {
  if (input.failure.kind !== 'agent_timeout' || input.statuses.length || !input.oomKills)
    return undefined
  return {
    at: input.failure.at,
    kind: 'environment',
    message:
      stalledPrefix +
      ' and its slot had ' +
      input.oomKills +
      ' OOM kills: ' +
      input.failure.message,
  }
}

export function unanswered(input: {
  at: number
  failure?: Result.Failure
  statuses: readonly number[]
}): Result.Failure | undefined {
  const { failure, statuses } = input
  if (failure?.kind === 'budget' || failure?.kind === 'cancelled') return undefined
  if (!statuses.length || !statuses.every((status) => unreached.includes(status))) return undefined
  return {
    at: failure?.at ?? input.at,
    kind: 'environment',
    message:
      unansweredPrefix +
      ': its ' +
      statuses.length +
      ' model requests were answered ' +
      [...new Set(statuses)].join(', ') +
      (failure ? ': ' + failure.message : ''),
  }
}

export function unstarted(input: {
  now: number
  report: { error?: string; kind?: string; status: string }
  session: string
  setupSec: number
  submittedAt: number
}): string | undefined {
  const { now, report, setupSec, submittedAt } = input
  if (report.status !== 'queued' || now - submittedAt <= setupSec * 1000) return undefined
  return (
    queued +
    ': the session ' +
    input.session +
    ' still had it queued ' +
    (now - submittedAt) +
    ' ms after the run submitted it, past the ' +
    setupSec +
    ' s a slot has to come up' +
    (report.kind === undefined ? '' : ', ' + report.kind + ': ' + (report.error ?? ''))
  )
}

export function infrastructure(input: {
  failure: Pick<Result.Failure, 'kind' | 'message'>
  statuses: readonly number[]
}): string | undefined {
  const { failure } = input
  if (
    failure.kind === 'budget' ||
    failure.kind === 'agent_refusal' ||
    failure.kind === 'agent_timeout' ||
    failure.kind === 'cancelled'
  )
    return undefined
  if (
    Verdict.full.test(failure.message) ||
    (failure.kind === 'environment' && failure.message.startsWith(Verdict.fullPrefix))
  )
    return 'the slot ran out of disk'
  if (failure.kind === 'environment' && failure.message.startsWith(Verdict.brokenPrefix))
    return 'the disk of the slot failed'
  if (failure.kind === 'environment' && failure.message.startsWith(Verdict.unfetchedPrefix))
    return 'the verifier could not download its dependencies'
  if (
    failure.kind === 'environment' &&
    (failure.message.startsWith(queued) || failure.message.startsWith(stalledPrefix))
  )
    return 'the agent never started'
  if (failure.kind === 'environment' && failure.message.startsWith(Verdict.emptyRewardPrefix))
    return 'the verifier left an empty reward'
  if (failure.kind === 'environment' && failure.message.startsWith(unansweredPrefix))
    return 'the model endpoint was not reached'
  if (failure.kind === 'environment' && failure.message.startsWith(limitedPrefix))
    return 'the model provider limited its requests'
  if (failure.kind === 'environment' && failure.message.startsWith(rejectedPrefix))
    return 'the model provider rejected the plan login'
  if (
    failure.kind === 'agent' &&
    (/\berror code: (502|530|1016)\b/.test(failure.message) ||
      input.statuses.some((status) => unreached.includes(status)))
  )
    return 'the model endpoint was not reached'
  return undefined
}
