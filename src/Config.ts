import * as Admission from './Admission.ts'
import * as Blocklist from './Blocklist.ts'
import * as Branch from './Branch.ts'
import * as Cascade from './Cascade.ts'
import * as E2b from './E2b.ts'
import * as Eval from './Eval.ts'
import * as Installed from './Installed.ts'
import type * as Ledger from './Ledger.ts'
import * as Pace from './Pace.ts'
import * as Picker from './Picker.ts'
import * as Price from './Price.ts'
import type * as Protocol from './Protocol.ts'
import type * as Sandbox from './Sandbox.ts'
import * as Slot from './Slot.ts'

export class InvalidError extends Error {
  override name = 'Config.InvalidError'
}

export class UnsupportedError extends Error {
  override name = 'Config.UnsupportedError'
}

export type Backend = Slot.Backend | 'auto' | 'hybrid' | 'workspace'

export function codexNativeThinking(model: string): string | undefined {
  return model.startsWith('gpt-6.2') || model.startsWith('gpt-6.3') ? 'xhigh' : undefined
}

export type Agent = {
  api?: Installed.Api
  branches?: number
  briefFinal?: true
  briefFinish?: true
  cellYieldMs?: number
  clearingCacheFloors?: true
  omitMediaOnEmptyCut?: true
  codesign?: false
  cyberAccessProgram?: CyberAccessProgram
  contextWindow?: number
  escalateContextTokens?: number
  escalateModel?: string
  escalateToolErrors?: number
  finishAmbiguity?: true
  finishCheck?: true
  finishRetries?: number
  executorShare?: number
  fixModel?: string
  fixProvider?: 'claude' | 'codex'
  fixThinking?: string
  foldFinish?: true
  forkOn?: Picker.ForkOn
  id: string
  lateFinishCheckMs?: number
  lazy?: true
  lenientPatches?: true
  leanCells?: true
  lowEffortRounds?: true
  maxOutputTokens?: number
  minWaitMs?: number
  model: string
  orchestration?: Orchestration
  persistFinish?: true
  picker?: Picker.Kind
  preflight?: true
  promptVariant?: PromptVariant
  provider: 'claude' | 'codex' | 'nanocode-freehand' | 'nanocode-pi' | 'oracle' | Installed.Kind
  refusalFallback?: RefusalFallback
  resultEffort?: Effort
  skipFinishCheck?: true
  stopAtTarget?: true
  subagents?: boolean
  thinking?: string
  toolProfile?: ToolProfile
  toolResultClearing?: ToolResultClearing
  toolResultTokens?: number
  verificationRequested?: true
  singleVerification?: true
  yieldFloorMs?: number
  yieldShare?: number
  stallNudgeMs?: number
  hedgeCapPercent?: number
  verifierModel?: string
  verifierProvider?: 'claude' | 'codex'
  verifierShare?: number
  verifierThinking?: string
}

export const agentKeys: readonly (keyof Agent)[] = [
  'api',
  'branches',
  'briefFinal',
  'briefFinish',
  'cellYieldMs',
  'clearingCacheFloors',
  'omitMediaOnEmptyCut',
  'codesign',
  'cyberAccessProgram',
  'contextWindow',
  'escalateContextTokens',
  'escalateModel',
  'escalateToolErrors',
  'finishAmbiguity',
  'finishCheck',
  'finishRetries',
  'executorShare',
  'fixModel',
  'fixProvider',
  'fixThinking',
  'foldFinish',
  'forkOn',
  'hedgeCapPercent',
  'id',
  'lateFinishCheckMs',
  'lazy',
  'lenientPatches',
  'leanCells',
  'lowEffortRounds',
  'maxOutputTokens',
  'minWaitMs',
  'model',
  'orchestration',
  'persistFinish',
  'picker',
  'preflight',
  'promptVariant',
  'provider',
  'refusalFallback',
  'resultEffort',
  'singleVerification',
  'skipFinishCheck',
  'stallNudgeMs',
  'stopAtTarget',
  'subagents',
  'thinking',
  'toolProfile',
  'toolResultClearing',
  'toolResultTokens',
  'verificationRequested',
  'verifierModel',
  'verifierProvider',
  'verifierShare',
  'verifierThinking',
  'yieldFloorMs',
  'yieldShare',
]

export type Harness = 'installed' | 'oracle' | 'session'

export type Orchestration = 'direct' | 'jobs'

export type Judge = {
  model: string
  provider: 'claude' | 'codex'
  thinking?: string
}

export type Payer = 'deployment' | 'plan'

export const payers: readonly Payer[] = ['deployment', 'plan']

export type RefusalFallback = 'return_once' | 'session'
export type CyberAccessProgram = 'standard' | 'daybreak_blue' | 'daybreak_red'

export type PromptVariant = 'compact'

export const promptVariants: readonly PromptVariant[] = ['compact']

export type ToolProfile = 'lean'

export const toolProfiles: readonly ToolProfile[] = ['lean']

export type ToolResultClearing = { atLeastTokens: number; keep: number }

export type Effort = 'high' | 'low' | 'max' | 'medium' | 'xhigh'

export const efforts: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export const finishLevers = [
  'briefFinal',
  'briefFinish',
  'clearingCacheFloors',
  'omitMediaOnEmptyCut',
  'finishAmbiguity',
  'finishCheck',
  'foldFinish',
  'leanCells',
  'lowEffortRounds',
  'skipFinishCheck',
  'stopAtTarget',
] as const

export const planSignIn = 'nanoeval plans sign-in claude'

export type Config = {
  agents: readonly Agent[]
  attempts: number
  budget: { modelUsd?: number; sandboxUsd: number }
  eval: Eval.Reference
  judge?: Judge
  key?: { deposit?: number; topUp?: number }
  limit?: number
  limits: {
    agentMaxSec?: number
    attachSec: number
    claims: number
    leaseSec: number
    noDeadline?: true
    setupSec: number
    stepRetries: number
    verifierMaxSec?: number
  }
  name: string
  only?: readonly string[]
  paces?: Pace.List
  payer?: Payer
  prices?: Price.List
  rerun?: { run: string; select: Ledger.Selection }
  sandbox: {
    backend: Backend
    disks: 'keep' | 'remove'
    cpusPerThread?: number | null
    freeDiskMb?: number
    isolate?: true
    leaseSec?: number
    max: number
    memoryMb?: number
    network: Slot.Network
    opened?: Opened
    packageArchive?: true
    pollMs: number
    provider: 'e2b' | 'gateway' | 'local'
    runtime?: Eval.Blob
    slots?: number
    template?: string
    templates?: readonly string[]
    timeoutSec?: number
    verifierCache?: true
    warm?: { idleSec: number; usd: number }
  }
  webBlocklist?: Blocklist.List
}

export type Opened = {
  backend?: 'krun' | 'ns'
  cpuOvercommit?: true
  cpusPerThread?: number | null
  memoryMb?: number
  memoryOvercommit?: true
  slots?: number
  url?: string
}

export type Scaled = {
  budgetUsd: number
  leaseSec?: number
  max?: number
  opened: Opened
  provider: 'e2b' | 'gateway'
  template?: string
  templates?: readonly string[]
  timeoutSec?: number
}

export function templates(provider: 'e2b' | 'gateway'): readonly string[] {
  return provider === 'e2b' ? ['base', 'opencode', 'desktop'] : ['base', 'desktop']
}

export function shared(
  given: Pick<Opened, 'cpuOvercommit' | 'cpusPerThread' | 'memoryOvercommit'>,
  name: string,
): void {
  const refused = (what: string): never =>
    fail(
      name +
        ' ' +
        what +
        ', which a run that isolates its rows does not take: they run on the vCPUs and memory their tasks declare, at most one vCPU a hardware thread. A run made with --no-isolate takes it',
    )
  if (given.memoryOvercommit)
    refused('admits rows by the memory the machine uses (--memory-overcommit)')
  if (given.cpuOvercommit)
    refused('admits rows by the threads the machine keeps busy (--cpu-overcommit)')
  if (given.cpusPerThread === null) refused('counts no vCPUs of rows (--slots-only)')
  if (typeof given.cpusPerThread === 'number' && given.cpusPerThread > Admission.cpusPerThread)
    refused('counts ' + given.cpusPerThread + ' vCPUs a hardware thread (--cpus-per-thread)')
}

export function e2b(given: { backend?: string; leaseSec?: number }, name: string): void {
  if (given.backend === 'krun')
    fail(
      name +
        ' runs the krun backend, which needs /dev/kvm, and an E2B sandbox has none: name --backend ns',
    )
  if (given.leaseSec !== undefined && given.leaseSec > E2b.maxTimeoutSec)
    fail(
      name +
        ' buys a lease of ' +
        given.leaseSec +
        ' s, and E2B sells a sandbox for at most ' +
        E2b.maxTimeoutSec +
        ' s at a time: name a --sandbox-lease-sec of ' +
        E2b.maxTimeoutSec +
        ' or less, which the Worker extends',
    )
}

export function opened(value: unknown, name: string): Opened {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail(name + ' is an object')
  const given = value as Record<string, unknown>
  const known = [
    'backend',
    'cpuOvercommit',
    'cpusPerThread',
    'memoryMb',
    'memoryOvercommit',
    'slots',
    'url',
  ]
  const unknown = Object.keys(given).filter((key) => !known.includes(key))
  if (unknown.length) fail(name + ' has no ' + unknown.join(', '))
  if (given['backend'] !== undefined && given['backend'] !== 'krun' && given['backend'] !== 'ns')
    fail(name + '.backend is krun or ns')
  if (
    given['cpusPerThread'] !== undefined &&
    given['cpusPerThread'] !== null &&
    !(typeof given['cpusPerThread'] === 'number' && given['cpusPerThread'] > 0)
  )
    fail(name + '.cpusPerThread is a number above 0, or null to count no vCPUs of rows')
  if (given['memoryOvercommit'] !== undefined && given['memoryOvercommit'] !== true)
    fail(name + '.memoryOvercommit is true or absent')
  if (given['cpuOvercommit'] !== undefined && given['cpuOvercommit'] !== true)
    fail(name + '.cpuOvercommit is true or absent')
  if (
    given['url'] !== undefined &&
    !(typeof given['url'] === 'string' && /^https?:\/\/[^/]+$/.test(given['url']))
  )
    fail(name + '.url is the origin, http or https, at which its runners reach the Worker')
  return {
    ...(given['backend'] === undefined ? {} : { backend: given['backend'] as 'krun' | 'ns' }),
    ...(given['cpuOvercommit'] ? { cpuOvercommit: true as const } : {}),
    ...(given['cpusPerThread'] === undefined
      ? {}
      : { cpusPerThread: given['cpusPerThread'] as number | null }),
    ...(given['memoryMb'] === undefined
      ? {}
      : { memoryMb: integer(given['memoryMb'], name + '.memoryMb', 1) }),
    ...(given['memoryOvercommit'] ? { memoryOvercommit: true as const } : {}),
    ...(given['slots'] === undefined ? {} : { slots: integer(given['slots'], name + '.slots', 1) }),
    ...(given['url'] === undefined ? {} : { url: given['url'] as string }),
  }
}

export function scaled(config: Pick<Config, 'limits' | 'sandbox'>, value: unknown): Scaled {
  if (typeof value !== 'object' || value === null) fail('a scale is an object')
  const given = value as Record<string, unknown>
  const provider = choice(given['provider'], 'provider', ['e2b', 'gateway'])
  const leaseSec =
    given['leaseSec'] === undefined ? undefined : integer(given['leaseSec'], 'leaseSec', 1)
  if (leaseSec !== undefined && leaseSec < config.limits.leaseSec)
    fail('leaseSec is at least limits.leaseSec, the notice a renewal is given')
  const scale: Scaled = {
    budgetUsd:
      typeof given['budgetUsd'] === 'number' &&
      Number.isFinite(given['budgetUsd']) &&
      given['budgetUsd'] > 0
        ? given['budgetUsd']
        : fail('budgetUsd is the sandbox budget of the run, a number above 0'),
    ...(leaseSec === undefined ? {} : { leaseSec }),
    ...(given['max'] === undefined && given['auto'] === true
      ? {}
      : { max: integer(given['max'], 'max', 1) }),
    opened: opened(
      Object.fromEntries(
        [
          'backend',
          'cpuOvercommit',
          'cpusPerThread',
          'memoryMb',
          'memoryOvercommit',
          'slots',
          'url',
        ].flatMap((key) => (given[key] === undefined ? [] : [[key, given[key]]])),
      ),
      'scale',
    ),
    provider,
    ...(typeof given['template'] === 'string' ? { template: given['template'] } : {}),
    ...(given['auto'] === true ? { templates: templates(provider) } : {}),
    ...(given['timeoutSec'] === undefined
      ? {}
      : { timeoutSec: integer(given['timeoutSec'], 'timeoutSec', 1) }),
  }
  if (config.sandbox.isolate) shared(scale.opened, 'the scale')
  if (provider === 'e2b')
    e2b(
      {
        ...((scale.opened.backend ?? config.sandbox.backend)
          ? { backend: scale.opened.backend ?? config.sandbox.backend }
          : {}),
        ...(leaseSec === undefined ? {} : { leaseSec }),
      },
      'the scale',
    )
  return scale
}

export type Runner = {
  ahead?: Protocol.Ahead[]
  backend: Backend
  cpuOvercommit?: true
  cpusPerThread?: number | null
  disks: 'keep' | 'remove'
  endsAt?: number
  freeDiskMb?: number
  isolate?: true
  leaseSec: number
  limits: { attachSec: number; setupSec: number; stepRetries: number }
  memoryMb?: number
  memoryOvercommit?: true
  network: Slot.Network
  oracle: boolean
  packageArchive?: true
  pollMs: number
  pool?: Protocol.Standing
  protocol?: number
  ready?: true
  run: string
  runner: number
  slots?: number
  token: string
  url: string
  verifierCache?: true
}

const thinking = ['none', 'low', 'medium', 'high', 'xhigh', 'max']

export function backend(
  requested: Backend,
  machine: Pick<Sandbox.Capabilities, 'kvm' | 'ns'>,
): Slot.Backend | undefined {
  if (requested === 'workspace') return undefined
  if (requested !== 'auto' && requested !== 'hybrid') return requested
  return machine.kvm ? 'krun' : machine.ns ? 'ns' : undefined
}

export function kind(backend: Backend | 'none'): Eval.Environment['kind'] {
  return backend === 'dir' || backend === 'workspace' ? backend : 'disk'
}

export function network(sandbox: Pick<Config['sandbox'], 'backend'>): Slot.Network {
  return sandbox.backend === 'dir' || sandbox.backend === 'workspace' ? 'host' : 'private'
}

export function isSession(
  provider: Agent['provider'],
): provider is 'claude' | 'codex' | 'nanocode-freehand' | 'nanocode-pi' {
  return (
    provider === 'claude' ||
    provider === 'codex' ||
    provider === 'nanocode-freehand' ||
    provider === 'nanocode-pi'
  )
}

const claudeModel = /^(anthropic\/)?(claude|opus|sonnet|haiku|fable|mythos)/i
const codexModel = /^(openai\/)?(gpt-|o1|o3|o4|codex)/i

export function wireProvider(
  agent: Pick<Agent, 'api' | 'provider'> & { model?: string | undefined },
): 'claude' | 'codex' {
  if (Installed.is(agent.provider)) return Installed.provider(agent.provider, agent.api)
  if (isSession(agent.provider) && agent.model) {
    if (claudeModel.test(agent.model)) return 'claude'
    if (codexModel.test(agent.model)) return 'codex'
  }
  return agent.provider === 'codex' ? 'codex' : 'claude'
}

export function turnProvider(
  provider: 'claude' | 'codex' | 'nanocode-freehand' | 'nanocode-pi',
): 'claude' | 'codex' | 'freehand' | 'pi' {
  if (provider === 'nanocode-freehand') return 'freehand'
  return provider === 'nanocode-pi' ? 'pi' : provider
}

export function harness(agent: Pick<Agent, 'provider'>): Harness {
  if (agent.provider === 'oracle') return 'oracle'
  return Installed.is(agent.provider) ? 'installed' : 'session'
}

export function bounded<Task extends Pick<Eval.Task, 'agent' | 'verifier'>>(
  limits: Pick<Config['limits'], 'agentMaxSec' | 'verifierMaxSec'>,
  task: Task,
): Task {
  const agent =
    limits.agentMaxSec === undefined || task.agent.timeoutSec <= limits.agentMaxSec
      ? task
      : { ...task, agent: { ...task.agent, timeoutSec: limits.agentMaxSec } }
  return cuts(limits, task)
    ? { ...agent, verifier: { ...task.verifier, timeoutSec: limits.verifierMaxSec } }
    : agent
}

export function cuts(
  limits: Pick<Config['limits'], 'verifierMaxSec'>,
  task: Pick<Eval.Task, 'verifier'>,
): boolean {
  return limits.verifierMaxSec !== undefined && task.verifier.timeoutSec > limits.verifierMaxSec
}

export function lifetimeSec(
  config: Pick<Config, 'limits' | 'sandbox'>,
  rows: readonly Pick<Eval.Task, 'agent' | 'setupTimeoutSec' | 'verifier'>[],
): number {
  const lanes = Array.from(
    {
      length: Math.max(
        1,
        Math.min(rows.length, Math.max(config.sandbox.max, 1) * (config.sandbox.slots ?? 1)),
      ),
    },
    () => 0,
  )
  const longest = rows
    .map((task) => rowSec(config.limits, task))
    .sort((left, right) => right - left)
  for (const seconds of longest) lanes[lanes.indexOf(Math.min(...lanes))]! += seconds
  return Math.ceil(config.limits.setupSec + Math.max(...lanes))
}

export function leaseFor(input: {
  lifetimeSec: number
  maxSec: number
  noticeSec: number
}): number {
  return Math.max(
    input.noticeSec,
    Math.min(
      input.maxSec,
      input.lifetimeSec,
      Math.ceil(Math.sqrt(2 * input.noticeSec * input.lifetimeSec)),
    ),
  )
}

export function verifyBudgetSec(
  verifier: Pick<Eval.Task['verifier'], 'separate' | 'timeoutSec'>,
): number {
  const collectSec = (verifier.separate?.collect ?? []).reduce(
    (sum, hook) => sum + hook.timeoutSec,
    0,
  )
  return verifier.timeoutSec + collectSec
}

export function rowSec(
  limits: Pick<Config['limits'], 'setupSec'>,
  task: Pick<Eval.Task, 'agent' | 'setupTimeoutSec' | 'verifier'>,
): number {
  return (
    Math.max(task.setupTimeoutSec ?? 0, limits.setupSec) +
    task.agent.timeoutSec +
    verifyBudgetSec(task.verifier) * (task.verifier.judge ? 3 : 1)
  )
}

export function oracle(config: Pick<Config, 'agents'>): Agent | undefined {
  return config.agents.find((agent) => agent.provider === 'oracle')
}

export function disks(provider: Config['sandbox']['provider']): Config['sandbox']['disks'] {
  return provider === 'local' ? 'keep' : 'remove'
}

export function rerunAgents(parent: readonly Agent[], ids: readonly string[]): Agent[] {
  if (!ids.length) return [...parent]
  const missing = ids.filter((id) => !parent.some((agent) => agent.id === id))
  if (missing.length)
    throw new InvalidError('the run has no agent ' + missing.join(', ') + ' to rerun')
  return parent.filter((agent) => ids.includes(agent.id))
}

const fail = (message: string): never => {
  throw new InvalidError(message)
}

const integer = (candidate: unknown, name: string, minimum: number) =>
  Number.isSafeInteger(candidate) && (candidate as number) >= minimum
    ? (candidate as number)
    : fail(name + ' must be an integer of at least ' + minimum)

const choice = <T extends string>(candidate: unknown, name: string, choices: readonly T[]): T =>
  choices.includes(candidate as T)
    ? (candidate as T)
    : fail(name + ' must be one of ' + choices.join(', '))

export function parseAgents(value: unknown): Agent[] {
  if (!Array.isArray(value) || !value.length) fail('at least one agent is required')
  const agents = (value as Agent[]).map((agent: Agent) => {
    if (typeof agent?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agent.id))
      fail('an agent id is letters, digits, dots, dashes and underscores')
    if (typeof agent.model !== 'string' || !agent.model) fail(agent.id + ' names no model')
    const unknown = Object.keys(agent).filter((key) => !agentKeys.includes(key as keyof Agent))
    if (unknown.length)
      fail(
        agent.id +
          ' has keys this Worker does not know (' +
          unknown.join(', ') +
          '): deploy a Worker that runs them, rather than running another arm',
      )
    if (agent.thinking !== undefined) choice(agent.thinking, 'thinking', thinking)
    const provider = choice(agent.provider, 'provider', [
      'claude',
      'codex',
      'nanocode-freehand',
      'nanocode-pi',
      'oracle',
      ...Installed.kinds,
    ])
    if (agent.orchestration !== undefined) {
      choice(agent.orchestration, 'orchestration', ['direct', 'jobs'])
      if (provider === 'claude' && agent.orchestration !== 'direct')
        fail(
          agent.id +
            ' has the orchestration ' +
            agent.orchestration +
            ', and claude takes only direct',
        )
      if (provider !== 'codex' && provider !== 'claude')
        fail(agent.id + ' has an orchestration, which only codex and claude take')
    }
    if (agent.preflight !== undefined) {
      if (agent.preflight !== true) fail(agent.id + ' has a preflight that is not true')
      if (provider !== 'claude' && provider !== 'codex')
        fail(agent.id + ' has a preflight, which only claude and codex sessions take')
    }
    if (agent.branches !== undefined) {
      if (!Branch.valid(agent.branches))
        fail(agent.id + ' branches into a whole number of at least two sessions')
      if (provider !== 'claude' && provider !== 'codex')
        fail(agent.id + ' branches, and only a claude or codex session can')
    }
    if (agent.lazy !== undefined) {
      if (agent.lazy !== true) fail(agent.id + ' has a lazy that is not true')
      if (agent.branches === undefined)
        fail(agent.id + ' is lazy, and only an agent that branches can be')
    }
    if (agent.picker !== undefined) {
      choice(agent.picker, agent.id + ': picker', Picker.kinds)
      if (agent.branches === undefined)
        fail(agent.id + ' picks a branch, and only an agent that branches can')
      if (provider !== 'claude' && provider !== 'codex')
        fail(agent.id + ' picks a branch, which only a claude or codex session can')
    }
    if (agent.forkOn !== undefined) {
      choice(agent.forkOn, agent.id + ': forkOn', Picker.forkOns)
      if (agent.picker !== 'verify_lazy')
        fail(agent.id + ' has a forkOn, which only an agent with verify_lazy takes')
    }
    if (agent.verifierModel !== undefined) {
      if (typeof agent.verifierModel !== 'string' || !agent.verifierModel)
        fail(agent.id + ' has an empty verifierModel')
      if (agent.picker === undefined)
        fail(agent.id + ' has a verifierModel, which only an agent with a picker takes')
    }
    if (agent.verifierProvider !== undefined) {
      choice(agent.verifierProvider, agent.id + ': verifierProvider', ['claude', 'codex'])
      if (agent.picker === undefined)
        fail(agent.id + ' has a verifierProvider, which only an agent with a picker takes')
      if (agent.verifierProvider !== provider && agent.verifierModel === undefined)
        fail(
          agent.id +
            ' verifies with another provider than its own, and names no verifierModel for it',
        )
    }
    if (agent.verifierThinking !== undefined) {
      choice(agent.verifierThinking, agent.id + ': verifierThinking', thinking)
      if (agent.picker === undefined)
        fail(agent.id + ' has a verifierThinking, which only an agent with a picker takes')
    }
    if (agent.fixModel !== undefined) {
      if (typeof agent.fixModel !== 'string' || !agent.fixModel)
        fail(agent.id + ' has an empty fixModel')
      if (agent.picker !== 'verify_lazy' || agent.branches !== 2)
        fail(
          agent.id + ' has a fixModel, which only an agent with verify_lazy and two branches takes',
        )
      if (agent.fixProvider === undefined) fail(agent.id + ' has a fixModel and no fixProvider')
    }
    if (agent.fixProvider !== undefined) {
      choice(agent.fixProvider, agent.id + ': fixProvider', ['claude', 'codex'])
      if (agent.fixModel === undefined)
        fail(agent.id + ' has a fixProvider, which only an agent with a fixModel takes')
    }
    if (agent.fixThinking !== undefined) {
      choice(agent.fixThinking, agent.id + ': fixThinking', thinking)
      if (agent.fixModel === undefined)
        fail(agent.id + ' has a fixThinking, which only an agent with a fixModel takes')
    }
    for (const share of ['executorShare', 'verifierShare'] as const) {
      if (agent[share] === undefined) continue
      if (!(Number.isSafeInteger(agent[share]) && agent[share] >= 1 && agent[share] <= 100))
        fail(agent.id + ': ' + share + ' must be a whole percent from 1 to 100')
      if (agent.fixModel === undefined)
        fail(
          agent.id +
            (share === 'executorShare' ? ' has an ' : ' has a ') +
            share +
            ', which only an agent with a fixModel takes',
        )
    }
    if (
      agent.fixModel !== undefined &&
      Cascade.executorShare(agent) + Cascade.verifierShare(agent) >= 100
    )
      fail(agent.id + ': executorShare and verifierShare leave the fix no time')
    if (agent.refusalFallback !== undefined) {
      choice(agent.refusalFallback, 'refusalFallback', ['return_once', 'session'])
      if (provider !== 'claude')
        fail(agent.id + ' has a refusalFallback, which only a claude session takes')
    }
    if (agent.cellYieldMs !== undefined) {
      integer(agent.cellYieldMs, agent.id + ': cellYieldMs', 1)
      if (provider !== 'claude' && provider !== 'codex')
        fail(agent.id + ' has a cellYieldMs, which only claude and codex sessions take')
    }
    if (
      agent.escalateContextTokens !== undefined ||
      agent.escalateModel !== undefined ||
      agent.escalateToolErrors !== undefined
    ) {
      if (typeof agent.escalateModel !== 'string' || !agent.escalateModel)
        fail(agent.id + ' escalates and names no escalateModel')
      if (agent.escalateContextTokens === undefined && agent.escalateToolErrors === undefined)
        fail(
          agent.id +
            ' has an escalateModel and neither an escalateToolErrors nor an escalateContextTokens',
        )
      if (agent.escalateContextTokens !== undefined)
        integer(agent.escalateContextTokens, agent.id + ': escalateContextTokens', 1)
      if (agent.escalateToolErrors !== undefined)
        integer(agent.escalateToolErrors, agent.id + ': escalateToolErrors', 1)
      if (provider !== 'claude')
        fail(agent.id + ' has an escalateModel, which only a claude session takes')
    }
    if (agent.toolResultTokens !== undefined) {
      integer(agent.toolResultTokens, agent.id + ': toolResultTokens', 1)
      if (provider !== 'claude')
        fail(agent.id + ' has a toolResultTokens, which only a claude session takes')
    }
    if (agent.toolResultClearing !== undefined) {
      const clearing = agent.toolResultClearing
      if (
        typeof clearing !== 'object' ||
        clearing === null ||
        Object.keys(clearing).some((key) => key !== 'atLeastTokens' && key !== 'keep')
      )
        fail(agent.id + ' has a toolResultClearing that is not { atLeastTokens, keep }')
      integer(clearing.atLeastTokens, agent.id + ': toolResultClearing.atLeastTokens', 0)
      integer(clearing.keep, agent.id + ': toolResultClearing.keep', 0)
      if (provider !== 'claude')
        fail(agent.id + ' has a toolResultClearing, which only a claude session takes')
    }
    if (agent.subagents !== undefined) {
      if (agent.subagents !== false && agent.subagents !== true)
        fail(agent.id + ' has a subagents that is not a boolean')
      if (provider !== 'claude' && provider !== 'codex')
        fail(agent.id + ' has a subagents, which only claude and codex sessions take')
    }
    if (agent.codesign !== undefined) {
      if (agent.codesign !== false) fail(agent.id + ' has a codesign that is not false')
      if (provider !== 'claude' && provider !== 'codex')
        fail(agent.id + ' has a codesign, which only claude and codex sessions take')
    }
    if (agent.lateFinishCheckMs !== undefined) {
      integer(agent.lateFinishCheckMs, agent.id + ': lateFinishCheckMs', 1)
      if (provider !== 'claude')
        fail(agent.id + ' has a lateFinishCheckMs, which only a claude session takes')
      if (agent.skipFinishCheck !== undefined)
        fail(agent.id + ' has a skipFinishCheck and a lateFinishCheckMs, which never go in one arm')
    }
    if (agent.resultEffort !== undefined) {
      choice(agent.resultEffort, agent.id + ': resultEffort', efforts)
      if (provider !== 'claude')
        fail(agent.id + ' has a resultEffort, which only a claude session takes')
    }
    if (agent.yieldFloorMs !== undefined) {
      integer(agent.yieldFloorMs, agent.id + ': yieldFloorMs', 1)
      if (provider !== 'claude')
        fail(agent.id + ' has a yieldFloorMs, which only a claude session takes')
    }
    if (agent.stallNudgeMs !== undefined) {
      integer(agent.stallNudgeMs, agent.id + ': stallNudgeMs', 1)
      if (provider !== 'claude')
        fail(agent.id + ' has a stallNudgeMs, which only a claude session takes')
    }
    if (agent.hedgeCapPercent !== undefined) {
      if (
        !(
          Number.isSafeInteger(agent.hedgeCapPercent) &&
          agent.hedgeCapPercent >= 0 &&
          agent.hedgeCapPercent <= 100
        )
      )
        fail(agent.id + ': hedgeCapPercent must be a whole percent from 0 to 100')
      if (
        provider !== 'claude' &&
        provider !== 'codex' &&
        !(Installed.is(provider) && Installed.releases[provider].source === 'runtime')
      )
        fail(agent.id + ' has a hedgeCapPercent, which only a nanocode session or agent takes')
    }
    if (agent.yieldShare !== undefined) {
      if (
        !(
          Number.isSafeInteger(agent.yieldShare) &&
          agent.yieldShare >= 1 &&
          agent.yieldShare <= 100
        )
      )
        fail(agent.id + ': yieldShare must be a whole percent from 1 to 100')
      if (provider !== 'claude')
        fail(agent.id + ' has a yieldShare, which only a claude session takes')
    }
    if (agent.finishRetries !== undefined) {
      integer(agent.finishRetries, agent.id + ': finishRetries', 1)
      if (provider !== 'claude')
        fail(agent.id + ' has a finishRetries, which only a claude session takes')
      if (agent.skipFinishCheck !== undefined)
        fail(agent.id + ' has a skipFinishCheck and a finishRetries, which never go in one arm')
    }
    for (const lever of finishLevers) {
      if (agent[lever] === undefined) continue
      if (agent[lever] !== true) fail(agent.id + ' has a ' + lever + ' that is not true')
      if (provider !== 'claude')
        fail(agent.id + ' has a ' + lever + ', which only a claude session takes')
    }
    if (agent.finishCheck !== undefined && agent.skipFinishCheck !== undefined)
      fail(agent.id + ' has a skipFinishCheck and a finishCheck, which never go in one arm')
    if (agent.finishAmbiguity !== undefined && agent.skipFinishCheck !== undefined)
      fail(agent.id + ' has a skipFinishCheck and a finishAmbiguity, which never go in one arm')
    if (agent.lenientPatches !== undefined) {
      if (agent.lenientPatches !== true) fail(agent.id + ' has a lenientPatches that is not true')
      if (provider !== 'codex')
        fail(agent.id + ' has a lenientPatches, which only a codex session takes')
    }
    for (const limit of ['contextWindow', 'maxOutputTokens'] as const) {
      if (agent[limit] === undefined) continue
      integer(agent[limit], agent.id + ': ' + limit, 1)
      if (provider !== 'codex' && provider !== 'claude')
        fail(agent.id + ' has a ' + limit + ', which only claude and codex sessions take')
    }
    if (agent.minWaitMs !== undefined) {
      integer(agent.minWaitMs, agent.id + ': minWaitMs', 1)
      if (provider !== 'codex')
        fail(agent.id + ' has a minWaitMs, which only a codex session takes')
    }
    if (agent.verificationRequested !== undefined) {
      if (agent.verificationRequested !== true)
        fail(agent.id + ' has a verificationRequested that is not true')
      if (provider !== 'codex')
        fail(agent.id + ' has a verificationRequested, which only a codex session takes')
    }
    if (agent.singleVerification !== undefined) {
      if (agent.singleVerification !== true)
        fail(agent.id + ' has a singleVerification that is not true')
      if (provider !== 'codex')
        fail(agent.id + ' has a singleVerification, which only a codex session takes')
    }
    if (agent.persistFinish !== undefined) {
      if (agent.persistFinish !== true) fail(agent.id + ' has a persistFinish that is not true')
      if (provider !== 'claude' && provider !== 'codex')
        fail(agent.id + ' has a persistFinish, which only a claude or codex session takes')
    }
    if (agent.promptVariant !== undefined) {
      choice(agent.promptVariant, agent.id + ': promptVariant', promptVariants)
      if (provider !== 'codex')
        fail(agent.id + ' has a promptVariant, which only a codex session takes')
    }
    if (agent.toolProfile !== undefined) {
      choice(agent.toolProfile, agent.id + ': toolProfile', toolProfiles)
      if (provider !== 'codex')
        fail(agent.id + ' has a toolProfile, which only a codex session takes')
    }
    const named = Installed.is(provider) && Installed.releases[provider].provider === 'api'
    if (agent.api !== undefined || named) {
      if (!named) fail(agent.id + ' has an api, which ' + provider + ' does not take')
      choice(agent.api, agent.id + ': the api of ' + provider, Object.keys(Installed.apis))
    }
    return {
      ...(agent.api ? { api: agent.api } : {}),
      ...(agent.branches === undefined ? {} : { branches: agent.branches }),
      ...(agent.briefFinal ? { briefFinal: true as const } : {}),
      ...(agent.briefFinish ? { briefFinish: true as const } : {}),
      ...(agent.cellYieldMs === undefined ? {} : { cellYieldMs: agent.cellYieldMs }),
      ...(agent.clearingCacheFloors ? { clearingCacheFloors: true as const } : {}),
      ...(agent.omitMediaOnEmptyCut ? { omitMediaOnEmptyCut: true as const } : {}),
      ...(agent.codesign === false ? { codesign: false as const } : {}),
      ...(agent.cyberAccessProgram ? { cyberAccessProgram: agent.cyberAccessProgram } : {}),
      ...(agent.contextWindow === undefined ? {} : { contextWindow: agent.contextWindow }),
      ...(agent.escalateContextTokens === undefined
        ? {}
        : { escalateContextTokens: agent.escalateContextTokens }),
      ...(agent.escalateModel ? { escalateModel: agent.escalateModel } : {}),
      ...(agent.escalateToolErrors === undefined
        ? {}
        : { escalateToolErrors: agent.escalateToolErrors }),
      ...(agent.finishAmbiguity ? { finishAmbiguity: true as const } : {}),
      ...(agent.finishCheck ? { finishCheck: true as const } : {}),
      ...(agent.finishRetries === undefined ? {} : { finishRetries: agent.finishRetries }),
      ...(agent.executorShare === undefined ? {} : { executorShare: agent.executorShare }),
      ...(agent.fixModel ? { fixModel: agent.fixModel } : {}),
      ...(agent.fixProvider ? { fixProvider: agent.fixProvider } : {}),
      ...(agent.fixThinking ? { fixThinking: agent.fixThinking } : {}),
      ...(agent.foldFinish ? { foldFinish: true as const } : {}),
      ...(agent.forkOn ? { forkOn: agent.forkOn } : {}),
      id: agent.id,
      ...(agent.lateFinishCheckMs === undefined
        ? {}
        : { lateFinishCheckMs: agent.lateFinishCheckMs }),
      ...(agent.lazy || Picker.lazy(agent.picker) ? { lazy: true as const } : {}),
      ...(agent.leanCells ? { leanCells: true as const } : {}),
      ...(agent.lenientPatches ? { lenientPatches: true as const } : {}),
      ...(agent.lowEffortRounds ? { lowEffortRounds: true as const } : {}),
      ...(agent.maxOutputTokens === undefined ? {} : { maxOutputTokens: agent.maxOutputTokens }),
      ...(agent.minWaitMs === undefined ? {} : { minWaitMs: agent.minWaitMs }),
      model: agent.model,
      ...(agent.orchestration ? { orchestration: agent.orchestration } : {}),
      ...(agent.persistFinish ? { persistFinish: true as const } : {}),
      ...(agent.picker ? { picker: agent.picker } : {}),
      ...(agent.preflight ? { preflight: true as const } : {}),
      ...(agent.promptVariant ? { promptVariant: agent.promptVariant } : {}),
      provider,
      ...(agent.refusalFallback ? { refusalFallback: agent.refusalFallback } : {}),
      ...(agent.resultEffort ? { resultEffort: agent.resultEffort } : {}),
      ...(agent.singleVerification ? { singleVerification: true as const } : {}),
      ...(agent.skipFinishCheck ? { skipFinishCheck: true as const } : {}),
      ...(agent.stopAtTarget ? { stopAtTarget: true as const } : {}),
      ...(agent.subagents === undefined ? {} : { subagents: agent.subagents }),
      ...(agent.thinking ? { thinking: agent.thinking } : {}),
      ...(agent.toolProfile ? { toolProfile: agent.toolProfile } : {}),
      ...(agent.toolResultClearing === undefined
        ? {}
        : {
            toolResultClearing: {
              atLeastTokens: agent.toolResultClearing.atLeastTokens,
              keep: agent.toolResultClearing.keep,
            },
          }),
      ...(agent.toolResultTokens === undefined ? {} : { toolResultTokens: agent.toolResultTokens }),
      ...(agent.yieldFloorMs === undefined ? {} : { yieldFloorMs: agent.yieldFloorMs }),
      ...(agent.verificationRequested ? { verificationRequested: true as const } : {}),
      ...(agent.yieldShare === undefined ? {} : { yieldShare: agent.yieldShare }),
      ...(agent.stallNudgeMs === undefined ? {} : { stallNudgeMs: agent.stallNudgeMs }),
      ...(agent.hedgeCapPercent === undefined ? {} : { hedgeCapPercent: agent.hedgeCapPercent }),
      ...(agent.verifierModel ? { verifierModel: agent.verifierModel } : {}),
      ...(agent.verifierProvider ? { verifierProvider: agent.verifierProvider } : {}),
      ...(agent.verifierShare === undefined ? {} : { verifierShare: agent.verifierShare }),
      ...(agent.verifierThinking ? { verifierThinking: agent.verifierThinking } : {}),
    }
  })
  if (new Set(agents.map((agent) => agent.id)).size !== agents.length)
    fail('agent ids must be unique')
  if (agents.some((agent) => agent.provider === 'oracle') && agents.length > 1)
    fail('an oracle run has the oracle as its only agent')
  return agents
}

export function parse(value: unknown): Config {
  const config = value as Config
  const amount = (candidate: unknown, name: string) =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0
      ? candidate
      : fail(name + ' must be a non-negative number')

  if (typeof config !== 'object' || config === null) fail('the run configuration is not an object')
  if (typeof config.name !== 'string' || !config.name) fail('name is required')
  const agents = parseAgents(config.agents)

  let judge: Judge | undefined
  if (config.judge !== undefined) {
    if (typeof config.judge?.model !== 'string' || !config.judge.model)
      fail('the judge names no model')
    if (config.judge.thinking !== undefined) choice(config.judge.thinking, 'thinking', thinking)
    judge = {
      model: config.judge.model,
      provider: choice(config.judge.provider, 'judge.provider', ['claude', 'codex']),
      ...(config.judge.thinking ? { thinking: config.judge.thinking } : {}),
    }
  }

  const payer =
    config.payer === undefined ? 'deployment' : choice<Payer>(config.payer, 'payer', payers)
  const unpaid =
    payer === 'plan'
      ? [
          ...agents.flatMap((agent) => {
            const resolved = agent.provider === 'oracle' ? 'oracle' : wireProvider(agent)
            const fix = agent.fixProvider
              ? wireProvider({ model: agent.fixModel, provider: agent.fixProvider })
              : undefined
            const verifier = agent.verifierProvider
              ? wireProvider({ model: Picker.model(agent), provider: agent.verifierProvider })
              : undefined
            return [
              {
                id: agent.id,
                label: Installed.is(agent.provider) ? agent.provider : resolved,
                provider: resolved,
              },
              ...(fix ? [{ id: agent.id + ' fix', label: fix, provider: fix }] : []),
              ...(verifier
                ? [{ id: agent.id + ' verifier', label: verifier, provider: verifier }]
                : []),
            ]
          }),
          ...(judge
            ? [
                {
                  id: 'the judge',
                  label: wireProvider(judge),
                  provider: wireProvider(judge) as string,
                },
              ]
            : []),
        ].find((agent) => agent.provider !== 'claude' && agent.provider !== 'oracle')
      : undefined
  if (unpaid)
    fail(
      'payer plan pays for claude agents with the Claude plan signed in on the Worker, and ' +
        unpaid.id +
        ' is ' +
        unpaid.label,
    )

  let webBlocklist: Blocklist.List | undefined
  if (config.webBlocklist !== undefined) {
    try {
      webBlocklist = [...Blocklist.valid(config.webBlocklist)]
    } catch (error) {
      fail((error as Error).message)
    }
    const open = agents.find((agent) => !Blocklist.enforced.includes(agent.provider))
    if (open)
      fail(
        open.id +
          ' is ' +
          open.provider +
          ', and a run with a web blocklist takes only agents that enforce it: ' +
          Blocklist.enforced.join(', '),
      )
  }

  if (typeof config.eval?.name !== 'string') fail('eval names the imported eval to run')
  const reference = Eval.reference(
    config.eval.name + (config.eval.version ? '@' + config.eval.version : ''),
  )
  if (
    config.only !== undefined &&
    (!Array.isArray(config.only) || config.only.some((id) => typeof id !== 'string'))
  )
    fail('only is a list of task ids')

  const sandbox = config.sandbox ?? fail('sandbox is required')
  const backend = choice<Backend>(sandbox.backend, 'sandbox.backend', [
    'auto',
    'dir',
    'hybrid',
    'krun',
    'ns',
    'workspace',
  ])
  const networks =
    Slot.networks[
      backend === 'auto' || backend === 'hybrid'
        ? 'krun'
        : backend === 'workspace'
          ? 'dir'
          : backend
    ]
  if (!networks.includes(sandbox.network))
    fail('sandbox.network of the ' + backend + ' backend is ' + networks.join(' or '))
  if (sandbox.packageArchive !== undefined && typeof sandbox.packageArchive !== 'boolean')
    fail('sandbox.packageArchive is true or false')
  if (sandbox.packageArchive && (backend === 'dir' || backend === 'workspace'))
    fail('sandbox.packageArchive needs the krun or the ns backend')
  if (sandbox.verifierCache !== undefined && typeof sandbox.verifierCache !== 'boolean')
    fail('sandbox.verifierCache is true or false')
  if (sandbox.verifierCache && (backend === 'dir' || backend === 'workspace'))
    fail('sandbox.verifierCache needs the krun or the ns backend')
  if (sandbox.isolate !== undefined && sandbox.isolate !== true)
    fail('sandbox.isolate is true or absent')
  if (sandbox.isolate) {
    shared(sandbox, 'sandbox')
    if (sandbox.opened) shared(sandbox.opened, 'sandbox.opened')
  }
  if (
    config.key !== undefined &&
    (typeof config.key !== 'object' ||
      config.key === null ||
      (config.key.deposit === undefined && config.key.topUp === undefined) ||
      (config.key.deposit !== undefined &&
        !(typeof config.key.deposit === 'number' && config.key.deposit > 0)) ||
      (config.key.topUp !== undefined &&
        !(typeof config.key.topUp === 'number' && config.key.topUp >= 0)))
  )
    fail('key holds a deposit above zero, a topUp of at least zero, or both')
  const budget = config.budget ?? fail('budget is required')
  const limits = config.limits ?? fail('limits is required')
  if (limits.noDeadline !== undefined && typeof limits.noDeadline !== 'boolean')
    fail('limits.noDeadline is true or false')
  if (sandbox.leaseSec !== undefined && !(sandbox.leaseSec >= limits.leaseSec))
    fail('sandbox.leaseSec is at least limits.leaseSec, the notice a renewal is given')
  if (backend === 'workspace' && sandbox.max !== 0)
    fail('the workspace backend runs rows in the Worker and opens no sandbox: sandbox.max is 0')
  if (sandbox.provider === 'e2b' && sandbox.max > 0)
    e2b(
      {
        backend: sandbox.opened?.backend ?? backend,
        ...(sandbox.leaseSec === undefined ? {} : { leaseSec: sandbox.leaseSec }),
      },
      'the run',
    )
  return {
    agents,
    attempts: integer(config.attempts, 'attempts', 1),
    budget: {
      ...(budget.modelUsd === undefined
        ? {}
        : { modelUsd: amount(budget.modelUsd, 'budget.modelUsd') }),
      sandboxUsd: amount(budget.sandboxUsd, 'budget.sandboxUsd'),
    },
    eval: reference,
    ...(judge ? { judge } : {}),
    ...(config.key === undefined
      ? {}
      : {
          key: {
            ...(config.key.deposit === undefined ? {} : { deposit: config.key.deposit }),
            ...(config.key.topUp === undefined ? {} : { topUp: config.key.topUp }),
          },
        }),
    ...(config.limit === undefined ? {} : { limit: integer(config.limit, 'limit', 1) }),
    limits: {
      ...(limits.agentMaxSec === undefined
        ? {}
        : { agentMaxSec: integer(limits.agentMaxSec, 'limits.agentMaxSec', 1) }),
      attachSec: integer(limits.attachSec, 'limits.attachSec', 1),
      claims: integer(limits.claims, 'limits.claims', 1),
      leaseSec: integer(limits.leaseSec, 'limits.leaseSec', 1),
      ...(limits.noDeadline ? { noDeadline: true as const } : {}),
      setupSec: integer(limits.setupSec, 'limits.setupSec', 1),
      stepRetries: integer(limits.stepRetries, 'limits.stepRetries', 0),
      ...(limits.verifierMaxSec === undefined
        ? {}
        : { verifierMaxSec: integer(limits.verifierMaxSec, 'limits.verifierMaxSec', 1) }),
    },
    name: config.name,
    ...(config.only?.length ? { only: [...config.only] } : {}),
    ...(webBlocklist ? { webBlocklist } : {}),
    ...(config.paces === undefined
      ? {}
      : {
          paces: Object.fromEntries(
            Object.entries(
              typeof config.paces === 'object' && config.paces !== null
                ? config.paces
                : fail('paces holds the requests a minute of each model it names'),
            ).map(([model, perMin]) => [
              agents.some((agent) => agent.model === model) || judge?.model === model
                ? model
                : fail('paces names ' + model + ', the model of no agent and no judge of the run'),
              Pace.valid(perMin)
                ? perMin
                : fail('paces.' + model + ' is the requests a minute of the model, above zero'),
            ]),
          ),
        }),
    ...(payer === 'plan' ? { payer } : {}),
    ...(config.prices === undefined
      ? {}
      : {
          prices: Object.fromEntries(
            Object.entries(
              typeof config.prices === 'object' && config.prices !== null
                ? config.prices
                : fail('prices holds a price for each model it names'),
            ).map(([model, price]) => [
              model,
              {
                cachedUsd: amount(price?.cachedUsd, 'prices.' + model + '.cachedUsd'),
                inputUsd: amount(price?.inputUsd, 'prices.' + model + '.inputUsd'),
                outputUsd: amount(price?.outputUsd, 'prices.' + model + '.outputUsd'),
                ...(price?.writeUsd === undefined
                  ? {}
                  : {
                      writeUsd: {
                        fiveMinutes: amount(
                          price.writeUsd?.fiveMinutes,
                          'prices.' + model + '.writeUsd.fiveMinutes',
                        ),
                        oneHour: amount(
                          price.writeUsd?.oneHour,
                          'prices.' + model + '.writeUsd.oneHour',
                        ),
                      },
                    }),
              },
            ]),
          ),
        }),
    ...(config.rerun === undefined
      ? {}
      : {
          rerun: {
            run:
              typeof config.rerun?.run === 'string' && /^[0-9a-f-]{36}$/.test(config.rerun.run)
                ? config.rerun.run
                : fail('rerun.run is the id of a run'),
            select: choice(config.rerun.select, 'rerun.select', ['errored', 'failed', 'unpassed']),
          },
        }),
    sandbox: {
      backend,
      ...(sandbox.cpusPerThread === undefined
        ? {}
        : {
            cpusPerThread:
              sandbox.cpusPerThread === null ||
              (typeof sandbox.cpusPerThread === 'number' && sandbox.cpusPerThread > 0)
                ? sandbox.cpusPerThread
                : fail(
                    'sandbox.cpusPerThread is a number above 0, or null to count no vCPUs of rows',
                  ),
          }),
      disks: choice(sandbox.disks ?? 'keep', 'sandbox.disks', ['keep', 'remove']),
      ...(sandbox.freeDiskMb === undefined
        ? {}
        : { freeDiskMb: integer(sandbox.freeDiskMb, 'sandbox.freeDiskMb', 1) }),
      ...(sandbox.isolate ? { isolate: true as const } : {}),
      ...(sandbox.leaseSec === undefined
        ? {}
        : { leaseSec: integer(sandbox.leaseSec, 'sandbox.leaseSec', 1) }),
      max: integer(sandbox.max, 'sandbox.max', 0),
      ...(sandbox.memoryMb === undefined
        ? {}
        : { memoryMb: integer(sandbox.memoryMb, 'sandbox.memoryMb', 1) }),
      network: sandbox.network,
      ...(sandbox.opened === undefined ? {} : { opened: opened(sandbox.opened, 'sandbox.opened') }),
      ...(sandbox.packageArchive ? { packageArchive: true as const } : {}),
      pollMs: integer(sandbox.pollMs, 'sandbox.pollMs', 1),
      provider: choice(sandbox.provider, 'sandbox.provider', ['e2b', 'gateway', 'local']),
      ...(sandbox.runtime === undefined
        ? {}
        : {
            runtime: {
              bytes: integer(sandbox.runtime?.bytes, 'sandbox.runtime.bytes', 1),
              digest: /^[0-9a-f]{64}$/.test(String(sandbox.runtime?.digest))
                ? sandbox.runtime.digest
                : fail('sandbox.runtime.digest is a SHA-256 in hex'),
            },
          }),
      ...(sandbox.slots === undefined ? {} : { slots: integer(sandbox.slots, 'sandbox.slots', 1) }),
      ...(typeof sandbox.template === 'string' ? { template: sandbox.template } : {}),
      ...(sandbox.templates === undefined
        ? {}
        : {
            templates:
              Array.isArray(sandbox.templates) &&
              sandbox.templates.length > 0 &&
              sandbox.templates.every((template) => typeof template === 'string')
                ? sandbox.templates
                : fail('sandbox.templates is a list of the templates the run picks from'),
          }),
      ...(sandbox.timeoutSec === undefined
        ? {}
        : { timeoutSec: integer(sandbox.timeoutSec, 'sandbox.timeoutSec', 1) }),
      ...(sandbox.verifierCache ? { verifierCache: true as const } : {}),
      ...(sandbox.warm === undefined
        ? {}
        : {
            warm: {
              idleSec: integer(sandbox.warm?.idleSec, 'sandbox.warm.idleSec', 1),
              usd: amount(sandbox.warm?.usd, 'sandbox.warm.usd'),
            },
          }),
    },
  }
}

export function check(config: Config, tasks: readonly Eval.Task[]): void {
  const usesWorkspace =
    config.sandbox.backend === 'workspace' ||
    (config.sandbox.backend === 'hybrid' &&
      tasks.some((task) => task.environment.kind === 'workspace'))
  if (usesWorkspace)
    for (const agent of config.agents) {
      const named = 'the agent ' + agent.id
      if (harness(agent) === 'installed')
        throw new UnsupportedError(
          named + ' is an installed command, which runs in a slot, not in a workspace',
        )
      if (agent.branches || agent.picker || agent.preflight || Cascade.on(agent))
        throw new UnsupportedError(
          named +
            ' branches, picks, cascades or takes a preflight, which a workspace row does not run',
        )
    }
  const fail = (message: string): never => {
    throw new InvalidError(message)
  }
  if (!tasks.length) fail('the run selects no task')
  if (new Set(tasks.map((task) => task.name)).size !== tasks.length)
    fail('task names must be unique')
  const wanted = kind(config.sandbox.backend)
  const hybrid = config.sandbox.backend === 'hybrid'
  const solved = oracle(config) !== undefined
  for (const task of tasks) {
    const inWorkspace = task.environment.kind === 'workspace'
    const offline = Eval.offline(task)
    if (
      offline.length &&
      !inWorkspace &&
      (config.sandbox.backend === 'dir' || config.sandbox.network !== 'private')
    )
      throw new UnsupportedError(
        task.name +
          ' closes the network of its ' +
          offline.join(' and its ') +
          ', which only krun and ns slots on a private network enforce',
      )
    if (
      task.compose &&
      (!['auto', 'hybrid', 'ns'].includes(config.sandbox.backend) ||
        config.sandbox.network !== 'private')
    )
      throw new UnsupportedError(
        task.name + ' has Compose services, which run on ns slots on a private network',
      )
    const allowed = hybrid
      ? task.environment.kind === 'workspace' || task.environment.kind === 'disk'
      : task.environment.kind === wanted
    if (!allowed)
      fail(
        task.name +
          ' was imported with a ' +
          task.environment.kind +
          ' environment, and the ' +
          config.sandbox.backend +
          ' backend runs ' +
          (hybrid ? 'workspace or disk' : wanted) +
          ' environments: ' +
          (task.environment.kind === 'dir'
            ? 'run it with --backend dir, or import it again without --backend dir on a machine that builds disks'
            : task.environment.kind === 'workspace'
              ? 'run it with --backend workspace or --backend hybrid, or import it again with the backend it runs on'
              : 'run it on krun or ns slots, or import it again with --backend dir'),
      )
    if (solved && !task.solution) fail(task.name + ' carries no solution for the oracle')
    if (task.verifier.judge && !config.judge)
      fail(task.name + ' is graded by a model: the run must name a judge')
  }
}

export function cellYield(
  agent: Pick<Agent, 'cellYieldMs' | 'orchestration'> | undefined,
  envValue: string | undefined,
): number | undefined {
  if (agent?.cellYieldMs !== undefined) return agent.cellYieldMs
  if (agent?.orchestration === 'direct') return undefined
  if (!envValue) return undefined
  const parsed = Number(envValue)
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
}
