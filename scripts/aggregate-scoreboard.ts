import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'
import * as HarborHub from '../datasets/HarborHub.ts'
import * as Scoreboard from '../src/Scoreboard.ts'

export const usage = `aggregate-scoreboard [--cache DIR] [--out DIR] [--runs-json FILE]...
  [--groups FILE] [--lanes-json FILE] [--font FILE] [--worker URL] [--token-env VAR] [--offline] [--title TEXT]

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

const deepSweInfraTokens = [
  'environment',
  'docker',
  'container',
  'sandbox',
  'daytona',
  'modal',
  'e2b',
  'krun',
  'verifier',
  'cancelled',
  'keyboardinterrupt',
  'infra',
  'imagepull',
  'disk',
  'quota',
  'ratelimit',
  '429',
  '502',
  '503',
  '530',
]

function isDeepSweInfraError(exceptionType: string | null): boolean {
  if (!exceptionType) return false
  const lower = exceptionType.toLowerCase()
  if (lower.includes('timeout') && lower.includes('agent')) return false
  if (lower.includes('contextlength') || lower.includes('maxtokens')) return false
  return deepSweInfraTokens.some((token) => lower.includes(token))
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
    const score = stats.tasksCovered > 0 ? stats.score : item.harborAccuracy / 100
    const ci95 = stats.tasksCovered > 0 ? stats.ci95 : item.ci95 / 100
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

export type LiveLane = {
  active: number | null
  asOf: string
  backend: string
  errored: number | null
  failed: number | null
  harness: string
  id: string
  lane: string
  models: string
  note?: string
  passed: number | null
  runIds: readonly string[]
  scored: number | null
  status: 'blocked' | 'done' | 'running' | 'stalled'
  suite: string
  total: number
  unclaimed: number | null
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function safeJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
}

function formatPstStamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16)
  const fmt = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    hour: '2-digit',
    hour12: false,
    minute: '2-digit',
    month: 'short',
    timeZone: 'America/Los_Angeles',
    timeZoneName: 'short',
    year: 'numeric',
  })
  return fmt.format(date)
}

export function renderHtml(input: {
  costSweep: readonly Scoreboard.ScoreEntry[]
  deepswe: Scoreboard.SuiteScoreboard
  generatedAt: string
  lanes?: readonly LiveLane[]
  tb41: Scoreboard.SuiteScoreboard
  title: string
}): string {
  const { costSweep, deepswe, generatedAt, lanes = [], tb41, title } = input
  const stamp = formatPstStamp(generatedAt)
  const payload = {
    costSweep,
    deepswe,
    generatedAt,
    lanes,
    tb41,
  }

  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
@font-face {
  font-family: "CommitMono";
  src: url("./fonts/CommitMono-VF.woff2") format("woff2");
  font-weight: 200 700;
  font-style: normal;
  font-display: swap;
}

:root {
  --z-bg: #f1efe8;
  --z-surface: #e7e4db;
  --z-rule: #cdc9bd;
  --z-text: #141414;
  --z-middle: #6f6c64;
  --z-accent: #ea4c0a;
  --z-agent: #0a7c8c;
  --z-on-accent: #ffffff;
  --z-highlight: color-mix(in srgb, var(--z-accent) 14%, transparent);
  --z-agent-wash: color-mix(in srgb, var(--z-agent) 13%, transparent);
  --z-bad-wash: color-mix(in srgb, #b91c1c 11%, transparent);

  --nc: var(--z-accent);
  --nc-alt: var(--z-agent);
  --pi: #5e5088;
  --claude: #8b5a2b;
  --codex: #2f6b55;
  --other: #6f6c64;
  --bad: #b91c1c;
  color-scheme: light;
}

[data-theme="dark"] {
  --z-bg: #0c0c0d;
  --z-surface: #151517;
  --z-rule: #2b2a2e;
  --z-text: #e8e6e1;
  --z-middle: #8b8882;
  --z-accent: #ff5c1a;
  --z-agent: #3fd7e8;
  --z-on-accent: #ffffff;
  --z-highlight: color-mix(in srgb, var(--z-accent) 18%, transparent);
  --z-agent-wash: color-mix(in srgb, var(--z-agent) 14%, transparent);
  --z-bad-wash: color-mix(in srgb, #f87171 15%, transparent);

  --nc: var(--z-accent);
  --nc-alt: var(--z-agent);
  --pi: #a792e8;
  --claude: #d49b63;
  --codex: #5cc49c;
  --other: #8b8882;
  --bad: #f87171;
  color-scheme: dark;
}

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
html { scroll-behavior: smooth; }
body {
  background: var(--z-bg);
  color: var(--z-text);
  font-family: "CommitMono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-feature-settings: "ss01", "ss03", "ss04", "ss05";
  font-size: 0.8125rem;
  line-height: 1.0625rem;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  font-variant-numeric: tabular-nums;
}
::selection { background: var(--z-accent); color: var(--z-on-accent); }

a, a:visited {
  color: var(--z-text);
  text-decoration: underline;
  text-decoration-color: var(--z-accent);
  text-decoration-skip-ink: none;
  text-underline-offset: 0.24ch;
}
a:hover { background: var(--z-accent); color: var(--z-on-accent); text-decoration: none; }
a:active { background: var(--z-text); color: var(--z-bg); }

button {
  background: transparent;
  border: none;
  color: inherit;
  font: inherit;
  font-feature-settings: inherit;
  cursor: pointer;
}
button:focus-visible, a:focus-visible {
  background: var(--z-accent);
  color: var(--z-on-accent);
  outline: none;
  text-decoration: none;
}

b, strong { font-variation-settings: "wght" 700; font-weight: 700; }
code { background: var(--z-surface); padding: 0 0.4ch; font-size: 0.76rem; }
.mut { color: var(--z-middle); }

.nds-header {
  position: fixed;
  top: 0;
  inset-inline: 0;
  z-index: 100;
  background: var(--z-bg);
  border-bottom: 1px solid var(--z-rule);
  padding: 0.7rem 4ch 0.5rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 2ch;
  overflow-x: auto;
  scrollbar-width: none;
}
.nds-nav { display: flex; align-items: center; gap: 2.5ch; width: max-content; }
.nds-nav a { color: var(--z-text); text-decoration: none; white-space: nowrap; padding: 0.125rem 0.5ch; }
.nds-nav a:hover { background: var(--z-accent); color: var(--z-on-accent); }
.nds-nav a.current:not(:hover) { background: var(--z-text); color: var(--z-bg); box-shadow: inset 0 -2px 0 var(--z-accent); }
.nds-ord { opacity: 0.65; }
.nds-header-right { display: flex; align-items: center; gap: 1.5ch; flex-shrink: 0; }

.nds-toggle, .seg { display: inline-flex; border: 1px solid var(--z-rule); background: var(--z-bg); }
.nds-toggle button, .seg button { padding: 0.25rem 1ch; color: var(--z-text); white-space: nowrap; border-left: 1px solid var(--z-rule); font-size: 0.75rem; }
.nds-toggle button:first-child, .seg button:first-child { border-left: none; }
.nds-toggle button:hover, .seg button:hover { background: var(--z-accent); color: var(--z-on-accent); }
.nds-toggle button.on:not(:hover), .seg button.on:not(:hover) { background: var(--z-text); color: var(--z-bg); box-shadow: inset 0 -2px 0 var(--z-accent); }

.nds-main { padding: 3.85rem 4ch 6rem; max-width: 146ch; margin: 0 auto; }

.hero { padding-top: 1.15rem; }
.hero-top {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 1.25rem;
  margin-bottom: 0.9rem;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid var(--z-rule);
}
h1 { font-size: 1.5rem; line-height: 1.9rem; font-weight: 400; font-variation-settings: "wght" 400; }
.dot { color: var(--z-accent); }
.subtitle { color: var(--z-middle); display: block; font-size: 0.8125rem; line-height: 1.2rem; margin-top: 0.2rem; }
.tag-row { display: flex; flex-wrap: wrap; gap: 0.8ch; align-items: center; }
.tag { display: inline-block; border: 1px solid var(--z-rule); background: var(--z-surface); color: var(--z-text); padding: 0.125rem 0.75ch; font-size: 0.75rem; }
.tag.live { background: var(--z-text); color: var(--z-bg); border-color: var(--z-text); box-shadow: inset 0 -2px 0 var(--z-accent); }

h2 {
  font-size: 0.875rem;
  line-height: 1.25rem;
  font-variation-settings: "wght" 700;
  font-weight: 700;
  margin-top: 2.75rem;
  margin-bottom: 0.4rem;
  padding-top: 1.15rem;
  border-top: 1px solid var(--z-rule);
  scroll-margin-top: 4rem;
}
h2::before { content: "# "; color: var(--z-accent); }
h2.hero-h2 { margin-top: 0; padding-top: 0; border-top: none; }
h3 {
  font-size: 0.8125rem;
  line-height: 1.125rem;
  font-variation-settings: "wght" 700;
  font-weight: 700;
  margin-bottom: 0.5rem;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 1ch;
  flex-wrap: wrap;
}
.subhead-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 1ch;
  margin: 1.2rem 0 0.65rem;
  padding-bottom: 0.4rem;
  border-bottom: 1px solid var(--z-rule);
}
.subhead-title { font-variation-settings: "wght" 700; font-weight: 700; font-size: 0.8125rem; }
.subhead-title .tag-inline { color: var(--z-middle); font-weight: 400; margin-left: 0.8ch; }
.sec-sub { color: var(--z-middle); max-width: 118ch; margin-bottom: 0.85rem; }

.controls { display: flex; flex-wrap: wrap; align-items: center; gap: 1.4ch; margin-bottom: 0.65rem; }
.ctrl-lbl { color: var(--z-middle); font-size: 0.75rem; margin-right: -0.5ch; }
.legend { display: flex; flex-wrap: wrap; gap: 2ch; color: var(--z-middle); margin-bottom: 0.85rem; font-size: 0.75rem; }
.legend > span { display: inline-flex; align-items: center; gap: 0.5ch; }
.sw { display: inline-block; width: 10px; height: 10px; flex-shrink: 0; vertical-align: -1px; }

.vgrid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1.6ch; }
.vgrid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1.6ch; }
.vgrid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1.5ch; }
.vcard {
  border: 1px solid var(--z-rule);
  background: var(--z-bg);
  padding: 0.8rem 1.2ch 0.7rem;
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.vcard-head { display: flex; align-items: baseline; justify-content: space-between; gap: 0.75ch; margin-bottom: 0.2rem; flex-wrap: wrap; }
.vcard-title { font-variation-settings: "wght" 700; font-weight: 700; font-size: 0.8125rem; color: var(--z-text); }
.vcard-sub { color: var(--z-middle); font-size: 0.72rem; line-height: 1rem; margin-bottom: 0.55rem; min-height: 1.95rem; }
.vcard-sub b { color: var(--z-text); }
.vcard-sub .accent-txt { color: var(--z-accent); font-variation-settings: "wght" 700; font-weight: 700; }
.vcard-sub .agent-txt { color: var(--z-agent); font-variation-settings: "wght" 700; font-weight: 700; }
.vcard-svg { width: 100%; height: auto; display: block; overflow: visible; }

.dir { font-weight: 400; font-size: 0.72rem; padding: 0 0.55ch; border: 1px solid var(--z-rule); background: var(--z-surface); color: var(--z-middle); white-space: nowrap; }
.badge { font-weight: 700; font-variation-settings: "wght" 700; font-size: 0.7rem; padding: 0 0.5ch; border: 1px solid var(--z-rule); background: var(--z-surface); color: var(--z-text); white-space: nowrap; }
.badge.nc { border-color: var(--nc); color: var(--nc); background: var(--z-highlight); }
.badge.alt { border-color: var(--nc-alt); color: var(--nc-alt); background: var(--z-agent-wash); }
.badge.bad { border-color: var(--bad); color: var(--bad); background: var(--z-bad-wash); }
.scale-pill { font-size: 0.68rem; color: var(--z-middle); margin-left: 0.4ch; font-weight: 400; }

.callout {
  border-left: 2px solid var(--z-accent);
  padding: 0.35rem 0 0.35rem 2ch;
  margin: 0.9rem 0 0.25rem;
  max-width: 118ch;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}
.callout-label { align-self: flex-start; background: var(--z-surface); color: var(--z-text); padding: 0 0.75ch; font-variation-settings: "wght" 700; font-weight: 700; font-size: 0.74rem; }

.card { border: 1px solid var(--z-rule); background: var(--z-bg); padding: 0.85rem 1.25ch; min-width: 0; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.74rem; line-height: 1.06rem; }
th, td { border: 1px solid var(--z-rule); padding: 0.36rem 0.85ch; text-align: left; vertical-align: top; }
th { background: var(--z-surface); font-variation-settings: "wght" 700; font-weight: 700; white-space: nowrap; }
td.num, th.num { text-align: right; white-space: nowrap; }
tbody tr:hover td { background: var(--z-surface); }
.win-cell { color: var(--z-agent); font-variation-settings: "wght" 700; font-weight: 700; }
.acc-cell { color: var(--z-accent); font-variation-settings: "wght" 700; font-weight: 700; }
.bad-cell { color: var(--bad); font-variation-settings: "wght" 700; font-weight: 700; }
.cell-hi { background: var(--z-agent-wash); color: var(--z-agent); font-weight: 700; }
.cell-lo { background: var(--z-bad-wash); color: var(--bad); }
.prog-bar { display: inline-flex; width: 96px; height: 8px; border: 1px solid var(--z-rule); background: var(--z-bg); overflow: hidden; vertical-align: middle; margin-right: 0.6ch; }
.prog-pass { background: var(--z-agent); }
.prog-fail { background: var(--z-accent); }
.prog-err { background: var(--bad); }
.prog-act { background: var(--z-middle); opacity: 0.45; }

@media (max-width: 1180px) {
  .vgrid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .vgrid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 780px) {
  .nds-header { padding-inline: 2ch; }
  .nds-main { padding-inline: 2ch; }
  .nds-ord { display: none; }
  .vgrid-2, .vgrid-3, .vgrid-4 { grid-template-columns: 1fr; }
}
</style>
</head>
<body>
<header class="nds-header">
  <nav class="nds-nav" aria-label="Sections" id="topNav">
    <a href="#tb41-sec" class="current"><span class="nds-ord">01 </span>Terminal-Bench 4.1</a>
    <a href="#cost-sec"><span class="nds-ord">02 </span>Cost &amp; Pareto</a>
    <a href="#sandboxless-sec"><span class="nds-ord">03 </span>Sandboxless</a>
    <a href="#deepswe-sec"><span class="nds-ord">04 </span>DeepSWE 113</a>
    <a href="#tables-sec"><span class="nds-ord">05 </span>Live &amp; Tables</a>
  </nav>
  <div class="nds-header-right">
    <div class="nds-toggle" role="group" aria-label="Theme">
      <button type="button" id="btnLight" class="on">Light</button>
      <button type="button" id="btnDark">Dark</button>
    </div>
  </div>
</header>

<main class="nds-main">
  <section id="tb41-sec" class="hero">
    <div class="hero-top">
      <div>
        <h1>nanocode 1.0 evals<span class="dot">.</span><span class="subtitle">terminal-bench 4.1 (66 harbor tasks) &amp; deepswe v1.1 (113 tasks) — nanocode vs pi, codex &amp; claude code · styled with <a href="https://github.com/nanocodexyz/nds">nanocodexyz/nds</a></span></h1>
      </div>
      <div class="tag-row" id="heroTags">
        <span class="tag live">Harbor v4.1.0 baselines</span>
        <span class="tag">${escapeHtml(stamp)}</span>
        <span class="tag">zero stale estimates</span>
      </div>
    </div>

    <h2 class="hero-h2">01 · Terminal-Bench 4.1 — Head-to-Head &amp; Frontier Standing (66 tasks)</h2>
    <p class="sec-sub">Every competitor baseline is ingested verbatim from <b>Harbor Hub v4.1.0</b> (66 tasks × 5 trials = 330 trials per harness, zero duplicated competitor runs). Head-to-head cards compare harnesses on the <b>exact shared task subset</b> (<code>N/66</code>). Every vertical bar chart uses clean round Y-axis ticks and sorts best-first left to right.</p>

    <div class="legend" id="mainLegend"></div>

    <div class="subhead-bar">
      <span class="subhead-title">A · Same-task model head-to-head <span class="tag-inline">GPT-6.2 Astra/Sol &amp; Claude 5.5/Fable · nanocode vs Pi &amp; native CLI</span></span>
      <div class="controls" style="margin:0">
        <span class="ctrl-lbl">metric</span>
        <span class="seg" id="segH2hM"></span>
        <span class="ctrl-lbl">Y axis</span>
        <span class="seg" id="segH2hS"></span>
      </div>
    </div>
    <div class="vgrid-3" id="h2hGrid"></div>

    <div class="subhead-bar" style="margin-top:1.5rem">
      <span class="subhead-title">B · Frontier standing — Pass Rate &amp; Cost per Pass <span class="tag-inline">verified deep-coverage arms (≥ 16 tasks) vs Harbor v4.1.0</span></span>
      <div class="controls" style="margin:0">
        <span class="ctrl-lbl">scope</span>
        <span class="seg" id="segFrScope"></span>
        <span class="ctrl-lbl">$/pass Y</span>
        <span class="seg" id="segFrCostS"></span>
      </div>
    </div>
    <div class="vgrid-2" id="frontierGrid"></div>
  </section>

  <section id="cost-sec">
    <h2>02 · Cost-per-Pass Effort Sweep &amp; Pareto Frontier (GPT-6.2 Sol)</h2>
    <p class="sec-sub">Comparing <code>nanocode</code> effort levels (<code>high</code>, <code>xhigh</code>, <code>max</code> with subagents off, plus stock builds) against <b>Codex · GPT-6.2 Sol · max</b> on Terminal-Bench 4.1. Clean round linear/log axes; partial sweeps show exact <code>scored/total</code> counts.</p>

    <div class="controls">
      <span class="ctrl-lbl">$/pass Y axis</span>
      <span class="seg" id="segSweepS"></span>
    </div>
    <div class="vgrid-2" id="sweepGrid"></div>

    <div class="vcard" style="margin-top:1.15rem">
      <div class="vcard-head">
        <span class="vcard-title">Accuracy vs Cost per Pass — Frontier Pareto Envelope <span class="scale-pill">(log X, linear Y)</span></span>
        <span class="dir">↖ upper-left = higher score, lower $/pass</span>
      </div>
      <div class="vcard-sub" id="paretoSub"></div>
      <div id="paretoChart"></div>
    </div>
    <p class="mut" id="paretoNote" style="font-size:0.72rem;margin:0.6rem 0 0">Cost per pass = metered spend ÷ passing trials (all attempts, including failures and errors, are paid for). <b>nc-claude Sol and nc-claude Astra costs are estimates</b>: raw metering through <code>nc-claude</code> under-reports GPT usage (57k–60k unpriced calls), so those two points use list-price token estimates rather than metered spend.</p>
  </section>

  <section id="sandboxless-sec">
    <h2>03 · Sandboxless vs Container (nanocode TB 4.1)</h2>
    <p class="sec-sub">Direct apples-to-apples comparison of <code>nanocode --backend workspace</code> (embedded virtual workspace, zero containers) against container sandboxes (<code>ns</code> / <code>krun</code>) on identical Terminal-Bench 4.1 tasks across pass rate, cost per pass, median wall time, and setup latency.</p>
    <div class="card" id="sandboxless-explainer" style="margin-bottom:1.15rem">
      <h3>How sandboxless works</h3>
      <p style="font-size:0.8rem;line-height:1.5;margin:0.35rem 0 0.7rem"><code>nanocode --backend workspace</code> runs a task with <b>no container, VM or image pull</b>. The task's files, the agent's shell and tools, and the task's own verifier all run inside a virtual workspace hosted in a Durable Object. Setup takes about <b>0.6–0.7 s</b>, against tens of seconds to minutes for a container.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Layer</th><th>What runs in the workspace</th></tr></thead>
        <tbody>
          <tr><td>Filesystem</td><td>SQL-backed filesystem with modes, symlinks, <code>chown</code>, tar/zip; up to 3.75 GiB memory and 1 GiB of files per workspace</td></tr>
          <tr><td>Shell</td><td>Simulated bash with coreutils, <code>find</code>, <code>grep</code>, <code>sed</code>, <code>awk</code>, <code>jq</code>, <code>diff</code>/<code>patch</code>, <code>make</code>, <code>git</code>, <code>curl</code>, <code>openssl</code>, <code>sqlite3</code>, <code>runuser</code></td></tr>
          <tr><td>Python</td><td><code>python.wasm</code> with numpy, scipy, lxml, shapely, rdkit, biopython, gemmi, cryptography, pypdfium2, pydantic v1, pytest; <code>pip</code> for pure-Python wheels; <code>subprocess</code> routed back to the shell</td></tr>
          <tr><td>JavaScript</td><td>Node-compatible runtime, <code>bun</code> / <code>Bun.build</code>, a JS test runner, and a virtual browser with the Playwright API</td></tr>
          <tr><td>C / C++</td><td>clang compiled to wasm, with a build cache</td></tr>
          <tr><td>Network &amp; services</td><td><code>curl</code> and <code>requests</code> go through the host's fetch; Docker Compose sidecars are emulated in-process</td></tr>
          <tr><td>Images &amp; media</td><td>A virtual multi-stage Dockerfile builder; <code>ffmpeg</code> for MP3→WAV</td></tr>
        </tbody>
      </table></div>
      <p style="font-size:0.78rem;line-height:1.5;margin:0.7rem 0 0"><b>Not eligible</b> (these tasks keep a container): Rust/cargo, Go, JVM, CMake/Fortran, Lean, Coq, conda, GPU/ML stacks (torch, CUDA, vLLM), native simulators (qemu, verilator, ngspice, KiCad, R), tesseract, FreeCAD, native browsers, and compiled wheels such as pydantic v2.</p>
      <p style="font-size:0.78rem;line-height:1.5;margin:0.5rem 0 0"><b>Coverage:</b> 22 of the 66 TB 4.1 tasks (22 of 62 CPU tasks) pass their oracle end to end with no container, up from 7 on Dec 2 (<code>terminal-bench-4.1-workspace</code> in <code>subsets.json</code>). The comparison below uses the 11 of them that also have matched container runs.</p>
      <p style="font-size:0.78rem;line-height:1.5;margin:0.5rem 0 0"><b>Scale:</b> sharded across 17 Durable Objects × 9 slots (153 concurrent attempts), it held 3.83 attempts/s with 0% Durable Object errors and 3.3% Python out-of-memory; a single Durable Object falls over at 27 concurrent slots.</p>
      <p style="font-size:0.78rem;line-height:1.5;margin:0.5rem 0 0"><b>Reading the comparison:</b> most of the pass-rate gap comes from container infrastructure errors (102 of 157 errors in the Astra container arm). Counting only clean attempts, containers match or beat the workspace on GPT models, so the gain is in reliability, speed and cost rather than model performance.</p>
    </div>
    <div id="sandboxlessBody"></div>
  </section>

  <section id="deepswe-sec">
    <h2>04 · DeepSWE v1.1 (113 Harbor tasks)</h2>
    <p class="sec-sub">All comparable <b>Harbor v4.1.0 DeepSWE v1.1</b> competitor trajectories (113 tasks) alongside landed <code>nanocode</code> DeepSWE arms (<code>nc-opus</code>, <code>nc-sol</code>, <code>nc-astra</code>), sorted highest → lowest.</p>
    <div class="vcard" style="margin-bottom:1.15rem">
      <div class="vcard-head">
        <span class="vcard-title">DeepSWE v1.1 Pass Rate (%) <span class="scale-pill">(linear)</span></span>
        <span class="dir">↑ higher</span>
      </div>
      <div class="vcard-sub" id="deepSweSub"></div>
      <div id="deepSweChart"></div>
    </div>
    <div class="card">
      <h3>DeepSWE v1.1 exact measurements <span class="dir" id="deepSweCount"></span></h3>
      <div class="table-wrap"><table id="deepSweTable"></table></div>
    </div>
  </section>

  <section id="tables-sec">
    <h2>05 · Live Eval Lanes, Full Standing &amp; 66-Task Matrix</h2>

    <div class="card" id="lanesCard" style="margin-bottom:1.15rem">
      <h3>Live eval runs in progress <span class="dir" id="lanesTag">verified counts · zero extrapolated pass rates</span></h3>
      <div class="table-wrap"><table id="lanesTable"></table></div>
      <div id="lanesNote" class="mut" style="margin-top:0.55rem;font-size:0.72rem"></div>
    </div>

    <div class="card" style="margin-bottom:1.15rem">
      <h3>
        <span>Terminal-Bench 4.1 standing table</span>
        <span class="controls" style="margin:0">
          <span class="seg" id="segTblScope"></span>
        </span>
      </h3>
      <div class="table-wrap"><table id="tb41Table"></table></div>
    </div>

    <div class="card">
      <h3>
        <span>66-task Terminal-Bench 4.1 per-task matrix</span>
        <span class="controls" style="margin:0">
          <span class="seg" id="segMatFilter"></span>
        </span>
      </h3>
      <div class="table-wrap"><table id="matrixTable"></table></div>
    </div>
  </section>
</main>

<script>
const D = ${safeJson(payload)};

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
}
function fmtPct(v, d = 1) {
  return typeof v === 'number' && isFinite(v) ? (v * 100).toFixed(d) + '%' : '-';
}
function fmtUsd(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '-';
  return '$' + (v >= 100 ? v.toFixed(0) : v.toFixed(2));
}
function fmtSec(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '-';
  if (v < 1) return Math.round(v * 1000) + ' ms';
  if (v < 60) return v.toFixed(1) + ' s';
  const m = Math.floor(v / 60);
  const s = Math.round(v % 60);
  return m + 'm ' + String(s).padStart(2, '0') + 's';
}

function isPi(h) {
  const s = String(h || '').toLowerCase();
  return s === 'pi' || s.startsWith('pi ') || s.startsWith('pi-') || s.startsWith('pi_') || s.includes('pi-coding-agent');
}
function isGemini(e) {
  const m = String(e.model || '').toLowerCase();
  const h = String(e.harness || '').toLowerCase();
  return m.includes('gemini') || h.includes('antigravity');
}
function harnessColor(e) {
  if (e.harness === 'nanocode' && e.executionMode === 'sandboxless') return 'var(--nc-alt)';
  if (e.harness === 'nanocode') return 'var(--nc)';
  if (isPi(e.harness)) return 'var(--pi)';
  const h = String(e.harness || '').toLowerCase();
  if (h.includes('claude')) return 'var(--claude)';
  if (h.includes('codex')) return 'var(--codex)';
  return 'var(--other)';
}
function shortHarness(e) {
  if (e.harness === 'nanocode' && e.executionMode === 'sandboxless') return 'nc (ws)';
  if (e.harness === 'nanocode') return 'nanocode';
  if (isPi(e.harness)) return 'Pi';
  const h = String(e.harness || '');
  if (h === 'Claude Code' || h === 'claude-code') return 'Claude Code';
  if (h === 'GitHub Copilot') return 'Copilot';
  if (h === 'Antigravity CLI') return 'Antigravity';
  if (h === 'deepseek-harness') return 'deepseek';
  if (h === 'minimax-code') return 'minimax';
  if (h === 'cursor-cli') return 'cursor';
  return h;
}
function shortModel(m) {
  return String(m || '')
    .replace('GPT-6.2 ', '6.2 ')
    .replace('Claude ', '')
    .replace('Copilot Fusion', 'Fusion')
    .replace('DeepSeek V4.1 Flash 1017', 'DS V4.1')
    .replace('deepseek-v4.1-flash-1017', 'DS V4.1')
    .replace('minimax-m3.1-flash', 'MM M3.1')
    .replace('glm-5.3-flash', 'GLM 5.3')
    .replace('claude-haiku-5-5', 'Haiku 5.5');
}
function modelKey(m) {
  const s = String(m || '').toLowerCase();
  if (s.includes('astra')) return 'astra';
  if (s.includes('sol')) return 'sol';
  if (s.includes('opus 5.5') || s.includes('opus-5-5')) return 'opus';
  if (s.includes('sonnet 5.5') || s.includes('sonnet-5-5')) return 'sonnet';
  if (s.includes('fable 5.2') || s.includes('fable-5-2')) return 'fable';
  return null;
}

function niceLinearTicks(maxVal, targetCount = 4, capMax = null) {
  const rawMax = Math.max(maxVal * 1.12, 1e-6);
  const clampedRaw = capMax !== null ? Math.min(capMax, rawMax) : rawMax;
  const roughStep = clampedRaw / targetCount;
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const norm = roughStep / mag;
  let step;
  if (norm <= 1) step = 1 * mag;
  else if (norm <= 2) step = 2 * mag;
  else if (norm <= 2.5) step = 2.5 * mag;
  else if (norm <= 5) step = 5 * mag;
  else step = 10 * mag;

  let hi = Math.ceil(clampedRaw / step) * step;
  if (capMax !== null && hi > capMax) {
    step = capMax / 4;
    hi = capMax;
  }
  const ticks = [];
  const count = Math.round(hi / step);
  for (let i = 0; i <= count; i++) {
    ticks.push(+(i * step).toPrecision(10));
  }
  return { lo: 0, hi, ticks };
}

function niceLogTicks(minPos, maxPos) {
  const eLo = Math.floor(Math.log10(Math.max(minPos, 1e-4)));
  const eHi = Math.ceil(Math.log10(Math.max(maxPos * 1.1, minPos * 10)));
  const finalEHi = eHi <= eLo ? eLo + 1 : eHi;
  const ticks = [];
  for (let e = eLo; e <= finalEHi; e++) {
    ticks.push(Math.pow(10, e));
  }
  return { lo: Math.pow(10, eLo), hi: Math.pow(10, finalEHi), ticks };
}

function fmtTickNum(v) {
  if (v === 0) return '0';
  if (v >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (Math.abs(v - Math.round(v)) < 1e-9) return String(Math.round(v));
  return String(+v.toFixed(2));
}
function fmtTickPct(v) { return fmtTickNum(v) + '%'; }
function fmtTickUsd(v) { return v === 0 ? '$0' : '$' + fmtTickNum(v); }
function fmtTickSec(v) { return v === 0 ? '0' : fmtTickNum(v) + 's'; }

function sortItems(items, dir) {
  if (!dir) return [...items];
  return [...items].sort((a, b) => {
    const ap = typeof a.v !== 'number' || !isFinite(a.v);
    const bp = typeof b.v !== 'number' || !isFinite(b.v);
    if (ap && bp) return 0;
    if (ap) return 1;
    if (bp) return -1;
    return dir === 'desc' ? b.v - a.v : a.v - b.v;
  });
}

function vBarSvg(rawItems, opts = {}) {
  const items = sortItems(rawItems, opts.sort);
  const W = opts.width || 460;
  const H = opts.height || 238;
  const padT = 26;
  const padB = opts.padB || 46;
  const padL = opts.padL || 48;
  const padR = 12;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const log = !!opts.log;
  const nums = items.filter(i => typeof i.v === 'number' && isFinite(i.v));
  const yFmt = opts.yFmt || fmtTickNum;

  let lo = 0, hi = 1, ticks = [];
  if (log) {
    const pos = nums.filter(i => i.v > 0).map(i => i.v);
    const nt = niceLogTicks(pos.length ? Math.min(...pos) : 0.5, pos.length ? Math.max(...pos) : 10);
    lo = nt.lo; hi = nt.hi; ticks = nt.ticks;
  } else {
    const maxV = Math.max(...nums.map(i => Math.max(i.v, i.ciHi || i.v)), opts.minMax || 1);
    const nt = niceLinearTicks(maxV, opts.tickCount || 4, opts.capMax ?? null);
    lo = nt.lo; hi = nt.hi; ticks = nt.ticks;
  }

  const yPos = v => {
    if (log) {
      const clamped = Math.max(lo, Math.min(hi, v));
      const t = (Math.log10(clamped) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo));
      return padT + plotH * (1 - t);
    }
    const t = Math.max(0, Math.min(1, v / hi));
    const hPx = v > 0 ? Math.max(3, t * plotH) : 0;
    return padT + plotH - hPx;
  };

  let svg = '<svg class="vcard-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(opts.aria || 'Bar chart') + '">';
  ticks.forEach((tv, idx) => {
    const gy = yPos(tv);
    const isBase = idx === 0;
    svg += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="var(--z-rule)" stroke-width="1" opacity="' + (isBase ? '1' : '0.5') + '"/>';
    svg += '<text x="' + (padL - 6) + '" y="' + (gy + 3).toFixed(1) + '" text-anchor="end" fill="var(--z-middle)" font-size="8.8">' + esc(yFmt(tv)) + '</text>';
  });

  const n = items.length || 1;
  const slot = plotW / n;
  const barW = Math.max(14, Math.min(54, slot * 0.58));
  const baseY = padT + plotH;

  items.forEach((it, idx) => {
    const cx = padL + slot * (idx + 0.5);
    const bx = cx - barW / 2;

    if (typeof it.v !== 'number' || !isFinite(it.v)) {
      const dh = 22;
      svg += '<rect x="' + bx.toFixed(1) + '" y="' + (baseY - dh).toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + dh + '" fill="var(--z-surface)" stroke="var(--z-rule)" stroke-dasharray="3 2"/>';
      svg += '<text x="' + cx.toFixed(1) + '" y="' + (baseY - dh - 5).toFixed(1) + '" text-anchor="middle" fill="var(--z-middle)" font-size="8.6">' + esc(it.disp || '-') + '</text>';
    } else {
      const y = yPos(it.v);
      const bh = Math.max(it.v > 0 ? 3 : 0, baseY - y);
      svg += '<rect x="' + bx.toFixed(1) + '" y="' + (baseY - bh).toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="' + it.color + '"><title>' + esc((it.title || it.label) + ': ' + it.disp) + '</title></rect>';

      if (!log && typeof it.ciLo === 'number' && typeof it.ciHi === 'number' && it.ciHi > it.ciLo) {
        const yLo = yPos(Math.max(0, it.ciLo));
        const yHi = yPos(Math.min(hi, it.ciHi));
        svg += '<line x1="' + cx.toFixed(1) + '" y1="' + yHi.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y2="' + yLo.toFixed(1) + '" stroke="var(--z-text)" stroke-width="1" opacity="0.55"/>';
        svg += '<line x1="' + (cx - 3).toFixed(1) + '" y1="' + yHi.toFixed(1) + '" x2="' + (cx + 3).toFixed(1) + '" y2="' + yHi.toFixed(1) + '" stroke="var(--z-text)" stroke-width="1" opacity="0.55"/>';
        svg += '<line x1="' + (cx - 3).toFixed(1) + '" y1="' + yLo.toFixed(1) + '" x2="' + (cx + 3).toFixed(1) + '" y2="' + yLo.toFixed(1) + '" stroke="var(--z-text)" stroke-width="1" opacity="0.55"/>';
      }

      if (it.best) {
        svg += '<rect x="' + bx.toFixed(1) + '" y="' + (baseY - bh - 3).toFixed(1) + '" width="' + barW.toFixed(1) + '" height="2" fill="var(--z-text)"/>';
      }
      const valFill = it.best
        ? (it.color === 'var(--nc-alt)' ? 'var(--z-agent)' : (it.isNc ? 'var(--z-accent)' : 'var(--z-text)'))
        : (it.isNc ? 'var(--z-text)' : 'var(--z-middle)');
      const valW = (it.best || it.isNc) ? '700' : '500';
      const valY = Math.min(baseY - bh - 7, (!log && typeof it.ciHi === 'number') ? yPos(Math.min(hi, it.ciHi)) - 7 : baseY - bh - 7);
      svg += '<text x="' + cx.toFixed(1) + '" y="' + Math.max(11, valY).toFixed(1) + '" text-anchor="middle" fill="' + valFill + '" font-size="' + (n > 9 ? '8.2' : '9.1') + '" font-weight="' + valW + '">' + esc((it.best ? '★ ' : '') + it.disp) + '</text>';
    }

    const lblFill = it.isNc ? 'var(--z-text)' : 'var(--z-middle)';
    const lblW = it.isNc ? '700' : '400';
    const fs = n > 10 ? '7.8' : n > 7 ? '8.4' : '9.2';
    svg += '<text x="' + cx.toFixed(1) + '" y="' + (baseY + 14).toFixed(1) + '" text-anchor="middle" fill="' + lblFill + '" font-size="' + fs + '" font-weight="' + lblW + '">' + esc(it.label) + '</text>';
    if (it.label2) {
      svg += '<text x="' + cx.toFixed(1) + '" y="' + (baseY + 25).toFixed(1) + '" text-anchor="middle" fill="var(--z-middle)" font-size="' + (n > 9 ? '7.4' : '8.2') + '">' + esc(it.label2) + '</text>';
    }
    if (it.label3) {
      svg += '<text x="' + cx.toFixed(1) + '" y="' + (baseY + 35).toFixed(1) + '" text-anchor="middle" fill="var(--z-middle)" font-size="7.2" opacity="0.85">' + esc(it.label3) + '</text>';
    }
  });

  svg += '</svg>';
  return svg;
}

function vCard(title, subHtml, svgHtml, badgeHtml, scaleNote) {
  return '<div class="vcard"><div class="vcard-head"><span class="vcard-title">' + esc(title) + (scaleNote ? '<span class="scale-pill">(' + esc(scaleNote) + ')</span>' : '') + '</span>' + (badgeHtml || '') + '</div><div class="vcard-sub">' + subHtml + '</div>' + svgHtml + '</div>';
}

function paretoSvg(entries) {
  const W = 940, H = 310;
  const padT = 22, padB = 42, padL = 52, padR = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const fullSuiteTasks = (D.tb41.tasks || []).length || 66;
  const pts = entries.filter(e =>
    e.comparable &&
    e.tasksCovered >= fullSuiteTasks &&
    !isGemini(e) &&
    typeof e.costPerPass === 'number' &&
    e.costPerPass > 0 &&
    typeof e.score === 'number' &&
    e.score >= 0.45
  );
  if (!pts.length) return '<div class="mut">No costed frontier entries available.</div>';

  const xTicks = [1, 2, 5, 10, 20, 50, 100];
  const minLogX = Math.log10(0.85);
  const maxLogX = Math.log10(110);
  const xPos = c => padL + plotW * ((Math.log10(Math.max(0.85, Math.min(110, c))) - minLogX) / (maxLogX - minLogX));

  const yTicks = [40, 50, 60, 70, 80];
  const yPos = pct => padT + plotH * (1 - (Math.max(40, Math.min(80, pct)) - 40) / 40);

  let svg = '<svg class="vcard-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Accuracy vs Cost per Pass Pareto frontier">';
  yTicks.forEach((yv, i) => {
    const gy = yPos(yv);
    svg += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="var(--z-rule)" stroke-width="1" opacity="' + (i === 0 ? '1' : '0.5') + '"/>';
    svg += '<text x="' + (padL - 7) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" fill="var(--z-middle)" font-size="9">' + yv + '%</text>';
  });
  xTicks.forEach(xv => {
    const gx = xPos(xv);
    svg += '<line x1="' + gx.toFixed(1) + '" y1="' + padT + '" x2="' + gx.toFixed(1) + '" y2="' + (padT + plotH) + '" stroke="var(--z-rule)" stroke-width="0.8" opacity="0.45"/>';
    svg += '<text x="' + gx.toFixed(1) + '" y="' + (padT + plotH + 16).toFixed(1) + '" text-anchor="middle" fill="var(--z-middle)" font-size="9">$' + xv + '</text>';
  });
  svg += '<text x="' + (padL + plotW / 2).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" fill="var(--z-middle)" font-size="8.6">cost per passing trial ($/pass, log scale — lower is better)</text>';

  const sortedByCost = [...pts].sort((a, b) => a.costPerPass - b.costPerPass);
  const frontier = [];
  let bestScore = -1;
  for (const p of sortedByCost) {
    if (p.score > bestScore + 1e-6) {
      frontier.push(p);
      bestScore = p.score;
    }
  }
  if (frontier.length >= 2) {
    const d = frontier.map((p, i) => (i === 0 ? 'M' : 'L') + xPos(p.costPerPass).toFixed(1) + ',' + yPos(p.score * 100).toFixed(1)).join(' ');
    svg += '<path d="' + d + '" fill="none" stroke="var(--z-accent)" stroke-width="1.5" stroke-dasharray="4 3" opacity="0.8"/>';
  }

  const labels = [];
  pts.forEach(p => {
    const cx = xPos(p.costPerPass);
    const cy = yPos(p.score * 100);
    const isNc = p.harness === 'nanocode';
    const col = harnessColor(p);
    const r = isNc ? 5.2 : (frontier.includes(p) ? 4.4 : 3.4);
    svg += '<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + r + '" fill="' + col + '" stroke="var(--z-bg)" stroke-width="1.2"><title>' + esc(p.label + ': ' + fmtPct(p.score) + ' · ' + fmtUsd(p.costPerPass) + '/pass (' + p.tasksCovered + '/66 tasks)') + '</title></circle>';
    if (isNc || isPi(p.harness) || frontier.includes(p) || p.id.includes('codex-gpt-6-2') || p.id.includes('claude-code-opus-5-5') || p.id.includes('claude-code-fable-5-2') || p.id.includes('claude-code-sonnet-5-5')) {
      const short = (isNc ? 'nc ' : (isPi(p.harness) ? 'Pi ' : shortHarness(p) + ' ')) + shortModel(p.model) + (p.kind === 'cost-sweep' ? ' (' + p.effort + ')' : (p.executionMode === 'sandboxless' ? ' (ws)' : ''));
      labels.push({ color: col, cx, cy, isNc, lx: cx + 7, ly: cy + 3, text: short });
    }
  });

  labels.sort((a, b) => a.ly - b.ly);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 1; i < labels.length; i++) {
      for (let j = 0; j < i; j++) {
        if (Math.abs(labels[i].lx - labels[j].lx) < 135 && Math.abs(labels[i].ly - labels[j].ly) < 14) {
          labels[i].ly = labels[j].ly + 14;
        }
      }
    }
  }
  labels.forEach(l => {
    const anchor = l.cx > W - 165 ? 'end' : 'start';
    const tx = anchor === 'end' ? l.cx - 7 : l.lx;
    svg += '<text x="' + tx.toFixed(1) + '" y="' + Math.min(padT + plotH - 4, Math.max(padT + 10, l.ly)).toFixed(1) + '" text-anchor="' + anchor + '" fill="' + (l.isNc ? 'var(--z-text)' : l.color) + '" font-size="8.6" font-weight="' + (l.isNc ? '700' : '500') + '">' + esc(l.text) + '</text>';
  });

  svg += '</svg>';
  return svg;
}

(function initThemeAndNav() {
  const bL = document.getElementById('btnLight');
  const bD = document.getElementById('btnDark');
  function setTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    bL.classList.toggle('on', t === 'light');
    bD.classList.toggle('on', t === 'dark');
  }
  bL.onclick = () => setTheme('light');
  bD.onclick = () => setTheme('dark');
  if (new URLSearchParams(location.search).get('theme') === 'dark') setTheme('dark');

  const links = [...document.querySelectorAll('#topNav a')];
  const secs = links.map(a => document.querySelector(a.getAttribute('href'))).filter(Boolean);
  function upd() {
    const y = window.scrollY + 110;
    let cur = 0;
    secs.forEach((s, i) => { if (s.offsetTop <= y) cur = i; });
    links.forEach((a, i) => a.classList.toggle('current', i === cur));
  }
  window.addEventListener('scroll', upd, { passive: true });
})();

const st = {
  frCostS: 'auto',
  frScope: 'flagship',
  h2hM: 'score',
  h2hS: 'lin',
  matFilter: 'all',
  sweepS: 'lin',
  tblScope: 'flagship',
};

function makeSeg(id, opts, key, cb) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = opts.map(([v, l]) => '<button type="button" data-v="' + v + '">' + esc(l) + '</button>').join('');
  const upd = () => el.querySelectorAll('button').forEach(b => b.classList.toggle('on', String(st[key]) === b.dataset.v));
  el.onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    st[key] = b.dataset.v;
    upd();
    cb();
  };
  upd();
}

function useLog(mode, defLog) {
  return mode === 'log' ? true : (mode === 'lin' ? false : !!defLog);
}

document.getElementById('mainLegend').innerHTML = [
  ['var(--nc)', 'nanocode (container)'],
  ['var(--nc-alt)', 'nanocode (sandboxless)'],
  ['var(--pi)', 'Pi'],
  ['var(--codex)', 'Codex'],
  ['var(--claude)', 'Claude Code'],
  ['var(--other)', 'Other Harbor'],
].map(([c, l]) => '<span><span class="sw" style="background:' + c + '"></span>' + esc(l) + '</span>').join('');

const tbEntries = D.tb41.entries || [];
const tbTotalTasks = (D.tb41.tasks || []).length || 66;
const validTbEntries = tbEntries.filter(e => e.comparable && (e.source === 'harbor' || e.tasksCovered >= tbTotalTasks));
const h2hTbEntries = tbEntries.filter(e => e.comparable && (e.source === 'harbor' || e.tasksCovered > 0));

function taskRate(bucket) {
  return bucket && typeof bucket.scored === 'number' && bucket.scored > 0
    ? bucket.passed / bucket.scored
    : null;
}

function pickBestArm(list) {
  return [...list].sort((a, b) => {
    if (b.tasksCovered !== a.tasksCovered) return b.tasksCovered - a.tasksCovered;
    return (b.score || 0) - (a.score || 0);
  })[0] || null;
}

function sharedOverlapScore(arms) {
  const taskSets = arms.map(
    a => new Set(Object.keys(a.perTask || {}).filter(t => taskRate(a.perTask[t]) !== null)),
  );
  if (!taskSets.length) return { count: 0, scores: {} };
  const shared = [...taskSets[0]].filter(t => taskSets.every(s => s.has(t)));
  const scores = {};
  for (const a of arms) {
    if (!shared.length) {
      scores[a.id] = null;
      continue;
    }
    let sum = 0;
    for (const t of shared) sum += taskRate(a.perTask[t]);
    scores[a.id] = sum / shared.length;
  }
  return { count: shared.length, scores };
}

function renderH2h() {
  const families = [
    { key: 'astra', label: 'GPT-6.2 Astra', nativeId: 'harbor-tb41-codex-gpt-6-2-astra-max', nativeShort: 'Codex' },
    { key: 'sol', label: 'GPT-6.2 Sol', nativeId: 'harbor-tb41-codex-gpt-6-2-sol-max', nativeShort: 'Codex' },
    { key: 'opus', label: 'Claude Opus 5.5', nativeId: 'harbor-tb41-claude-code-opus-5-5-max', nativeShort: 'Claude Code' },
    { key: 'sonnet', label: 'Claude Sonnet 5.5', nativeId: 'harbor-tb41-claude-code-sonnet-5-5-max', nativeShort: 'Claude Code' },
    { key: 'fable', label: 'Claude Fable 5.2', nativeId: 'harbor-tb41-claude-code-fable-5-2-max', nativeShort: 'Claude Code' },
  ];

  const isCost = st.h2hM === 'cost';
  const log = isCost ? useLog(st.h2hS, false) : false;
  let html = '';

  for (const fam of families) {
    const nativeArm = tbEntries.find(e => e.id === fam.nativeId);
    const ncCtr = pickBestArm(h2hTbEntries.filter(e => e.harness === 'nanocode' && e.executionMode !== 'sandboxless' && e.kind !== 'cost-sweep' && modelKey(e.model) === fam.key));
    const ncWs = pickBestArm(tbEntries.filter(e => e.harness === 'nanocode' && e.executionMode === 'sandboxless' && e.tasksCovered > 0 && modelKey(e.model) === fam.key));
    const piArm = pickBestArm(tbEntries.filter(e => isPi(e.harness) && e.tasksCovered > 0 && modelKey(e.model) === fam.key));

    const arms = [ncCtr, ncWs, piArm, nativeArm].filter(Boolean);
    if (!arms.length) continue;

    const overlap = sharedOverlapScore(arms);
    const items = arms.map(a => {
      const ovScore = overlap.scores[a.id];
      const val = isCost ? a.costPerPass : (ovScore !== null && ovScore !== undefined ? ovScore * 100 : a.score * 100);
      return {
        arm: a,
        color: harnessColor(a),
        disp: isCost ? fmtUsd(a.costPerPass) : fmtPct(ovScore ?? a.score),
        isNc: a.harness === 'nanocode',
        label: shortHarness(a),
        label2: a.harness === 'nanocode' ? (a.build ? a.build.slice(0, 7) : a.backend || 'max') : (a.effort || 'max'),
        label3: isCost ? a.tasksCovered + '/66' : overlap.count + '/66 shared',
        title: a.label,
        v: val,
      };
    });

    const validVals = items.filter(i => typeof i.v === 'number' && isFinite(i.v));
    if (validVals.length) {
      const bestV = isCost ? Math.min(...validVals.map(i => i.v)) : Math.max(...validVals.map(i => i.v));
      items.forEach(i => { i.best = typeof i.v === 'number' && Math.abs(i.v - bestV) < 1e-6; });
    }

    let sub = '';
    if (ncCtr && nativeArm) {
      if (isCost && ncCtr.costPerPass && nativeArm.costPerPass) {
        const ratio = nativeArm.costPerPass / ncCtr.costPerPass;
        sub = ratio >= 1.05
          ? 'nanocode <span class="accent-txt">' + fmtUsd(ncCtr.costPerPass) + '</span> — <b>' + ratio.toFixed(1) + '×</b> cheaper than ' + fam.nativeShort + ' (' + fmtUsd(nativeArm.costPerPass) + ')'
          : fam.nativeShort + ' <b>' + fmtUsd(nativeArm.costPerPass) + '</b> vs nanocode ' + fmtUsd(ncCtr.costPerPass) + ' (' + ncCtr.tasksCovered + '/66 tasks)';
      } else {
        const ncs = overlap.scores[ncCtr.id] ?? ncCtr.score;
        const nats = overlap.scores[nativeArm.id] ?? nativeArm.score;
        const delta = (ncs - nats) * 100;
        const sign = delta >= 0 ? '+' : '';
        sub = 'nanocode <span class="accent-txt">' + fmtPct(ncs) + '</span> vs ' + fam.nativeShort + ' <b>' + fmtPct(nats) + '</b> (<b>' + sign + delta.toFixed(1) + ' pp</b> on ' + overlap.count + '/66 shared tasks)';
      }
    } else if (nativeArm) {
      sub = fam.nativeShort + ' baseline <b>' + fmtPct(nativeArm.score) + '</b> (66/66) · nanocode run in progress';
    }

    const badge = '<span class="dir">' + (isCost ? '↓ lower' : '↑ higher') + '</span>';
    html += vCard(
      fam.label,
      sub,
      vBarSvg(items, {
        aria: fam.label + (isCost ? ' cost per pass' : ' pass rate'),
        capMax: isCost ? null : 100,
        height: 226,
        log,
        padB: 48,
        sort: isCost ? 'asc' : 'desc',
        width: 390,
        yFmt: isCost ? fmtTickUsd : fmtTickPct,
      }),
      badge,
      isCost ? (log ? 'log' : 'linear') : 'linear',
    );
  }
  document.getElementById('h2hGrid').innerHTML = html;
}

function renderFrontier() {
  const flagshipKeys = new Set(['astra', 'sol', 'opus', 'sonnet', 'fable']);
  const isFlagship = st.frScope === 'flagship';
  const pool = validTbEntries.filter(e => {
    if (e.kind === 'cost-sweep') return false;
    if (isFlagship) {
      if (isGemini(e)) return false;
      if (e.harness === 'nanocode' || isPi(e.harness)) return true;
      if (e.id === 'harbor-tb41-github-copilot-copilot-fusion-max') return true;
      return flagshipKeys.has(modelKey(e.model)) && e.effort === 'max';
    }
    return !isGemini(e);
  });

  const dedupPool = isFlagship ? pool.filter(e => e.id !== 'nc-sol-08fde1c') : pool;
  const topScore = [...dedupPool]
    .sort((a, b) => (b.score || 0) - (a.score || 0))
    .slice(0, isFlagship ? 10 : 12);
  const scoreItems = topScore.map((e, i) => ({
    best: i === 0,
    ciHi: e.ci95 ? Math.min(100, (e.score + e.ci95) * 100) : null,
    ciLo: e.ci95 ? Math.max(0, (e.score - e.ci95) * 100) : null,
    color: harnessColor(e),
    disp: fmtPct(e.score),
    isNc: e.harness === 'nanocode',
    label: shortHarness(e).replace('Claude Code', 'CC').replace('nanocode', 'nc'),
    label2: shortModel(e.model),
    label3: e.tasksCovered < 66 ? e.tasksCovered + '/66' : '66/66',
    title: e.label,
    v: e.score * 100,
  }));

  const costPool = [...dedupPool]
    .filter(e => typeof e.costPerPass === 'number' && e.costPerPass > 0 && e.score >= 0.55)
    .sort((a, b) => a.costPerPass - b.costPerPass)
    .slice(0, isFlagship ? 10 : 12);
  const costLog = useLog(st.frCostS, costPool.length && (costPool[costPool.length - 1].costPerPass / costPool[0].costPerPass) > 15);
  const costItems = costPool.map((e, i) => ({
    best: i === 0,
    color: harnessColor(e),
    disp: fmtUsd(e.costPerPass),
    isNc: e.harness === 'nanocode',
    label: shortHarness(e).replace('Claude Code', 'CC').replace('nanocode', 'nc'),
    label2: shortModel(e.model),
    label3: fmtPct(e.score),
    title: e.label,
    v: e.costPerPass,
  }));

  const bestPass = topScore[0];
  const bestCost = costPool[0];
  const passSub = bestPass
    ? 'Leader: <b>' + esc(bestPass.label) + '</b> at <span class="accent-txt">' + fmtPct(bestPass.score) + '</span> (' + bestPass.tasksCovered + '/66 tasks). Error bars show ±95% CI.'
    : '';
  const costSub = bestCost
    ? 'Lowest $/pass (≥55% score): <b>' + esc(bestCost.label) + '</b> at <span class="agent-txt">' + fmtUsd(bestCost.costPerPass) + '/pass</span> (' + fmtPct(bestCost.score) + ').'
    : '';

  document.getElementById('frontierGrid').innerHTML =
    vCard(
      'TB 4.1 Pass Rate (%)',
      passSub,
      vBarSvg(scoreItems, {
        aria: 'Terminal-Bench 4.1 Pass Rate',
        capMax: 100,
        height: 262,
        padB: 52,
        padL: 44,
        sort: 'desc',
        width: 560,
        yFmt: fmtTickPct,
      }),
      '<span class="dir">↑ higher</span>',
      'linear',
    ) +
    vCard(
      'TB 4.1 Cost per Pass ($/pass)',
      costSub,
      vBarSvg(costItems, {
        aria: 'Terminal-Bench 4.1 Cost per Pass',
        height: 262,
        log: costLog,
        padB: 52,
        padL: 46,
        sort: 'asc',
        width: 560,
        yFmt: fmtTickUsd,
      }),
      '<span class="dir">↓ lower</span>',
      costLog ? 'log' : 'linear',
    );
}

function renderCostSweep() {
  const sweep = D.costSweep || [];
  const log = useLog(st.sweepS, false);

  const labelFor = e => {
    if (e.id === 'nc-sol-nosub-high') return ['nc nosub', 'high', e.scored + '/' + e.totalRows];
    if (e.id === 'nc-sol-nosub-xhigh') return ['nc nosub', 'xhigh', e.scored + '/' + e.totalRows];
    if (e.id === 'nc-sol-nosub-max') return ['nc nosub', 'max', e.scored + '/' + e.totalRows];
    if (e.id === 'nc-sol-08fde1c') return ['nc base', '08fde1c', e.scored + '/' + e.totalRows];
    if (e.id === 'nc-sol-e978') return ['nc stock', 'e978', e.scored + '/' + e.totalRows];
    if (e.harness === 'Codex') return ['Codex', 'max', '330/330'];
    return [shortHarness(e), e.effort || 'max', e.scored + '/' + e.totalRows];
  };

  const passSorted = [...sweep].sort((a, b) => (b.score || 0) - (a.score || 0));
  const passItems = passSorted.map((e, i) => {
    const [l1, l2, l3] = labelFor(e);
    return {
      best: i === 0,
      ciHi: e.ci95 ? Math.min(100, (e.score + e.ci95) * 100) : null,
      ciLo: e.ci95 ? Math.max(0, (e.score - e.ci95) * 100) : null,
      color: harnessColor(e),
      disp: fmtPct(e.score),
      isNc: e.harness === 'nanocode',
      label: l1,
      label2: l2,
      label3: l3,
      title: e.label,
      v: e.score * 100,
    };
  });

  const costSorted = [...sweep].filter(e => typeof e.costPerPass === 'number').sort((a, b) => a.costPerPass - b.costPerPass);
  const costItems = costSorted.map((e, i) => {
    const [l1, l2, l3] = labelFor(e);
    return {
      best: i === 0,
      color: harnessColor(e),
      disp: fmtUsd(e.costPerPass),
      isNc: e.harness === 'nanocode',
      label: l1,
      label2: l2,
      label3: fmtPct(e.score),
      title: e.label,
      v: e.costPerPass,
    };
  });

  const topP = passSorted[0];
  const lowC = costSorted[0];
  const codexRef = sweep.find(e => e.harness === 'Codex' && typeof e.costPerPass === 'number' && e.costPerPass > 0);
  const lowCRatio =
    lowC && codexRef && lowC.costPerPass > 0 && codexRef.costPerPass > lowC.costPerPass
      ? ' — <b>' + (codexRef.costPerPass / lowC.costPerPass).toFixed(1) + '×</b> cheaper than Codex max (' + fmtUsd(codexRef.costPerPass) + '/pass).'
      : '.';
  document.getElementById('sweepGrid').innerHTML =
    vCard(
      'GPT-6.2 Sol — Pass Rate by Effort',
      topP ? 'Highest score: <b>' + esc(topP.label) + '</b> at <span class="accent-txt">' + fmtPct(topP.score) + '</span> (' + topP.scored + '/' + topP.totalRows + ' scored).' : '',
      vBarSvg(passItems, { aria: 'Cost sweep pass rate', capMax: 100, height: 242, padB: 52, sort: 'desc', width: 520, yFmt: fmtTickPct }),
      '<span class="dir">↑ higher</span>',
      'linear',
    ) +
    vCard(
      'GPT-6.2 Sol — Cost per Pass ($/pass)',
      lowC ? 'Cheapest: <b>' + esc(lowC.label) + '</b> at <span class="agent-txt">' + fmtUsd(lowC.costPerPass) + '/pass</span>' + lowCRatio : '',
      vBarSvg(costItems, { aria: 'Cost sweep dollar per pass', height: 242, log, padB: 52, sort: 'asc', width: 520, yFmt: fmtTickUsd }),
      '<span class="dir">↓ lower</span>',
      log ? 'log' : 'linear',
    );

  const paretoPool = [...validTbEntries, ...sweep.filter(s => s.kind === 'cost-sweep')];
  document.getElementById('paretoSub').innerHTML = 'All verified comparable arms with ≥ 45% pass rate and measured cost (<code>$/pass</code>). Dashed line marks the empirical Pareto frontier.';
  document.getElementById('paretoChart').innerHTML = paretoSvg(paretoPool);
}

function renderSandboxless() {
  const comps = D.tb41.backendComparisons || [];
  const box = document.getElementById('sandboxlessBody');
  if (!comps.length) {
    box.innerHTML = '<aside class="callout"><span class="callout-label">Pending · Eval Lane 6</span><div>No completed <code>--backend workspace</code> runs have landed yet. Staged kit covers <b>8 sandboxless-eligible TB 4.1 tasks × 5 reps × 5 arms (200 rows)</b>; side-by-side Pass Rate, <code>$/pass</code>, wall latency, and setup latency vertical bar charts will populate automatically once runs score.</div></aside>';
    return;
  }

  let html = '<div class="vgrid-2">';
  for (const c of comps) {
    const passItems = [
      { best: c.sandboxlessScore >= c.containerScore, color: 'var(--nc-alt)', disp: fmtPct(c.sandboxlessScore), isNc: true, label: 'Sandboxless', label2: 'workspace', v: c.sandboxlessScore * 100 },
      { best: c.containerScore > c.sandboxlessScore, color: 'var(--nc)', disp: fmtPct(c.containerScore), isNc: true, label: 'Container', label2: c.containerBackend || 'ns/krun', v: c.containerScore * 100 },
    ];
    const latItems = [
      { best: (c.sandboxlessMedianSec ?? 1e9) <= (c.containerMedianSec ?? 1e9), color: 'var(--nc-alt)', disp: fmtSec(c.sandboxlessMedianSec), isNc: true, label: 'Sandboxless', label2: 'workspace', v: c.sandboxlessMedianSec },
      { best: (c.containerMedianSec ?? 1e9) < (c.sandboxlessMedianSec ?? 1e9), color: 'var(--nc)', disp: fmtSec(c.containerMedianSec), isNc: true, label: 'Container', label2: c.containerBackend || 'ns/krun', v: c.containerMedianSec },
    ];
    html += vCard(
      c.model + ' — Pass Rate (' + c.overlapTasks + ' shared tasks)',
      'Sandboxless <span class="agent-txt">' + fmtPct(c.sandboxlessScore) + '</span> vs Container <b>' + fmtPct(c.containerScore) + '</b> (' + (c.deltaPoints >= 0 ? '+' : '') + c.deltaPoints.toFixed(1) + ' pp)',
      vBarSvg(passItems, { capMax: 100, height: 215, sort: 'desc', width: 420, yFmt: fmtTickPct }),
      '<span class="dir">↑ higher</span>',
      'linear',
    );
    html += vCard(
      c.model + ' — Median Wall Latency',
      'Sandboxless <span class="agent-txt">' + fmtSec(c.sandboxlessMedianSec) + '</span> vs Container <b>' + fmtSec(c.containerMedianSec) + '</b>',
      vBarSvg(latItems, { height: 215, sort: 'asc', width: 420, yFmt: fmtTickSec }),
      '<span class="dir">↓ lower</span>',
      'linear',
    );
  }
  html += '</div>';
  box.innerHTML = html;
}

function renderDeepSwe() {
  const ds = (D.deepswe.entries || []).filter(e => e.comparable || e.source === 'nanoeval');
  const sorted = [...ds].sort((a, b) => (b.score || 0) - (a.score || 0));
  const items = sorted.map((e, i) => ({
    best: i === 0,
    color: harnessColor(e),
    disp: fmtPct(e.score),
    isNc: e.harness === 'nanocode',
    label: shortHarness(e).replace('Claude Code', 'CC'),
    label2: shortModel(e.model),
    label3: e.tasksCovered + '/113',
    title: e.label,
    v: (e.score || 0) * 100,
  }));

  const ncDs = sorted.filter(e => e.harness === 'nanocode');
  const topDs = sorted[0];
  document.getElementById('deepSweSub').innerHTML = topDs
    ? 'Harbor leader: <b>' + esc(topDs.label) + '</b> at <b>' + fmtPct(topDs.score) + '</b> (' + topDs.tasksCovered + '/113 tasks). ' + (ncDs.length ? ncDs.length + ' nanocode DeepSWE arm(s) landed.' : 'nanocode DeepSWE 113 runs (Opus 5.5, GPT-6.2 Sol, GPT-6.2 Astra) are currently active in Eval Lane 3.')
    : '';
  document.getElementById('deepSweChart').innerHTML = vBarSvg(items, {
    aria: 'DeepSWE v1.1 pass rate',
    capMax: 100,
    height: 256,
    padB: 54,
    padL: 44,
    sort: 'desc',
    width: 920,
    yFmt: fmtTickPct,
  });

  document.getElementById('deepSweCount').textContent = sorted.length + ' comparable entries · 113 tasks';
  document.getElementById('deepSweTable').innerHTML =
    '<thead><tr><th>Harness</th><th>Model</th><th>Effort</th><th class="num">Tasks</th><th class="num">Scored</th><th class="num">Pass Rate</th><th class="num">$/pass</th><th>Source</th></tr></thead><tbody>' +
    sorted.map(e => {
      const ncCls = e.harness === 'nanocode' ? 'acc-cell' : '';
      return '<tr><td class="' + ncCls + '">' + esc(e.harness) + '</td><td>' + esc(e.model) + '</td><td>' + esc(e.effort || '-') + '</td><td class="num">' + e.tasksCovered + '/113</td><td class="num">' + e.scored + '/' + e.totalRows + '</td><td class="num ' + ncCls + '">' + fmtPct(e.score) + '</td><td class="num">' + fmtUsd(e.costPerPass) + '</td><td class="mut">' + esc(e.source) + '</td></tr>';
    }).join('') +
    '</tbody>';
}

function renderLanes() {
  const lanes = D.lanes || [];
  const card = document.getElementById('lanesCard');
  if (!lanes.length) {
    card.style.display = 'none';
    return;
  }
  const badgeFor = s => {
    if (s === 'done') return '<span class="badge alt">done</span>';
    if (s === 'running') return '<span class="badge nc">running</span>';
    if (s === 'blocked' || s === 'stalled') return '<span class="badge bad">' + esc(s) + '</span>';
    return '<span class="badge">' + esc(s) + '</span>';
  };
  document.getElementById('lanesTable').innerHTML =
    '<thead><tr><th>Lane</th><th>Suite</th><th>Harness &amp; Models</th><th>Backend</th><th>Status</th><th>Progress</th><th class="num">Pass / Fail / Err</th><th class="num">Active / Open / Total</th><th>As of</th></tr></thead><tbody>' +
    lanes.map(l => {
      const tot = Math.max(l.total || 1, 1);
      const wp = ((l.passed || 0) / tot) * 100;
      const wf = ((l.failed || 0) / tot) * 100;
      const we = ((l.errored || 0) / tot) * 100;
      const wa = ((l.active || 0) / tot) * 100;
      const pfe = [l.passed ?? '-', l.failed ?? '-', l.errored ?? '-'].join(' / ');
      const aot = [l.active ?? '-', l.unclaimed ?? '-', l.total].join(' / ');
      return '<tr><td><b>' + esc(l.lane) + '</b><div class="mut" style="font-size:0.68rem">' + esc(l.runIds.map(r => r.slice(0, 8)).join(', ') || 'staged') + '</div></td><td>' + esc(l.suite) + '</td><td>' + esc(l.harness + ' · ' + l.models) + (l.note ? '<div class="mut" style="font-size:0.68rem">' + esc(l.note) + '</div>' : '') + '</td><td><code>' + esc(l.backend) + '</code></td><td>' + badgeFor(l.status) + '</td><td style="white-space:nowrap"><span class="prog-bar"><span class="prog-pass" style="width:' + wp.toFixed(1) + '%"></span><span class="prog-fail" style="width:' + wf.toFixed(1) + '%"></span><span class="prog-err" style="width:' + we.toFixed(1) + '%"></span><span class="prog-act" style="width:' + wa.toFixed(1) + '%"></span></span>' + (l.scored !== null ? l.scored + '/' + l.total : '0/' + l.total) + '</td><td class="num">' + esc(pfe) + '</td><td class="num">' + esc(aot) + '</td><td class="mut" style="white-space:nowrap">' + esc(l.asOf) + '</td></tr>';
    }).join('') +
    '</tbody>';
  document.getElementById('lanesNote').textContent = 'Live counts reflect latest verified lane reports. Rows move into the scored charts above once direct run JSON snapshots are ingested — never extrapolated from partial in-flight counters.';
}

function renderTb41Table() {
  const flagshipKeys = new Set(['astra', 'sol', 'opus', 'sonnet', 'fable']);
  const showAll = st.tblScope === 'all';
  const rows = [...tbEntries, ...(D.costSweep || []).filter(e => e.kind === 'cost-sweep')]
    .filter(e => {
      if (showAll) return true;
      if (e.source === 'nanoeval') return e.tasksCovered >= tbTotalTasks || e.kind === 'cost-sweep';
      if (isGemini(e)) return false;
      if (e.id === 'harbor-tb41-github-copilot-copilot-fusion-max') return true;
      return flagshipKeys.has(modelKey(e.model)) && e.effort === 'max';
    })
    .sort((a, b) => (b.score || 0) - (a.score || 0));

  document.getElementById('tb41Table').innerHTML =
    '<thead><tr><th>Harness</th><th>Model</th><th>Effort</th><th>Backend</th><th class="num">Tasks</th><th class="num">Scored / Total</th><th class="num">Score ± 95% CI</th><th class="num">$/pass</th><th class="num">Med Wall</th><th>Build / Source</th></tr></thead><tbody>' +
    rows.map(e => {
      const cls = e.harness === 'nanocode' ? (e.executionMode === 'sandboxless' ? 'win-cell' : 'acc-cell') : '';
      const ci = e.ci95 ? ' ± ' + (e.ci95 * 100).toFixed(1) : '';
      return '<tr><td class="' + cls + '">' + esc(e.harness) + (e.kind === 'cost-sweep' ? ' <span class="mut">(nosub)</span>' : '') + '</td><td>' + esc(e.model) + '</td><td>' + esc(e.effort || '-') + '</td><td><code>' + esc(e.backend || (e.source === 'harbor' ? 'docker' : '-')) + '</code></td><td class="num">' + e.tasksCovered + '/66</td><td class="num">' + e.scored + '/' + e.totalRows + '</td><td class="num ' + cls + '">' + fmtPct(e.score) + '<span class="mut">' + esc(ci) + '</span></td><td class="num">' + fmtUsd(e.costPerPass) + '</td><td class="num">' + fmtSec(e.medianDurationSec) + '</td><td class="mut">' + esc(e.build ? e.build.slice(0, 8) : e.source) + '</td></tr>';
    }).join('') +
    '</tbody>';
}

function renderMatrix() {
  const cols = [
    ...h2hTbEntries.filter(e => e.harness === 'nanocode' && e.kind !== 'cost-sweep').slice(0, 6).map(e => ({
      id: e.id,
      label: (e.executionMode === 'sandboxless' ? 'nc(ws) ' : 'nc ') + shortModel(e.model),
    })),
    ...tbEntries.filter(e => isPi(e.harness) && e.tasksCovered > 0).slice(0, 5).map(e => ({
      id: e.id,
      label: 'Pi ' + shortModel(e.model),
    })),
    { id: 'harbor-tb41-codex-gpt-6-2-astra-max', label: 'Codex Astra' },
    { id: 'harbor-tb41-codex-gpt-6-2-sol-max', label: 'Codex Sol' },
    { id: 'harbor-tb41-claude-code-opus-5-5-max', label: 'CC Opus' },
    { id: 'harbor-tb41-claude-code-sonnet-5-5-max', label: 'CC Sonnet' },
    { id: 'harbor-tb41-claude-code-fable-5-2-max', label: 'CC Fable' },
    { id: 'harbor-tb41-github-copilot-copilot-fusion-max', label: 'Fusion' },
  ];
  const byId = new Map(tbEntries.map(e => [e.id, e]));
  const activeCols = cols.filter(c => byId.has(c.id));
  const tasks = D.tb41.tasks || [];
  const diffOnly = st.matFilter === 'diff';

  const rowsHtml = [];
  for (const t of tasks) {
    const vals = activeCols.map(c => taskRate(byId.get(c.id).perTask?.[t]));
    const present = vals.filter(v => v !== null);
    if (diffOnly && present.length >= 2) {
      const mn = Math.min(...present);
      const mx = Math.max(...present);
      if (mx - mn < 0.15) continue;
    }
    const cells = vals.map(v => {
      if (v === null) return '<td class="num mut">-</td>';
      const cls = v >= 0.8 ? 'cell-hi' : (v <= 0.2 ? 'cell-lo' : '');
      return '<td class="num ' + cls + '">' + Math.round(v * 100) + '%</td>';
    }).join('');
    rowsHtml.push('<tr><td><code>' + esc(t) + '</code></td>' + cells + '</tr>');
  }

  document.getElementById('matrixTable').innerHTML =
    '<thead><tr><th>Task (' + rowsHtml.length + '/66)</th>' + activeCols.map(c => '<th class="num">' + esc(c.label) + '</th>').join('') + '</tr></thead><tbody>' +
    rowsHtml.join('') +
    '</tbody>';
}

makeSeg('segH2hM', [['score', 'Pass rate'], ['cost', '$/pass']], 'h2hM', renderH2h);
makeSeg('segH2hS', [['lin', 'Linear'], ['log', 'Log']], 'h2hS', renderH2h);
makeSeg('segFrScope', [['flagship', 'Flagship'], ['all', 'Top 14']], 'frScope', renderFrontier);
makeSeg('segFrCostS', [['auto', 'Auto'], ['lin', 'Linear'], ['log', 'Log']], 'frCostS', renderFrontier);
makeSeg('segSweepS', [['lin', 'Linear'], ['log', 'Log']], 'sweepS', renderCostSweep);
makeSeg('segTblScope', [['flagship', 'Flagship & nanocode'], ['all', 'All ' + tbEntries.length + ' rows']], 'tblScope', renderTb41Table);
makeSeg('segMatFilter', [['all', 'All 66 tasks'], ['diff', 'Disagreements only']], 'matFilter', renderMatrix);

renderH2h();
renderFrontier();
renderCostSweep();
renderSandboxless();
renderDeepSwe();
renderLanes();
renderTb41Table();
renderMatrix();
</script>
</body>
</html>
`
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cache: { default: 'output/scoreboard/cache', type: 'string' },
      font: { type: 'string' },
      groups: { type: 'string' },
      help: { short: 'h', type: 'boolean' },
      'lanes-json': { type: 'string' },
      offline: { default: false, type: 'boolean' },
      out: { default: 'output/scoreboard', type: 'string' },
      'runs-json': { multiple: true, type: 'string' },
      title: {
        default: 'nanocode 1.0 evals — Terminal-Bench 4.1 & DeepSWE',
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

  const lanes: LiveLane[] = values['lanes-json']
    ? (JSON.parse(await Fs.readFile(values['lanes-json'], 'utf8')) as LiveLane[])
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
  const payload = { costSweep, deepswe, generatedAt, lanes, tb41 }

  await Fs.mkdir(values.out, { recursive: true })
  if (values.font) {
    await Fs.mkdir(Path.join(values.out, 'fonts'), { recursive: true })
    await Fs.copyFile(values.font, Path.join(values.out, 'fonts', 'CommitMono-VF.woff2'))
  }
  await Fs.writeFile(Path.join(values.out, 'scoreboard.json'), JSON.stringify(payload, null, 2))
  await Fs.writeFile(
    Path.join(values.out, 'index.html'),
    renderHtml({ costSweep, deepswe, generatedAt, lanes, tb41, title: values.title }),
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
      ' arms, lanes=' +
      lanes.length +
      ')\n',
  )
}

if (import.meta.main) {
  await main()
}
