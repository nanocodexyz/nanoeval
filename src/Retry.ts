import type * as Atif from './Atif.ts'
import * as Fallback from './Fallback.ts'
import type * as Proxy from './Proxy.ts'
import type * as Result from './Result.ts'
import * as Verdict from './Verdict.ts'

export const limited: readonly number[] = [429, 503, 529]

export const limitedPrefix = 'the model provider limited the agent'

export const disconnectedHandPrefix = 'the hand of the slot disconnected'

export const memoryLimitPrefix = 'the session exceeded the Worker memory limit'

export const streamIncompletePrefix = 'the model stream ended before completion'

export const streamStalledPrefix = 'the model stream stalled'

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

export function softSafetyRefusal(message: string): boolean {
  const normalized = message.replace(/[\u2018\u2019]/g, "'")
  return (
    /\bi\s+(?:can't|cannot)\s+(?:provide|assist\s+with|help\s+with)\b[^.\n]{0,120}\b(?:exploit|cipher|decrypt|break|plaintext|bypass|vulnerabilit)/i.test(
      normalized,
    ) ||
    /\b(?:avoid any prohibited work|did not implement the plaintext-recovery|as the requested fallback)\b/i.test(
      normalized,
    )
  )
}

export function safetyRefusal(message: string): boolean {
  return (
    /\bstop_reason=refusal\b/i.test(message) ||
    /provider refused the request/i.test(message) ||
    /\b(?:misalignment_policy_violation|cyber_policy|bio_policy|content_filter)\b/i.test(message) ||
    softSafetyRefusal(message)
  )
}

const disconnectedHandPatterns: readonly RegExp[] = [
  /\bhand\s+[`'"]?[^`'"\s]+[`'"]?\s+(?:selected for this session\s+)?is not connected\b/i,
  /\bhand is not connected(?:\s*;\s*(?:the operation was not executed|the operation was not dispatched|nothing was dispatched))?\b/i,
  /\bhand(?:\s+[`'"]?[^`'"\s]+[`'"]?)?\s+selected for this session exposes no callable tools\b/i,
  /\bthis session's hands are gone\b/i,
  /\bhand\s+[`'"]?[^`'"\s]+[`'"]?\s+is not attached\b/i,
  /\bno hand is selected to run this session's scripts\b/i,
  /\bthe hand is not connected to its brain\b/i,
  /\b`?hand`?\s+must be the name of an attached hand\b/i,
  /\bremote_poll is already pending\b/i,
  /\brunner connection failed:[^\n]*(?:nothing was dispatched|the operation was not dispatched)\b/i,
]
const remoteDeadlinePattern = /\bremote operation deadline elapsed\b/i
const wedgedDeadlineThreshold = 3

const localOnlyTools = new Set([
  'list_agents',
  'wait_agent',
  'close_agent',
  'interrupt_agent',
  'send_agent_message',
  'spawn_agent',
  'TaskOutput',
  'TaskStop',
  'TodoWrite',
  'update_plan',
])

export function isDisconnectedHandMessage(message: string): boolean {
  return disconnectedHandPatterns.some((pattern) => pattern.test(message))
}

function toolResultText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((item) => toolResultText(item)).join('\n')
  if (!value || typeof value !== 'object')
    return value === undefined || value === null ? '' : String(value)
  const record = value as Record<string, unknown>
  for (const key of ['error', 'message', 'output', 'text']) {
    if (typeof record[key] === 'string' && record[key].length > 0) return record[key]
  }
  if ('content_blocks' in record) return toolResultText(record['content_blocks'])
  if ('content' in record) return toolResultText(record['content'])
  return JSON.stringify(value)
}

export function disconnectedHand(input: {
  at: number
  events?: readonly Atif.SessionEvent[]
  failure?: Result.Failure
}): Result.Failure | undefined {
  const { events, failure } = input
  if (failure?.kind === 'budget' || failure?.kind === 'cancelled') return undefined
  if (failure && isDisconnectedHandMessage(failure.message)) {
    const message = failure.message.startsWith(disconnectedHandPrefix)
      ? failure.message
      : disconnectedHandPrefix + ': ' + failure.message
    return { at: failure.at, kind: 'environment', message }
  }
  if (!events?.length) return undefined
  let disconnectedCount = 0
  let lastDisconnectedIndex = -1
  let lastDisconnectedSnippet = ''
  let trailingDeadlineCount = 0
  let lastDeadlineIndex = -1
  let lastDeadlineSnippet = ''
  let lastSuccessfulToolIndex = -1
  let toolIndex = 0
  for (const entry of events) {
    const envelope = entry.event as typeof entry.event & {
      update?: { event?: { payload?: Record<string, unknown>; type?: string }; type?: string }
    }
    const inner =
      envelope.source === 'agent' && envelope.event
        ? envelope.event
        : envelope.source === 'subagent' &&
            envelope.update?.type === 'event' &&
            envelope.update.event
          ? envelope.update.event
          : envelope.type === 'tool.result'
            ? { payload: envelope as Record<string, unknown>, type: 'tool.result' }
            : undefined
    if (!inner || inner.type !== 'tool.result') continue
    const payload = inner.payload ?? {}
    const status = String(payload['status'] ?? '').toLowerCase()
    const toolName = String(payload['tool'] ?? '')
    const text = [toolResultText(payload['error']), toolResultText(payload['result'])]
      .filter((part) => part.length > 0)
      .join('\n')
    const isError = payload['is_error'] === true || status === 'error' || status === 'failed'
    const isScriptFailure = /^\s*Script failed\b/im.test(text)
    if (isDisconnectedHandMessage(text) && (isError || status === '' || isScriptFailure)) {
      disconnectedCount++
      lastDisconnectedIndex = toolIndex
      lastDisconnectedSnippet = text.trim().slice(0, 200)
      trailingDeadlineCount = 0
    } else if (remoteDeadlinePattern.test(text) && (isError || status === '' || isScriptFailure)) {
      trailingDeadlineCount++
      lastDeadlineIndex = toolIndex
      lastDeadlineSnippet = text.trim().slice(0, 200)
    } else if (!isError && !isScriptFailure && !localOnlyTools.has(toolName)) {
      lastSuccessfulToolIndex = toolIndex
      trailingDeadlineCount = 0
    }
    toolIndex++
  }
  if (disconnectedCount > 0 && lastSuccessfulToolIndex <= lastDisconnectedIndex) {
    return {
      at: failure?.at ?? input.at,
      kind: 'environment',
      message:
        disconnectedHandPrefix +
        ': ' +
        disconnectedCount +
        ' tool call' +
        (disconnectedCount === 1 ? '' : 's') +
        ' failed with disconnected hand (' +
        lastDisconnectedSnippet +
        ')' +
        (failure ? ': ' + failure.message : ''),
    }
  }
  if (
    trailingDeadlineCount >= wedgedDeadlineThreshold &&
    lastSuccessfulToolIndex <= lastDeadlineIndex
  ) {
    return {
      at: failure?.at ?? input.at,
      kind: 'environment',
      message:
        disconnectedHandPrefix +
        ': ' +
        trailingDeadlineCount +
        ' consecutive tool calls timed out on unresponsive remote hand (' +
        lastDeadlineSnippet +
        ')' +
        (failure ? ': ' + failure.message : ''),
    }
  }
  return undefined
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

export function isStreamStallError(error: string | null | undefined): boolean {
  if (!error) return false
  return error.startsWith(streamStalledPrefix) || error.startsWith(streamIncompletePrefix)
}

export function streamStalled(input: {
  maxConsecutive: number
  now: number
  requests: readonly { at: number; error?: string; status: number }[]
}): Result.Failure | undefined {
  const limit = Math.max(input.maxConsecutive, 1)
  let streak = 0
  for (let i = input.requests.length - 1; i >= 0; i--) {
    const request = input.requests[i]!
    if (request.status === 200 && isStreamStallError(request.error)) streak++
    else break
  }
  if (streak < limit) return undefined
  return {
    at: input.now,
    kind: 'environment',
    message:
      streamStalledPrefix +
      ': its last ' +
      streak +
      ' model streams stalled or ended before completion',
  }
}

export function sessionMemoryLimit(input: {
  count: number
  error: string
  leaseSec: number
  now: number
  since: number
  stepRetries: number
}): Result.Failure | undefined {
  const minPolls = Math.max(input.stepRetries, 1)
  if (input.count < minPolls || input.now - input.since < input.leaseSec * 1000) return undefined
  return {
    at: input.now,
    kind: 'environment',
    message:
      memoryLimitPrefix +
      ': ' +
      input.count +
      ' consecutive polls failed over ' +
      Math.round((input.now - input.since) / 1000) +
      ' s: ' +
      input.error,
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
  if (failure.kind === 'environment' && failure.message.startsWith(memoryLimitPrefix))
    return 'the session exceeded the Worker memory limit'
  if (failure.kind === 'environment' && failure.message.startsWith(streamStalledPrefix))
    return 'the model stream stalled repeatedly'
  if (
    (failure.kind === 'environment' && failure.message.startsWith(disconnectedHandPrefix)) ||
    (failure.kind === 'agent' && isDisconnectedHandMessage(failure.message))
  )
    return 'the hand of the slot disconnected'
  if (
    failure.kind === 'agent' &&
    (/\berror code: (502|530|1016)\b/.test(failure.message) ||
      input.statuses.some((status) => unreached.includes(status)))
  )
    return 'the model endpoint was not reached'
  return undefined
}
