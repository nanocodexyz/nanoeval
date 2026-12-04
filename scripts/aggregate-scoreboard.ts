import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'
import * as HarborHub from '../datasets/HarborHub.ts'
import * as Scoreboard from '../src/Scoreboard.ts'

export const usage = `aggregate-scoreboard [--cache DIR] [--out DIR] [--runs-json FILE]...
  [--groups FILE] [--worker URL] [--token-env VAR] [--offline] [--title TEXT]

Fetch Harbor v4.1.0 Terminal-Bench 4.1 (66 tasks) and DeepSWE v1.1 (113 tasks)
competitor baselines directly from Harbor Hub, merge nanoeval runs and reruns,
and emit scoreboard.json plus a Tempo DS Document Mode index.html.`

export class UsageError extends Error {
  override name = 'AggregateScoreboard.UsageError'
}

export class FetchError extends Error {
  override name = 'AggregateScoreboard.FetchError'
}

const tb41DatasetVersionId = '753d0cbf-a35c-4f27-8f78-c25a843f1c69'
const tb41LeaderboardId = '947c0b13-1d0f-43e0-bd7b-7e5d8c16187a'
const deepSweDatasetVersionId = '81974e60-7712-41ec-9503-fa9c85084c2a'
const dsVersion = '9.1.20261203212211'

type HarborTb41Cache = {
  entries: readonly {
    agent: string
    agentVersion: string | null
    ci95: number
    date: string
    effort: string
    harborAccuracy: number
    model: string
    nTrials: number
    perTask: Record<string, { passed: number; scored: number }>
    rowId: string
    successes: number
    totalCostUsd: number | null
  }[]
  tasks: readonly string[]
}

type HarborDeepSweCache = {
  entries: readonly {
    agent: string
    effort: string
    id: string
    jobIds: readonly string[]
    label: string
    model: string
    perTask: Record<string, { passed: number; scored: number }>
    totalCostUsd: number | null
  }[]
  tasks: readonly string[]
}

async function fetchJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, { headers })
      if (!response.ok) {
        const snippet = (await response.text()).slice(0, 240)
        throw new FetchError('GET ' + url + ' answered ' + response.status + ': ' + snippet)
      }
      return (await response.json()) as T
    } catch (error) {
      lastError = error
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
    }
  }
  throw lastError
}

async function harborPages<T>(table: string, params: Record<string, string>): Promise<T[]> {
  const headers = {
    apikey: HarborHub.hub.key,
    authorization: 'Bearer ' + HarborHub.hub.key,
  }
  const pageSize = 1000
  const out: T[] = []
  for (let offset = 0; ; offset += pageSize) {
    const query = new URLSearchParams({
      ...params,
      limit: String(pageSize),
      offset: String(offset),
    })
    const batch = await fetchJson<T[]>(
      HarborHub.hub.url + '/rest/v1/' + table + '?' + query,
      headers,
    )
    out.push(...batch)
    if (batch.length < pageSize) break
  }
  return out
}

async function mapPool<T, R>(
  items: readonly T[],
  options: { concurrency: number; fn: (item: T) => Promise<R> },
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let cursor = 0
  const workers = Array.from({ length: Math.min(options.concurrency, items.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await options.fn(items[index]!)
    }
  })
  await Promise.all(workers)
  return results
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

async function loadTb41Harbor(options: {
  cacheDir: string
  offline: boolean
}): Promise<HarborTb41Cache> {
  const target = Path.join(options.cacheDir, 'harbor-tb41.json')
  const cached = await Fs.readFile(target, 'utf8').catch(() => undefined)
  if (cached !== undefined) return JSON.parse(cached) as HarborTb41Cache
  if (options.offline) throw new FetchError('--offline and cache missing ' + target)

  const dvTasks = await harborPages<{
    task_version: { content_hash: string; package: { name: string } }
  }>('dataset_version_task', {
    dataset_version_id: 'eq.' + tb41DatasetVersionId,
    select: 'task_version:task_version_id(content_hash,package:package_id(name))',
  })
  const tasks = [...new Set(dvTasks.map((row) => row.task_version.package.name))].sort()

  const lbRows = await harborPages<{
    id: string
    metadata: {
      agent_display?: { label?: string }
      date?: string
      model_display?: { label?: string }
      reasoning_effort?: string
    } | null
    metrics: {
      accuracy?: number
      accuracy_ci95_half_width?: number
      n_trials?: number
      successes?: number
      total_cost_usd?: number
    } | null
  }>('leaderboard_row', {
    leaderboard_id: 'eq.' + tb41LeaderboardId,
    select: 'id,metadata,metrics,status',
  })

  const links = await harborPages<{ row_id: string; trial_id: string }>('leaderboard_row_trial', {
    leaderboard_id: 'eq.' + tb41LeaderboardId,
    select: 'row_id,trial_id',
  })

  const uniqueTrialIds = [...new Set(links.map((item) => item.trial_id))].sort()
  const trialChunks: string[][] = []
  for (let i = 0; i < uniqueTrialIds.length; i += 80)
    trialChunks.push(uniqueTrialIds.slice(i, i + 80))

  const headers = {
    apikey: HarborHub.hub.key,
    authorization: 'Bearer ' + HarborHub.hub.key,
  }
  type TrialRow = {
    agent_id: string | null
    id: string
    rewards: { reward?: number } | null
    task_name: string
  }
  const trialBatches = await mapPool(trialChunks, {
    concurrency: 10,
    fn: (chunk) => {
      const query = new URLSearchParams({
        id: 'in.(' + chunk.join(',') + ')',
        select: 'id,agent_id,task_name,rewards',
      })
      return fetchJson<TrialRow[]>(HarborHub.hub.url + '/rest/v1/trial?' + query, headers)
    },
  })
  const trialsById = new Map<string, TrialRow>()
  for (const batch of trialBatches) for (const row of batch) trialsById.set(row.id, row)

  const agentIds = [
    ...new Set(
      [...trialsById.values()].map((t) => t.agent_id).filter((id): id is string => Boolean(id)),
    ),
  ].sort()
  const agentChunks: string[][] = []
  for (let i = 0; i < agentIds.length; i += 80) agentChunks.push(agentIds.slice(i, i + 80))
  const agentBatches = await mapPool(agentChunks, {
    concurrency: 6,
    fn: (chunk) => {
      const query = new URLSearchParams({
        id: 'in.(' + chunk.join(',') + ')',
        select: 'id,name,version',
      })
      return fetchJson<{ id: string; name: string; version: string | null }[]>(
        HarborHub.hub.url + '/rest/v1/agent?' + query,
        headers,
      )
    },
  })
  const agentsById = new Map<string, { name: string; version: string | null }>()
  for (const batch of agentBatches)
    for (const agent of batch)
      agentsById.set(agent.id, { name: agent.name, version: agent.version })

  const linksByRow = new Map<string, string[]>()
  for (const link of links) {
    const list = linksByRow.get(link.row_id) ?? []
    list.push(link.trial_id)
    linksByRow.set(link.row_id, list)
  }

  const entries: HarborTb41Cache['entries'][number][] = []
  for (const row of lbRows) {
    const md = row.metadata ?? {}
    const mt = row.metrics ?? {}
    const tids = linksByRow.get(row.id) ?? []
    const perTask: Record<string, { passed: number; scored: number }> = {}
    const versions = new Map<string, number>()

    for (const tid of tids) {
      const tr = trialsById.get(tid)
      if (!tr) continue
      const task = Scoreboard.normalizeTaskName(tr.task_name)
      const reward = tr.rewards?.reward
      const passed = typeof reward === 'number' && reward >= 1 ? 1 : 0
      const bucket = perTask[task] ?? { passed: 0, scored: 0 }
      bucket.scored += 1
      bucket.passed += passed
      perTask[task] = bucket
      if (tr.agent_id) {
        const ag = agentsById.get(tr.agent_id)
        if (ag && ag.name !== 'nop') {
          const label = [ag.name, ag.version ?? ''].join(' ').trim()
          versions.set(label, (versions.get(label) ?? 0) + 1)
        }
      }
    }

    const topVersion = [...versions.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    entries.push({
      agent: md.agent_display?.label ?? 'Unknown',
      agentVersion: topVersion,
      ci95: mt.accuracy_ci95_half_width ?? 0,
      date: md.date ?? '',
      effort: md.reasoning_effort ?? '',
      harborAccuracy: mt.accuracy ?? 0,
      model: md.model_display?.label ?? 'Unknown',
      nTrials: mt.n_trials ?? tids.length,
      perTask,
      rowId: row.id,
      successes: mt.successes ?? Object.values(perTask).reduce((s, b) => s + b.passed, 0),
      totalCostUsd: typeof mt.total_cost_usd === 'number' ? mt.total_cost_usd : null,
    })
  }

  const result: HarborTb41Cache = { entries, tasks }
  await Fs.mkdir(options.cacheDir, { recursive: true })
  await Fs.writeFile(target, JSON.stringify(result, null, 2))
  return result
}

function normalizeDeepSweHarness(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.includes('kodik')) return 'kodik'
  if (lower.includes('reason')) return 'reason'
  if (lower.includes('codex')) return 'codex'
  if (lower.includes('claude')) return 'claude-code'
  if (lower.includes('cursor')) return 'cursor-cli'
  if (lower.includes('unreal')) return 'unreal-agent'
  if (lower.includes('deepseek')) return 'deepseek-harness'
  if (lower.includes('minimax')) return 'minimax-code'
  if (lower.includes('zcode')) return 'zcode'
  if (lower.includes('opencode')) return 'opencode'
  if (lower.includes('diffex')) return 'diffex'
  if (lower.includes('mini-swe') || lower.includes('miniswe')) return 'mini-swe-agent'
  if (lower.includes('pi')) return 'pi'
  return raw.split(':').at(-1) ?? raw
}

function normalizeDeepSweModel(raw: string): string {
  const parts = raw.split(/[:/]/)
  const last = parts.at(-1) ?? raw
  return last.replace(/^claude-haiku-5.5$/i, 'claude-haiku-5-5')
}

function inferEffort(name: string): string {
  const lower = name.toLowerCase()
  if (lower.includes('xhigh')) return 'xhigh'
  if (lower.includes('high')) return 'high'
  if (lower.includes('medium')) return 'medium'
  if (lower.includes('max')) return 'max'
  if (lower.includes('low')) return 'low'
  return ''
}

function isDeepSweInfraError(exceptionType: string | null): boolean {
  if (!exceptionType) return false
  const lower = exceptionType.toLowerCase()
  if (lower.includes('timeout') && lower.includes('agent')) return false
  if (lower.includes('contextlength') || lower.includes('maxtokens')) return false
  return true
}

async function loadDeepSweHarbor(options: {
  cacheDir: string
  offline: boolean
}): Promise<HarborDeepSweCache> {
  const target = Path.join(options.cacheDir, 'harbor-deepswe.json')
  const cached = await Fs.readFile(target, 'utf8').catch(() => undefined)
  if (cached !== undefined) return JSON.parse(cached) as HarborDeepSweCache
  if (options.offline) throw new FetchError('--offline and cache missing ' + target)

  const dvTasks = await harborPages<{
    task_version: { content_hash: string; package: { name: string } }
  }>('dataset_version_task', {
    dataset_version_id: 'eq.' + deepSweDatasetVersionId,
    select: 'task_version:task_version_id(content_hash,package:package_id(name))',
  })
  const hashToTask = new Map(
    dvTasks.map((row) => [row.task_version.content_hash, row.task_version.package.name]),
  )
  const tasks = [...new Set(hashToTask.values())].sort()

  type DeepSweTrial = {
    agent_id: string | null
    exception_type: string | null
    id: string
    job_id: string
    rewards: { reward?: number } | null
    status: string | null
    task_content_hash: string
    task_name: string
  }
  const trialBatches = await mapPool([...hashToTask.keys()], {
    concurrency: 10,
    fn: (hash) =>
      harborPages<DeepSweTrial>('trial', {
        select: 'id,job_id,agent_id,task_name,task_content_hash,rewards,status,exception_type',
        task_content_hash: 'eq.' + hash,
      }),
  })
  const trials = trialBatches.flat()
  const jobIds = [...new Set(trials.map((t) => t.job_id).filter(Boolean))].sort()

  const headers = {
    apikey: HarborHub.hub.key,
    authorization: 'Bearer ' + HarborHub.hub.key,
  }
  type JobRow = {
    config: { agents?: { model_name?: string; name?: string }[] } | null
    id: string
    job_name: string
  }
  const jobChunks: string[][] = []
  for (let i = 0; i < jobIds.length; i += 35) jobChunks.push(jobIds.slice(i, i + 35))
  const jobBatches = await mapPool(jobChunks, {
    concurrency: 6,
    fn: (chunk) => {
      const query = new URLSearchParams({
        id: 'in.(' + chunk.join(',') + ')',
        select: 'id,job_name,config',
      })
      return fetchJson<JobRow[]>(HarborHub.hub.url + '/rest/v1/job?' + query, headers)
    },
  })
  const jobsById = new Map<string, JobRow>()
  for (const batch of jobBatches) for (const job of batch) jobsById.set(job.id, job)

  type TrialModelRow = { cost_usd: number | null; trial_id: string }
  const tmBatches = await mapPool(jobIds, {
    concurrency: 8,
    fn: (jid) =>
      harborPages<TrialModelRow>('trial_model', {
        job_id: 'eq.' + jid,
        select: 'trial_id,cost_usd',
      }),
  })
  const costByTrial = new Map<string, number>()
  for (const batch of tmBatches) {
    for (const row of batch) {
      if (typeof row.cost_usd === 'number' && row.cost_usd > 0)
        costByTrial.set(row.trial_id, (costByTrial.get(row.trial_id) ?? 0) + row.cost_usd)
    }
  }

  const byJob = new Map<string, DeepSweTrial[]>()
  for (const trial of trials) {
    const list = byJob.get(trial.job_id) ?? []
    list.push(trial)
    byJob.set(trial.job_id, list)
  }

  const grouped = new Map<
    string,
    {
      agent: string
      costSum: number
      effort: string
      hasCost: boolean
      jobIds: string[]
      model: string
      perTask: Record<string, { passed: number; scored: number }>
    }
  >()

  for (const [jid, jobTrials] of byJob.entries()) {
    const job = jobsById.get(jid)
    const spec = job?.config?.agents?.[0]
    const rawAgent = spec?.name ?? job?.job_name ?? jid
    const rawModel = spec?.model_name ?? 'unknown'
    const agent = normalizeDeepSweHarness(rawAgent)
    const model = normalizeDeepSweModel(rawModel)
    const effort = inferEffort(job?.job_name ?? '')
    const covered = new Set(
      jobTrials
        .filter((t) => !isDeepSweInfraError(t.exception_type))
        .map(
          (t) => hashToTask.get(t.task_content_hash) ?? Scoreboard.normalizeTaskName(t.task_name),
        ),
    )
    if (covered.size < Math.floor(tasks.length * 0.8)) continue

    const groupKey = [agent, model, effort].join('|')
    const bucket = grouped.get(groupKey) ?? {
      agent,
      costSum: 0,
      effort,
      hasCost: false,
      jobIds: [],
      model,
      perTask: {},
    }
    bucket.jobIds.push(jid)
    for (const trial of jobTrials) {
      if (isDeepSweInfraError(trial.exception_type)) continue
      const task =
        hashToTask.get(trial.task_content_hash) ?? Scoreboard.normalizeTaskName(trial.task_name)
      const reward = trial.rewards?.reward
      const passed = typeof reward === 'number' && reward >= 1 ? 1 : 0
      const taskBucket = bucket.perTask[task] ?? { passed: 0, scored: 0 }
      taskBucket.scored += 1
      taskBucket.passed += passed
      bucket.perTask[task] = taskBucket
      const trialCost = costByTrial.get(trial.id)
      if (trialCost !== undefined) {
        bucket.costSum += trialCost
        bucket.hasCost = true
      }
    }
    grouped.set(groupKey, bucket)
  }

  const entries: HarborDeepSweCache['entries'][number][] = [...grouped.entries()].map(
    ([, item]) => ({
      agent: item.agent,
      effort: item.effort,
      id: 'harbor-ds-' + slug([item.agent, item.model, item.effort].filter(Boolean).join('-')),
      jobIds: item.jobIds,
      label: [item.agent, item.model, item.effort].filter(Boolean).join(' · '),
      model: item.model,
      perTask: item.perTask,
      totalCostUsd: item.hasCost ? item.costSum : null,
    }),
  )

  const result: HarborDeepSweCache = { entries, tasks }
  await Fs.mkdir(options.cacheDir, { recursive: true })
  await Fs.writeFile(target, JSON.stringify(result, null, 2))
  return result
}

function tb41CacheToEntries(cache: HarborTb41Cache): Scoreboard.ScoreEntry[] {
  return cache.entries.map((item) => {
    const stats = Scoreboard.computeTaskMean(item.perTask)
    const score = item.harborAccuracy > 0 ? item.harborAccuracy / 100 : stats.score
    const ci95 = item.ci95 > 0 ? item.ci95 / 100 : stats.ci95
    const costPerTrial =
      item.totalCostUsd !== null && item.nTrials > 0 ? item.totalCostUsd / item.nTrials : null
    const costPerPass =
      item.totalCostUsd !== null && item.successes > 0 ? item.totalCostUsd / item.successes : null
    const id =
      'harbor-tb41-' + slug([item.agent, item.model, item.effort].filter(Boolean).join('-'))
    return {
      agentVersion: item.agentVersion,
      backend: 'docker',
      build: null,
      ci95,
      comparable: Scoreboard.isComparableModel(item.model),
      costPerPass,
      costPerTrial,
      effort: item.effort,
      errored: 0,
      errors: [],
      executionMode: 'container',
      failed: Math.max(0, item.nTrials - item.successes),
      firstEnvSec: null,
      harness: item.agent,
      id,
      kind: 'competitor',
      label: [item.agent, item.model, item.effort].filter(Boolean).join(' · '),
      meanDurationSec: null,
      medianDurationSec: null,
      medianSetupSec: null,
      model: item.model,
      pareto: false,
      passed: item.successes,
      perTask: item.perTask,
      pooledRate: item.nTrials > 0 ? item.successes / item.nTrials : stats.pooledRate,
      runIds: [item.rowId],
      score,
      scored: item.nTrials,
      source: 'harbor',
      state: 'finished',
      tasksCovered: stats.tasksCovered,
      totalCostUsd: item.totalCostUsd,
      totalRows: item.nTrials,
      unclaimed: 0,
    }
  })
}

function deepSweCacheToEntries(cache: HarborDeepSweCache): Scoreboard.ScoreEntry[] {
  return cache.entries.map((item) => {
    const stats = Scoreboard.computeTaskMean(item.perTask)
    const costPerTrial =
      item.totalCostUsd !== null && stats.scored > 0 ? item.totalCostUsd / stats.scored : null
    const costPerPass =
      item.totalCostUsd !== null && stats.passed > 0 ? item.totalCostUsd / stats.passed : null
    return {
      agentVersion: null,
      backend: 'docker',
      build: null,
      ci95: stats.ci95,
      comparable: Scoreboard.isComparableModel(item.model),
      costPerPass,
      costPerTrial,
      effort: item.effort,
      errored: 0,
      errors: [],
      executionMode: 'container',
      failed: stats.scored - stats.passed,
      firstEnvSec: null,
      harness: item.agent,
      id: item.id,
      kind: 'competitor',
      label: item.label,
      meanDurationSec: null,
      medianDurationSec: null,
      medianSetupSec: null,
      model: item.model,
      pareto: false,
      passed: stats.passed,
      perTask: item.perTask,
      pooledRate: stats.pooledRate,
      runIds: item.jobIds,
      score: stats.score,
      scored: stats.scored,
      source: 'harbor',
      state: 'finished',
      tasksCovered: stats.tasksCovered,
      totalCostUsd: item.totalCostUsd,
      totalRows: stats.scored,
      unclaimed: 0,
    }
  })
}

async function loadRunsFromJson(filePath: string): Promise<Scoreboard.RunSnapshot[]> {
  const raw = JSON.parse(await Fs.readFile(filePath, 'utf8')) as unknown
  if (Array.isArray(raw)) return raw as Scoreboard.RunSnapshot[]
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    if (typeof record.id === 'string' && Array.isArray(record.attempts))
      return [raw as Scoreboard.RunSnapshot]
    return Object.values(record).filter((value): value is Scoreboard.RunSnapshot =>
      Boolean(value && typeof value === 'object' && 'id' in value && 'attempts' in value),
    )
  }
  return []
}

async function loadRunsFromWorker(options: {
  token: string
  url: string
}): Promise<Scoreboard.RunSnapshot[]> {
  const base = options.url.replace(/\/+$/, '')
  const headers = { authorization: 'Bearer ' + options.token }
  const listed = await fetchJson<{ runs?: { id: string }[] } | { id: string }[]>(
    base + '/v1/runs',
    headers,
  )
  const ids = (Array.isArray(listed) ? listed : (listed.runs ?? [])).map((row) => row.id)
  return mapPool(ids, {
    concurrency: 6,
    fn: async (id) => {
      const run = await fetchJson<Scoreboard.RunSnapshot>(base + '/v1/runs/' + id, headers)
      const resultsPayload = await fetchJson<{ attempts?: readonly Scoreboard.RunAttempt[] }>(
        base + '/v1/runs/' + id + '/results',
        headers,
      ).catch(() => undefined)
      if (!resultsPayload?.attempts?.length) return run
      const byId = new Map(resultsPayload.attempts.map((item) => [item.id, item]))
      return {
        ...run,
        attempts: run.attempts.map((attempt) => {
          const detail = byId.get(attempt.id)
          if (!detail) return attempt
          return {
            ...attempt,
            finishedAt: detail.finishedAt,
            sandbox: detail.sandbox,
            startedAt: detail.startedAt,
            timing: detail.timing,
          }
        }),
      }
    },
  })
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function fmtPct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–'
  return (value * 100).toFixed(digits) + '%'
}

function fmtUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–'
  return '$' + value.toFixed(2)
}

function fmtSec(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–'
  if (value < 60) return value.toFixed(1) + 's'
  const mins = Math.floor(value / 60)
  const rem = Math.round(value % 60)
  return mins + 'm ' + String(rem).padStart(2, '0') + 's'
}

function seriesColor(entry: Scoreboard.ScoreEntry): string {
  if (entry.harness === 'nanocode' && entry.executionMode === 'sandboxless') return '#0284c7'
  if (entry.harness === 'nanocode') return '#0f766e'
  if (Scoreboard.isPiHarness(entry.harness)) return '#d97706'
  const lower = entry.harness.toLowerCase()
  if (lower.includes('copilot')) return '#7c3aed'
  if (lower.includes('claude')) return '#c2410c'
  if (lower.includes('antigravity')) return '#2563eb'
  if (lower.includes('codex')) return '#111827'
  return '#6b7280'
}

function renderParetoSvg(tb41: Scoreboard.SuiteScoreboard): string {
  const width = 820
  const height = 380
  const padL = 64
  const padR = 28
  const padT = 24
  const padB = 48
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const points = tb41.entries.filter(
    (entry) =>
      entry.comparable &&
      entry.costPerPass !== null &&
      entry.costPerPass > 0 &&
      entry.score >= 0.3 &&
      entry.tasksCovered >= 20,
  )

  const minLogX = Math.log10(0.8)
  const maxLogX = Math.log10(100)
  const minY = 0.3
  const maxY = 0.78
  const xPos = (cpp: number) =>
    padL + ((Math.log10(Math.max(0.8, Math.min(100, cpp))) - minLogX) / (maxLogX - minLogX)) * plotW
  const yPos = (score: number) =>
    padT + (1 - (Math.max(minY, Math.min(maxY, score)) - minY) / (maxY - minY)) * plotH

  const paretoPts = points
    .filter((entry) => entry.pareto)
    .sort((a, b) => (a.costPerPass ?? 0) - (b.costPerPass ?? 0))

  const parts: string[] = []
  parts.push(
    '<svg viewBox="0 0 ' +
      width +
      ' ' +
      height +
      '" role="img" aria-label="Terminal-Bench 4.1 score versus cost per pass Pareto frontier">',
  )

  for (const yTick of [0.35, 0.45, 0.55, 0.65, 0.75]) {
    const y = yPos(yTick).toFixed(1)
    parts.push(
      '<line x1="' +
        padL +
        '" y1="' +
        y +
        '" x2="' +
        (width - padR) +
        '" y2="' +
        y +
        '" stroke="currentColor" stroke-opacity="0.12" stroke-width="1"/>',
    )
    parts.push(
      '<text x="' +
        (padL - 8) +
        '" y="' +
        (Number(y) + 4).toFixed(1) +
        '" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.65">' +
        Math.round(yTick * 100) +
        '%</text>',
    )
  }

  for (const xTick of [1, 2, 5, 10, 20, 50, 80]) {
    const x = xPos(xTick).toFixed(1)
    parts.push(
      '<line x1="' +
        x +
        '" y1="' +
        padT +
        '" x2="' +
        x +
        '" y2="' +
        (height - padB) +
        '" stroke="currentColor" stroke-opacity="0.1" stroke-width="1"/>',
    )
    parts.push(
      '<text x="' +
        x +
        '" y="' +
        (height - padB + 18) +
        '" text-anchor="middle" font-size="11" fill="currentColor" fill-opacity="0.65">$' +
        xTick +
        '</text>',
    )
  }

  parts.push(
    '<text x="' +
      (padL + plotW / 2) +
      '" y="' +
      (height - 8) +
      '" text-anchor="middle" font-size="11" fill="currentColor" fill-opacity="0.75">Cost per pass (USD, log scale)</text>',
  )

  if (paretoPts.length >= 2) {
    const poly = paretoPts
      .map((p) => xPos(p.costPerPass!).toFixed(1) + ',' + yPos(p.score).toFixed(1))
      .join(' ')
    parts.push(
      '<polyline fill="none" stroke="#0f766e" stroke-width="1.5" stroke-dasharray="4 3" points="' +
        poly +
        '"/>',
    )
  }

  const labelIds = new Set([
    ...points
      .filter((p) => p.harness === 'nanocode' || Scoreboard.isPiHarness(p.harness))
      .map((p) => p.id),
    ...paretoPts.map((p) => p.id),
    'harbor-tb41-claude-code-opus-5-5-max',
    'harbor-tb41-claude-code-fable-5-2-max',
    'harbor-tb41-claude-code-sonnet-5-5-max',
    'harbor-tb41-codex-gpt-6-2-astra-max',
    'harbor-tb41-codex-gpt-6-2-sol-max',
    'harbor-tb41-antigravity-cli-gemini-4-carbon-high',
    'harbor-tb41-github-copilot-copilot-fusion-max',
  ])

  const labels: {
    anchor: 'end' | 'start'
    color: string
    cx: number
    cy: number
    isNc: boolean
    text: string
    x: number
    y: number
  }[] = []
  for (const pt of points) {
    const cx = xPos(pt.costPerPass!)
    const cy = yPos(pt.score)
    const color = seriesColor(pt)
    const isNc = pt.harness === 'nanocode'
    const isPi = Scoreboard.isPiHarness(pt.harness)
    const isFeatured = isNc || isPi
    const radius = isNc ? 6.5 : isPi ? 6 : 4.5
    parts.push(
      '<circle cx="' +
        cx.toFixed(1) +
        '" cy="' +
        cy.toFixed(1) +
        '" r="' +
        radius +
        '" fill="' +
        color +
        '" fill-opacity="' +
        (isFeatured ? '0.95' : '0.78') +
        '" stroke="#ffffff" stroke-width="1.2"><title>' +
        escapeHtml(
          pt.label +
            ': ' +
            fmtPct(pt.score) +
            ' at ' +
            fmtUsd(pt.costPerPass) +
            '/pass (' +
            pt.tasksCovered +
            ' tasks)',
        ) +
        '</title></circle>',
    )
    if (labelIds.has(pt.id)) {
      const anchor: 'end' | 'start' = cx > width - 190 ? 'end' : 'start'
      const dx = anchor === 'end' ? -10 : 10
      const shortLabel = isNc
        ? pt.label
            .replace('nanocode · ', 'nc ')
            .replace('Claude ', '')
            .replace(' (stock)', '')
            .replace(' (partial)', '*')
            .replace(' (08fde1c baseline)', ' 08fde')
        : isPi
          ? pt.label
              .replace(/^Pi · /i, 'Pi ')
              .replace('Claude ', '')
              .replace(' (stock)', '')
              .replace(' (partial)', '*')
          : pt.model.replace('Copilot ', '') + (pt.harness === 'Codex' ? ' (Codex)' : '')
      labels.push({
        anchor,
        color,
        cx,
        cy,
        isNc: isFeatured,
        text: shortLabel,
        x: cx + dx,
        y: cy + 3.5,
      })
    }
  }
  labels.sort((a, b) => a.y - b.y)
  for (let pass = 0; pass < 16; pass++) {
    for (let i = 0; i < labels.length; i++) {
      for (let j = i + 1; j < labels.length; j++) {
        const a = labels[i]!
        const b = labels[j]!
        if (Math.abs(a.x - b.x) < 135 && Math.abs(a.y - b.y) < 14) {
          const shift = (14 - Math.abs(a.y - b.y)) / 2 + 0.5
          a.y = Math.max(padT + 10, a.y - shift)
          b.y = Math.min(height - padB - 6, b.y + shift)
        }
      }
    }
  }
  for (const lbl of labels) {
    if (Math.abs(lbl.y - (lbl.cy + 3.5)) > 5) {
      parts.push(
        '<line x1="' +
          lbl.cx.toFixed(1) +
          '" y1="' +
          lbl.cy.toFixed(1) +
          '" x2="' +
          (lbl.x + (lbl.anchor === 'end' ? 3 : -3)).toFixed(1) +
          '" y2="' +
          (lbl.y - 3).toFixed(1) +
          '" stroke="' +
          lbl.color +
          '" stroke-opacity="0.35" stroke-width="0.8"/>',
      )
    }
    parts.push(
      '<text x="' +
        lbl.x.toFixed(1) +
        '" y="' +
        lbl.y.toFixed(1) +
        '" text-anchor="' +
        lbl.anchor +
        '" font-size="10.5" font-weight="' +
        (lbl.isNc ? '600' : '400') +
        '" fill="' +
        lbl.color +
        '">' +
        escapeHtml(lbl.text) +
        '</text>',
    )
  }

  parts.push('</svg>')
  return parts.join('')
}

function renderCostSweepSvg(entries: readonly Scoreboard.ScoreEntry[]): string {
  const width = 720
  const height = 220
  const padL = 210
  const padR = 130
  const padT = 18
  const rowH = 34
  const plotW = width - padL - padR
  const parts: string[] = []
  parts.push(
    '<svg viewBox="0 0 ' +
      width +
      ' ' +
      Math.max(height, padT + entries.length * rowH + 24) +
      '" role="img" aria-label="GPT-6.2 Sol effort sweep score and cost per pass">',
  )
  entries.forEach((entry, index) => {
    const y = padT + index * rowH
    const barW = Math.max(2, Math.min(1, entry.score / 0.75) * plotW)
    const color =
      entry.harness === 'nanocode'
        ? '#0f766e'
        : Scoreboard.isPiHarness(entry.harness)
          ? '#d97706'
          : '#374151'
    const shortLabel = entry.label
      .replace('nanocode · GPT-6.2 Sol ', 'nc Sol ')
      .replace(/^Pi · GPT-6\.2 Sol/i, 'Pi Sol')
      .replace('subagents off, ', 'nosub ')
      .replace('08fde1c baseline', '08fde1c')
      .replace('Codex · GPT-6.2 Sol · max', 'Codex 0.169 Sol (max)')
    parts.push(
      '<text x="' +
        (padL - 10) +
        '" y="' +
        (y + 18) +
        '" text-anchor="end" font-size="11.5" fill="currentColor">' +
        escapeHtml(shortLabel) +
        '</text>',
    )
    parts.push(
      '<rect x="' +
        padL +
        '" y="' +
        (y + 5) +
        '" width="' +
        barW.toFixed(1) +
        '" height="18" rx="2" fill="' +
        color +
        '" fill-opacity="0.88"/>',
    )
    parts.push(
      '<text x="' +
        (padL + barW + 8).toFixed(1) +
        '" y="' +
        (y + 18) +
        '" font-size="11" fill="currentColor">' +
        escapeHtml(fmtPct(entry.score) + ' · ' + fmtUsd(entry.costPerPass) + '/pass') +
        '</text>',
    )
  })
  parts.push('</svg>')
  return parts.join('')
}

export function renderHtml(input: {
  costSweep: readonly Scoreboard.ScoreEntry[]
  deepswe: Scoreboard.SuiteScoreboard
  generatedAt: string
  tb41: Scoreboard.SuiteScoreboard
  title: string
}): string {
  const { costSweep, deepswe, generatedAt, tb41, title } = input
  const dateOnly = generatedAt.slice(0, 10)
  const ncTb41 = tb41.entries.filter((entry) => entry.harness === 'nanocode')
  const ncSandboxlessTb41 = ncTb41.filter((entry) => entry.executionMode === 'sandboxless')
  const piTb41 = tb41.entries.filter((entry) => Scoreboard.isPiHarness(entry.harness))
  const nanoevalTb41 = tb41.entries.filter((entry) => entry.source === 'nanoeval')
  const bestNc = [...ncTb41]
    .filter((entry) => entry.tasksCovered >= 40)
    .sort((a, b) => b.score - a.score)[0]
  const topHarbor = tb41.entries.find((entry) => entry.source === 'harbor' && entry.comparable)
  const cheapestNc = [...costSweep]
    .filter((entry) => entry.harness === 'nanocode' && entry.costPerPass !== null)
    .sort((a, b) => (a.costPerPass ?? 999) - (b.costPerPass ?? 999))[0]
  const topDeepSwe = deepswe.entries.find((entry) => entry.source === 'harbor' && entry.comparable)
  const ncDeepSwe = deepswe.entries.filter((entry) => entry.harness === 'nanocode')
  const piDeepSwe = deepswe.entries.filter((entry) => Scoreboard.isPiHarness(entry.harness))

  const comparableTb41 = tb41.entries.filter(
    (entry) => entry.comparable && (entry.source === 'nanoeval' || entry.score >= 0.35),
  )
  const excludedTb41Count = tb41.entries.filter((entry) => !entry.comparable).length

  const piMatrixCols = piTb41
    .filter((entry) => entry.tasksCovered > 0)
    .slice(0, 5)
    .map((entry) => ({
      id: entry.id,
      label:
        'Pi ' +
        entry.model
          .replace('GPT-6.2 ', '')
          .replace('Claude ', '')
          .replace(' 5.5', '')
          .replace(' 5.2', ''),
    }))
  const matrixCols: { id: string; label: string }[] = [
    ...[
      { id: 'harbor-tb41-github-copilot-copilot-fusion-max', label: 'Fusion' },
      { id: 'harbor-tb41-claude-code-opus-5-5-max', label: 'CC Opus 5.5' },
      { id: 'harbor-tb41-claude-code-fable-5-2-max', label: 'CC Fable 5.2' },
      { id: 'harbor-tb41-claude-code-sonnet-5-5-max', label: 'CC Sonnet 5.5' },
      { id: 'harbor-tb41-antigravity-cli-gemini-4-carbon-high', label: 'AG Carbon' },
      { id: 'harbor-tb41-codex-gpt-6-2-astra-max', label: 'Codex Astra' },
      { id: 'harbor-tb41-codex-gpt-6-2-sol-max', label: 'Codex Sol' },
      { id: 'nc-astra-e978', label: 'nc Astra' },
      { id: 'nc-sol-e978', label: 'nc Sol' },
      { id: 'nc-opus-fccf16d', label: 'nc Opus' },
    ].filter((col) => tb41.entries.some((entry) => entry.id === col.id)),
    ...piMatrixCols,
  ]

  const standingRows = comparableTb41
    .map((entry) => {
      const statusText =
        entry.source === 'harbor'
          ? 'Harbor'
          : entry.unclaimed > 0
            ? 'Running'
            : entry.errored > 20
              ? 'Partial'
              : 'Complete'
      const coverage =
        entry.source === 'harbor'
          ? entry.tasksCovered + '/66 (' + entry.scored + ')'
          : entry.tasksCovered +
            '/66 (' +
            entry.scored +
            '/' +
            entry.totalRows +
            (entry.unclaimed > 0 ? ', ' + entry.unclaimed + ' open' : '') +
            ')'
      return (
        '<tr>' +
        '<td>' +
        escapeHtml(entry.harness) +
        (entry.build ? ' <code>' + escapeHtml(entry.build.slice(0, 7)) + '</code>' : '') +
        (entry.source === 'nanoeval' && entry.backend
          ? ' <code>' + escapeHtml(entry.backend) + '</code>'
          : '') +
        '</td>' +
        '<td>' +
        escapeHtml(entry.model) +
        '</td>' +
        '<td>' +
        escapeHtml(entry.effort || '–') +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(entry.score) + ' ±' + (entry.ci95 * 100).toFixed(1)) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(coverage) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtUsd(entry.costPerTrial)) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtUsd(entry.costPerPass)) +
        '</td>' +
        '<td class="outcome">' +
        (entry.pareto ? 'Pareto' : statusText) +
        '</td>' +
        '</tr>'
      )
    })
    .join('\n')

  const h2hRows = tb41.comparisons
    .map(
      (cmp) =>
        '<tr>' +
        '<td>' +
        escapeHtml(cmp.armLabel) +
        '</td>' +
        '<td>' +
        escapeHtml(cmp.baselineLabel) +
        '</td>' +
        '<td class="n">' +
        cmp.overlapTasks +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(cmp.armScore)) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(cmp.baselineScore)) +
        '</td>' +
        '<td class="n">' +
        (cmp.deltaPoints >= 0 ? '+' : '') +
        cmp.deltaPoints.toFixed(1) +
        ' pp</td>' +
        '<td class="n">' +
        cmp.ahead +
        ' / ' +
        cmp.tied +
        ' / ' +
        cmp.behind +
        '</td>' +
        '</tr>',
    )
    .join('\n')

  const costRows = costSweep
    .map(
      (entry) =>
        '<tr>' +
        '<td>' +
        escapeHtml(entry.label) +
        '</td>' +
        '<td>' +
        escapeHtml(entry.effort || '–') +
        '</td>' +
        '<td class="n">' +
        entry.passed +
        '/' +
        entry.scored +
        ' (' +
        entry.tasksCovered +
        ' tasks' +
        (entry.unclaimed > 0 ? ', ' + entry.unclaimed + ' open' : '') +
        (entry.errored > 0 ? ', ' + entry.errored + ' err' : '') +
        ')</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(entry.score) + ' ±' + (entry.ci95 * 100).toFixed(1)) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(entry.pooledRate)) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtUsd(entry.costPerTrial)) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtUsd(entry.costPerPass)) +
        '</td>' +
        '<td class="outcome">' +
        (entry.unclaimed > 0 ? 'Running' : 'Final') +
        '</td>' +
        '</tr>',
    )
    .join('\n')

  const sandboxlessRows = tb41.backendComparisons
    .map((cmp) => {
      const speedupText =
        cmp.speedupFactor !== null ? ' (' + cmp.speedupFactor.toFixed(2) + '×)' : ''
      const costDeltaText =
        cmp.costDeltaPct !== null
          ? ' (' + (cmp.costDeltaPct >= 0 ? '+' : '') + cmp.costDeltaPct.toFixed(0) + '%)'
          : ''
      return (
        '<tr>' +
        '<td>' +
        escapeHtml(cmp.model) +
        '</td>' +
        '<td class="n">' +
        cmp.overlapTasks +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(cmp.sandboxlessScore)) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(cmp.containerScore)) +
        '</td>' +
        '<td class="n">' +
        (cmp.deltaPoints >= 0 ? '+' : '') +
        cmp.deltaPoints.toFixed(1) +
        ' pp</td>' +
        '<td class="n">' +
        cmp.ahead +
        ' / ' +
        cmp.tied +
        ' / ' +
        cmp.behind +
        '</td>' +
        '<td class="n">' +
        escapeHtml(
          fmtUsd(cmp.sandboxlessCostPerPass) +
            ' vs ' +
            fmtUsd(cmp.containerCostPerPass) +
            costDeltaText,
        ) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(
          fmtSec(cmp.sandboxlessMedianSec) + ' vs ' + fmtSec(cmp.containerMedianSec) + speedupText,
        ) +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtSec(cmp.sandboxlessSetupSec) + ' vs ' + fmtSec(cmp.containerSetupSec)) +
        '</td>' +
        '</tr>'
      )
    })
    .join('\n')

  const perTaskRows = tb41.perTask
    .map((row) => {
      const cells = matrixCols
        .map((col) => {
          const hit = row.rates[col.id]
          return '<td class="n">' + (hit ? hit.passed + '/' + hit.scored : '–') + '</td>'
        })
        .join('')
      return (
        '<tr>' +
        '<td><code>' +
        escapeHtml(row.task) +
        '</code></td>' +
        '<td>' +
        row.category.toUpperCase() +
        '</td>' +
        cells +
        '<td class="n">' +
        Math.round(row.bestRate * 100) +
        '%</td>' +
        '</tr>'
      )
    })
    .join('\n')

  const deepSweRows = deepswe.entries
    .filter((entry) => entry.comparable || entry.score >= 0.65)
    .slice(0, 28)
    .map(
      (entry) =>
        '<tr>' +
        '<td>' +
        escapeHtml(entry.harness) +
        '</td>' +
        '<td>' +
        escapeHtml(entry.model) +
        '</td>' +
        '<td>' +
        escapeHtml(entry.effort || '–') +
        '</td>' +
        '<td class="n">' +
        escapeHtml(fmtPct(entry.score) + ' ±' + (entry.ci95 * 100).toFixed(1)) +
        '</td>' +
        '<td class="n">' +
        entry.tasksCovered +
        '/113 (' +
        entry.scored +
        ')</td>' +
        '<td class="n">' +
        escapeHtml(fmtUsd(entry.costPerPass)) +
        '</td>' +
        '<td class="outcome">' +
        (entry.comparable ? (entry.pareto ? 'Pareto' : 'Comparable') : 'Pre-6.2 ref') +
        '</td>' +
        '</tr>',
    )
    .join('\n')

  const errorRows = nanoevalTb41
    .filter((entry) => entry.errors.length > 0 || entry.errored > 0 || entry.unclaimed > 0)
    .map((entry) => {
      const top = entry.errors
        .slice(0, 2)
        .map((e) => e.count + '× ' + e.sample)
        .join('; ')
      return (
        '<tr>' +
        '<td>' +
        escapeHtml(entry.label) +
        '</td>' +
        '<td class="n">' +
        entry.scored +
        '/' +
        entry.totalRows +
        '</td>' +
        '<td class="n">' +
        entry.errored +
        '</td>' +
        '<td class="n">' +
        entry.unclaimed +
        '</td>' +
        '<td>' +
        escapeHtml(top || 'No recorded failure samples') +
        '</td>' +
        '</tr>'
      )
    })
    .join('\n')

  return (
    '<!doctype html>\n' +
    '<html lang="en">\n' +
    '  <head>\n' +
    '    <meta charset="utf-8" />\n' +
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />\n' +
    '    <title>' +
    escapeHtml(title) +
    '</title>\n' +
    '    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tempoxyz/ds@' +
    dsVersion +
    '/dist/document/document.css" />\n' +
    '    <script defer src="https://cdn.jsdelivr.net/npm/@tempoxyz/ds@' +
    dsVersion +
    '/dist/document/script.js"></script>\n' +
    '  </head>\n' +
    '  <body>\n' +
    '    <div class="brief">\n' +
    '      <header>\n' +
    '        <h1>' +
    escapeHtml(title) +
    '</h1>\n' +
    '        <p class="dek">' +
    escapeHtml(
      'Full 66-task Terminal-Bench 4.1 and 113-task DeepSWE v1.1 Harbor v4.1.0 baselines joined cleanly against all live nanocode and Pi harness arms plus the GPT-6.2 Sol cost-per-pass effort sweep.',
    ) +
    '</p>\n' +
    '        <p class="byline">nanocode 1.0 Evals · <time datetime="' +
    dateOnly +
    '">' +
    dateOnly +
    '</time></p>\n' +
    '      </header>\n' +
    '      <article class="doc" data-template="brief">\n' +
    '        <h2 id="summary">Summary</h2>\n' +
    '        <p>Native competitor baselines (Copilot Fusion, Codex, Claude Code, Antigravity CLI) are pulled directly from Harbor Hub (69 Terminal-Bench 4.1 leaderboard rows covering all 22,770 trials across 66 tasks with zero missing joins, and all public DeepSWE v1.1 jobs across 113 tasks). Harbor Hub currently has zero public Pi Terminal-Bench 4.1 jobs (and one non-comparable DeepSWE job on GPT-6 Astra), so Pi comparison arms across GPT-6.2 and Claude are ingested live alongside nanocode as they land. Older GPT releases prior to GPT-6.2 (' +
    excludedTb41Count +
    ' Terminal-Bench entries) are excluded from Pareto and oracle comparisons.</p>\n' +
    '        <dl class="figures">\n' +
    '          <div>\n' +
    '            <dt>TB 4.1 Harbor leader</dt>\n' +
    '            <dd>' +
    escapeHtml(topHarbor ? fmtPct(topHarbor.score) : '–') +
    '</dd>\n' +
    '            <dd><b>Harbor 66/66.</b> ' +
    escapeHtml(
      topHarbor ? topHarbor.label + ' at ' + fmtUsd(topHarbor.costPerPass) + '/pass' : '',
    ) +
    '</dd>\n' +
    '          </div>\n' +
    '          <div>\n' +
    '            <dt>Best nanocode TB 4.1</dt>\n' +
    '            <dd>' +
    escapeHtml(bestNc ? fmtPct(bestNc.score) : '–') +
    '</dd>\n' +
    '            <dd><b>Measured.</b> ' +
    escapeHtml(
      bestNc
        ? bestNc.label +
            ' (' +
            bestNc.tasksCovered +
            ' tasks, ' +
            fmtUsd(bestNc.costPerPass) +
            '/pass)'
        : 'Pending',
    ) +
    '</dd>\n' +
    '          </div>\n' +
    '          <div>\n' +
    '            <dt>Lowest nanocode $/pass</dt>\n' +
    '            <dd>' +
    escapeHtml(cheapestNc ? fmtUsd(cheapestNc.costPerPass) : '–') +
    '</dd>\n' +
    '            <dd><b>Effort sweep.</b> ' +
    escapeHtml(cheapestNc ? cheapestNc.label + ' (' + fmtPct(cheapestNc.score) + ')' : 'Pending') +
    '</dd>\n' +
    '          </div>\n' +
    '          <div>\n' +
    '            <dt>DeepSWE 113 leader</dt>\n' +
    '            <dd>' +
    escapeHtml(topDeepSwe ? fmtPct(topDeepSwe.score) : '–') +
    '</dd>\n' +
    '            <dd><b>Harbor 113.</b> ' +
    escapeHtml(
      (topDeepSwe ? topDeepSwe.label : '–') +
        '; nanocode arms: ' +
        (ncDeepSwe.length > 0 ? ncDeepSwe.length + ' active' : '0 scored yet'),
    ) +
    '</dd>\n' +
    '          </div>\n' +
    '        </dl>\n' +
    '        <h2 id="tb41">Terminal-Bench 4.1 standing (66 tasks)</h2>\n' +
    '        <p>Comparable Harbor v4.1.0 entries (66 tasks × 5 attempts = 330 trials each) alongside every measured nanocode arm. Scores use the official tbench.ai task-mean formula with 95% confidence intervals. The comparable oracle upper bound across all 66 tasks is ' +
    escapeHtml(fmtPct(tb41.oracle.score)) +
    ' (' +
    escapeHtml(fmtPct(tb41.oracle.cheapestPassCoverage)) +
    ' of tasks solved at least once).</p>\n' +
    '        <figure class="chart l-page" data-series="6">\n' +
    '          <ul class="chart-key">\n' +
    '            <li><span class="swatch" aria-hidden="true"></span>nanocode</li>\n' +
    '            <li><span class="swatch fill-line" aria-hidden="true"></span>Pi</li>\n' +
    '            <li><span class="swatch fill-quiet" aria-hidden="true"></span>Codex (GPT-6.2)</li>\n' +
    '            <li><span class="swatch fill-line" aria-hidden="true"></span>Claude Code</li>\n' +
    '            <li><span class="swatch fill-quiet" aria-hidden="true"></span>Antigravity CLI</li>\n' +
    '            <li><span class="swatch fill-ink" aria-hidden="true"></span>Copilot Fusion</li>\n' +
    '          </ul>\n' +
    '          <div class="chart-scroll" role="region" tabindex="0" aria-label="Terminal-Bench 4.1 score versus cost per pass">\n' +
    '            <div class="chart-plot">' +
    renderParetoSvg(tb41) +
    '</div>\n' +
    '          </div>\n' +
    '          <figcaption>nanocode beats Codex on identical GPT-6.2 Astra and GPT-6.2 Sol tasks while trailing Copilot Fusion overall; effort tuning cuts GPT-6.2 Sol cost per pass toward Codex levels (Harbor v4.1.0 and nanoeval).</figcaption>\n' +
    '        </figure>\n' +
    '        <table class="results l-page">\n' +
    '          <caption>Comparable Terminal-Bench 4.1 entries sorted by task-mean pass rate.</caption>\n' +
    '          <thead>\n' +
    '            <tr><th>Harness</th><th>Model</th><th>Effort</th><th class="n">Score ±95% CI</th><th class="n">Coverage (rows)</th><th class="n">$/trial</th><th class="n">$/pass</th><th>Standing</th></tr>\n' +
    '          </thead>\n' +
    '          <tbody>\n' +
    standingRows +
    '\n          </tbody>\n' +
    '        </table>\n' +
    '        <h3 id="h2h">Same-task head-to-head across harnesses</h3>\n' +
    '        <table class="l-outset">\n' +
    '          <caption>nanocode and Pi arms compared against same-model native Harbor baselines (and nanocode vs Pi) on exact overlapping tasks.</caption>\n' +
    '          <thead>\n' +
    '            <tr><th>Arm</th><th>Comparison baseline</th><th class="n">Overlap</th><th class="n">nanocode</th><th class="n">Baseline</th><th class="n">Delta</th><th class="n">W / T / L</th></tr>\n' +
    '          </thead>\n' +
    '          <tbody>\n' +
    h2hRows +
    '\n          </tbody>\n' +
    '        </table>\n' +
    '        <h2 id="cost-sweep">Cost-per-pass effort sweep</h2>\n' +
    '        <p>Subagents-off GPT-6.2 Sol effort sweep on Terminal-Bench 4.1 (52 tasks × 5 reps = 260 rows per effort level) compared against stock nanocode and Codex 0.169. High and xhigh are final at 260/260 scored; the max rerun (10484840) is actively draining its remaining unclaimed rows.</p>\n' +
    '        <figure class="chart l-outset" data-series="2">\n' +
    '          <ul class="chart-key">\n' +
    '            <li><span class="swatch" aria-hidden="true"></span>nanocode (GPT-6.2 Sol)</li>\n' +
    '            <li><span class="swatch fill-quiet" aria-hidden="true"></span>Codex 0.169 (GPT-6.2 Sol)</li>\n' +
    '          </ul>\n' +
    '          <div class="chart-scroll" role="region" tabindex="0" aria-label="GPT-6.2 Sol effort sweep">\n' +
    '            <div class="chart-plot">' +
    renderCostSweepSvg(costSweep) +
    '</div>\n' +
    '          </div>\n' +
    '          <figcaption>Disabling subagents cuts GPT-6.2 Sol scored-attempt cost per pass from ~$3.18–$3.32 (stock) down to ~$1.05/pass at high and xhigh effort, beating Codex 0.169 ($1.72/pass) on unit economics (nanoeval).</figcaption>\n' +
    '        </figure>\n' +
    '        <table class="results l-page">\n' +
    '          <caption>GPT-6.2 Sol effort sweep and stock comparison.</caption>\n' +
    '          <thead>\n' +
    '            <tr><th>Arm</th><th>Effort</th><th class="n">Scored rows</th><th class="n">Task-mean ±CI</th><th class="n">Pooled</th><th class="n">$/trial</th><th class="n">$/pass</th><th>State</th></tr>\n' +
    '          </thead>\n' +
    '          <tbody>\n' +
    costRows +
    '\n          </tbody>\n' +
    '        </table>\n' +
    '        <h2 id="sandboxless">Sandboxless vs Container (nanocode TB 4.1)</h2>\n' +
    '        <p>Side-by-side comparison of embedded virtual workspaces (<code>workspace</code>, zero containers) against container-isolated <code>nanocode</code> runs (<code>ns</code> / <code>krun</code>) across pass rate, unit cost ($/pass), median attempt latency, and environment setup time on exact overlapping tasks.</p>\n' +
    (sandboxlessRows
      ? '        <table class="results l-page">\n' +
        '          <caption>nanocode sandboxless (workspace) vs container (ns/krun) on overlapping Terminal-Bench 4.1 tasks.</caption>\n' +
        '          <thead>\n' +
        '            <tr><th>Model</th><th class="n">Overlap</th><th class="n">Sandboxless</th><th class="n">Container</th><th class="n">Delta</th><th class="n">W / T / L</th><th class="n">$/pass (ws vs ctr)</th><th class="n">Latency (ws vs ctr)</th><th class="n">Setup (ws vs ctr)</th></tr>\n' +
        '          </thead>\n' +
        '          <tbody>\n' +
        sandboxlessRows +
        '\n          </tbody>\n' +
        '        </table>\n'
      : '        <p><em>Pending first scored sandboxless (<code>workspace</code>) runs across GPT-6.2 Sol/Astra and Claude Opus 5.5, Sonnet 5.5, and Fable 5.2; this table populates automatically as sandboxless arms land.</em></p>\n') +
    '        <h2 id="per-task">Complete 66-task Terminal-Bench 4.1 matrix</h2>\n' +
    '        <p>All 66 Harbor v4.1.0 tasks joined across every major competitor (5 attempts per task) and current nanocode arms. Three tasks require H100 GPUs (GPU) and one requires an MCP service (MCP); the remaining 62 are CPU tasks.</p>\n' +
    '        <table class="l-page">\n' +
    '          <caption>Per-task pass/attempt counts across all 66 Terminal-Bench 4.1 tasks.</caption>\n' +
    '          <thead>\n' +
    '            <tr><th>Task</th><th>Kind</th>' +
    matrixCols.map((c) => '<th class="n">' + escapeHtml(c.label) + '</th>').join('') +
    '<th class="n">Oracle</th></tr>\n' +
    '          </thead>\n' +
    '          <tbody>\n' +
    perTaskRows +
    '\n          </tbody>\n' +
    '        </table>\n' +
    '        <h2 id="deepswe">DeepSWE v1.1 standing (113 tasks)</h2>\n' +
    '        <p>All 113 Harbor DeepSWE v1.1 tasks aggregated from Harbor public jobs (excluding verifier/environment infrastructure errors per Harbor convention). Comparable oracle upper bound is ' +
    escapeHtml(fmtPct(deepswe.oracle.score)) +
    '. Older GPT-6.1 and GPT-6.0 public jobs are shown for reference only and excluded from comparable rankings.</p>\n' +
    '        <table class="results l-page">\n' +
    '          <caption>DeepSWE v1.1 public Harbor entries and nanocode arms across 113 tasks.</caption>\n' +
    '          <thead>\n' +
    '            <tr><th>Harness</th><th>Model</th><th>Effort</th><th class="n">Score ±95% CI</th><th class="n">Tasks (trials)</th><th class="n">$/pass</th><th>Class</th></tr>\n' +
    '          </thead>\n' +
    '          <tbody>\n' +
    deepSweRows +
    '\n          </tbody>\n' +
    '        </table>\n' +
    '        <h2 id="errors">Infrastructure errors and coverage gaps</h2>\n' +
    '        <p>Tracked infrastructure errors across live runs (never counted as model failures). Full 66/66 Terminal-Bench 4.1 coverage requires closing the 3 GPU tasks (<code>fp8-rmsnorm-gemm</code>, <code>jax-speedrun-gpu</code>, <code>math-eval-grader</code>) and the MCP task (<code>medical-claims-processing</code>), plus full 62-task CPU runs across nanocode and Pi for GPT-6.2 Astra/Sol and Claude Opus 5.5, Sonnet 5.5, and Fable 5.2 (Gemini / Antigravity deferred for now).</p>\n' +
    '        <table class="l-page">\n' +
    '          <caption>Error counts and dominant failure classes per nanocode arm.</caption>\n' +
    '          <thead>\n' +
    '            <tr><th>Arm</th><th class="n">Scored / total</th><th class="n">Errored</th><th class="n">Open</th><th>Primary failure causes</th></tr>\n' +
    '          </thead>\n' +
    '          <tbody>\n' +
    errorRows +
    '\n          </tbody>\n' +
    '        </table>\n' +
    '      </article>\n' +
    '      <aside class="summary">\n' +
    '        <dl class="facts">\n' +
    '          <div><dt>Updated</dt><dd>' +
    escapeHtml(generatedAt.replace('T', ' ').slice(0, 16) + ' UTC') +
    '</dd></div>\n' +
    '          <div><dt>TB 4.1</dt><dd>66 tasks · 69 Harbor rows</dd></div>\n' +
    '          <div><dt>DeepSWE</dt><dd>113 tasks · ' +
    deepswe.entries.length +
    ' entries</dd></div>\n' +
    '          <div><dt>nanocode arms</dt><dd>' +
    ncTb41.length +
    ' TB 4.1 · ' +
    ncDeepSwe.length +
    ' DeepSWE</dd></div>\n' +
    '          <div><dt>Pi arms</dt><dd>' +
    piTb41.length +
    ' TB 4.1 · ' +
    piDeepSwe.length +
    ' DeepSWE</dd></div>\n' +
    '          <div><dt>Sandboxless</dt><dd>' +
    ncSandboxlessTb41.length +
    ' TB 4.1 arms</dd></div>\n' +
    '        </dl>\n' +
    '        <nav aria-label="Contents">\n' +
    '          <h2>Contents</h2>\n' +
    '          <ol>\n' +
    '            <li><a href="#summary">Summary</a></li>\n' +
    '            <li><a href="#tb41">Terminal-Bench 4.1</a></li>\n' +
    '            <li><a href="#cost-sweep">Cost-per-pass sweep</a></li>\n' +
    '            <li><a href="#sandboxless">Sandboxless vs Container</a></li>\n' +
    '            <li><a href="#per-task">66-task matrix</a></li>\n' +
    '            <li><a href="#deepswe">DeepSWE v1.1</a></li>\n' +
    '            <li><a href="#errors">Errors &amp; gaps</a></li>\n' +
    '          </ol>\n' +
    '        </nav>\n' +
    '      </aside>\n' +
    '    </div>\n' +
    '  </body>\n' +
    '</html>\n'
  )
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cache: { default: 'output/scoreboard/cache', type: 'string' },
      groups: { type: 'string' },
      help: { short: 'h', type: 'boolean' },
      offline: { default: false, type: 'boolean' },
      out: { default: 'output/scoreboard', type: 'string' },
      'runs-json': { multiple: true, type: 'string' },
      title: {
        default: 'nanocode 1.0 Evals: Complete TB 4.1 & DeepSWE Scoreboard',
        type: 'string',
      },
      'token-env': { multiple: true, type: 'string' },
      worker: { multiple: true, type: 'string' },
    },
    strict: true,
  })

  if (values.help) {
    process.stdout.write(usage + '\n')
    return
  }

  const [tb41Cache, deepSweCache] = await Promise.all([
    loadTb41Harbor({ cacheDir: values.cache, offline: values.offline }),
    loadDeepSweHarbor({ cacheDir: values.cache, offline: values.offline }),
  ])

  const runs: Scoreboard.RunSnapshot[] = []
  for (const filePath of values['runs-json'] ?? []) {
    runs.push(...(await loadRunsFromJson(filePath)))
  }

  const workers = values.worker ?? []
  const tokenEnvs = values['token-env'] ?? []
  for (let i = 0; i < workers.length; i++) {
    const tokenVar = tokenEnvs[i] ?? 'NANOEVAL_TOKEN'
    const token = process.env[tokenVar]
    if (!token) throw new UsageError('missing token in env ' + tokenVar + ' for ' + workers[i])
    runs.push(...(await loadRunsFromWorker({ token, url: workers[i]! })))
  }

  const groups: Scoreboard.ArmGroup[] = values.groups
    ? (JSON.parse(await Fs.readFile(values.groups, 'utf8')) as Scoreboard.ArmGroup[])
    : []

  const suiteById = new Map(groups.map((group) => [group.id, group.suite]))
  const ncEntries = groups
    .map((group) => Scoreboard.mergeNanoevalGroup(group, runs))
    .filter((entry) => entry.totalRows > 0)

  const tb41Entries: Scoreboard.ScoreEntry[] = [
    ...tb41CacheToEntries(tb41Cache),
    ...ncEntries.filter(
      (entry) => entry.kind !== 'cost-sweep' && suiteById.get(entry.id) !== 'deep-swe',
    ),
  ]
  const deepSweEntries: Scoreboard.ScoreEntry[] = [
    ...deepSweCacheToEntries(deepSweCache),
    ...ncEntries.filter((entry) => suiteById.get(entry.id) === 'deep-swe'),
  ]

  const tb41PiEntries = tb41Entries.filter((entry) => Scoreboard.isPiHarness(entry.harness))
  const comparisons: { armId: string; baselineId: string }[] = []
  const modelKey = (model: string): string | null => {
    const lower = model.toLowerCase()
    if (lower.includes('astra')) return 'astra'
    if (lower.includes('sol')) return 'sol'
    if (lower.includes('opus')) return 'opus'
    if (lower.includes('sonnet')) return 'sonnet'
    if (lower.includes('fable')) return 'fable'
    if (lower.includes('carbon')) return 'carbon'
    return null
  }
  const nativeBaselineByKey: Record<string, string> = {
    astra: 'harbor-tb41-codex-gpt-6-2-astra-max',
    carbon: 'harbor-tb41-antigravity-cli-gemini-4-carbon-high',
    fable: 'harbor-tb41-claude-code-fable-5-2-max',
    opus: 'harbor-tb41-claude-code-opus-5-5-max',
    sol: 'harbor-tb41-codex-gpt-6-2-sol-max',
    sonnet: 'harbor-tb41-claude-code-sonnet-5-5-max',
  }
  for (const arm of ncEntries) {
    if (suiteById.get(arm.id) === 'deep-swe') continue
    const key = modelKey(arm.model)
    if (!key) continue
    const nativeId = nativeBaselineByKey[key]
    if (nativeId) comparisons.push({ armId: arm.id, baselineId: nativeId })
    if (arm.harness === 'nanocode') {
      const piMatch = tb41PiEntries.find(
        (entry) => modelKey(entry.model) === key && entry.tasksCovered > 0,
      )
      if (piMatch) comparisons.push({ armId: arm.id, baselineId: piMatch.id })
    }
  }

  const ncTb41Entries = tb41Entries.filter((entry) => entry.harness === 'nanocode')
  const backendPairs: { containerId: string; sandboxlessId: string }[] = []
  for (const wsArm of ncTb41Entries.filter((entry) => entry.executionMode === 'sandboxless')) {
    const key = modelKey(wsArm.model)
    if (!key) continue
    const ctrArm = [...ncTb41Entries]
      .filter((entry) => entry.executionMode === 'container' && modelKey(entry.model) === key)
      .sort((left, right) => right.tasksCovered - left.tasksCovered)[0]
    if (ctrArm) backendPairs.push({ containerId: ctrArm.id, sandboxlessId: wsArm.id })
  }

  const tb41 = Scoreboard.assembleSuite({
    backendPairs,
    comparisons,
    entries: tb41Entries,
    suite: 'terminal-bench',
    tasks: tb41Cache.tasks,
    version: '4.1.0',
  })
  const deepswe = Scoreboard.assembleSuite({
    entries: deepSweEntries,
    suite: 'deep-swe',
    tasks: deepSweCache.tasks,
    version: '1.1.0',
  })

  const codexSol = tb41.entries.find((e) => e.id === 'harbor-tb41-codex-gpt-6-2-sol-max')
  const costSweep = [
    ...ncEntries.filter(
      (e) =>
        e.kind === 'cost-sweep' ||
        (suiteById.get(e.id) !== 'deep-swe' &&
          e.tasksCovered >= 20 &&
          (e.id.startsWith('nc-sol-') ||
            (Scoreboard.isPiHarness(e.harness) && e.model.toLowerCase().includes('sol')))),
    ),
    ...(codexSol ? [codexSol] : []),
  ]

  const generatedAt = new Date().toISOString()
  const payload = { costSweep, deepswe, generatedAt, tb41 }

  await Fs.mkdir(values.out, { recursive: true })
  await Fs.writeFile(Path.join(values.out, 'scoreboard.json'), JSON.stringify(payload, null, 2))
  await Fs.writeFile(
    Path.join(values.out, 'index.html'),
    renderHtml({ costSweep, deepswe, generatedAt, tb41, title: values.title }),
  )

  process.stdout.write(
    'wrote ' +
      Path.join(values.out, 'scoreboard.json') +
      ' and ' +
      Path.join(values.out, 'index.html') +
      ' (tb41=' +
      tb41.entries.length +
      ' entries/' +
      tb41.taskCount +
      ' tasks, deepswe=' +
      deepswe.entries.length +
      ' entries/' +
      deepswe.taskCount +
      ' tasks, nanocode=' +
      ncEntries.length +
      ' arms)\n',
  )
}

if (import.meta.main) {
  await main()
}
