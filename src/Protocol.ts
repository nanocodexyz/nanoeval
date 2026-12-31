import type * as Admission from './Admission.ts'
import type * as Config from './Config.ts'
import type * as Eval from './Eval.ts'
import type * as Installed from './Installed.ts'
import type * as Picker from './Picker.ts'
import type * as Result from './Result.ts'
import type * as Sandbox from './Sandbox.ts'
import type * as Timeline from './Timeline.ts'
import type * as Verdict from './Verdict.ts'

export const version = 2
export const handName = 'slot'
export const artifactBytes = 4 * 1024 * 1024
export const logBytes = 65_536

export type Report = {
  disks?: Record<string, number>
  freeDiskMb?: number
  offer?: Admission.Offer
  running: number
  starved?: boolean
  unfit?: boolean
  usage?: Record<string, { cpus: number; memoryMb: number }>
  writes?: Record<string, number>
}

export type Held = { claim: string; id: string }

export type Hello = {
  capabilities: Sandbox.Capabilities
  held: readonly Held[]
  runner: number
  timeline?: Timeline.Report
}

export type ClaimRequest = {
  offer: Admission.Offer
  report: Report
  runner: number
  timeline?: Timeline.Report
  waitMs?: number
}

export type Claimed = {
  agent: {
    branches?: number
    cli?: Installed.Agent
    id: string
    lazy?: true
    oracle: boolean
    picker?: Picker.Kind
    preflight?: true
  }
  claim: string
  disk?: { needMb: number; writesMb: number }
  id: string
  leaseUntil: number
  slot: string
  task: Eval.Task
}

export type Ahead = Eval.Disk

export type ClaimResponse = {
  ahead?: Ahead[]
  drained?: string
  finished: boolean
  rows: Claimed[]
}

export type Attach = { backend?: 'krun' | 'ns'; leftSec?: number; runtime?: string; url?: string }

export type Scale = {
  auto?: true
  backend?: 'krun' | 'ns'
  budgetUsd: number
  cpuOvercommit?: true
  cpusPerThread?: number | null
  leaseSec?: number
  max?: number
  memoryMb?: number
  memoryOvercommit?: true
  provider: 'e2b' | 'gateway'
  runtime?: string
  slots?: number
  template?: string
  timeoutSec?: number
  url?: string
}

export type Scaled = {
  budgetUsd: number
  keyUsd?: number
  max: number
  provider: 'e2b' | 'gateway'
  spentUsd: number
  timeoutSec: number
  waiting: number
}

export type Heartbeat = { held: readonly Held[]; report: Report; runner: number }

export type HeartbeatResponse = { ahead?: Ahead[]; finished: boolean; lost: string[] }

export type Leave = { held: readonly Held[]; runner: number }

export type Version = { commit: string | null; protocol: number }

export type Yield = { runner: number }

export type Yielded = { yielded: boolean }

export type Session = { name: string; token: string; url: string }

export type Hand = { branch?: number; verifier?: true }

export type Endpoint = { token: string; url: string }

export type Ask = { facts?: string; instruction?: string; waitMs?: number }

export type Standing = { location?: string; member: number; token: string }

export type Enrol = { backend: string; machine?: string; network: string; noticeSec: number }

export type Waiting = { capabilities?: Sandbox.Capabilities; done?: string; waitMs?: number }

export type Next =
  | { config: Config.Runner; state: 'assigned' }
  | { state: 'closed' }
  | { state: 'idle' }

export type Agent =
  | { state: 'attached'; timeoutSec: number; webBlocklist?: readonly string[] }
  | { branch?: number; message: string; state: 'completed' }
  | { error: string; state: 'failed' }
  | { state: 'fork' }
  | { branches: number[]; state: 'probe' }
  | { detached: boolean; state: 'running' }
  | { branch?: number; state: 'timeout' }
  | { state: 'waiting' }

export type Judgement =
  | { response: string; state: 'answered' }
  | { error: string; state: 'failed' }
  | { error: string; state: 'invalid' }
  | { state: 'timeout' }
  | { state: 'waiting' }

export type Fault = { message: string }

export type Finish = {
  failure?: { kind: Result.FailureKind; message: string; oom?: number }
  verifier?: Verdict.Verifier
}

export type Finished = { evict: boolean }

// A runner can report a failure whose message is not a string (an error object
// from the session of the agent); every reader of a failure takes it as text.
export function failureText(message: unknown): string {
  if (typeof message === 'string') return message
  if (message instanceof Error) return message.message
  if (
    message !== null &&
    typeof message === 'object' &&
    typeof (message as { message?: unknown }).message === 'string'
  )
    return (message as { message: string }).message
  try {
    return JSON.stringify(message) ?? String(message)
  } catch {
    return String(message)
  }
}
