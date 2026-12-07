import assert from 'node:assert/strict'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import * as Zlib from 'node:zlib'
import * as NanoevalCli from '../../cli/nanoeval.ts'
import * as Compare from '../../src/Compare.ts'
import * as Compose from '../../src/Compose.ts'
import * as Config from '../../src/Config.ts'
import * as Eval from '../../src/Eval.ts'
import * as Harbor from '../../src/Harbor.ts'
import * as HarnessBisect from '../../src/HarnessBisect.ts'
import * as Installed from '../../src/Installed.ts'
import * as Plans from '../../src/Plans.ts'
import type * as Protocol from '../../src/Protocol.ts'
import * as Proxy from '../../src/Proxy.ts'
import type * as Result from '../../src/Result.ts'
import * as Retry from '../../src/Retry.ts'
import * as Bytes from '../../src/internal/Bytes.ts'
import * as Tar from '../../src/Tar.ts'
import * as Turn from '../../src/Turn.ts'
import * as Model from '../../worker/Model.ts'
import * as Relay from '../../worker/Relay.ts'
import * as Clock from './Clock.ts'
import * as Prng from './Prng.ts'
import * as Runtime from './Runtime.ts'
import * as SimSession from './SimSession.ts'

export type ScenarioMetrics = {
  apiKeyLeaks: number
  attemptsCompleted: number
  doEvictions: number
  maxDepth: number
  maxRunMemoryBytes: number
  maxSubrequests: number
  name: string
  staleClaimsFenced: number
  traceHash: string
}

function sha256Short(value: unknown): string {
  return Crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
}

const accessToken = 'dst-access-token'
const authHeaders = { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' }
const planSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const honeytraps = {
  anthropic: 'sk-ant-HONEYTRAP-MUST-NEVER-LEAK',
  openai: 'sk-openai-HONEYTRAP-MUST-NEVER-LEAK',
  tempo: 'tempo-HONEYTRAP-MUST-NEVER-LEAK',
}

function gzipArchive(entries: Record<string, string>): Uint8Array {
  const archived = Tar.pack(
    Object.entries(entries).map(([path, text]) => ({ data: Bytes.fromText(text), path })),
  )
  return new Uint8Array(Zlib.gzipSync(archived))
}

async function buildTasks(
  world: Runtime.World,
  input: { count: number; kind: 'disk' | 'workspace' },
): Promise<{ instructionText: string; tasks: Eval.Task[] }> {
  const instructionText = 'Solve the DST task deterministically.\n'
  const instructionBlob = await world.putBlob(Bytes.fromText(instructionText))
  const envTar = await world.putBlob(gzipArchive({ 'notes.txt': 'hello dst\n' }))
  const testsTar = await world.putBlob(
    gzipArchive({ 'test.sh': '#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n' }),
  )
  const diskBlob = await world.putBlob(Bytes.fromText('sim-disk-image'))

  const tasks: Eval.Task[] = []
  for (let index = 0; index < input.count; index++) {
    const name = 'task-' + String(index + 1).padStart(3, '0')
    tasks.push({
      agent: { timeoutSec: 120 },
      checksum: 'chk-' + name,
      description: 'DST task ' + name,
      env: {},
      environment:
        input.kind === 'workspace'
          ? { files: envTar, kind: 'workspace', workdir: '/app' }
          : {
              disk: diskBlob,
              format: 'nkrdisk1',
              kind: 'disk',
              meta: {
                architecture: 'amd64',
                cmd: [],
                digest: 'sha256:' + diskBlob.digest,
                entrypoint: [],
                env: ['PATH=/usr/bin:/bin'],
                user: '',
                workdir: '/app',
              },
              source: 'dockerfile:dst',
            },
      id: name,
      instruction: instructionBlob,
      name,
      network: { allowInternet: true },
      resources: { cpus: 1, memoryMb: 256, storageMb: 512 },
      tests: testsTar,
      verifier: { env: {}, timeoutSec: 60 },
    })
  }
  return { instructionText, tasks }
}

async function apiJson<T>(
  world: Runtime.World,
  input: {
    body?: unknown
    env: Record<string, unknown>
    headers?: Record<string, string>
    method?: string
    path: string
    worker: Runtime.WorkerExports['default']
  },
): Promise<{ data: T; status: number }> {
  const response = await world.fetchWorker(input.worker, {
    env: input.env,
    request: new Request('https://nanoeval.dst' + input.path, {
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      headers: input.headers ?? authHeaders,
      method: input.method ?? 'GET',
    }),
  })
  const text = await response.text()
  const data = (text ? JSON.parse(text) : {}) as T
  return { data, status: response.status }
}

function assertRunInvariants(
  world: Runtime.World,
  input: {
    allowErrored?: boolean
    expectedCount: number
    results: { attempts: Result.Attempt[]; state: string }
    runId: string
  },
): { doEvictions: number; maxRunMemoryBytes: number } {
  assert.deepEqual(
    world.violations,
    [],
    'runtime invariant violations: ' + world.violations.join('; '),
  )
  assert.equal(input.results.state, 'finished', 'run must converge to finished')
  assert.equal(
    input.results.attempts.length,
    input.expectedCount,
    'every attempt must appear in results with zero data loss',
  )
  const seenIds = new Set<string>()
  for (const attempt of input.results.attempts) {
    assert.ok(!seenIds.has(attempt.id), 'duplicate attempt result for ' + attempt.id)
    seenIds.add(attempt.id)
    if (!input.allowErrored) {
      assert.equal(
        attempt.outcome,
        'passed',
        'attempt ' + attempt.id + ' errored: ' + JSON.stringify(attempt.failure),
      )
    }
  }

  const db = world.getDoDatabase('RUNS', input.runId)
  assert.ok(db, 'Run DO SQLite database must exist')
  const attempts = db.prepare('SELECT id, phase, claims FROM attempts').all() as {
    claims: number
    id: string
    phase: string
  }[]
  assert.equal(attempts.length, input.expectedCount)
  for (const row of attempts) {
    assert.equal(row.phase, 'done', 'attempt ' + row.id + ' stuck in phase ' + row.phase)
  }
  const finishedClaims = db
    .prepare(
      "SELECT attempt, COUNT(*) AS count FROM claims WHERE ending = 'finished' GROUP BY attempt",
    )
    .all() as { attempt: string; count: number }[]
  for (const row of finishedClaims) {
    assert.ok(row.count <= 1, 'attempt ' + row.attempt + ' double-scored: ' + row.count)
  }
  const openClaims = db.prepare('SELECT id, attempt FROM claims WHERE ended_at IS NULL').all() as {
    attempt: string
    id: string
  }[]
  assert.equal(openClaims.length, 0, 'leaked open claims: ' + JSON.stringify(openClaims))

  const runStats = world.getStats('RUNS')
  for (const stat of runStats) {
    assert.ok(
      stat.peakMemoryBytes < Runtime.maxIsolateBytes,
      'Run DO exceeded 128 MiB: ' + stat.peakMemoryBytes,
    )
  }
  for (const ns of ['RUNS', 'SESSIONS', 'WORKSPACES'] as const) {
    for (const stat of world.getStats(ns)) {
      assert.equal(
        stat.wasmInstantiations,
        0,
        ns + ' DO must never instantiate WASM runtimes (' + stat.id + ')',
      )
      assert.equal(
        stat.modelFetches,
        0,
        ns + ' DO must never make external model fetches (' + stat.id + ')',
      )
    }
  }

  const runInstance = world.getDoInstance('RUNS', input.runId) as
    | Record<string, unknown>
    | undefined
  if (runInstance) {
    for (const field of ['cursors', 'driving', 'evidenced', 'warmed']) {
      const mapValue: unknown = runInstance[field]
      if (mapValue instanceof Map) {
        assert.equal(
          mapValue.size,
          0,
          'Run DO leaked ' + mapValue.size + ' entries in ' + field + ' after finish',
        )
      }
    }
  }

  const maxRunMemoryBytes = runStats.reduce((max, stat) => Math.max(max, stat.peakMemoryBytes), 0)
  const doEvictions = world.getStats().reduce((sum, stat) => sum + stat.evictions, 0)
  return { doEvictions, maxRunMemoryBytes }
}

export async function runWorkspaceStorm(
  seed: number,
  options: { count?: number; name?: string } = {},
): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed)
  const clock = Clock.create(1_730_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in workspaceStorm: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}

  try {
    const sessionStats = { directCalls: 0, selfCalls: 0 }
    const sessionFaults: SimSession.SessionFaults = {
      corruptSseProbability: 0.15,
      dropSseProbability: 0.25,
      events503Probability: 0.2,
      handsAsObjects: prng.bool(0.5),
      midStreamResetProbability: 0.15,
      turnDurationMs: [60, 220],
      workspaceExecErrorProbability: 0,
    }
    let env!: Record<string, unknown>
    env = world.createEnv({
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          stats: sessionStats,
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'SESSIONS',
          stats: sessionStats,
          world,
        }),
      ),
      TICK_MS: '150',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'WORKSPACES',
          stats: sessionStats,
          world,
        }),
      ),
    })

    const count = options.count ?? prng.int(16, 30)
    const { tasks } = await buildTasks(world, { count, kind: 'workspace' })
    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-workspace', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-workspace',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201, 'upload failed: ' + JSON.stringify(uploaded.data))

    const slots = options.count ? prng.pick([24, undefined]) : prng.pick([4, 8, 12, undefined])
    const config: Config.Config = {
      agents: [{ id: 'agent-ws', model: 'claude-haiku-4-5', provider: 'claude' }],
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'dst-workspace', version: uploaded.data.version.digest },
      limits: { attachSec: 60, claims: 4, leaseSec: 15, setupSec: 300, stepRetries: 3 },
      name: options.name ?? 'dst-workspace-storm',
      sandbox: {
        backend: 'workspace',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        ...(slots === undefined ? {} : { slots }),
      },
    }

    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: config,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201, 'create failed: ' + JSON.stringify(created.data))
    assert.equal(created.data.attempts, count)
    const runId = created.data.id

    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }
    let steps = 0
    let healed = false
    const healAtStep = prng.int(15, 35)
    let evictionsLeft = prng.int(2, 5)
    const usePartition = prng.bool(0.5)
    const partitionStart = prng.int(4, 10)
    const partitionEnd = partitionStart + prng.int(3, 6)

    const converged = await clock.runUntil(() => finished, {
      maxMs: 600_000,
      maxSteps: 120_000,
      onStep: async () => {
        steps++
        if (usePartition && steps === partitionStart) {
          world.setFaults({
            partition: (from, to) => from.startsWith('RUNS/') && to.startsWith('WORKSPACES/'),
          })
        }
        if (usePartition && steps === partitionEnd) {
          world.setFaults({ partition: undefined })
        }
        if (!healed && evictionsLeft > 0 && steps % 6 === 0 && prng.bool(0.4)) {
          world.evict('RUNS', runId)
          evictionsLeft--
        }
        if (!healed && steps >= healAtStep) {
          healed = true
          sessionFaults.corruptSseProbability = 0
          sessionFaults.dropSseProbability = 0
          sessionFaults.events503Probability = 0
          sessionFaults.midStreamResetProbability = 0
          world.setFaults({ evictProbability: 0, partition: undefined })
        }
        if (steps % 4 === 0 || world.violations.length > 0) {
          if (world.violations.length > 0) {
            finished = true
            return
          }
          const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
            env,
            path: '/v1/runs/' + runId + '/results',
            worker: worker.default,
          })
          if (polled.data.state === 'finished') {
            results = polled.data
            finished = true
          }
        }
      },
    })
    if (!finished) {
      const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
        env,
        path: '/v1/runs/' + runId + '/results',
        worker: worker.default,
      })
      results = polled.data
      finished = polled.data.state === 'finished'
    }
    await world.waitPending()
    assert.deepEqual(
      world.violations,
      [],
      'runtime invariant violations: ' + world.violations.join('; '),
    )
    assert.ok(converged || finished, 'workspaceStorm did not converge (seed ' + seed + ')')
    assert.equal(
      sessionStats.directCalls,
      0,
      'Session DO must never be called directly instead of SELF',
    )
    assert.ok(sessionStats.selfCalls > 0, 'workspaceStorm must route Harness.call through SELF')

    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      expectedCount: count,
      results,
      runId,
    })

    return {
      apiKeyLeaks: 0,
      attemptsCompleted: count,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: options.name ?? 'workspace-storm',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        attempts: results.attempts.map((a) => ({
          id: a.id,
          outcome: a.outcome,
          reward: a.reward,
          task: a.task.name,
        })),
        runId,
      }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runHarnessBisect(seed: number): Promise<ScenarioMetrics> {
  const turns = 35 + (seed % 20)
  const profiles: readonly HarnessBisect.CacheTrajectoryProfile[] = [
    'arcane-timeout',
    'ontology-kg-querying',
    'sglang-qwen-burst',
  ]
  const profile = profiles[seed % profiles.length]!

  const thinkingPass = HarnessBisect.evaluateWireThinkingSequence([
    {
      body: { model: 'gpt-6.2-astra', reasoning: { effort: 'max' } },
      model: 'gpt-6.2-astra',
      phase: 'cold',
      provider: 'codex',
      requestedThinking: 'max',
    },
    {
      body: { model: 'gpt-6.2-sol', reasoning: { effort: 'max' } },
      model: 'gpt-6.2-sol',
      phase: 'warm-reuse',
      provider: 'codex',
      requestedThinking: 'max',
    },
    {
      body: { model: 'claude-opus-5-5', output_config: { effort: 'max' } },
      model: 'claude-opus-5-5',
      phase: 'queued',
      provider: 'claude',
      requestedThinking: 'max',
    },
    {
      body: { model: 'claude-sonnet-5-5', output_config: { effort: 'max' } },
      model: 'claude-sonnet-5-5',
      phase: 'hibernation-resume',
      provider: 'claude',
      requestedThinking: 'max',
    },
  ])
  assert.equal(thinkingPass.passed, true)

  const appendOnly = HarnessBisect.simulateMultiTurnCache({ profile, turns }).audit
  assert.equal(appendOnly.passed, true)
  assert.equal(appendOnly.inPlaceMutations.length, 0)
  assert.equal(appendOnly.cacheBusts.length, 0)

  const mutated = HarnessBisect.simulateMultiTurnCache({
    clearingPolicy: { atLeastTokens: 20_000, keep: 12 },
    profile,
    turns,
  }).audit
  assert.equal(mutated.passed, false)
  assert.ok(mutated.inPlaceMutations.length > 0)
  assert.ok(mutated.cacheBusts.length > 0)

  const sampleB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  const goodImages = HarnessBisect.inspectWireImages([
    {
      messages: [
        {
          content: [
            {
              content: [
                {
                  source: { data: sampleB64, media_type: 'image/png', type: 'base64' },
                  type: 'image',
                },
              ],
              tool_use_id: 'toolu_dst_' + String(seed),
              type: 'tool_result',
            },
          ],
          role: 'user',
        },
      ],
    },
  ])
  assert.equal(goodImages.passed, true)

  const badImages = HarnessBisect.inspectWireImages([
    {
      messages: [
        {
          content: [
            {
              content: [
                {
                  text: JSON.stringify({
                    content: [
                      {
                        detail: 'auto',
                        image_url: 'data:image/png;base64,' + sampleB64,
                        type: 'input_image',
                      },
                    ],
                  }),
                  type: 'text',
                },
              ],
              tool_use_id: 'toolu_dst_bad_' + String(seed),
              type: 'tool_result',
            },
          ],
          role: 'user',
        },
      ],
    },
  ])
  assert.equal(badImages.passed, false)
  assert.equal(badImages.stringifiedBase64TextBlocks, 1)

  const triggers = ['codex-security-clause', 'apply_patch', 'originator'] as const
  const trigger = triggers[seed % triggers.length]!
  const refusal = await HarnessBisect.bisectRefusalSurface({
    control: HarnessBisect.piMinimalSurface(),
    evaluate: async (surface) =>
      surface.promptBlocks.some((block) => block.id === trigger) ||
      surface.tools.some((tool) => tool.name === trigger) ||
      Object.prototype.hasOwnProperty.call(surface.headers, trigger),
    task: HarnessBisect.refusalBisectTasks[seed % HarnessBisect.refusalBisectTasks.length]!,
    treatment: HarnessBisect.codexDefaultSurface(),
  })
  assert.equal(refusal.baselineTreatmentRefused, true)
  assert.equal(refusal.baselineControlRefused, false)
  assert.equal(
    refusal.minimalOffendingPromptBlocks.length +
      refusal.minimalOffendingTools.length +
      refusal.minimalOffendingHeaders.length,
    1,
  )

  const earlyStop = HarnessBisect.detectEarlyStop({
    editedFiles: 0,
    modelCalls: 5,
    reward: 0,
    task: 'ks-solver-cpp',
    toolCalls: 5,
    verifiedRun: false,
  })
  assert.equal(earlyStop.earlyStop, true)

  const oom = HarnessBisect.classifyPythonVerifierOom({
    exitCode: 137,
    peakBytes: (132 + (seed % 32)) * 1024 * 1024,
    stderr: 'MemoryError: Worker exceeded memory limit',
  })
  assert.equal(oom.classifiedAsInfraOom, true)

  return {
    apiKeyLeaks: 0,
    attemptsCompleted: 5,
    doEvictions: 0,
    maxDepth: 1,
    maxRunMemoryBytes: 0,
    maxSubrequests: refusal.trials.length,
    name: 'harness-bisect',
    staleClaimsFenced: 0,
    traceHash: sha256Short({
      appendOnlyWrites: appendOnly.totalCacheWriteTokens,
      mutatedBusts: mutated.cacheBusts.length,
      profile,
      refusalTrials: refusal.trials.length,
      seed,
      trigger,
      turns,
    }),
  }
}

type SimRunnerState = {
  crashed: boolean
  held: Map<
    string,
    {
      claim: string
      claimedAt: number
      phase: 'agent' | 'finish' | 'session' | 'verify'
      task: string
    }
  >
  id: number
  left: boolean
  staleQueue: Array<{ attempt: string; claim: string }>
}

export async function runWorkspaceAllAtOnce(
  seed: number,
  options: { count?: number } = {},
): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed)
  const clock = Clock.create(1_740_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in workspaceAllAtOnce: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}

  try {
    const count = options.count ?? prng.int(104, 120)
    const sessionStats = { directCalls: 0, selfCalls: 0 }
    const sessionFaults: SimSession.SessionFaults = {
      corruptSseProbability: 0.15,
      dropSseProbability: 0.2,
      events503Probability: 0.12,
      midStreamResetProbability: 0.12,
      turnDurationMs: [30, 120],
      useSqlFileSystem: true,
      workspaceExecErrorProbability: 0.1,
    }
    let env!: Record<string, unknown>
    env = world.createEnv({
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          stats: sessionStats,
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'SESSIONS',
          stats: sessionStats,
          world,
        }),
      ),
      TICK_MS: '150',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'WORKSPACES',
          stats: sessionStats,
          world,
        }),
      ),
    })

    const instructionBlob = await world.putBlob(
      Bytes.fromText('Solve all sandboxless tasks at full concurrency.\n'),
    )
    const sharedFixture = 'x'.repeat(24 * 1024)
    const tasks: Eval.Task[] = []
    for (let index = 0; index < count; index++) {
      const name = 'all-task-' + String(index + 1).padStart(3, '0')
      const envBlob = await world.putBlob(
        gzipArchive({
          'environment/fixture.txt': sharedFixture,
          'environment/id.txt': name + ':' + seed + '\n',
        }),
      )
      const testsBlob = await world.putBlob(
        gzipArchive({
          'tests/expected.txt': name + '\n',
          'tests/test.sh': '#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n',
        }),
      )
      tasks.push({
        agent: { timeoutSec: 120 },
        checksum: 'chk-' + name,
        description: 'Concurrent sandboxless task ' + name,
        env: {},
        environment: { files: envBlob, kind: 'workspace', workdir: '/app' },
        id: name,
        instruction: instructionBlob,
        name,
        network: { allowInternet: false },
        resources: { cpus: 1, memoryMb: 256, storageMb: 512 },
        tests: testsBlob,
        verifier: { env: {}, timeoutSec: 60 },
      })
    }

    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-workspace-all', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-workspace-all',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201, 'upload failed: ' + JSON.stringify(uploaded.data))

    const config: Config.Config = {
      agents: [{ id: 'agent-ws-all', model: 'claude-haiku-4-5', provider: 'claude' }],
      attempts: 1,
      budget: { modelUsd: 100, sandboxUsd: 0 },
      eval: { name: 'dst-workspace-all', version: uploaded.data.version.digest },
      limits: { attachSec: 60, claims: 4, leaseSec: 15, setupSec: 300, stepRetries: 4 },
      name: 'dst-workspace-all-at-once',
      sandbox: {
        backend: 'workspace',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
      },
    }

    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: config,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201, 'create failed: ' + JSON.stringify(created.data))
    assert.equal(created.data.attempts, count)
    const runId = created.data.id

    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }
    let steps = 0
    let healed = false
    const healAtStep = prng.int(18, 36)
    let runEvictionsLeft = prng.int(2, 4)
    let wsEvictionsLeft = prng.int(4, 10)
    const partitionStart = prng.int(5, 10)
    const partitionEnd = partitionStart + prng.int(2, 5)

    const converged = await clock.runUntil(() => finished, {
      maxMs: 900_000,
      maxSteps: 300_000,
      onStep: async () => {
        steps++
        if (steps === partitionStart) {
          world.setFaults({
            partition: (from, to) => from.startsWith('RUNS/') && to.startsWith('WORKSPACES/'),
          })
        }
        if (steps === partitionEnd) {
          world.setFaults({ partition: undefined })
        }
        if (!healed && runEvictionsLeft > 0 && steps % 8 === 0 && prng.bool(0.45)) {
          world.evict('RUNS', runId)
          runEvictionsLeft--
        }
        if (!healed && wsEvictionsLeft > 0 && steps % 5 === 0) {
          world.evictRandom(0.15)
          wsEvictionsLeft--
        }
        if (!healed && steps >= healAtStep) {
          healed = true
          sessionFaults.corruptSseProbability = 0
          sessionFaults.dropSseProbability = 0
          sessionFaults.events503Probability = 0
          sessionFaults.midStreamResetProbability = 0
          sessionFaults.workspaceExecErrorProbability = 0
          world.setFaults({ evictProbability: 0, partition: undefined })
        }
        if (steps % 5 === 0 || world.violations.length > 0) {
          if (world.violations.length > 0) {
            finished = true
            return
          }
          const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
            env,
            path: '/v1/runs/' + runId + '/results',
            worker: worker.default,
          })
          if (polled.data.state === 'finished') {
            results = polled.data
            finished = true
          }
        }
      },
    })
    if (!finished) {
      const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
        env,
        path: '/v1/runs/' + runId + '/results',
        worker: worker.default,
      })
      results = polled.data
      finished = polled.data.state === 'finished'
    }
    await world.waitPending()
    assert.ok(converged || finished, 'workspaceAllAtOnce did not converge (seed ' + seed + ')')

    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      expectedCount: count,
      results,
      runId,
    })

    const wsStats = world.getStats('WORKSPACES')
    assert.equal(
      wsStats.length,
      count,
      'expected ' + count + ' distinct WorkspaceSession DOs, got ' + wsStats.length,
    )
    let totalVerified = 0
    for (const stat of wsStats) {
      const db = world.getDoDatabase('WORKSPACES', stat.id)
      assert.ok(db, 'missing SQLite database for WorkspaceSession ' + stat.id)
      const rows = db.prepare('SELECT value FROM sim_session WHERE key = ?').all('state') as Array<{
        value: string
      }>
      assert.ok(rows[0], 'missing state for WorkspaceSession ' + stat.id)
      const sessionState = JSON.parse(rows[0].value) as SimSession.SessionState
      assert.ok(
        sessionState.sqlFsVerified >= 2,
        'expected SqlFileSystem verification in ' + stat.id + ', got ' + sessionState.sqlFsVerified,
      )
      totalVerified += sessionState.sqlFsVerified
    }
    assert.ok(
      totalVerified >= count * 2,
      'expected >= ' + count * 2 + ' SqlFileSystem integrity checks, got ' + totalVerified,
    )

    return {
      apiKeyLeaks: 0,
      attemptsCompleted: count,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: 'workspace-all-at-once',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        count,
        seed,
        totalVerified,
        wsCount: wsStats.length,
      }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallClock()
  }
}

export async function runRunnerChaos(seed: number): Promise<ScenarioMetrics> {
  const { harness, worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed)
  const clock = Clock.create(1_740_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in runnerChaos: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}

  try {
    const sessionStats = { directCalls: 0, selfCalls: 0 }
    const handsAsObjects = prng.bool(0.5)
    const sessionFaults: SimSession.SessionFaults = {
      corruptSseProbability: 0.2,
      dropSseProbability: 0.25,
      events503Probability: 0.15,
      forgottenProbability: 0.08,
      handsAsObjects,
      midStreamResetProbability: 0.15,
      slowHandAttachMs: prng.pick([0, 30, 80]),
      turnDurationMs: [50, 180],
    }
    let env!: Record<string, unknown>
    env = world.createEnv({
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          stats: sessionStats,
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'SESSIONS',
          stats: sessionStats,
          world,
        }),
      ),
      TICK_MS: '200',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'WORKSPACES',
          stats: sessionStats,
          world,
        }),
      ),
    })

    const count = prng.int(8, 16)
    const { instructionText, tasks } = await buildTasks(world, { count, kind: 'disk' })
    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-runner', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-runner',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201, 'runner upload failed: ' + JSON.stringify(uploaded.data))

    const config: Config.Config = {
      agents: [{ id: 'agent-session', model: 'claude-haiku-4-5', provider: 'claude' }],
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'dst-runner', version: uploaded.data.version.digest },
      limits: { attachSec: 30, claims: 12, leaseSec: 4, setupSec: 120, stepRetries: 3 },
      name: 'dst-runner-chaos',
      sandbox: {
        backend: 'krun',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        slots: 6,
      },
    }

    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: config,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201, 'runner create failed: ' + JSON.stringify(created.data))
    const runId = created.data.id

    const runnerCount = prng.int(2, 4)
    const runners: SimRunnerState[] = []
    let runnerToken = ''
    for (let index = 0; index < runnerCount; index++) {
      const joined = await apiJson<Config.Runner>(world, {
        body: {},
        env,
        method: 'POST',
        path: '/v1/runs/' + runId + '/runners',
        worker: worker.default,
      })
      assert.equal(joined.status, 201)
      runnerToken = joined.data.token
      const hello = await apiJson<Config.Runner>(world, {
        body: {
          capabilities: {
            backend: 'krun',
            cpus: 8,
            diskMb: 50_000,
            fork: true,
            fork_live: true,
            krun: true,
            memoryMb: 16_384,
            network: 'host',
            picker: true,
            slots: 6,
          },
          runner: joined.data.runner,
        },
        env,
        headers: { authorization: 'Bearer ' + runnerToken, 'content-type': 'application/json' },
        method: 'POST',
        path: '/v1/runs/' + runId + '/runner/hello',
        worker: worker.default,
      })
      assert.equal(hello.status, 200)
      runners.push({
        crashed: false,
        held: new Map(),
        id: joined.data.runner,
        left: false,
        staleQueue: [],
      })
    }

    const runnerHeaders = {
      authorization: 'Bearer ' + runnerToken,
      'content-type': 'application/json',
    }

    let staleClaimsFenced = 0
    let crashInjected = false
    let leaveInjected = false
    let handsShapeChecked = false
    let faultsActive = true

    const exerciseStaleWrites = async (attempt: string, staleClaim: string): Promise<void> => {
      const checks = [
        world.fetchWorker(worker.default, {
          env,
          request: new Request(
            'https://nanoeval.dst/v1/runs/' +
              runId +
              '/runner/rows/' +
              attempt +
              '/artifacts/stale.txt?claim=' +
              encodeURIComponent(staleClaim),
            {
              body: 'stale artifact',
              headers: { authorization: 'Bearer ' + runnerToken },
              method: 'PUT',
            },
          ),
        }),
        world.fetchWorker(worker.default, {
          env,
          request: new Request(
            'https://nanoeval.dst/v1/runs/' + runId + '/runner/rows/' + attempt + '/agent',
            {
              body: JSON.stringify({ claim: staleClaim, waitMs: 0 }),
              headers: runnerHeaders,
              method: 'POST',
            },
          ),
        }),
        world.fetchWorker(worker.default, {
          env,
          request: new Request(
            'https://nanoeval.dst/v1/runs/' + runId + '/runner/rows/' + attempt + '/verify',
            {
              body: JSON.stringify({ claim: staleClaim }),
              headers: runnerHeaders,
              method: 'POST',
            },
          ),
        }),
        world.fetchWorker(worker.default, {
          env,
          request: new Request(
            'https://nanoeval.dst/v1/runs/' + runId + '/runner/rows/' + attempt + '/finish',
            {
              body: JSON.stringify({
                claim: staleClaim,
                verifier: { code: 0, files: ['reward.txt'], reward: 1 },
              }),
              headers: runnerHeaders,
              method: 'POST',
            },
          ),
        }),
      ]
      const responses = await Promise.all(checks)
      const labels = ['PUT artifact', 'POST agent', 'POST verify', 'POST finish']
      for (let index = 0; index < responses.length; index++) {
        const response = responses[index]!
        assert.equal(
          response.status,
          410,
          'stale claim ' +
            labels[index] +
            ' on ' +
            attempt +
            ' must be fenced with 410, got ' +
            response.status +
            ' row=' +
            JSON.stringify(
              world
                .getDoDatabase('RUNS', runId)
                ?.prepare('SELECT id,phase,runner,lease_until FROM attempts WHERE id=?')
                .all(attempt),
            ) +
            ' runners=' +
            JSON.stringify(
              world
                .getDoDatabase('RUNS', runId)
                ?.prepare('SELECT id,state,seen_at,report FROM runners')
                .all(),
            ) +
            ' now=' +
            clock.now(),
        )
        await response.body?.cancel()
        staleClaimsFenced++
      }
    }

    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }

    for (let round = 0; round < 200 && !finished; round++) {
      if (round === 15) {
        faultsActive = false
        sessionFaults.corruptSseProbability = 0
        sessionFaults.dropSseProbability = 0
        sessionFaults.events503Probability = 0
        sessionFaults.forgottenProbability = 0
        sessionFaults.midStreamResetProbability = 0
        for (const runner of runners) {
          if (runner.crashed && !runner.left) runner.crashed = false
        }
      }

      if (faultsActive && round % 7 === 0 && prng.bool(0.35)) {
        world.evict('RUNS', runId)
      }

      const activeOrder = prng.shuffle(runners)
      for (const runner of activeOrder) {
        if (runner.left) continue

        if (runner.crashed) {
          if (runner.staleQueue.length > 0 && clock.now() > 0) {
            const stale = runner.staleQueue.shift()!
            await exerciseStaleWrites(stale.attempt, stale.claim)
          }
          continue
        }

        if (runner.held.size < 2) {
          const claimCalls = prng.bool(0.25) ? 2 : 1
          const claimedLists = await Promise.all(
            Array.from({ length: claimCalls }, () =>
              apiJson<Protocol.ClaimResponse>(world, {
                body: {
                  offer: { capacityMb: 16_384, memoryMb: 8_192, slots: 2 - runner.held.size },
                  report: { freeDiskMb: 50_000, memoryMb: 256, running: runner.held.size },
                  runner: runner.id,
                  waitMs: 0,
                },
                env,
                headers: runnerHeaders,
                method: 'POST',
                path: '/v1/runs/' + runId + '/runner/claims',
                worker: worker.default,
              }),
            ),
          )
          for (const response of claimedLists) {
            if (response.status !== 200) continue
            for (const row of response.data.rows) {
              assert.ok(
                !runner.held.has(row.id),
                'duplicate claim granted to same runner for ' + row.id,
              )
              runner.held.set(row.id, {
                claim: row.claim,
                claimedAt: clock.now(),
                phase: 'session',
                task: row.task.name,
              })
            }
          }
        }

        if (
          faultsActive &&
          !crashInjected &&
          runner.id === runners[0]!.id &&
          runner.held.size > 0
        ) {
          crashInjected = true
          runner.crashed = true
          for (const [attempt, entry] of runner.held) {
            runner.staleQueue.push({ attempt, claim: entry.claim })
          }
          runner.held.clear()
          for (let step = 0; step < 6; step++) {
            await clock.advance(1_000)
            for (const peer of runners) {
              if (peer.id === runner.id || peer.left || peer.crashed) continue
              await apiJson<Protocol.HeartbeatResponse>(world, {
                body: {
                  held: [...peer.held.entries()].map(([id, entry]) => ({
                    claim: entry.claim,
                    id,
                  })),
                  report: {
                    freeDiskMb: 50_000,
                    memoryMb: 256,
                    offer: { capacityMb: 16_384, memoryMb: 8_192, slots: 6 - peer.held.size },
                    running: peer.held.size,
                  },
                  runner: peer.id,
                },
                env,
                headers: runnerHeaders,
                method: 'POST',
                path: '/v1/runs/' + runId + '/runner/heartbeat',
                worker: worker.default,
              })
            }
          }
          continue
        }

        if (
          faultsActive &&
          !leaveInjected &&
          runners.length >= 3 &&
          runner.id === runners[1]!.id &&
          runner.held.size > 0 &&
          round >= 6
        ) {
          leaveInjected = true
          runner.left = true
          const leftClaims = [...runner.held.entries()].map(([attempt, entry]) => ({
            attempt,
            claim: entry.claim,
          }))
          runner.held.clear()
          const leftResponse = await apiJson<{ left: boolean }>(world, {
            body: { runner: runner.id },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/leave',
            worker: worker.default,
          })
          assert.equal(leftResponse.status, 200)
          for (const stale of leftClaims) await exerciseStaleWrites(stale.attempt, stale.claim)
          continue
        }

        if (runner.held.size > 0) {
          const hb = await apiJson<Protocol.HeartbeatResponse>(world, {
            body: {
              held: [...runner.held.entries()].map(([id, entry]) => ({
                claim: entry.claim,
                id,
              })),
              report: { freeDiskMb: 50_000, memoryMb: 512, running: runner.held.size },
              runner: runner.id,
            },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/heartbeat',
            worker: worker.default,
          })
          if (hb.status === 200) {
            for (const lostId of hb.data.lost) {
              const entry = runner.held.get(lostId)
              if (entry) {
                runner.held.delete(lostId)
                await exerciseStaleWrites(lostId, entry.claim)
              }
            }
          }
        }

        for (const [attemptId, entry] of Array.from(runner.held.entries())) {
          if (entry.phase === 'session') {
            const sessionRes = await apiJson<Protocol.Session>(world, {
              body: { claim: entry.claim },
              env,
              headers: runnerHeaders,
              method: 'POST',
              path: '/v1/runs/' + runId + '/runner/rows/' + attemptId + '/session',
              worker: worker.default,
            })
            if (sessionRes.status === 410) {
              runner.held.delete(attemptId)
              staleClaimsFenced++
              continue
            }
            assert.equal(sessionRes.status, 200)
            if (!handsShapeChecked) {
              const sessionName = decodeURIComponent(
                new URL(sessionRes.data.url.replace(/^ws/, 'http')).pathname.split('/')[2]!,
              )
              // Wait for hand attach so listed is non-empty (avoid vacuous [].every).
              if (sessionFaults.slowHandAttachMs) {
                await clock.advance(sessionFaults.slowHandAttachMs + 5)
              }
              const prevMode = sessionFaults.handsAsObjects
              sessionFaults.handsAsObjects = false
              const listedStrings = await harness.hands(env, sessionName)
              assert.ok(
                listedStrings.length > 0 &&
                  listedStrings.every((item) => typeof item === 'string') &&
                  listedStrings.includes('slot'),
                'Harness.hands must preserve string[] hand names',
              )
              sessionFaults.handsAsObjects = true
              const listedObjects = await harness.hands(env, sessionName)
              assert.ok(
                listedObjects.length > 0 &&
                  listedObjects.every((item) => typeof item === 'string') &&
                  listedObjects.includes('slot'),
                'Harness.hands must normalize {name}[] objects to string[]',
              )
              sessionFaults.handsAsObjects = prevMode
              handsShapeChecked = true
            }
            entry.phase = 'agent'
          } else if (entry.phase === 'agent') {
            const agentRes = await apiJson<Protocol.Agent>(world, {
              body: { claim: entry.claim, instruction: instructionText, waitMs: 250 },
              env,
              headers: runnerHeaders,
              method: 'POST',
              path: '/v1/runs/' + runId + '/runner/rows/' + attemptId + '/agent',
              worker: worker.default,
            })
            if (agentRes.status === 410) {
              runner.held.delete(attemptId)
              staleClaimsFenced++
              continue
            }
            assert.equal(
              agentRes.status,
              200,
              'agent poll failed with ' + agentRes.status + ': ' + JSON.stringify(agentRes.data),
            )
            if (agentRes.data.state === 'completed' || agentRes.data.state === 'timeout') {
              entry.phase = 'verify'
            }
          } else if (entry.phase === 'verify') {
            const verifyRes = await apiJson<{ ok: boolean }>(world, {
              body: { claim: entry.claim },
              env,
              headers: runnerHeaders,
              method: 'POST',
              path: '/v1/runs/' + runId + '/runner/rows/' + attemptId + '/verify',
              worker: worker.default,
            })
            if (verifyRes.status === 410) {
              runner.held.delete(attemptId)
              staleClaimsFenced++
              continue
            }
            assert.equal(verifyRes.status, 200)
            entry.phase = 'finish'
          } else if (entry.phase === 'finish') {
            const finishRes = await apiJson<{ finished: boolean }>(world, {
              body: {
                claim: entry.claim,
                verifier: { code: 0, files: ['reward.txt'], reward: 1 },
              },
              env,
              headers: runnerHeaders,
              method: 'POST',
              path: '/v1/runs/' + runId + '/runner/rows/' + attemptId + '/finish',
              worker: worker.default,
            })
            if (finishRes.status === 410) {
              runner.held.delete(attemptId)
              staleClaimsFenced++
              continue
            }
            assert.equal(finishRes.status, 200)
            runner.held.delete(attemptId)
            await exerciseStaleWrites(attemptId, entry.claim)
          }
        }
      }

      await clock.advance(300)
      const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
        env,
        path: '/v1/runs/' + runId + '/results',
        worker: worker.default,
      })
      if (polled.data.state === 'finished') {
        results = polled.data
        finished = true
      }
    }

    await world.waitPending()
    assert.deepEqual(
      world.violations,
      [],
      'runtime invariant violations: ' + world.violations.join('; '),
    )
    assert.ok(finished, 'runnerChaos did not converge (seed ' + seed + ')')
    assert.ok(handsShapeChecked, 'runnerChaos must verify Harness.hands normalization')
    assert.ok(staleClaimsFenced > 0, 'runnerChaos must exercise stale-claim 410 fencing')
    assert.equal(
      sessionStats.directCalls,
      0,
      'Session DO must never be called directly instead of SELF',
    )
    assert.ok(sessionStats.selfCalls > 0, 'runnerChaos must route Harness.call through SELF')

    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      expectedCount: count,
      results,
      runId,
    })

    return {
      apiKeyLeaks: 0,
      attemptsCompleted: count,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: 'runner-chaos',
      staleClaimsFenced,
      traceHash: sha256Short({
        attempts: results.attempts.map((a) => ({
          id: a.id,
          outcome: a.outcome,
          reward: a.reward,
          task: a.task.name,
        })),
        runId,
        staleClaimsFenced,
      }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

type SimContainerMode =
  | 'accept-timeout'
  | 'container-429'
  | 'hang'
  | 'healthy'
  | 'throw'
  | 'unavailable-503'

export async function runRelayChaos(seed: number): Promise<ScenarioMetrics> {
  const prng = Prng.create(seed)
  const clock = Clock.create(1_750_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()

  try {
    const relayCount = 4
    const brokenCount = prng.int(1, 3)
    const failModes: SimContainerMode[] = [
      'accept-timeout',
      'container-429',
      'hang',
      'throw',
      'unavailable-503',
    ]
    const brokenIndexes = new Set(prng.shuffle([0, 1, 2, 3]).slice(0, brokenCount))
    const firstBroken = [...brokenIndexes][0]!

    type ContainerNode = {
      activeCalls: number
      destroyCalls: number
      guarded: ReturnType<typeof Relay.guardian>
      mode: SimContainerMode
      name: string
      requests: number
    }

    const containers: ContainerNode[] = Array.from({ length: relayCount }, (_, index) => {
      const node: ContainerNode = {
        activeCalls: 0,
        destroyCalls: 0,
        guarded: undefined as never,
        mode:
          index === firstBroken
            ? prng.pick(['accept-timeout', 'throw'] as const)
            : brokenIndexes.has(index)
              ? prng.pick(failModes)
              : 'healthy',
        name: 'relay-' + index,
        requests: 0,
      }
      node.guarded = Relay.guardian({
        cooldownMs: 5_000,
        destroy: async () => {
          node.destroyCalls++
          await new Promise<void>((resolve) => setTimeout(resolve, 100))
        },
        now: () => clock.now(),
        waitUntil: (promise) => void promise.catch(() => undefined),
      })
      return node
    })

    const namespace: Relay.Namespace = {
      get(id: never) {
        const name = String(id)
        const node = containers.find((item) => item.name === name)!
        return {
          fetch: (request) =>
            node.guarded(request, async (forwarded) => {
              node.requests++
              node.activeCalls++
              try {
                const kind = forwarded.headers.get('x-dst-kind') ?? 'normal'
                if (node.mode === 'healthy') {
                  if (kind === 'upstream-401') return new Response('unauthorized', { status: 401 })
                  if (kind === 'upstream-429') return new Response('rate limited', { status: 429 })
                  if (kind === 'abortable') {
                    return new Promise<Response>((resolve, reject) => {
                      forwarded.signal.addEventListener(
                        'abort',
                        () => reject(new DOMException('aborted', 'AbortError')),
                        { once: true },
                      )
                      setTimeout(() => resolve(new Response('slow ok', { status: 200 })), 1_000)
                    })
                  }
                  return Response.json({ body: await forwarded.text(), relay: node.name })
                }
                if (node.mode === 'accept-timeout') {
                  return new Response('container is taking too long to accept the connection', {
                    status: 500,
                  })
                }
                if (node.mode === 'unavailable-503') {
                  return new Response('no container available', { status: 503 })
                }
                if (node.mode === 'container-429') {
                  return new Response('container overloaded', {
                    headers: { [Relay.errorHeader]: 'container' },
                    status: 429,
                  })
                }
                if (node.mode === 'throw') {
                  throw new Error('container socket reset')
                }
                return new Promise<Response>((_resolve, reject) => {
                  forwarded.signal.addEventListener(
                    'abort',
                    () => reject(new DOMException('timed out', 'AbortError')),
                    { once: true },
                  )
                })
              } finally {
                node.activeCalls--
              }
            }),
        }
      },
      idFromName(name: string) {
        return name
      },
    }

    const pool = new Map<string, Relay.Health>()
    let liveListeners = 0
    const trackRequestSignal = (request: Request): Request => {
      const real = request.signal
      const origAdd = real.addEventListener.bind(real)
      const origRemove = real.removeEventListener.bind(real)
      real.addEventListener = ((
        type: string,
        listener: EventListenerOrEventListenerObject,
        opts?: boolean | AddEventListenerOptions,
      ) => {
        if (type === 'abort') liveListeners++
        return origAdd(type, listener, opts)
      }) as typeof real.addEventListener
      real.removeEventListener = ((
        type: string,
        listener: EventListenerOrEventListenerObject,
        opts?: boolean | EventListenerOptions,
      ) => {
        if (type === 'abort') liveListeners = Math.max(0, liveListeners - 1)
        return origRemove(type, listener, opts)
      }) as typeof real.removeEventListener
      return request
    }

    const callRelay = async (input: {
      body?: string
      headers?: Record<string, string>
      key: string
      signal?: AbortSignal
    }): Promise<Response> => {
      const fetcher = Relay.create({
        baseBackoffMs: 1_000,
        env: {
          CHATGPT_RELAY: namespace,
          CHATGPT_RELAY_INSTANCES: String(relayCount),
          PLAN_SECRET: planSecret,
        },
        key: input.key,
        maxBackoffMs: 16_000,
        now: () => clock.now(),
        pool,
        timeoutMs: 300,
      })!
      let result: Response | undefined
      let failure: unknown
      let settled = false
      const request = trackRequestSignal(
        new Request('https://chatgpt.com/backend-api/codex/responses', {
          body: input.body ?? '{"ok":true}',
          headers: input.headers ?? {},
          method: 'POST',
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      )
      const promise = fetcher(request).then(
        (res) => {
          result = res
          settled = true
        },
        (err) => {
          failure = err
          settled = true
        },
      )
      void promise
      await clock.runUntil(() => settled, { maxMs: 60_000 })
      assert.ok(
        settled,
        'callRelay did not settle for key=' + input.key + ' pending=' + clock.pending(),
      )
      if (failure !== undefined) throw failure
      return result!
    }

    const totalRequests = prng.int(16, 28)
    for (let index = 0; index < totalRequests; index++) {
      const controller = new AbortController()
      const response = await callRelay({
        body: 'payload-' + index,
        key: 'session-' + prng.int(0, 1000),
        signal: controller.signal,
      })
      assert.equal(
        response.status,
        200,
        'relay failover must succeed whenever >=1 container is healthy',
      )
      const parsed = (await response.json()) as { body: string; relay: string }
      assert.equal(parsed.body, 'payload-' + index)
    }
    assert.equal(
      liveListeners,
      0,
      'Relay.create leaked ' + liveListeners + ' AbortSignal listener(s) on completed requests',
    )

    const upstream401 = await callRelay({
      headers: { 'x-dst-kind': 'upstream-401' },
      key: 'upstream-401-key',
    })
    assert.equal(upstream401.status, 401)
    const upstream429 = await callRelay({
      headers: { 'x-dst-kind': 'upstream-429' },
      key: 'upstream-429-key',
    })
    assert.equal(upstream429.status, 429)
    for (const node of containers) {
      if (node.mode === 'healthy') {
        assert.equal(
          pool.get(node.name),
          undefined,
          'upstream 401/429 must never poison healthy container ' + node.name,
        )
      }
    }

    const abortController = new AbortController()
    const abortFetcher = Relay.create({
      baseBackoffMs: 1_000,
      env: {
        CHATGPT_RELAY: namespace,
        CHATGPT_RELAY_INSTANCES: String(relayCount),
        PLAN_SECRET: planSecret,
      },
      key: 'abort-key',
      now: () => clock.now(),
      pool,
      timeoutMs: 5_000,
    })!
    const abortReq = trackRequestSignal(
      new Request('https://chatgpt.com/backend-api/codex/responses', {
        body: 'abort',
        headers: { 'x-dst-kind': 'abortable' },
        method: 'POST',
        signal: abortController.signal,
      }),
    )
    const abortPromise = abortFetcher(abortReq).then(
      () => 'ok',
      (error) => (error instanceof Error ? error.name : String(error)),
    )
    clock.schedule(clock.now() + 50, { callback: () => abortController.abort() })
    await clock.advance(200)
    assert.equal(await abortPromise, 'AbortError')
    for (const node of containers) {
      if (node.mode === 'healthy') {
        assert.equal(pool.get(node.name), undefined, 'caller abort must never poison relay health')
      }
    }

    for (const node of containers) node.mode = 'unavailable-503'
    const blackout = await callRelay({ key: 'blackout-key' })
    assert.equal(blackout.status, 503)

    const healedIndex = prng.int(0, relayCount - 1)
    containers[healedIndex]!.mode = 'healthy'
    await clock.advance(2_000)
    const recovered = await callRelay({ key: 'recovery-key' })
    assert.equal(recovered.status, 200, 'relay pool must recover after total blackout heals')

    const destroyedAny = containers.some((node) => node.destroyCalls > 0)
    if (containers[firstBroken]!.requests > 0) {
      assert.ok(destroyedAny, 'Relay.guardian must recycle failing containers')
    }

    for (const node of containers) node.mode = 'healthy'
    const probeKey = 'probe-key-' + seed
    const probeTargetName = Relay.name({ CHATGPT_RELAY_INSTANCES: String(relayCount) }, probeKey)
    pool.clear()
    pool.set(probeTargetName, { failures: 1, probing: false, unhealthyUntil: clock.now() })
    let maxProbeConcurrency = 0
    let activeProbes = 0
    const slowProbeNs: Relay.Namespace = {
      get(id: never) {
        const name = String(id)
        return {
          async fetch() {
            const halfOpen = name === probeTargetName && pool.has(probeTargetName)
            if (halfOpen) {
              activeProbes++
              maxProbeConcurrency = Math.max(maxProbeConcurrency, activeProbes)
              await new Promise<void>((resolve) => setTimeout(resolve, 100))
              activeProbes--
            }
            return Response.json({ relay: name })
          },
        }
      },
      idFromName(name: string) {
        return name
      },
    }
    let probeDone = 0
    const probeWave = Array.from({ length: 6 }, () => {
      const fn = Relay.create({
        env: {
          CHATGPT_RELAY: slowProbeNs,
          CHATGPT_RELAY_INSTANCES: String(relayCount),
          PLAN_SECRET: planSecret,
        },
        key: probeKey,
        now: () => clock.now(),
        pool,
        timeoutMs: 1_000,
      })!
      return fn(
        new Request('https://chatgpt.com/backend-api/codex/responses', {
          body: '{}',
          method: 'POST',
        }),
      ).finally(() => {
        probeDone++
      })
    })
    await clock.runUntil(() => probeDone === 6, { maxMs: 10_000 })
    const probeResponses = await Promise.all(probeWave)
    for (const response of probeResponses) assert.equal(response.status, 200)
    assert.ok(
      maxProbeConcurrency <= 1,
      'half-open probe concurrency must be <= 1, saw ' + maxProbeConcurrency,
    )

    // Deterministic circuit-breaker verification: tripped containers MUST be skipped during backoff,
    // double backoff on failed half-open probe, and recover once healed.
    {
      for (const node of containers) node.mode = 'healthy'
      pool.clear()
      const cbKey = 'circuit-breaker-key-' + seed
      const primaryName = Relay.name({ CHATGPT_RELAY_INSTANCES: String(relayCount) }, cbKey)
      const primaryNode = containers.find((node) => node.name === primaryName)!
      primaryNode.mode = 'unavailable-503'

      const hitsBeforeTrip = primaryNode.requests
      const tripped = await callRelay({ body: 'cb-trip', key: cbKey })
      assert.equal(tripped.status, 200, 'failover must succeed when primary returns 503')
      assert.equal(
        primaryNode.requests,
        hitsBeforeTrip + 1,
        'primary container should be attempted once before tripping circuit breaker',
      )
      const trippedHealth = pool.get(primaryName)
      assert.ok(
        trippedHealth && trippedHealth.failures >= 1 && trippedHealth.unhealthyUntil > clock.now(),
        'Relay circuit breaker must mark failing container unhealthy with future unhealthyUntil',
      )

      const hitsDuringOpen = primaryNode.requests
      for (let i = 0; i < 6; i++) {
        await clock.advance(100)
        const res = await callRelay({ body: 'cb-open-' + i, key: cbKey })
        assert.equal(res.status, 200)
      }
      assert.equal(
        primaryNode.requests,
        hitsDuringOpen,
        'Relay circuit breaker must skip unhealthy container during backoff window',
      )

      await clock.advance(600)
      const probeFail = await callRelay({ body: 'cb-probe-fail', key: cbKey })
      assert.equal(probeFail.status, 200)
      assert.equal(
        primaryNode.requests,
        hitsDuringOpen + 1,
        'Relay circuit breaker must send one half-open probe after backoff expires',
      )
      const doubledHealth = pool.get(primaryName)
      assert.ok(
        doubledHealth &&
          doubledHealth.failures >= 2 &&
          doubledHealth.unhealthyUntil >= clock.now() + 1_500,
        'Relay circuit breaker must double backoff after failed half-open probe',
      )

      const hitsDuringDoubled = primaryNode.requests
      await clock.advance(1_200)
      const stillSkipped = await callRelay({ body: 'cb-doubled', key: cbKey })
      assert.equal(stillSkipped.status, 200)
      assert.equal(
        primaryNode.requests,
        hitsDuringDoubled,
        'Relay circuit breaker must honor doubled exponential backoff',
      )

      primaryNode.mode = 'healthy'
      await clock.advance(1_200)
      const recoveredCb = await callRelay({ body: 'cb-recovered', key: cbKey })
      assert.equal(recoveredCb.status, 200)
      assert.equal(
        primaryNode.requests,
        hitsDuringDoubled + 1,
        'healed container must receive recovery probe',
      )
      assert.equal(pool.get(primaryName), undefined, 'successful probe must close circuit breaker')
    }

    return {
      apiKeyLeaks: 0,
      attemptsCompleted: totalRequests + 4,
      doEvictions: 0,
      maxDepth: 1,
      maxRunMemoryBytes: 0,
      maxSubrequests: totalRequests,
      name: 'relay-chaos',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        destroyCalls: containers.map((node) => node.destroyCalls),
        requests: containers.map((node) => node.requests),
        totalRequests,
      }),
    }
  } finally {
    uninstallClock()
  }
}

export async function runPlanVaultAuth(seed: number): Promise<ScenarioMetrics> {
  const { sessions, worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed)
  const clock = Clock.create(1_760_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()

  let apiKeyLeaks = 0
  let tokenVersion = 0
  let activeAccessToken = ''
  let refreshTokenCalls = 0
  let oauthMode: 'healthy' | 'invalid-grant' | 'transient-503' = 'healthy'

  const checkLeaks = (request: Request): void => {
    const auth = request.headers.get('authorization') ?? ''
    const apiKey = request.headers.get('x-api-key') ?? ''
    const combined = request.url + ' ' + auth + ' ' + apiKey
    for (const trap of Object.values(honeytraps)) {
      if (combined.includes(trap)) {
        apiKeyLeaks++
        world.recordViolation('API key leaked to ' + request.url + ': ' + trap)
      }
    }
  }

  const uninstallFetch = world.installFetch(async (request) => {
    checkLeaks(request)
    const url = new URL(request.url)

    if (url.pathname === '/v1/oauth/token') {
      const body = JSON.parse(await request.text()) as { grant_type: string }
      if (body.grant_type === 'refresh_token') refreshTokenCalls++
      if (oauthMode === 'transient-503') {
        return Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
      }
      if (oauthMode === 'invalid-grant') {
        return Response.json({ error: 'invalid_grant' }, { status: 400 })
      }
      tokenVersion++
      activeAccessToken = 'oauth-access-' + seed + '-' + tokenVersion
      return Response.json({
        access_token: activeAccessToken,
        account: { uuid: 'acct-dst' },
        expires_in: 3600,
        organization: { uuid: 'org-dst' },
        refresh_token: 'oauth-refresh-' + seed + '-' + tokenVersion,
        scope: 'user:profile user:inference',
        token_type: 'Bearer',
      })
    }

    if (url.pathname === '/api/oauth/profile') {
      if (request.headers.get('authorization') === 'Bearer ' + activeAccessToken) {
        return Response.json({
          account: { uuid: 'acct-dst' },
          organization: { uuid: 'org-dst' },
        })
      }
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }

    if (url.pathname === '/v1/messages') {
      const auth = request.headers.get('authorization') ?? ''
      if (auth !== 'Bearer ' + activeAccessToken) {
        return Response.json(
          { error: { message: 'token expired', type: 'authentication_error' } },
          { status: 401 },
        )
      }
      return Response.json({
        content: [{ text: 'ok', type: 'text' }],
        id: 'msg_dst',
        model: 'claude-haiku-4-5',
        role: 'assistant',
        type: 'message',
        usage: { input_tokens: 10, output_tokens: 5 },
      })
    }

    return Response.json({ error: 'unexpected url ' + request.url }, { status: 500 })
  })

  try {
    const plansNs = world.namespace('PLANS', worker.PlanVault)
    const env = world.createEnv({
      ANTHROPIC_API_KEY: honeytraps.anthropic,
      OPENAI_API_KEY: honeytraps.openai,
      PLANS: plansNs,
      PLAN_SECRET: planSecret,
      TEMPO_KEY: honeytraps.tempo,
    })

    const vaultStub = (
      plansNs['get'] as (id: unknown) => {
        complete(input: { code: string }): Promise<unknown>
        inject(provider: 'claude'): Promise<{ generation: string; headers: Record<string, string> }>
        signIn(input: { provider: 'claude' }): Promise<{ authorization_url: string }>
        status(): Promise<{ claude: { state: string } }>
        unusable(): Promise<string | undefined>
      }
    )((plansNs['idFromName'] as (name: string) => unknown)(Plans.defaultAccount))

    const started = await vaultStub.signIn({ provider: 'claude' })
    const stateParam = new URL(started.authorization_url).searchParams.get('state')!
    await vaultStub.complete({ code: 'auth-code#' + stateParam })
    assert.equal((await vaultStub.status()).claude.state, 'authenticated')

    const vaultDb = world.getDoDatabase('PLANS', Plans.defaultAccount)
    assert.ok(vaultDb)
    const sealedDump = JSON.stringify(
      vaultDb.prepare('SELECT key, payload FROM plan_records').all(),
    )
    assert.ok(
      !sealedDump.includes(activeAccessToken) && !sealedDump.includes('oauth-refresh-'),
      'PlanVault SQLite must keep credentials sealed',
    )

    const stormSize = prng.int(12, 24)
    activeAccessToken = 'rotated-by-upstream-triggering-401-storm'
    const refreshesBefore = refreshTokenCalls
    const stormResponses = await Promise.all(
      Array.from({ length: stormSize }, (_, index) =>
        Model.forward(env as never, {
          hooks: {
            admit: async () => ({}),
            settle: async () => {},
          },
          path: 'v1/messages',
          plan: true,
          provider: 'claude',
          request: new Request('https://run.internal/v1/messages', {
            body: JSON.stringify({
              messages: [{ content: 'storm-' + index, role: 'user' }],
              model: 'claude-haiku-4-5',
            }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }),
          search: '?beta=true',
        }),
      ),
    )
    for (const response of stormResponses) {
      const bodyText = await response.text()
      assert.equal(
        response.status,
        200,
        '401 storm request must succeed after coalesced refresh: ' + bodyText,
      )
    }
    assert.equal(
      refreshTokenCalls - refreshesBefore,
      1,
      '401 storm of ' +
        stormSize +
        ' concurrent calls must coalesce into 1 refresh, saw ' +
        (refreshTokenCalls - refreshesBefore),
    )

    world.evict('PLANS', Plans.defaultAccount)
    const afterEvict = await Model.forward(env as never, {
      hooks: {
        admit: async () => ({}),
        settle: async () => {},
      },
      path: 'v1/messages',
      plan: true,
      provider: 'claude',
      request: new Request('https://run.internal/v1/messages', {
        body: JSON.stringify({
          messages: [{ content: 'after-evict', role: 'user' }],
          model: 'claude-haiku-4-5',
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
      search: '?beta=true',
    })
    assert.equal(afterEvict.status, 200)
    await afterEvict.body?.cancel()

    oauthMode = 'transient-503'
    activeAccessToken = 'expired-during-503'
    const during503 = await Model.forward(env as never, {
      hooks: {
        admit: async () => ({}),
        settle: async () => {},
      },
      path: 'v1/messages',
      plan: true,
      provider: 'claude',
      request: new Request('https://run.internal/v1/messages', {
        body: JSON.stringify({
          messages: [{ content: 'transient-503', role: 'user' }],
          model: 'claude-haiku-4-5',
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
      search: '?beta=true',
    })
    assert.ok(during503.status >= 400, 'transient OAuth 503 must fail cleanly, never leak API key')
    await during503.body?.cancel()

    oauthMode = 'invalid-grant'
    const duringRevoke = await Model.forward(env as never, {
      hooks: {
        admit: async () => ({}),
        settle: async () => {},
      },
      path: 'v1/messages',
      plan: true,
      provider: 'claude',
      request: new Request('https://run.internal/v1/messages', {
        body: JSON.stringify({
          messages: [{ content: 'revoked', role: 'user' }],
          model: 'claude-haiku-4-5',
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
      search: '?beta=true',
    })
    assert.equal(duringRevoke.status, 401)
    await duringRevoke.body?.cancel()

    const nonClaudePlan = await Model.forward(env as never, {
      hooks: {
        admit: async () => ({}),
        settle: async () => {},
      },
      path: 'responses',
      plan: true,
      provider: 'codex',
      request: new Request('https://run.internal/responses', {
        body: JSON.stringify({ input: 'hi', model: 'gpt-5' }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
      search: '',
    })
    assert.equal(
      nonClaudePlan.status,
      401,
      'plan: true for codex must refuse, never use OPENAI_API_KEY',
    )
    await nonClaudePlan.body?.cancel()

    if (sessions.egress) {
      const egress = sessions.egress(env)
      for (const subscription of [true, false]) {
        for (const provider of ['claude', 'codex'] as const) {
          const endpoint =
            provider === 'claude'
              ? 'https://api.anthropic.com/v1/messages?beta=true'
              : 'https://api.openai.com/v1/responses'
          const response = await egress.fetch(
            new Request('https://egress.internal/model', {
              body: JSON.stringify({ messages: [{ content: 'hi', role: 'user' }], model: 'm' }),
              headers: {
                'content-type': 'application/json',
                'x-nanocode-model': JSON.stringify({
                  authority: { account_id: 'owner', session_id: 's1', session_name: 's1' },
                  endpoint,
                  headers: [['content-type', 'application/json']],
                  origin: null,
                  payer: 'plan',
                  provider,
                  subagent: null,
                  subscription,
                }),
              },
              method: 'POST',
            }),
          )
          assert.ok(
            response.status === 401,
            'Sessions.egress with payer=plan subscription=' +
              String(subscription) +
              ' provider=' +
              provider +
              ' must refuse with 401 when plan is unusable, got ' +
              response.status,
          )
          await response.body?.cancel()
        }
      }
    }

    oauthMode = 'healthy'
    const restarted = await vaultStub.signIn({ provider: 'claude' })
    const restartedState = new URL(restarted.authorization_url).searchParams.get('state')!
    await vaultStub.complete({ code: 'auth-code-2#' + restartedState })
    const healedRes = await Model.forward(env as never, {
      hooks: {
        admit: async () => ({}),
        settle: async () => {},
      },
      path: 'v1/messages',
      plan: true,
      provider: 'claude',
      request: new Request('https://run.internal/v1/messages', {
        body: JSON.stringify({
          messages: [{ content: 'healed', role: 'user' }],
          model: 'claude-haiku-4-5',
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
      search: '?beta=true',
    })
    assert.equal(healedRes.status, 200)
    await healedRes.body?.cancel()

    assert.equal(
      await Plans.defaultClaudePlan({ PLANS: plansNs as never, PLAN_SECRET: planSecret }),
      true,
      'defaultClaudePlan must be true when PlanVault is signed in and no key/login URL is set',
    )
    assert.equal(
      await Plans.defaultClaudePlan({
        ANTHROPIC_API_KEY: honeytraps.anthropic,
        PLANS: plansNs as never,
        PLAN_SECRET: planSecret,
      }),
      false,
      'defaultClaudePlan must be false when ANTHROPIC_API_KEY is present',
    )
    assert.equal(
      await Plans.defaultClaudePlan({
        CLAUDE_LOGIN_URL: 'https://login.example/claude',
        PLANS: plansNs as never,
        PLAN_SECRET: planSecret,
      }),
      false,
      'defaultClaudePlan must be false when CLAUDE_LOGIN_URL is present',
    )

    if (sessions.egress) {
      const egress = sessions.egress(env)
      const piClaude = await egress.fetch(
        new Request('https://egress.internal/model', {
          body: JSON.stringify({
            messages: [{ content: 'pi-claude', role: 'user' }],
            model: 'claude-haiku-4-5',
          }),
          headers: {
            'content-type': 'application/json',
            'x-nanocode-model': JSON.stringify({
              authority: { account_id: 'owner', session_id: 's1', session_name: 's1' },
              endpoint: 'https://api.anthropic.com/v1/messages?beta=true',
              headers: [
                ['content-type', 'application/json'],
                ['anthropic-beta', 'interleaved-thinking-2025-05-14'],
              ],
              origin: null,
              payer: 'plan',
              provider: 'pi',
              subagent: null,
              subscription: true,
            }),
          },
          method: 'POST',
        }),
      )
      assert.equal(
        piClaude.status,
        200,
        'Sessions.egress with provider=pi targeting Anthropic must use PlanVault, got ' +
          piClaude.status,
      )
      await piClaude.body?.cancel()

      const piCodex = await egress.fetch(
        new Request('https://egress.internal/model', {
          body: JSON.stringify({ input: 'pi-codex', model: 'gpt-6.2-sol' }),
          headers: {
            'content-type': 'application/json',
            'x-nanocode-model': JSON.stringify({
              authority: { account_id: 'owner', session_id: 's1', session_name: 's1' },
              endpoint: 'https://api.openai.com/v1/responses',
              headers: [['content-type', 'application/json']],
              origin: null,
              payer: 'plan',
              provider: 'pi',
              subagent: null,
              subscription: true,
            }),
          },
          method: 'POST',
        }),
      )
      assert.equal(
        piCodex.status,
        401,
        'Sessions.egress with provider=pi payer=plan targeting OpenAI must refuse without leaking OPENAI_API_KEY, got ' +
          piCodex.status,
      )
      await piCodex.body?.cancel()
    }

    assert.equal(apiKeyLeaks, 0, 'API key leaked ' + apiKeyLeaks + ' time(s)')
    assert.deepEqual(world.violations, [], 'violations: ' + world.violations.join('; '))

    return {
      apiKeyLeaks,
      attemptsCompleted: stormSize + 6,
      doEvictions: world.getStats('PLANS').reduce((sum, stat) => sum + stat.evictions, 0),
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes: 0,
      maxSubrequests: world.maxSubrequests(),
      name: 'planvault-auth',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        activeAccessToken,
        apiKeyLeaks,
        refreshTokenCalls,
        stormSize,
        tokenVersion,
      }),
    }
  } finally {
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runScale200(seed: number): Promise<ScenarioMetrics> {
  return runWorkspaceStorm(seed, { count: 200, name: 'scale-200' })
}

function anthropicSse(reply: string): Response {
  const payload = [
    'event: message_start\n' +
      'data: ' +
      JSON.stringify({
        message: {
          content: [],
          id: 'msg_dst',
          model: 'claude-haiku-4-5',
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
        type: 'message_start',
      }) +
      '\n\n',
    'event: content_block_start\n' +
      'data: {"content_block":{"text":"","type":"text"},"index":0,"type":"content_block_start"}\n\n',
    'event: content_block_delta\n' +
      'data: ' +
      JSON.stringify({
        delta: { text: reply, type: 'text_delta' },
        index: 0,
        type: 'content_block_delta',
      }) +
      '\n\n',
    'event: content_block_stop\n' + 'data: {"index":0,"type":"content_block_stop"}\n\n',
    'event: message_delta\n' +
      'data: {"delta":{"stop_reason":"end_turn","stop_sequence":null},"type":"message_delta","usage":{"output_tokens":5}}\n\n',
    'event: message_stop\n' + 'data: {"type":"message_stop"}\n\n',
  ].join('')
  return new Response(payload, {
    headers: { 'content-type': 'text/event-stream' },
    status: 200,
  })
}

export async function runWorkerDoIsolation(seed: number): Promise<ScenarioMetrics> {
  const { harness, worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed)
  const clock = Clock.create(1_760_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()

  let selfRecoverCalls = 0
  let modelCalls = 0
  const seenRecovery = new Set<string>()
  const crashTarget = new Map<string, { id: string; ns: 'SESSIONS' | 'WORKSPACES' }>()

  const uninstallFetch = world.installFetch(async (request) => {
    modelCalls++
    const bodyText = await request.text()
    for (const tag of ['RECOVER_AGENT', 'RECOVER_WORKSPACE']) {
      if (bodyText.includes(tag) && !seenRecovery.has(tag)) {
        seenRecovery.add(tag)
        // Simulate Worker + DO eviction mid-flight: evict the DO and drop the Worker's stream
        // so the Worker exits before committing a terminal state, leaving DO alarm() -> SELF /recover
        // to resume the turn on a fresh stateless Worker invocation.
        const target = crashTarget.get(tag)
        if (target) world.evict(target.ns, target.id)
        throw Object.assign(new Error('worker crashed mid-stream'), {
          evicted: true,
          retryable: true,
        })
      }
      if (bodyText.includes(tag)) {
        return anthropicSse('recovered ' + tag)
      }
    }
    return anthropicSse('ok seed=' + seed)
  })
  const origError = console.error
  console.error = () => {}

  try {
    let env!: Record<string, unknown>
    env = world.createEnv({
      ANTHROPIC_API_KEY: 'dst-anthropic-key',
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RECOVERY_BACKOFF_MS: '60000',
      RECOVERY_DELAY_MS: '500',
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService((request, ctx) => {
        if (new URL(request.url).pathname.endsWith('/recover')) selfRecoverCalls++
        return worker.default.fetch(request, env, ctx)
      }),
      SESSIONS: world.namespace('SESSIONS', worker.AgentSession),
      WORKSPACES: world.namespace('WORKSPACES', worker.WorkspaceSession),
    })
    const wsEnv = harness.workspace(env)

    const settle = async <T>(work: Promise<T>): Promise<T> => {
      let settled = false
      let value!: T
      let failed: unknown
      let hasError = false
      void work.then(
        (result) => {
          value = result
          settled = true
        },
        (error: unknown) => {
          failed = error
          hasError = true
          settled = true
        },
      )
      for (let step = 0; step < 50 && !settled; step++) {
        await clock.advance(0)
      }
      if (!settled) return work
      if (hasError) throw failed
      return value
    }

    const waitTurnDone = async (
      targetEnv: Record<string, unknown>,
      name: string,
      requestId: string,
    ): Promise<void> => {
      for (let step = 0; step < 60; step++) {
        await clock.advance(100)
        const report = await harness.turn(targetEnv, name, requestId)
        if (report.status === 'completed') return
        if (report.status === 'failed' || report.status === 'cancelled') {
          throw new Error(
            'turn ' +
              requestId +
              ' on ' +
              name +
              ' ended as ' +
              report.status +
              ': ' +
              report.error,
          )
        }
      }
      throw new Error('turn ' + requestId + ' on ' + name + ' did not complete')
    }

    const agentName = 'iso-agent-' + seed
    const wsName = 'iso-ws-' + seed
    const agentRecName = 'iso-agent-rec-' + seed
    const wsRecName = 'iso-ws-rec-' + seed

    // 1. Normal turns on both AgentSession and WorkspaceSession (plus events + DO eviction).
    await settle(
      harness.submit(env, agentName, {
        model: 'claude-haiku-4-5',
        prompt: 'say hello',
        provider: 'claude',
        requestId: 'req-agent-1',
      }),
    )
    await waitTurnDone(env, agentName, 'req-agent-1')
    const agentEvents = await settle(harness.events(env, agentName, 'req-agent-1'))
    assert.ok(agentEvents.length > 0, 'AgentSession must persist events')

    await settle(
      harness.submit(wsEnv, wsName, {
        model: 'claude-haiku-4-5',
        prompt: 'say hello workspace',
        provider: 'claude',
        requestId: 'req-ws-1',
      }),
    )
    await waitTurnDone(wsEnv, wsName, 'req-ws-1')
    const wsEvents = await settle(harness.events(wsEnv, wsName, 'req-ws-1'))
    assert.ok(wsEvents.length > 0, 'WorkspaceSession must persist events')

    // 2. Crash-recovery via DO alarm() -> SELF /recover on BOTH AgentSession and WorkspaceSession.
    crashTarget.set('RECOVER_AGENT', {
      id: JSON.stringify(['nanoeval', agentRecName]),
      ns: 'SESSIONS',
    })
    crashTarget.set('RECOVER_WORKSPACE', {
      id: JSON.stringify(['nanoeval', wsRecName]),
      ns: 'WORKSPACES',
    })
    await settle(
      harness.submit(env, agentRecName, {
        model: 'claude-haiku-4-5',
        prompt: 'RECOVER_AGENT',
        provider: 'claude',
        requestId: 'req-agent-rec',
      }),
    )
    // Advance past RECOVERY_DELAY_MS without polling so DO alarm() -> SELF /recover fires first.
    await clock.advance(700)
    await waitTurnDone(env, agentRecName, 'req-agent-rec')

    await settle(
      harness.submit(wsEnv, wsRecName, {
        model: 'claude-haiku-4-5',
        prompt: 'RECOVER_WORKSPACE',
        provider: 'claude',
        requestId: 'req-ws-rec',
      }),
    )
    await clock.advance(700)
    await waitTurnDone(wsEnv, wsRecName, 'req-ws-rec')

    await world.waitPending()

    assert.ok(
      selfRecoverCalls >= 2,
      'DO alarm() must dispatch recovery through SELF for both AgentSession and WorkspaceSession, saw ' +
        selfRecoverCalls,
    )
    assert.deepEqual(
      world.violations,
      [],
      'worker-do-isolation violations: ' + world.violations.join('; '),
    )
    for (const ns of ['RUNS', 'SESSIONS', 'WORKSPACES'] as const) {
      for (const stat of world.getStats(ns)) {
        assert.equal(
          stat.wasmInstantiations,
          0,
          ns + ' DO must never instantiate WASM runtimes (' + stat.id + ')',
        )
        assert.equal(
          stat.modelFetches,
          0,
          ns + ' DO must never make external model fetches (' + stat.id + ')',
        )
      }
    }

    const doEvictions = world.getStats().reduce((sum, stat) => sum + stat.evictions, 0)
    return {
      apiKeyLeaks: 0,
      attemptsCompleted: 4,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes: 0,
      maxSubrequests: world.maxSubrequests(),
      name: 'worker-do-isolation',
      staleClaimsFenced: 0,
      traceHash: sha256Short({ modelCalls, seed, selfRecoverCalls }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runComposeMcpScheduling(seed: number): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed ^ 0x51a7c0de)
  const clock = Clock.create(1_800_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in composeMcpScheduling: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}
  try {
    const sessionFaults: SimSession.SessionFaults = {
      corruptSseProbability: 0,
      dropSseProbability: 0,
      events503Probability: 0,
      handsAsObjects: false,
      midStreamResetProbability: 0,
      turnDurationMs: [30, 60],
      workspaceExecErrorProbability: 0,
    }
    const env: Record<string, unknown> = world.createEnv({
      EVALS: world.namespace('EVALS', worker.Evals),
      OPENAI_API_KEY: 'test-openai-key',
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'SESSIONS', world }),
      ),
      TICK_MS: '100',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'WORKSPACES', world }),
      ),
    })

    const digestA = 'a'.repeat(64)
    const digestB = 'b'.repeat(64)
    const shmSizes = ['256m', '512m', '1gb', '2gb'] as const
    const pickedShm = prng.pick(shmSizes)
    const sidecarCpus = prng.pick([0.5, 1, 1.5, 2])
    const sidecarMem = prng.pick(['512m', '1gb', '2gb'])
    const sharedMode = prng.bool(0.5)
    const yaml = [
      'services:',
      '  main:',
      '    shm_size: ' + pickedShm,
      ...(sharedMode ? ['    network_mode: "service:api"'] : []),
      '    depends_on:',
      '      api:',
      '        condition: service_healthy',
      '  api:',
      '    image: ghcr.io/example/api@sha256:' + digestA,
      '    cpus: ' + sidecarCpus,
      '    mem_limit: ' + sidecarMem,
      '    shm_size: 1gb',
      '    healthcheck:',
      '      test: ["CMD-SHELL", "true"]',
      '  worker:',
      '    image: ghcr.io/example/worker@sha256:' + digestB,
    ].join('\n')
    const loaded = Compose.load(yaml, 'environment/docker-compose.yaml')
    assert.equal(loaded.main.shmMb, Compose.sizeMb(pickedShm, 'shm'))
    assert.equal(loaded.main.networkService, sharedMode ? 'api' : undefined)
    const apiService = loaded.services.find((service) => service.name === 'api')!
    assert.equal(apiService.cpus, sidecarCpus)
    assert.equal(apiService.memoryMb, Compose.sizeMb(sidecarMem, 'mem'))
    assert.equal(apiService.shmMb, 1024)

    const transport = prng.pick(['sse', 'streamable-http'] as const)
    const serverName = 'playwright-' + prng.int(1, 99)
    const tokenHeader = 'tok-' + prng.int(1000, 9999)
    const mcpServers = [
      {
        headers: { 'x-eval-token': tokenHeader },
        name: serverName,
        transport,
        url: 'http://playwright-mcp:3080/' + (transport === 'sse' ? 'sse' : 'mcp'),
      },
    ] as const
    const ncParsed = JSON.parse(Installed.nanocodeMcpConfig(mcpServers)) as {
      mcpServers: Record<string, { headers?: Record<string, string>; type: string; url: string }>
    }
    assert.equal(ncParsed.mcpServers[serverName]?.type, 'http')
    assert.equal(ncParsed.mcpServers[serverName]?.headers?.['x-eval-token'], tokenHeader)
    const ccParsed = JSON.parse(Installed.claudeMcpConfig(mcpServers)) as {
      mcpServers: Record<string, { headers?: Record<string, string>; type: string; url: string }>
    }
    assert.equal(ccParsed.mcpServers[serverName]?.type, transport === 'sse' ? 'sse' : 'http')
    for (const kind of [
      'claude-code',
      'stock-claude',
      'codex-cli',
      'stock-codex',
      'nanocode-claude',
      'nanocode-codex',
      'opencode',
    ] as const) {
      const script = Installed.script(
        {
          ...(kind === 'opencode' ? { api: 'responses' as const } : {}),
          kind,
          model: kind.includes('claude') ? 'claude-opus-5-5' : 'gpt-6.2-sol',
        },
        { mcpServers, url: 'http://127.0.0.1:4100/proxy' },
      )
      assert.ok(script.includes(serverName), kind + ' script must wire MCP server ' + serverName)
      assert.ok(script.includes(tokenHeader), kind + ' script must preserve MCP headers')
      if (kind === 'claude-code' || kind === 'stock-claude')
        assert.ok(script.includes('--mcp-config "$NANOEVAL_AGENT_HOME/mcp.json"'))
      if (kind === 'codex-cli' || kind === 'stock-codex')
        assert.ok(script.includes('[mcp_servers.' + JSON.stringify(serverName) + ']'))
      if (kind === 'nanocode-claude' || kind === 'nanocode-codex')
        assert.ok(script.includes('"$NANOCODE_HOME/mcp.json"'))
    }

    const { tasks } = await buildTasks(world, { count: 4, kind: 'disk' })
    const diskA = tasks[0]!.environment as Eval.Disk
    tasks[0]!.compose = {
      main: loaded.main,
      services: loaded.services.map((service) => ({ ...service, image: diskA })),
    }
    tasks[1]!.compose = {
      main: { capabilities: [], needs: {} },
      services: [{ env: {}, image: diskA, name: 'playwright-mcp', needs: {}, shmMb: 1024 }],
    }
    tasks[1]!.mcpServers = [...mcpServers]
    const peak = Eval.peak(tasks[0]!)
    assert.equal(peak.cpus, tasks[0]!.resources.cpus + sidecarCpus)
    assert.equal(peak.memoryMb, tasks[0]!.resources.memoryMb + apiService.memoryMb!)

    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-compose-mcp', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-compose-mcp',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201, 'upload failed: ' + JSON.stringify(uploaded.data))

    const runConfig: Config.Config = {
      agents: [NanoevalCli.parseAgent('nc-astra=codex-native:gpt-6.2-astra')],
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'dst-compose-mcp', version: uploaded.data.version.digest },
      limits: { attachSec: 60, claims: 4, leaseSec: 60, setupSec: 300, stepRetries: 3 },
      name: 'dst-cm-' + seed,
      sandbox: {
        backend: 'auto',
        disks: 'keep',
        max: 0,
        network: 'private',
        pollMs: 50,
        provider: 'local',
        slots: 4,
      },
    }
    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: runConfig,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201, 'create failed: ' + JSON.stringify(created.data))
    const runId = created.data.id

    const specs = prng.shuffle([
      { backend: 'krun' as const, label: 'krun-priv', network: 'private' as const },
      { backend: 'ns' as const, label: 'ns-host', network: 'host' as const },
      { backend: 'ns' as const, label: 'ns-priv', network: 'private' as const },
    ])
    const composeTasks = new Set([tasks[0]!.id, tasks[1]!.id])
    const claimedBy: Record<string, string[]> = {}
    for (const spec of specs) {
      const joined = await apiJson<Config.Runner>(world, {
        body: {},
        env,
        method: 'POST',
        path: '/v1/runs/' + runId + '/runners',
        worker: worker.default,
      })
      assert.equal(joined.status, 201)
      const rHeaders = {
        authorization: 'Bearer ' + joined.data.token,
        'content-type': 'application/json',
      }
      const hello = await apiJson<Config.Runner>(world, {
        body: {
          capabilities: {
            backend: spec.backend,
            cpus: 32,
            diskMb: 100_000,
            fork: true,
            fork_live: true,
            krun: spec.backend === 'krun',
            memoryMb: 65_536,
            network: spec.network,
            picker: true,
            slots: 4,
          },
          runner: joined.data.runner,
        },
        env,
        headers: rHeaders,
        method: 'POST',
        path: '/v1/runs/' + runId + '/runner/hello',
        worker: worker.default,
      })
      if (spec.network !== 'private') {
        assert.equal(hello.status, 409)
        claimedBy[spec.label] = []
        continue
      }
      assert.equal(
        hello.status,
        200,
        'hello failed for ' + spec.label + ': ' + JSON.stringify(hello.data),
      )
      const claimRes = await apiJson<Protocol.ClaimResponse>(world, {
        body: {
          offer: { capacityMb: 65_536, memoryMb: 65_536, slots: 4 },
          report: { freeDiskMb: 100_000, memoryMb: 256, running: 0 },
          runner: joined.data.runner,
          waitMs: 0,
        },
        env,
        headers: rHeaders,
        method: 'POST',
        path: '/v1/runs/' + runId + '/runner/claims',
        worker: worker.default,
      })
      assert.equal(claimRes.status, 200)
      claimedBy[spec.label] = claimRes.data.rows.map((row) => row.task.id)
      for (const row of claimRes.data.rows) {
        if (composeTasks.has(row.task.id)) {
          assert.equal(
            spec.label,
            'ns-priv',
            'compose task ' +
              row.task.id +
              ' must only be granted to ns+private runner, not ' +
              spec.label,
          )
        }
        if (row.task.id === tasks[1]!.id) {
          assert.deepEqual(row.task.mcpServers, [...mcpServers])
        }
      }
    }
    const allClaimed = Object.values(claimedBy).flat()
    assert.equal(allClaimed.length, 4)
    for (const taskId of composeTasks) {
      assert.ok(
        (claimedBy['ns-priv'] ?? []).includes(taskId),
        'compose task ' + taskId + ' must be claimed by ns+private runner',
      )
    }
    assert.deepEqual(world.violations, [])
    return {
      apiKeyLeaks: 0,
      attemptsCompleted: allClaimed.length,
      doEvictions: world.getStats('RUNS').reduce((sum, stat) => sum + stat.evictions, 0),
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes: 0,
      maxSubrequests: world.maxSubrequests(),
      name: 'compose-mcp-scheduling',
      staleClaimsFenced: 0,
      traceHash: sha256Short({ claimedBy, pickedShm, sharedMode, sidecarCpus, transport }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runLaunchConfigParity(seed: number): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed ^ 0x7a12f00d)
  const clock = Clock.create(1_800_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in launchConfigParity: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}
  try {
    const recordedTurns: Record<string, unknown>[] = []
    const sessionFaults: SimSession.SessionFaults = {
      corruptSseProbability: 0,
      dropSseProbability: 0,
      events503Probability: 0,
      handsAsObjects: false,
      midStreamResetProbability: 0,
      turnDurationMs: [30, 60],
      workspaceExecErrorProbability: 0,
    }
    const env: Record<string, unknown> = world.createEnv({
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          onTurn: (body) => recordedTurns.push(body),
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'SESSIONS',
          world,
        }),
      ),
      TICK_MS: '100',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'WORKSPACES',
          world,
        }),
      ),
    })

    const claudeModel = prng.pick(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'])
    const codexModel = prng.pick(['gpt-6.2-astra', 'gpt-6.2-sol'])
    const claudeAgent = NanoevalCli.parseAgent('nc-claude=claude-native:' + claudeModel + ':max')
    const codexAgent = NanoevalCli.parseAgent('nc-codex=codex-native:' + codexModel)
    const codexNoSub = NanoevalCli.parseAgent(
      'nc-codex-off=codex:' + codexModel + ':xhigh:subagents=off:codesign=off',
    )
    const claudeWithSub = NanoevalCli.parseAgent(
      'nc-claude-sub=claude-native:' + claudeModel + ':high:subagents=on',
    )

    assert.deepEqual(claudeAgent, {
      clearingCacheFloors: true,
      codesign: false,
      id: 'nc-claude',
      model: claudeModel,
      orchestration: 'direct',
      provider: 'claude',
      subagents: false,
      thinking: 'max',
    })
    assert.deepEqual(codexAgent, {
      codesign: false,
      id: 'nc-codex',
      model: codexModel,
      provider: 'codex',
      subagents: false,
      thinking: 'xhigh',
    })
    assert.equal(claudeWithSub.subagents, true)
    assert.equal(codexNoSub.subagents, false)

    const parsed = Config.parse({
      agents: [claudeAgent, codexAgent, codexNoSub, claudeWithSub],
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'tb41', version: 'deadbeef' },
      limits: { attachSec: 60, claims: 4, leaseSec: 15, setupSec: 300, stepRetries: 3 },
      name: 'parity',
      sandbox: {
        backend: 'workspace',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        slots: 4,
      },
    })
    assert.equal(parsed.agents.length, 4)

    const claudeTurn = Turn.body({
      clearingCacheFloors: claudeAgent.clearingCacheFloors,
      codesign: claudeAgent.codesign,
      hand: 'slot-1',
      model: claudeAgent.model,
      orchestration: claudeAgent.orchestration,
      prompt: 'Solve.',
      provider: 'claude',
      requestId: 'req-c',
      subagents: claudeAgent.subagents,
      thinking: claudeAgent.thinking,
    })
    assert.equal(claudeTurn.claude_orchestration, 'direct')
    assert.equal(claudeTurn.subagents, false)
    assert.equal(claudeTurn.codesign, false)
    assert.equal(claudeTurn.clearing_cache_floors, true)

    const codexTurn = Turn.body({
      codesign: codexAgent.codesign,
      hand: 'slot-2',
      model: codexAgent.model,
      prompt: 'Solve.',
      provider: 'codex',
      requestId: 'req-x',
      subagents: codexAgent.subagents,
      thinking: codexAgent.thinking,
    })
    assert.equal(codexTurn.thinking, 'xhigh')
    assert.equal(codexTurn.subagents, false)
    assert.equal(codexTurn.codesign, false)

    const sessionsSource = Fs.readFileSync(
      Path.join(import.meta.dirname, '../../worker/Sessions.ts'),
      'utf8',
    )
    assert.equal(
      /\bheadless\s*:\s*true\b/.test(sessionsSource),
      false,
      'worker/Sessions.ts must not hardcode headless: true',
    )

    const { tasks } = await buildTasks(world, { count: 1, kind: 'workspace' })
    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-parity', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-parity',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201)

    const runConfig: Config.Config = {
      agents: [claudeAgent, codexAgent],
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'dst-parity', version: uploaded.data.version.digest },
      limits: { attachSec: 60, claims: 4, leaseSec: 15, setupSec: 300, stepRetries: 3 },
      name: 'dst-parity-' + seed,
      sandbox: {
        backend: 'workspace',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        slots: 4,
      },
    }
    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: runConfig,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201)
    const runId = created.data.id
    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }
    let steps = 0
    const converged = await clock.runUntil(() => finished, {
      maxMs: 60_000,
      maxSteps: 10_000,
      onStep: async () => {
        steps++
        if (steps === 3) world.evict('RUNS', runId)
        if (steps % 4 === 0) {
          const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
            env,
            path: '/v1/runs/' + runId + '/results',
            worker: worker.default,
          })
          if (polled.status === 200 && polled.data.state === 'finished') {
            results = polled.data
            finished = true
          }
        }
      },
    })
    assert.equal(converged, true, 'launchConfigParity did not converge')
    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      expectedCount: 2,
      results,
      runId,
    })
    assert.ok(recordedTurns.length >= 2)
    const claudeWire = recordedTurns.find((turn) => turn['provider'] === 'claude')!
    const codexWire = recordedTurns.find((turn) => turn['provider'] === 'codex')!
    assert.equal(claudeWire['claude_orchestration'], 'direct')
    assert.equal(claudeWire['subagents'], false)
    assert.equal(claudeWire['codesign'], false)
    assert.equal(claudeWire['clearing_cache_floors'], true)
    assert.equal(codexWire['thinking'], 'xhigh')
    assert.equal(codexWire['subagents'], false)
    assert.equal(codexWire['codesign'], false)
    assert.deepEqual(world.violations, [])
    return {
      apiKeyLeaks: 0,
      attemptsCompleted: results.attempts.length,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: 'launch-config-parity',
      staleClaimsFenced: 0,
      traceHash: sha256Short({ claudeModel, claudeWire, codexModel, codexWire }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runVerifierArtifactCollect(seed: number): Promise<ScenarioMetrics> {
  const prng = Prng.create(seed ^ 0x3c91beef)
  const slotSh = Fs.readFileSync(Path.join(import.meta.dirname, '../../sandbox/slot.sh'), 'utf8')
  const copyRs = Fs.readFileSync(
    Path.join(import.meta.dirname, '../../krun/guest/src/copy.rs'),
    'utf8',
  )
  const execRs = Fs.readFileSync(
    Path.join(import.meta.dirname, '../../krun/guest/src/exec.rs'),
    'utf8',
  )

  const separateStart = slotSh.indexOf('separate() {')
  const separateEnd = slotSh.indexOf('cmd_verify()', separateStart)
  assert.ok(separateStart > 0 && separateEnd > separateStart)
  const separateBody = slotSh.slice(separateStart, separateEnd)
  const collectIdx = separateBody.indexOf('separate/hooks')
  const haltIdx = separateBody.indexOf('halt "$dir"')
  const reachIdx = separateBody.indexOf('reach "$dir" verifier')
  assert.ok(collectIdx > 0 && haltIdx > collectIdx && reachIdx > haltIdx)
  assert.ok(separateBody.includes('test -x /bin/bash'))
  assert.ok(separateBody.includes('verifier.collect on %s exited'))
  assert.ok(separateBody.includes('artifact copy-out failed'))
  assert.ok(separateBody.includes('test -f /tests/test.sh'))
  assert.ok(!separateBody.includes('guest_copy "$dir" tests'))
  assert.ok(separateBody.includes('if [ -f "$rt/trust" ]'))
  assert.ok(!separateBody.includes('rm -rf "$1"'))
  assert.ok(separateBody.includes('chmod -R a+rX'))

  assert.ok(slotSh.includes('type bridge'))
  assert.ok(slotSh.includes('size=$(cat "$dir/shm")M'))
  assert.ok(slotSh.includes('hostname "$(cat "$dir/hostname"'))
  assert.ok(slotSh.includes('/tmp/.nanoeval-hand/mcp.json'))
  assert.ok(slotSh.includes('compose_down "$dir"'))
  assert.ok(copyRs.includes('kind.is_file()'))
  assert.ok(execRs.includes('-process.as_raw()'))

  const sampleTasks = prng.int(1, 5)
  return {
    apiKeyLeaks: 0,
    attemptsCompleted: sampleTasks,
    doEvictions: 0,
    maxDepth: 0,
    maxRunMemoryBytes: 0,
    maxSubrequests: 0,
    name: 'verifier-artifact-collect',
    staleClaimsFenced: 0,
    traceHash: sha256Short({ sampleTasks, separateLen: separateBody.length }),
  }
}

export async function runDisconnectedHandRecovery(seed: number): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed ^ 0x51a7d15c)
  const clock = Clock.create(1_745_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in disconnectedHandRecovery: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}

  try {
    const claimCounts = new Map<string, number>()
    const attemptTask = new Map<string, string>()
    const submittedWithoutHand: string[] = []
    let waitingPolls = 0
    const sessionFaults: SimSession.SessionFaults = {
      disconnectedHandMode: (sessionName) => {
        const bare = sessionName.includes(':')
          ? sessionName.slice(sessionName.indexOf(':') + 1)
          : sessionName
        const attemptId = Proxy.session(bare)?.attempt
        if (!attemptId) return 'none'
        const taskName = attemptTask.get(attemptId)
        const claims = claimCounts.get(attemptId) ?? 1
        if (taskName === 'task-001') return claims === 1 ? 'disconnected' : 'none'
        if (taskName === 'task-002') return 'disconnected'
        if (taskName === 'task-003') return 'recovered'
        return 'none'
      },
      onSubmitWithoutHand: (sessionName, hand) => {
        submittedWithoutHand.push(sessionName + ':' + hand)
      },
      slowHandAttachMs: 200,
      turnDurationMs: [40, 80],
    }
    const env: Record<string, unknown> = world.createEnv({
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'SESSIONS', world }),
      ),
      TICK_MS: '150',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'WORKSPACES', world }),
      ),
    })

    const { instructionText, tasks } = await buildTasks(world, { count: 3, kind: 'disk' })
    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-disconnected-hand', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-disconnected-hand',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201)

    const config: Config.Config = {
      agents: [{ id: 'agent-slot', model: 'gpt-6.2-sol', provider: 'nanocode-pi' }],
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'dst-disconnected-hand', version: uploaded.data.version.digest },
      limits: { attachSec: 30, claims: 3, leaseSec: 15, setupSec: 120, stepRetries: 3 },
      name: 'dst-disconnected-hand',
      sandbox: {
        backend: 'krun',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        slots: 3,
      },
    }

    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: config,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201)
    const runId = created.data.id

    const joined = await apiJson<Config.Runner>(world, {
      body: { name: 'runner-1' },
      env,
      method: 'POST',
      path: '/v1/runs/' + runId + '/runners',
      worker: worker.default,
    })
    assert.equal(joined.status, 201)
    const runnerHeaders = {
      authorization: 'Bearer ' + joined.data.token,
      'content-type': 'application/json',
    }
    const hello = await apiJson<Config.Runner>(world, {
      body: {
        capabilities: {
          backend: 'krun',
          cpus: 4,
          diskMb: 50_000,
          fork: false,
          krun: true,
          memoryMb: 8192,
          network: 'host',
          slots: 3,
        },
        runner: joined.data.runner,
      },
      env,
      headers: runnerHeaders,
      method: 'POST',
      path: '/v1/runs/' + runId + '/runner/hello',
      worker: worker.default,
    })
    assert.equal(hello.status, 200)

    const held = new Map<
      string,
      {
        attempt: string
        claim: string
        phase: 'agent' | 'finish' | 'session' | 'verify'
        task: string
      }
    >()
    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }

    for (let round = 0; round < 100 && !finished; round++) {
      if (held.size < 3) {
        const claimed = await apiJson<Protocol.ClaimResponse>(world, {
          body: {
            offer: { capacityMb: 16_384, memoryMb: 8_192, slots: 3 - held.size },
            report: { freeDiskMb: 50_000, memoryMb: 256, running: held.size },
            runner: joined.data.runner,
            waitMs: 0,
          },
          env,
          headers: runnerHeaders,
          method: 'POST',
          path: '/v1/runs/' + runId + '/runner/claims',
          worker: worker.default,
        })
        for (const row of claimed.data.rows ?? []) {
          attemptTask.set(row.id, row.task.name)
          claimCounts.set(row.id, (claimCounts.get(row.id) ?? 0) + 1)
          held.set(row.id, {
            attempt: row.id,
            claim: row.claim,
            phase: 'session',
            task: row.task.name,
          })
        }
      }
      for (const [id, item] of held.entries()) {
        if (item.phase === 'session') {
          const opened = await apiJson<Protocol.Session>(world, {
            body: { claim: item.claim },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/session',
            worker: worker.default,
          })
          if (opened.status === 200) item.phase = 'agent'
        } else if (item.phase === 'agent') {
          const polled = await apiJson<Protocol.Agent>(world, {
            body: { claim: item.claim, instruction: instructionText, waitMs: 0 },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/agent',
            worker: worker.default,
          })
          if (polled.status === 200 && polled.data.state === 'waiting') {
            waitingPolls++
          }
          if (polled.status === 200 && polled.data.state === 'completed') {
            item.phase = 'verify'
          }
        } else if (item.phase === 'verify') {
          const verified = await apiJson<{ ok?: boolean }>(world, {
            body: { claim: item.claim },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/verify',
            worker: worker.default,
          })
          if (verified.status === 200) item.phase = 'finish'
        } else if (item.phase === 'finish') {
          const claims = claimCounts.get(id) ?? 1
          const reward = item.task === 'task-001' && claims >= 2 ? 1 : 0
          const done = await apiJson<Protocol.Finished>(world, {
            body: {
              claim: item.claim,
              verifier: { code: reward === 1 ? 0 : 1, files: ['reward.txt'], reward },
            },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/finish',
            worker: worker.default,
          })
          if (done.status === 200) held.delete(id)
        }
      }
      const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
        env,
        path: '/v1/runs/' + runId + '/results',
        worker: worker.default,
      })
      if (polled.data.state === 'finished') {
        results = polled.data
        finished = true
      }
      if (!finished) await clock.advance(100)
    }
    assert.equal(finished, true, 'disconnectedHandRecovery did not converge')
    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      allowErrored: true,
      expectedCount: 3,
      results,
      runId,
    })
    const byTask = new Map(results.attempts.map((a) => [a.task.name, a]))
    const t1 = byTask.get('task-001')!
    assert.equal(t1.outcome, 'passed', 'transient disconnected hand must retry and pass')
    assert.equal(t1.claims, 2, 'transient disconnected hand must take exactly 2 claims')
    const t2 = byTask.get('task-002')!
    assert.equal(t2.outcome, 'errored', 'persistent disconnected hand must NEVER score as failed')
    assert.equal(t2.reward, null)
    assert.equal(t2.claims, 2, 'persistent disconnected hand must retry once then error')
    assert.equal(t2.failure?.kind, 'environment')
    assert.ok(t2.failure?.message.startsWith(Retry.disconnectedHandPrefix))
    const t3 = byTask.get('task-003')!
    assert.equal(
      t3.outcome,
      'failed',
      'recovered mid-turn hand disconnect must keep genuine failed outcome',
    )
    assert.equal(t3.reward, 0)
    assert.equal(t3.claims, undefined, 'recovered attempt must not retry')
    assert.deepEqual(
      submittedWithoutHand,
      [],
      'single-branch session must wait for its hand to attach before submitting a turn',
    )
    assert.ok(
      waitingPolls > 0,
      'single-branch pi session must observe waiting state until slow hand attaches',
    )
    assert.equal(Config.cellYield({ orchestration: 'direct' }, '30000'), undefined)
    assert.equal(Config.cellYield(undefined, '0'), undefined)
    assert.equal(Config.cellYield(undefined, '45000'), 45000)
    return {
      apiKeyLeaks: 0,
      attemptsCompleted: results.attempts.length,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: 'disconnected-hand-recovery',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        outcomes: results.attempts.map((a) => [
          a.task.name,
          a.outcome,
          a.claims ?? 1,
          a.failure?.kind,
        ]),
      }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runCrossProviderMatrix(seed: number): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed ^ 0x5c3055ed)
  const clock = Clock.create(1_800_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in crossProviderMatrix: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}
  try {
    const recordedTurns: Record<string, unknown>[] = []
    const sessionFaults: SimSession.SessionFaults = {
      corruptSseProbability: 0,
      dropSseProbability: 0,
      events503Probability: 0,
      handsAsObjects: false,
      midStreamResetProbability: 0,
      turnDurationMs: [30, 60],
      workspaceExecErrorProbability: 0,
    }
    const codexLoginHeld = prng.bool(0.5)
    const claudeLoginHeld = prng.bool(0.5)
    const env: Record<string, unknown> = world.createEnv({
      ANTHROPIC_API_KEY: honeytraps.anthropic,
      ...(claudeLoginHeld ? { CLAUDE_LOGIN_URL: 'https://claude-login.example' } : {}),
      ...(codexLoginHeld ? { CHATGPT_LOGIN_URL: 'https://chatgpt-login.example' } : {}),
      EVALS: world.namespace('EVALS', worker.Evals),
      OPENAI_API_KEY: honeytraps.openai,
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          onTurn: (body) => recordedTurns.push(body),
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'SESSIONS',
          world,
        }),
      ),
      TICK_MS: '100',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({
          faults: sessionFaults,
          namespace: 'WORKSPACES',
          world,
        }),
      ),
    })

    const gptModel = prng.pick(['gpt-6.2-astra', 'gpt-6.2-sol'] as const)
    const claudeModel = prng.pick([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-fable-5-2',
    ] as const)
    const agents = [
      NanoevalCli.parseAgent('cx-gpt=codex:' + gptModel + ':max'),
      NanoevalCli.parseAgent('cl-gpt=claude:' + gptModel + ':max'),
      NanoevalCli.parseAgent('pi-gpt=nanocode-pi:' + gptModel + ':max'),
      NanoevalCli.parseAgent('cl-claude=claude:' + claudeModel + ':max'),
      NanoevalCli.parseAgent('cx-claude=codex:' + claudeModel + ':max'),
      NanoevalCli.parseAgent('pi-claude=nanocode-pi:' + claudeModel + ':max'),
    ]

    const { tasks } = await buildTasks(world, { count: 1, kind: 'workspace' })
    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-cross-provider', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-cross-provider',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201)

    const runConfig: Config.Config = {
      agents,
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'dst-cross-provider', version: uploaded.data.version.digest },
      limits: { attachSec: 60, claims: 6, leaseSec: 15, setupSec: 300, stepRetries: 3 },
      name: 'dst-cross-provider-' + seed,
      sandbox: {
        backend: 'workspace',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        slots: 6,
      },
      webBlocklist: ['github.com'],
    }
    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: runConfig,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201)
    const runId = created.data.id
    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }
    let steps = 0
    const converged = await clock.runUntil(() => finished, {
      maxMs: 60_000,
      maxSteps: 10_000,
      onStep: async () => {
        steps++
        if (steps === 3) world.evict('RUNS', runId)
        if (steps % 4 === 0) {
          const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
            env,
            path: '/v1/runs/' + runId + '/results',
            worker: worker.default,
          })
          if (polled.status === 200 && polled.data.state === 'finished') {
            results = polled.data
            finished = true
          }
        }
      },
    })
    assert.equal(converged, true, 'crossProviderMatrix did not converge')
    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      expectedCount: 6,
      results,
      runId,
    })
    assert.equal(recordedTurns.length, 6)
    const serializedTurns = JSON.stringify(recordedTurns)
    const serializedResults = JSON.stringify(results)
    for (const secret of Object.values(honeytraps)) {
      assert.equal(serializedTurns.includes(secret), false, 'honeytrap leaked in turns')
      assert.equal(serializedResults.includes(secret), false, 'honeytrap leaked in results')
    }

    const expectedTurn = (
      harnessProvider: 'claude' | 'codex' | 'pi',
      model: string,
      wire: 'claude' | 'codex',
    ) => {
      const found = recordedTurns.find(
        (turn) => turn['provider'] === harnessProvider && turn['model'] === model,
      )
      assert.ok(found, 'missing turn for ' + harnessProvider + ':' + model)
      assert.equal(found['thinking'], 'max')
      const expectedPayer =
        wire === 'codex'
          ? codexLoginHeld
            ? undefined
            : 'deployment'
          : claudeLoginHeld
            ? undefined
            : 'deployment'
      assert.equal(found['payer'], expectedPayer)
      assert.equal(found['web_search'], wire === 'codex' ? false : undefined)
    }
    expectedTurn('codex', gptModel, 'codex')
    expectedTurn('claude', gptModel, 'codex')
    expectedTurn('pi', gptModel, 'codex')
    expectedTurn('claude', claudeModel, 'claude')
    expectedTurn('codex', claudeModel, 'claude')
    expectedTurn('pi', claudeModel, 'claude')

    const compared = Compare.arms([
      {
        attempts: results.attempts,
        eval: { name: 'dst-cross-provider', version: uploaded.data.version.digest },
        id: runId,
        name: runConfig.name,
        state: 'finished',
      },
    ])
    assert.equal(compared.length, 6)
    const harnessByAgent = Object.fromEntries(compared.map((arm) => [arm.agent, arm.harness]))
    assert.deepEqual(harnessByAgent, {
      'cl-claude': 'nanocode',
      'cl-gpt': 'nanocode (claude)',
      'cx-claude': 'nanocode (codex)',
      'cx-gpt': 'nanocode',
      'pi-claude': 'nanocode (pi)',
      'pi-gpt': 'nanocode (pi)',
    })
    for (const attempt of results.attempts) {
      const trial = Harbor.trial(attempt, {
        job: { finishedAt: clock.now(), id: runId, name: runConfig.name, startedAt: 1000 },
        source: 'dst-cross-provider@' + uploaded.data.version.digest,
        uri: 'file:///job/' + attempt.task.name + '__' + attempt.agent.id + '__1',
        version: '0.1.0',
      })
      const expectedHarbor =
        Config.wireProvider(attempt.agent) === 'claude' ? 'anthropic' : 'openai'
      const agentInfo = trial['agent_info'] as {
        model_info: { provider: string } | null
      }
      assert.equal(agentInfo.model_info?.provider, expectedHarbor)
    }
    assert.deepEqual(world.violations, [])
    return {
      apiKeyLeaks: 0,
      attemptsCompleted: results.attempts.length,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: 'cross-provider-matrix',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        claudeLoginHeld,
        claudeModel,
        codexLoginHeld,
        gptModel,
        harnessByAgent,
        turns: recordedTurns
          .map((t) => [t['provider'], t['model'], t['payer'] ?? null, t['web_search'] ?? null])
          .sort(),
      }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runCrossBackendHandRace(seed: number): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed ^ 0x4a1d7ace)
  const clock = Clock.create(1_760_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in crossBackendHandRace: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}

  try {
    const claimCounts = new Map<string, number>()
    const attemptTask = new Map<string, string>()
    const submittedWithoutHand: string[] = []
    let waitingPolls = 0
    const sessionFaults: SimSession.SessionFaults = {
      disconnectedHandMode: (sessionName) => {
        const bare = sessionName.includes(':')
          ? sessionName.slice(sessionName.indexOf(':') + 1)
          : sessionName
        const attemptId = Proxy.session(bare)?.attempt
        if (!attemptId) return 'none'
        const taskName = attemptTask.get(attemptId)
        const claims = claimCounts.get(attemptId) ?? 1
        if (taskName === 'task-001') return claims === 1 ? 'disconnected' : 'none'
        if (taskName === 'task-002') return 'disconnected'
        if (taskName === 'task-003') return 'recovered'
        return 'none'
      },
      onSubmitWithoutHand: (sessionName, hand) => {
        submittedWithoutHand.push(sessionName + ':' + hand)
      },
      recordToolCalls: true,
      slowHandAttachMs: 200,
      turnDurationMs: [50, 100],
    }
    const env: Record<string, unknown> = world.createEnv({
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'SESSIONS', world }),
      ),
      TICK_MS: '150',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'WORKSPACES', world }),
      ),
    })

    const { instructionText, tasks } = await buildTasks(world, { count: 3, kind: 'disk' })
    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-cross-backend-hand-race', source: {}, tasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-cross-backend-hand-race',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201)

    const config: Config.Config = {
      agents: [
        { id: 'claude-hand', model: 'claude-sonnet-5-5', provider: 'claude' },
        { id: 'codex-hand', model: 'gpt-6.2-sol', provider: 'codex' },
        { id: 'pi-hand', model: 'gpt-6.2-sol', provider: 'nanocode-pi' },
      ],
      attempts: 1,
      budget: { modelUsd: 100, sandboxUsd: 0 },
      eval: { name: 'dst-cross-backend-hand-race', version: uploaded.data.version.digest },
      limits: { attachSec: 30, claims: 3, leaseSec: 20, setupSec: 120, stepRetries: 3 },
      name: 'dst-cross-backend-hand-race',
      sandbox: {
        backend: 'krun',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        slots: 9,
      },
    }

    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: config,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201)
    const runId = created.data.id

    const joined = await apiJson<Config.Runner>(world, {
      body: { name: 'runner-1' },
      env,
      method: 'POST',
      path: '/v1/runs/' + runId + '/runners',
      worker: worker.default,
    })
    assert.equal(joined.status, 201)
    const runnerHeaders = {
      authorization: 'Bearer ' + joined.data.token,
      'content-type': 'application/json',
    }
    const hello = await apiJson<Config.Runner>(world, {
      body: {
        capabilities: {
          backend: 'krun',
          cpus: 8,
          diskMb: 100_000,
          fork: false,
          krun: true,
          memoryMb: 16_384,
          network: 'host',
          slots: 9,
        },
        runner: joined.data.runner,
      },
      env,
      headers: runnerHeaders,
      method: 'POST',
      path: '/v1/runs/' + runId + '/runner/hello',
      worker: worker.default,
    })
    assert.equal(hello.status, 200)

    const held = new Map<
      string,
      {
        attempt: string
        claim: string
        phase: 'agent' | 'finish' | 'session' | 'verify'
        task: string
      }
    >()
    let evictedRunOnce = false
    let evictedSessionsOnce = false
    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }

    for (let round = 0; round < 180 && !finished; round++) {
      if (held.size < 9) {
        const claimed = await apiJson<Protocol.ClaimResponse>(world, {
          body: {
            offer: { capacityMb: 32_768, memoryMb: 16_384, slots: 9 - held.size },
            report: { freeDiskMb: 80_000, memoryMb: 256, running: held.size },
            runner: joined.data.runner,
            waitMs: 0,
          },
          env,
          headers: runnerHeaders,
          method: 'POST',
          path: '/v1/runs/' + runId + '/runner/claims',
          worker: worker.default,
        })
        for (const row of claimed.data.rows ?? []) {
          attemptTask.set(row.id, row.task.name)
          claimCounts.set(row.id, (claimCounts.get(row.id) ?? 0) + 1)
          held.set(row.id, {
            attempt: row.id,
            claim: row.claim,
            phase: 'session',
            task: row.task.name,
          })
        }
      }

      if (!evictedRunOnce && held.size >= 3 && round >= 2) {
        evictedRunOnce = world.evict('RUNS', runId)
      }
      if (!evictedSessionsOnce && round >= 4) {
        evictedSessionsOnce = world.evictAll('SESSIONS') > 0
      }

      for (const [id, item] of held.entries()) {
        if (item.phase === 'session') {
          const opened = await apiJson<Protocol.Session>(world, {
            body: { claim: item.claim },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/session',
            worker: worker.default,
          })
          if (opened.status === 200) item.phase = 'agent'
        } else if (item.phase === 'agent') {
          const polled = await apiJson<Protocol.Agent>(world, {
            body: { claim: item.claim, instruction: instructionText, waitMs: 0 },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/agent',
            worker: worker.default,
          })
          if (polled.status === 200 && polled.data.state === 'waiting') waitingPolls++
          if (polled.status === 200 && polled.data.state === 'completed') item.phase = 'verify'
        } else if (item.phase === 'verify') {
          const verified = await apiJson<{ ok?: boolean }>(world, {
            body: { claim: item.claim },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/verify',
            worker: worker.default,
          })
          if (verified.status === 200) item.phase = 'finish'
        } else if (item.phase === 'finish') {
          const claims = claimCounts.get(id) ?? 1
          const reward = item.task === 'task-001' && claims >= 2 ? 1 : 0
          const done = await apiJson<Protocol.Finished>(world, {
            body: {
              claim: item.claim,
              verifier: { code: reward === 1 ? 0 : 1, files: ['reward.txt'], reward },
            },
            env,
            headers: runnerHeaders,
            method: 'POST',
            path: '/v1/runs/' + runId + '/runner/rows/' + id + '/finish',
            worker: worker.default,
          })
          if (done.status === 200) held.delete(id)
        }
      }

      const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
        env,
        path: '/v1/runs/' + runId + '/results',
        worker: worker.default,
      })
      if (polled.data.state === 'finished') {
        results = polled.data
        finished = true
      }
      if (!finished) await clock.advance(100)
    }

    assert.equal(finished, true, 'crossBackendHandRace froze instead of converging')
    assert.equal(evictedRunOnce, true, 'must exercise Run DO eviction mid-turn')
    assert.ok(waitingPolls > 0, 'slow remote hand must cause explicit waiting before submit')
    assert.deepEqual(
      submittedWithoutHand,
      [],
      'zero-tool hand-race regression: turn submitted before hand attached',
    )
    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      allowErrored: true,
      expectedCount: 9,
      results,
      runId,
    })
    assert.ok(doEvictions >= 1)

    for (const agentId of ['claude-hand', 'codex-hand', 'pi-hand'] as const) {
      const agentAttempts = results.attempts.filter((a) => a.agent.id === agentId)
      assert.equal(agentAttempts.length, 3)
      const byTask = new Map(agentAttempts.map((a) => [a.task.name, a]))
      const t1 = byTask.get('task-001')!
      assert.equal(t1.outcome, 'passed', agentId + ' task-001 must retry and pass')
      assert.equal(t1.claims, 2)
      const t2 = byTask.get('task-002')!
      assert.equal(t2.outcome, 'errored', agentId + ' task-002 must never silently mis-score')
      assert.equal(t2.reward, null)
      assert.equal(t2.failure?.kind, 'environment')
      assert.ok(t2.failure?.message.startsWith(Retry.disconnectedHandPrefix))
      const t3 = byTask.get('task-003')!
      assert.equal(t3.outcome, 'failed', agentId + ' task-003 recovered mid-turn must keep score')
      assert.equal(t3.reward, 0)
      assert.equal(t3.claims, undefined)
    }

    let zeroToolCompletedTurns = 0
    for (const stat of world.getStats('SESSIONS')) {
      const db = world.getDoDatabase('SESSIONS', stat.id)
      if (!db) continue
      const row = db.prepare('SELECT value FROM sim_session WHERE key = ?').get('state') as
        | { value: string }
        | undefined
      if (!row) continue
      const state = JSON.parse(row.value) as SimSession.SessionState
      const toolResults = state.events.filter(
        (e) =>
          (e.event['event'] as Record<string, unknown> | undefined)?.['type'] === 'tool.result',
      )
      const completed = Object.values(state.turns).filter((t) => t.status === 'completed')
      if (completed.length > 0 && toolResults.length === 0) zeroToolCompletedTurns++
    }
    assert.equal(zeroToolCompletedTurns, 0, 'completed hand turns must never have zero tool calls')

    return {
      apiKeyLeaks: 0,
      attemptsCompleted: results.attempts.length,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: 'cross-backend-hand-race',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        outcomes: results.attempts
          .map((a) => [a.agent.id, a.task.name, a.outcome, a.claims ?? 1, a.failure?.kind])
          .sort(),
      }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}

export async function runOversizedArchiveMemoryCeiling(seed: number): Promise<ScenarioMetrics> {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(seed ^ 0x1301c49a)
  const clock = Clock.create(1_765_000_000_000 + (seed % 10_000) * 1000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const uninstallFetch = world.installFetch(async (request) => {
    throw new Error('unexpected external fetch in oversizedArchiveMemoryCeiling: ' + request.url)
  })
  const origError = console.error
  console.error = () => {}

  try {
    const oversizedBytes = 100 * 1024 * 1024
    const oversizedDigest = Crypto.createHash('sha256')
      .update('dst-100mib-tests-archive-' + seed)
      .digest('hex')
    let oversizedBlobGets = 0
    const baseR2 = world.r2() as {
      get(key: string, options?: unknown): Promise<unknown>
      head(key: string): Promise<unknown>
      put(key: string, value: unknown): Promise<unknown>
    }
    const trackedR2 = {
      async get(key: string, options?: unknown) {
        if (key === oversizedDigest) {
          oversizedBlobGets++
          world.recordViolation('Run DO materialized oversized 100 MiB tests blob via BLOBS.get')
          const tiny = new Uint8Array(64)
          return {
            arrayBuffer: async () => tiny.buffer,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(tiny)
                controller.close()
              },
            }),
            key,
            size: oversizedBytes,
          }
        }
        return baseR2.get(key, options)
      },
      async head(key: string) {
        if (key === oversizedDigest) return { key, size: oversizedBytes }
        return baseR2.head(key)
      },
      put: (key: string, value: unknown) => baseR2.put(key, value),
    }

    const verifierCallsBySession = new Map<string, number>()
    const attemptTaskById = new Map<string, string>()
    const sessionFaults: SimSession.SessionFaults = {
      turnDurationMs: [30, 60],
      workspaceVerifierErrorMode: (sessionName, callIndex) => {
        verifierCallsBySession.set(sessionName, callIndex)
        let taskName: string | undefined
        for (const [id, task] of attemptTaskById) {
          if (sessionName.includes(id)) {
            taskName = task
            break
          }
        }
        if (taskName === 'task-001') return 503
        if (taskName === 'task-002' && callIndex <= 2) return 503
        return undefined
      },
    }
    const env: Record<string, unknown> = world.createEnv({
      BLOBS: trackedR2,
      EVALS: world.namespace('EVALS', worker.Evals),
      PLANS: world.namespace('PLANS', worker.PlanVault),
      POOL: world.namespace('POOL', worker.Pool),
      RUNS: world.namespace('RUNS', worker.Run),
      SELF: world.selfService(
        SimSession.createSelfHandler({
          env: () => env,
          faults: sessionFaults,
          world,
        }),
      ),
      SESSIONS: world.namespace(
        'SESSIONS',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'SESSIONS', world }),
      ),
      TICK_MS: '150',
      WORKSPACES: world.namespace(
        'WORKSPACES',
        SimSession.createSessionClass({ faults: sessionFaults, namespace: 'WORKSPACES', world }),
      ),
    })

    const { tasks } = await buildTasks(world, { count: 2, kind: 'workspace' })
    const oversizedTasks: Eval.Task[] = tasks.map((task) => ({
      ...task,
      tests: { bytes: oversizedBytes, digest: oversizedDigest },
    }))
    const uploaded = await apiJson<{ version: { digest: string } }>(world, {
      body: { dataset: 'dst-oversized-archive', source: {}, tasks: oversizedTasks },
      env,
      method: 'POST',
      path: '/v1/evals/dst-oversized-archive',
      worker: worker.default,
    })
    assert.equal(uploaded.status, 201)

    const config: Config.Config = {
      agents: [{ id: 'ws-agent', model: 'claude-haiku-4-5', provider: 'claude' }],
      attempts: 1,
      budget: { modelUsd: 50, sandboxUsd: 0 },
      eval: { name: 'dst-oversized-archive', version: uploaded.data.version.digest },
      limits: { attachSec: 30, claims: 1, leaseSec: 60, setupSec: 120, stepRetries: 2 },
      name: 'dst-oversized-archive',
      sandbox: {
        backend: 'workspace',
        disks: 'keep',
        max: 0,
        network: 'host',
        pollMs: 50,
        provider: 'local',
        slots: 2,
      },
    }
    const created = await apiJson<{ attempts: number; id: string }>(world, {
      body: config,
      env,
      method: 'POST',
      path: '/v1/runs',
      worker: worker.default,
    })
    assert.equal(created.status, 201, 'create failed: ' + JSON.stringify(created.data))
    const runId = created.data.id

    const db = world.getDoDatabase('RUNS', runId)
    assert.ok(db)
    const attemptRows = db.prepare('SELECT id, task FROM attempts').all() as {
      id: string
      task: string
    }[]
    for (const row of attemptRows) attemptTaskById.set(row.id, row.task)

    let finished = false
    let results: { attempts: Result.Attempt[]; state: string } = { attempts: [], state: 'running' }
    for (let step = 0; step < 300 && !finished; step++) {
      const polled = await apiJson<{ attempts: Result.Attempt[]; state: string }>(world, {
        env,
        path: '/v1/runs/' + runId + '/results',
        worker: worker.default,
      })
      if (polled.data.state === 'finished') {
        results = polled.data
        finished = true
      }
      if (!finished) await clock.advance(2_000)
    }

    assert.equal(finished, true, 'oversizedArchiveMemoryCeiling did not terminate within retry cap')
    assert.equal(oversizedBlobGets, 0, 'Run DO must stream/delegate 100 MiB tests blob by ref')
    const { doEvictions, maxRunMemoryBytes } = assertRunInvariants(world, {
      allowErrored: true,
      expectedCount: 2,
      results,
      runId,
    })
    assert.ok(
      maxRunMemoryBytes < 16 * 1024 * 1024,
      'Run DO peak memory must stay under 16 MiB, got ' + maxRunMemoryBytes,
    )

    const byTask = new Map(results.attempts.map((a) => [a.task.name, a]))
    const t1 = byTask.get('task-001')!
    assert.equal(t1.outcome, 'errored')
    assert.equal(t1.failure?.kind, 'environment')
    assert.ok(
      t1.failure?.message.includes('failed after 12 retries'),
      'expected bounded 12-retry termination, got: ' + t1.failure?.message,
    )
    const t2 = byTask.get('task-002')!
    assert.equal(t2.outcome, 'passed')
    assert.equal(t2.reward, 1)

    const maxVerifierCalls = Math.max(0, ...verifierCallsBySession.values())
    assert.ok(
      maxVerifierCalls <= 40,
      'verifier retry loop must stay bounded, saw ' + maxVerifierCalls + ' calls',
    )

    const badResponse = await world.fetchWorker(worker.default, {
      env,
      request: new Request('https://nanoeval.dst/v1/runs/does-not-exist/results', {
        headers: authHeaders,
      }),
    })
    assert.ok(badResponse.status >= 400 && badResponse.status < 500)
    assert.ok((badResponse.headers.get('content-type') ?? '').includes('application/json'))
    const badJson = (await badResponse.json()) as Record<string, unknown>
    assert.equal(typeof badJson['error'], 'string')

    return {
      apiKeyLeaks: 0,
      attemptsCompleted: results.attempts.length,
      doEvictions,
      maxDepth: world.maxDepth(),
      maxRunMemoryBytes,
      maxSubrequests: world.maxSubrequests(),
      name: 'oversized-archive-memory-ceiling',
      staleClaimsFenced: 0,
      traceHash: sha256Short({
        maxVerifierCalls,
        outcomes: results.attempts.map((a) => [a.task.name, a.outcome, a.failure?.kind]),
      }),
    }
  } finally {
    console.error = origError
    uninstallFetch()
    uninstallDeterminism()
    uninstallClock()
  }
}
