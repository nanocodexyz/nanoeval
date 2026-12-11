export type AttemptOutcome = 'active' | 'errored' | 'failed' | 'passed' | 'unclaimed'

export type ExecutionMode = 'container' | 'sandboxless' | 'unknown'

export type TimingPhase = {
  finishedAt: number
  startedAt: number
}

export type RunAttempt = {
  agent: string
  durationMs?: number
  error?: string
  failure?: {
    kind: string
    message: string
  }
  finishedAt?: number
  id: string
  n: number
  outcome: AttemptOutcome | null
  phase?: string
  reward: number | null
  sandbox?: {
    backend?: string
    provider?: string
  } | null
  startedAt?: number
  task: string
  timing?: {
    agentExecution?: TimingPhase
    agentSetup?: TimingPhase
    environmentSetup?: TimingPhase
    judge?: TimingPhase
    verifier?: TimingPhase
  }
}

export type RunAgentSummary = {
  attempts?: number
  costUsd?: number | null
  errored?: number
  failed?: number
  inputTokens?: number
  outputTokens?: number
  passed?: number
  reasoningTokens?: number
  routes?: readonly {
    effort?: string
    model?: string
    payer?: string
    provider?: string
  }[]
}

export type RunSnapshot = {
  agents: Record<string, RunAgentSummary>
  attempts: readonly RunAttempt[]
  counts?: {
    active?: number
    errored?: number
    failed?: number
    passed?: number
    total?: number
    unclaimed?: number
  }
  createdAt?: number
  eval?: {
    name: string
    version: string
  }
  finishedAt?: number | null
  id: string
  name?: string
  nanocode?: {
    hands?: readonly string[]
    harness?: string
  }
  rerunOf?: string | null
  reruns?: readonly string[]
  runners?: readonly {
    capabilities?: {
      backend?: string
    } | null
  }[]
  spend?: {
    modelUsd?: number
    sandboxUsd?: number
    toolsUsd?: number
  }
  start?: {
    agentMs?: number | null
    claimMs?: number | null
    environmentMs?: number | null
    modelMs?: number | null
    runnerMs?: number | null
    verdictMs?: number | null
  }
  state?: string
}

export type ArmGroup = {
  agent?: string
  backend?: string
  build?: string
  effort: string
  harness?: string
  id: string
  kind: 'baseline' | 'competitor' | 'cost-sweep' | 'stock'
  label: string
  model: string
  runIds: readonly string[]
  suite: 'deep-swe' | 'terminal-bench'
}

export type TaskCounts = {
  errored: number
  failed: number
  passed: number
  scored: number
  unclaimed: number
}

export type ErrorBreakdown = {
  count: number
  kind: string
  sample: string
}

export type ScoreEntry = {
  agentVersion: string | null
  backend: string | null
  build: string | null
  ci95: number
  comparable: boolean
  costPerPass: number | null
  costPerTrial: number | null
  effort: string
  errored: number
  errors: readonly ErrorBreakdown[]
  executionMode: ExecutionMode
  failed: number
  firstEnvSec: number | null
  harness: string
  id: string
  kind: 'baseline' | 'competitor' | 'cost-sweep' | 'stock'
  label: string
  meanDurationSec: number | null
  medianDurationSec: number | null
  medianSetupSec: number | null
  model: string
  pareto: boolean
  passed: number
  perTask: Record<string, { durationSec?: number | null; passed: number; scored: number }>
  pooledRate: number | null
  runIds: readonly string[]
  score: number
  scored: number
  source: 'harbor' | 'nanoeval'
  state: string
  tasksCovered: number
  totalCostUsd: number | null
  totalRows: number
  unclaimed: number
}

export type PerTaskRow = {
  bestEntries: readonly string[]
  bestRate: number
  category: 'cpu' | 'gpu' | 'mcp'
  rates: Record<string, { passed: number; rate: number; scored: number }>
  task: string
}

export type SameTaskComparison = {
  ahead: number
  armId: string
  armLabel: string
  armScore: number
  baselineId: string
  baselineLabel: string
  baselineScore: number
  behind: number
  deltaPoints: number
  overlapTasks: number
  tied: number
}

export type BackendComparison = {
  ahead: number
  behind: number
  containerBackend: string | null
  containerCostPerPass: number | null
  containerId: string
  containerLabel: string
  containerMedianSec: number | null
  containerScore: number
  containerSetupSec: number | null
  costDeltaPct: number | null
  deltaPoints: number
  model: string
  overlapTasks: number
  sandboxlessBackend: string | null
  sandboxlessCostPerPass: number | null
  sandboxlessId: string
  sandboxlessLabel: string
  sandboxlessMedianSec: number | null
  sandboxlessScore: number
  sandboxlessSetupSec: number | null
  speedupFactor: number | null
  tied: number
}

export type SuiteScoreboard = {
  backendComparisons: readonly BackendComparison[]
  comparisons: readonly SameTaskComparison[]
  entries: readonly ScoreEntry[]
  oracle: {
    cheapestPassCoverage: number
    costPerPass: number | null
    score: number
  }
  perTask: readonly PerTaskRow[]
  suite: 'deep-swe' | 'terminal-bench'
  taskCount: number
  tasks: readonly string[]
  version: string
}

export const gpuTasks = new Set(['fp8-rmsnorm-gemm', 'jax-speedrun-gpu', 'math-eval-grader'])

export const mcpTasks = new Set(['medical-claims-processing'])

export function isSandboxlessBackend(backend: string | null | undefined): boolean {
  if (!backend) return false
  const lower = backend.trim().toLowerCase()
  return lower === 'workspace' || lower === 'sandboxless' || lower === 'virtual-workspace'
}

export function classifyExecutionMode(backend: string | null | undefined): ExecutionMode {
  if (!backend) return 'unknown'
  if (isSandboxlessBackend(backend)) return 'sandboxless'
  const lower = backend.trim().toLowerCase()
  if (
    lower === 'ns' ||
    lower === 'krun' ||
    lower === 'modal' ||
    lower === 'docker' ||
    lower === 'e2b' ||
    lower === 'container'
  ) {
    return 'container'
  }
  return 'unknown'
}

export function inferRunBackend(run: RunSnapshot): string | null {
  const counts = new Map<string, number>()
  for (const attempt of run.attempts) {
    const backend = attempt.sandbox?.backend?.trim().toLowerCase()
    if (backend) counts.set(backend, (counts.get(backend) ?? 0) + 1)
  }
  if (counts.size > 0) {
    return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]![0]
  }
  for (const runner of run.runners ?? []) {
    const backend = runner.capabilities?.backend?.trim().toLowerCase()
    if (backend) counts.set(backend, (counts.get(backend) ?? 0) + 1)
  }
  if (counts.size > 0) {
    return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]![0]
  }
  return null
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

function phaseSec(phase: TimingPhase | undefined): number | null {
  if (!phase) return null
  const delta = phase.finishedAt - phase.startedAt
  return Number.isFinite(delta) && delta >= 0 ? delta / 1000 : null
}

function attemptDurationSec(attempt: RunAttempt): number | null {
  if (
    typeof attempt.durationMs === 'number' &&
    Number.isFinite(attempt.durationMs) &&
    attempt.durationMs >= 0
  ) {
    return attempt.durationMs / 1000
  }
  if (
    typeof attempt.startedAt === 'number' &&
    typeof attempt.finishedAt === 'number' &&
    Number.isFinite(attempt.finishedAt - attempt.startedAt) &&
    attempt.finishedAt >= attempt.startedAt
  ) {
    return (attempt.finishedAt - attempt.startedAt) / 1000
  }
  return null
}

function attemptSetupSec(attempt: RunAttempt): number | null {
  const envSec = phaseSec(attempt.timing?.environmentSetup)
  const agentSetupSec = phaseSec(attempt.timing?.agentSetup)
  if (envSec === null && agentSetupSec === null) return null
  return (envSec ?? 0) + (agentSetupSec ?? 0)
}

export function isPiHarness(harness: string): boolean {
  const lower = harness.trim().toLowerCase()
  return (
    lower === 'pi' ||
    lower.startsWith('pi-') ||
    lower.startsWith('pi ') ||
    lower.includes('pi-coding')
  )
}

export function isComparableModel(model: string): boolean {
  const normalized = model.trim().toLowerCase()
  const isGpt = normalized.startsWith('gpt-') || normalized.startsWith('gpt ')
  if (!isGpt) return true
  return normalized.includes('6.2') || normalized.includes('6.3')
}

export function normalizeTaskName(raw: string): string {
  const trimmed = raw.trim()
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

export function taskCategory(task: string): 'cpu' | 'gpu' | 'mcp' {
  if (gpuTasks.has(task)) return 'gpu'
  if (mcpTasks.has(task)) return 'mcp'
  return 'cpu'
}

export function computeTaskMean(
  perTask: Readonly<Record<string, { passed: number; scored: number }>>,
): {
  ci95: number
  passed: number
  pooledRate: number | null
  score: number
  scored: number
  tasksCovered: number
} {
  const tasks = Object.values(perTask).filter((item) => item.scored > 0)
  if (tasks.length === 0)
    return {
      ci95: 0,
      passed: 0,
      pooledRate: null,
      score: 0,
      scored: 0,
      tasksCovered: 0,
    }
  let rateSum = 0
  let varianceSum = 0
  let passed = 0
  let scored = 0
  const rates: number[] = []
  for (const item of tasks) {
    const rate = item.passed / item.scored
    rates.push(rate)
    rateSum += rate
    passed += item.passed
    scored += item.scored
    if (item.scored > 1) varianceSum += (rate * (1 - rate)) / (item.scored - 1)
  }
  const count = tasks.length
  const mean = rateSum / count
  const hasSingleTrial = tasks.some((item) => item.scored === 1)
  let ci95: number
  if (!hasSingleTrial) {
    ci95 = (1.96 * Math.sqrt(varianceSum)) / count
  } else if (tasks.every((item) => item.scored === 1)) {
    const betweenVar =
      count > 1 ? rates.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (count - 1) : 0
    ci95 = count > 1 ? 1.96 * Math.sqrt(betweenVar / count) : 0
  } else {
    const mixedVarSum =
      varianceSum +
      tasks.reduce(
        (sum, item, idx) => (item.scored === 1 ? sum + (rates[idx]! - mean) ** 2 : sum),
        0,
      )
    ci95 = (1.96 * Math.sqrt(mixedVarSum)) / count
  }
  return {
    ci95,
    passed,
    pooledRate: scored > 0 ? passed / scored : null,
    score: mean,
    scored,
    tasksCovered: count,
  }
}

export function normalizeErrorSample(message: string): string {
  const singleLine = message.replace(/\s+/g, ' ').trim()
  if (singleLine.includes('429')) return 'HTTP 429 rate/spend limit'
  if (singleLine.includes('CERTIFICATE_VERIFY_FAILED'))
    return 'Verifier SSL certificate verify failed'
  if (singleLine.includes('sandbox of runner') && singleLine.includes('ended after'))
    return 'Runner sandbox lease expired mid-attempt'
  if (singleLine.includes('not set up for the krun backend'))
    return 'Remote runner missing krun sandbox setup'
  if (singleLine.includes('separate/up')) return 'krun slot boot ENOENT (separate/up)'
  if (singleLine.includes('lost its runner')) return 'Runner lease lost during attempt'
  if (singleLine.includes('530')) return 'HTTP 530 tunnel/origin error'
  return singleLine.slice(0, 96)
}

function outcomePriority(outcome: AttemptOutcome | null): number {
  if (outcome === 'passed' || outcome === 'failed') return 4
  if (outcome === 'active') return 3
  if (outcome === 'unclaimed') return 2
  return 1
}

const agentFaultKinds = new Set([
  'agent',
  'agent_out_of_memory',
  'agent_refusal',
  'agent_timeout',
  'budget',
])

export function isAgentFaultError(attempt: Pick<RunAttempt, 'failure' | 'outcome'>): boolean {
  return (
    attempt.outcome === 'errored' &&
    Boolean(attempt.failure && agentFaultKinds.has(attempt.failure.kind))
  )
}

export function mergeNanoevalGroup(group: ArmGroup, runs: readonly RunSnapshot[]): ScoreEntry {
  const ordered = group.runIds
    .map((id) => runs.find((run) => run.id === id || run.id.startsWith(id)))
    .filter((run): run is RunSnapshot => run !== undefined)

  const slots = new Map<string, RunAttempt>()
  const errorCounts = new Map<string, { count: number; kind: string; sample: string }>()
  let totalCostUsd = 0
  let hasCost = false
  const harness = group.harness ?? 'nanocode'
  const isNanocode = harness === 'nanocode'
  let inferredBuild = group.build ?? null
  let inferredBackend = group.backend?.trim().toLowerCase() ?? null
  const envStartSamples: number[] = []
  let anyRunning = false

  for (const run of ordered) {
    if (run.state === 'running') anyRunning = true
    if (!inferredBackend) inferredBackend = inferRunBackend(run)
    if (
      typeof run.start?.environmentMs === 'number' &&
      Number.isFinite(run.start.environmentMs) &&
      run.start.environmentMs >= 0
    ) {
      envStartSamples.push(run.start.environmentMs / 1000)
    }
    if (isNanocode && !inferredBuild && run.nanocode?.harness) {
      const match = /nanocode ([0-9a-f]{7,12})/.exec(run.nanocode.harness)
      if (match) inferredBuild = match[1]!
    }

    const agentKeys = group.agent ? [group.agent] : Object.keys(run.agents)
    let matchedAgentCost = false
    for (const key of agentKeys) {
      const summary = run.agents[key]
      if (summary && typeof summary.costUsd === 'number' && Number.isFinite(summary.costUsd)) {
        totalCostUsd += summary.costUsd
        hasCost = true
        matchedAgentCost = true
      }
    }
    if (!matchedAgentCost && !group.agent && typeof run.spend?.modelUsd === 'number') {
      totalCostUsd += run.spend.modelUsd
      hasCost = true
    }

    for (const attempt of run.attempts) {
      if (group.agent && attempt.agent !== group.agent) continue
      const task = normalizeTaskName(attempt.task)
      const slotKey = attempt.agent + '|' + task + '|' + attempt.n
      const existing = slots.get(slotKey)
      const nextOutcome = attempt.outcome ?? 'unclaimed'
      const prevOutcome = existing?.outcome ?? null
      const prevScored =
        prevOutcome === 'passed' ||
        prevOutcome === 'failed' ||
        (existing !== undefined && isAgentFaultError(existing))
      // Prefer scored outcomes over active/unclaimed/infra-errored, but NEVER overwrite an
      // already-scored verdict (passed, failed, or agent-fault error) so failure-only reruns
      // cannot introduce selection-bias pass-rate inflation.
      if (
        !existing ||
        (!prevScored &&
          (outcomePriority(nextOutcome) > outcomePriority(prevOutcome) ||
            nextOutcome === prevOutcome))
      ) {
        slots.set(slotKey, { ...attempt, outcome: nextOutcome, task })
      }
      if (nextOutcome === 'errored') {
        const kind = attempt.failure?.kind ?? 'errored'
        const rawMsg = attempt.failure?.message ?? attempt.error ?? 'unspecified error'
        const sample = normalizeErrorSample(rawMsg)
        const key = kind + '|' + sample
        const entry = errorCounts.get(key)
        if (entry) entry.count += 1
        else errorCounts.set(key, { count: 1, kind, sample })
      }
    }
  }

  const perTask: Record<string, { durationSec?: number | null; passed: number; scored: number }> =
    {}
  const taskDurSums = new Map<string, { count: number; sum: number }>()
  const durations: number[] = []
  const setups: number[] = []
  let errored = 0
  let agentErrored = 0
  let failed = 0
  let passed = 0
  let unclaimed = 0
  let active = 0

  for (const attempt of slots.values()) {
    const task = attempt.task
    if (attempt.outcome === 'passed' || attempt.outcome === 'failed') {
      const bucket = perTask[task] ?? { passed: 0, scored: 0 }
      bucket.scored += 1
      if (attempt.outcome === 'passed') {
        bucket.passed += 1
        passed += 1
      } else {
        failed += 1
      }
      const durSec = attemptDurationSec(attempt)
      if (durSec !== null) {
        durations.push(durSec)
        const acc = taskDurSums.get(task) ?? { count: 0, sum: 0 }
        acc.sum += durSec
        acc.count += 1
        taskDurSums.set(task, acc)
      }
      const setupSec = attemptSetupSec(attempt)
      if (setupSec !== null) setups.push(setupSec)
      perTask[task] = bucket
    } else if (attempt.outcome === 'errored') {
      errored += 1
      if (isAgentFaultError(attempt)) {
        agentErrored += 1
        const bucket = perTask[task] ?? { passed: 0, scored: 0 }
        bucket.scored += 1
        const durSec = attemptDurationSec(attempt)
        if (durSec !== null) {
          durations.push(durSec)
          const acc = taskDurSums.get(task) ?? { count: 0, sum: 0 }
          acc.sum += durSec
          acc.count += 1
          taskDurSums.set(task, acc)
        }
        const setupSec = attemptSetupSec(attempt)
        if (setupSec !== null) setups.push(setupSec)
        perTask[task] = bucket
      }
    } else if (attempt.outcome === 'active') {
      active += 1
    } else {
      unclaimed += 1
    }
  }
  for (const [task, acc] of taskDurSums.entries()) {
    const bucket = perTask[task]
    if (bucket && acc.count > 0) bucket.durationSec = acc.sum / acc.count
  }

  const stats = computeTaskMean(perTask)
  const scored = passed + failed + agentErrored
  const totalRows = slots.size
  const cost = hasCost ? totalCostUsd : null
  const costPerTrial = cost !== null && scored > 0 ? cost / scored : null
  const costPerPass = cost !== null && passed > 0 ? cost / passed : null
  const errors = [...errorCounts.values()].sort((left, right) => right.count - left.count)
  const state = anyRunning || active > 0 || unclaimed > 0 ? 'running' : 'finished'

  const meanDurationSec =
    durations.length > 0 ? durations.reduce((sum, v) => sum + v, 0) / durations.length : null
  const medianDurationSec = median(durations)
  const medianSetupSec = median(setups)
  const firstEnvSec = envStartSamples.length > 0 ? Math.min(...envStartSamples) : null

  return {
    agentVersion: inferredBuild ? harness + ' ' + inferredBuild : isNanocode ? null : harness,
    backend: inferredBackend,
    build: inferredBuild,
    ci95: stats.ci95,
    comparable: isComparableModel(group.model),
    costPerPass,
    costPerTrial,
    effort: group.effort,
    errored,
    errors,
    executionMode: classifyExecutionMode(inferredBackend),
    failed,
    firstEnvSec,
    harness,
    id: group.id,
    kind: group.kind,
    label: group.label,
    meanDurationSec,
    medianDurationSec,
    medianSetupSec,
    model: group.model,
    pareto: false,
    passed,
    perTask,
    pooledRate: stats.pooledRate,
    runIds: ordered.map((run) => run.id),
    score: stats.score,
    scored,
    source: 'nanoeval',
    state,
    tasksCovered: stats.tasksCovered,
    totalCostUsd: cost,
    totalRows,
    unclaimed: unclaimed + active,
  }
}

export function markPareto(entries: readonly ScoreEntry[], minTasks: number): ScoreEntry[] {
  const eligible = entries.filter(
    (entry) =>
      entry.comparable &&
      entry.costPerPass !== null &&
      entry.costPerPass > 0 &&
      entry.tasksCovered >= minTasks,
  )
  const paretoIds = new Set<string>()
  for (const candidate of eligible) {
    const dominated = eligible.some(
      (other) =>
        other.id !== candidate.id &&
        other.score >= candidate.score &&
        other.costPerPass! <= candidate.costPerPass! &&
        (other.score > candidate.score || other.costPerPass! < candidate.costPerPass!),
    )
    if (!dominated) paretoIds.add(candidate.id)
  }
  return entries.map((entry) => ({ ...entry, pareto: paretoIds.has(entry.id) }))
}

export function buildPerTaskMatrix(input: {
  entries: readonly ScoreEntry[]
  tasks: readonly string[]
}): {
  oracle: {
    cheapestPassCoverage: number
    costPerPass: number | null
    score: number
  }
  perTask: PerTaskRow[]
} {
  const comparable = input.entries.filter((entry) => entry.comparable)
  const perTask: PerTaskRow[] = []
  let bestRateSum = 0
  let oracleCostNum = 0
  let oracleCostDen = 0
  let anyPassedTasks = 0

  for (const task of input.tasks) {
    const rates: Record<string, { passed: number; rate: number; scored: number }> = {}
    let bestRate = 0
    let bestEntries: string[] = []
    let bestCostPerTrial: number | null = null
    let taskPassedOnce = false

    for (const entry of input.entries) {
      const bucket = entry.perTask[task]
      if (!bucket || bucket.scored === 0) continue
      const rate = bucket.passed / bucket.scored
      rates[entry.id] = { passed: bucket.passed, rate, scored: bucket.scored }
    }

    for (const entry of comparable) {
      const bucket = entry.perTask[task]
      if (!bucket || bucket.scored === 0) continue
      const rate = bucket.passed / bucket.scored
      if (bucket.passed > 0) taskPassedOnce = true
      if (rate > bestRate + 1e-9) {
        bestRate = rate
        bestEntries = [entry.id]
        bestCostPerTrial = entry.costPerTrial
      } else if (Math.abs(rate - bestRate) <= 1e-9 && rate > 0) {
        bestEntries.push(entry.id)
        if (
          entry.costPerTrial !== null &&
          (bestCostPerTrial === null || entry.costPerTrial < bestCostPerTrial)
        ) {
          bestCostPerTrial = entry.costPerTrial
        }
      }
    }

    bestRateSum += bestRate
    if (taskPassedOnce) anyPassedTasks += 1
    if (bestCostPerTrial !== null && bestRate > 0) {
      oracleCostNum += bestCostPerTrial
      oracleCostDen += bestRate
    }

    perTask.push({
      bestEntries,
      bestRate,
      category: taskCategory(task),
      rates,
      task,
    })
  }

  const count = input.tasks.length || 1
  return {
    oracle: {
      cheapestPassCoverage: anyPassedTasks / count,
      costPerPass: oracleCostDen > 0 ? oracleCostNum / oracleCostDen : null,
      score: bestRateSum / count,
    },
    perTask,
  }
}

export function compareSameTasks(arm: ScoreEntry, baseline: ScoreEntry): SameTaskComparison {
  const overlap = Object.keys(arm.perTask).filter(
    (task) => (arm.perTask[task]?.scored ?? 0) > 0 && (baseline.perTask[task]?.scored ?? 0) > 0,
  )
  let armSum = 0
  let baseSum = 0
  let ahead = 0
  let behind = 0
  let tied = 0

  for (const task of overlap) {
    const armBucket = arm.perTask[task]!
    const baseBucket = baseline.perTask[task]!
    const armRate = armBucket.passed / armBucket.scored
    const baseRate = baseBucket.passed / baseBucket.scored
    armSum += armRate
    baseSum += baseRate
    if (armRate > baseRate + 1e-9) ahead += 1
    else if (baseRate > armRate + 1e-9) behind += 1
    else tied += 1
  }

  const count = overlap.length
  const armScore = count > 0 ? armSum / count : 0
  const baselineScore = count > 0 ? baseSum / count : 0
  return {
    ahead,
    armId: arm.id,
    armLabel: arm.label,
    armScore,
    baselineId: baseline.id,
    baselineLabel: baseline.label,
    baselineScore,
    behind,
    deltaPoints: (armScore - baselineScore) * 100,
    overlapTasks: count,
    tied,
  }
}

export function compareSandboxlessVsContainer(
  sandboxless: ScoreEntry,
  container: ScoreEntry,
): BackendComparison {
  const base = compareSameTasks(sandboxless, container)
  const costDeltaPct =
    sandboxless.costPerPass !== null && container.costPerPass !== null && container.costPerPass > 0
      ? ((sandboxless.costPerPass - container.costPerPass) / container.costPerPass) * 100
      : null
  const speedupFactor =
    sandboxless.medianDurationSec !== null &&
    container.medianDurationSec !== null &&
    sandboxless.medianDurationSec > 0
      ? container.medianDurationSec / sandboxless.medianDurationSec
      : null
  return {
    ahead: base.ahead,
    behind: base.behind,
    containerBackend: container.backend,
    containerCostPerPass: container.costPerPass,
    containerId: container.id,
    containerLabel: container.label,
    containerMedianSec: container.medianDurationSec,
    containerScore: base.baselineScore,
    containerSetupSec: container.medianSetupSec ?? container.firstEnvSec,
    costDeltaPct,
    deltaPoints: base.deltaPoints,
    model: sandboxless.model,
    overlapTasks: base.overlapTasks,
    sandboxlessBackend: sandboxless.backend,
    sandboxlessCostPerPass: sandboxless.costPerPass,
    sandboxlessId: sandboxless.id,
    sandboxlessLabel: sandboxless.label,
    sandboxlessMedianSec: sandboxless.medianDurationSec,
    sandboxlessScore: base.armScore,
    sandboxlessSetupSec: sandboxless.medianSetupSec ?? sandboxless.firstEnvSec,
    speedupFactor,
    tied: base.tied,
  }
}

export function assembleSuite(input: {
  backendPairs?: readonly { containerId: string; sandboxlessId: string }[]
  comparisons?: readonly { armId: string; baselineId: string }[]
  entries: readonly ScoreEntry[]
  suite: 'deep-swe' | 'terminal-bench'
  tasks: readonly string[]
  version: string
}): SuiteScoreboard {
  const minParetoTasks = input.tasks.length
  const marked = markPareto(input.entries, minParetoTasks).sort(
    (left, right) => right.score - left.score,
  )
  const matrix = buildPerTaskMatrix({ entries: marked, tasks: input.tasks })
  const byId = new Map(marked.map((entry) => [entry.id, entry]))
  const comparisons: SameTaskComparison[] = []
  for (const pair of input.comparisons ?? []) {
    const arm = byId.get(pair.armId)
    const baseline = byId.get(pair.baselineId)
    if (arm && baseline) comparisons.push(compareSameTasks(arm, baseline))
  }
  const backendComparisons: BackendComparison[] = []
  for (const pair of input.backendPairs ?? []) {
    const sandboxless = byId.get(pair.sandboxlessId)
    const container = byId.get(pair.containerId)
    if (sandboxless && container) {
      backendComparisons.push(compareSandboxlessVsContainer(sandboxless, container))
    }
  }
  return {
    backendComparisons,
    comparisons,
    entries: marked,
    oracle: matrix.oracle,
    perTask: matrix.perTask,
    suite: input.suite,
    taskCount: input.tasks.length,
    tasks: [...input.tasks],
    version: input.version,
  }
}
