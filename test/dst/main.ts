import * as Crypto from 'node:crypto'
import * as Os from 'node:os'
import * as WorkerThreads from 'node:worker_threads'
import * as Scenarios from './Scenarios.ts'

type Options = {
  jobs?: number
  scale: boolean
  scenario?: string
  seed?: number
  seeds: number
  verbose: boolean
}

type WorkerInput = {
  scaleSeeds: number[]
  scenario?: string
  seeds: number[]
  verbose: boolean
}

type Aggregate = {
  counts: Record<string, number>
  maxDepth: number
  maxRunMemoryBytes: number
  maxSubrequests: number
  totalApiKeyLeaks: number
  totalAttempts: number
  totalEvictions: number
  totalStaleFenced: number
  traces: Array<{ hash: string; scenario: string; seed: number }>
}

function emptyAggregate(): Aggregate {
  return {
    counts: {},
    maxDepth: 0,
    maxRunMemoryBytes: 0,
    maxSubrequests: 0,
    totalApiKeyLeaks: 0,
    totalAttempts: 0,
    totalEvictions: 0,
    totalStaleFenced: 0,
    traces: [],
  }
}

function mergeAggregate(target: Aggregate, source: Aggregate): void {
  for (const [name, count] of Object.entries(source.counts)) {
    target.counts[name] = (target.counts[name] ?? 0) + count
  }
  target.maxDepth = Math.max(target.maxDepth, source.maxDepth)
  target.maxRunMemoryBytes = Math.max(target.maxRunMemoryBytes, source.maxRunMemoryBytes)
  target.maxSubrequests = Math.max(target.maxSubrequests, source.maxSubrequests)
  target.totalApiKeyLeaks += source.totalApiKeyLeaks
  target.totalAttempts += source.totalAttempts
  target.totalEvictions += source.totalEvictions
  target.totalStaleFenced += source.totalStaleFenced
  target.traces.push(...source.traces)
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { scale: false, seeds: 50, verbose: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--seeds') {
      const value = Number(argv[++index])
      if (!Number.isInteger(value) || value < 1)
        throw new Error('--seeds must be a positive integer')
      options.seeds = value
    } else if (arg === '--seed') {
      const value = Number(argv[++index])
      if (!Number.isInteger(value) || value < 0)
        throw new Error('--seed must be a non-negative integer')
      options.seed = value
    } else if (arg === '--jobs') {
      const value = Number(argv[++index])
      if (!Number.isInteger(value) || value < 1)
        throw new Error('--jobs must be a positive integer')
      options.jobs = value
    } else if (arg === '--scenario') {
      options.scenario = argv[++index]
    } else if (arg === '--scale') {
      options.scale = true
    } else if (arg === '--verbose') {
      options.verbose = true
    } else {
      throw new Error('unknown option: ' + arg)
    }
  }
  return options
}

async function runBatch(input: WorkerInput): Promise<Aggregate> {
  const scaleSet = new Set(input.scaleSeeds)
  const aggregate = emptyAggregate()

  const runOne = async (
    name: string,
    seed: number,
    fn: () => Promise<Scenarios.ScenarioMetrics>,
  ): Promise<void> => {
    if (input.scenario && input.scenario !== name) return
    try {
      const metrics = await fn()
      aggregate.counts[name] = (aggregate.counts[name] ?? 0) + 1
      aggregate.maxDepth = Math.max(aggregate.maxDepth, metrics.maxDepth)
      aggregate.maxRunMemoryBytes = Math.max(aggregate.maxRunMemoryBytes, metrics.maxRunMemoryBytes)
      aggregate.maxSubrequests = Math.max(aggregate.maxSubrequests, metrics.maxSubrequests)
      aggregate.totalAttempts += metrics.attemptsCompleted
      aggregate.totalEvictions += metrics.doEvictions
      aggregate.totalStaleFenced += metrics.staleClaimsFenced
      aggregate.totalApiKeyLeaks += metrics.apiKeyLeaks
      aggregate.traces.push({ hash: metrics.traceHash, scenario: name, seed })
      if (input.verbose) {
        console.log(
          'pass seed=' +
            seed +
            ' scenario=' +
            name +
            ' attempts=' +
            metrics.attemptsCompleted +
            ' maxSubreq=' +
            metrics.maxSubrequests +
            ' maxDepth=' +
            metrics.maxDepth +
            ' trace=' +
            metrics.traceHash,
        )
      }
    } catch (error) {
      const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
      throw new Error(
        'DST FAILURE seed=' +
          seed +
          ' scenario=' +
          name +
          ' (reproduce: npm run dst -- --seed ' +
          seed +
          ' --scenario ' +
          name +
          ')\n' +
          text,
      )
    }
  }

  for (const seed of input.seeds) {
    await runOne('workspace-storm', seed, () => Scenarios.runWorkspaceStorm(seed))
    if (input.scenario === 'workspace-all-at-once' || scaleSet.has(seed) || seed % 10 === 0) {
      await runOne('workspace-all-at-once', seed, () => Scenarios.runWorkspaceAllAtOnce(seed))
    }
    await runOne('runner-chaos', seed, () => Scenarios.runRunnerChaos(seed))
    await runOne('relay-chaos', seed, () => Scenarios.runRelayChaos(seed))
    await runOne('planvault-auth', seed, () => Scenarios.runPlanVaultAuth(seed))
    await runOne('worker-do-isolation', seed, () => Scenarios.runWorkerDoIsolation(seed))
    await runOne('compose-mcp-scheduling', seed, () => Scenarios.runComposeMcpScheduling(seed))
    await runOne('launch-config-parity', seed, () => Scenarios.runLaunchConfigParity(seed))
    await runOne('verifier-artifact-collect', seed, () =>
      Scenarios.runVerifierArtifactCollect(seed),
    )
    await runOne('disconnected-hand-recovery', seed, () =>
      Scenarios.runDisconnectedHandRecovery(seed),
    )
    await runOne('harness-bisect', seed, () => Scenarios.runHarnessBisect(seed))
    await runOne('cross-provider-matrix', seed, () => Scenarios.runCrossProviderMatrix(seed))
    await runOne('cross-backend-hand-race', seed, () => Scenarios.runCrossBackendHandRace(seed))
    await runOne('oversized-archive-memory-ceiling', seed, () =>
      Scenarios.runOversizedArchiveMemoryCeiling(seed),
    )
    if (scaleSet.has(seed)) {
      await runOne('scale-200', seed, () => Scenarios.runScale200(seed))
    }
  }
  return aggregate
}

function runWorker(input: WorkerInput): Promise<Aggregate> {
  return new Promise((resolve, reject) => {
    const worker = new WorkerThreads.Worker(new URL(import.meta.url), { workerData: input })
    let resolved: Aggregate | undefined
    worker.on('message', (message: { aggregate?: Aggregate; error?: string }) => {
      if (message.error) reject(new Error(message.error))
      else resolved = message.aggregate
    })
    worker.on('error', reject)
    worker.on('exit', (code) => {
      if (resolved) resolve(resolved)
      else if (code !== 0) reject(new Error('DST worker exited with code ' + code))
      else reject(new Error('DST worker exited without result'))
    })
  })
}

async function main(): Promise<void> {
  if (!WorkerThreads.isMainThread) {
    try {
      const aggregate = await runBatch(WorkerThreads.workerData as WorkerInput)
      WorkerThreads.parentPort?.postMessage({ aggregate })
    } catch (error) {
      WorkerThreads.parentPort?.postMessage({
        error: error instanceof Error ? error.message : String(error),
      })
      process.exitCode = 1
    }
    return
  }

  const options = parseArgs(process.argv.slice(2))
  const seedList =
    options.seed !== undefined
      ? [options.seed]
      : Array.from({ length: options.seeds }, (_, index) => index + 1)
  const scaleSeeds = options.scale ? seedList : [seedList[0]!]
  const workers =
    options.jobs ??
    (seedList.length <= 1 ? 1 : Math.min(Os.availableParallelism(), 4, seedList.length))

  const aggregate = emptyAggregate()
  try {
    if (workers <= 1) {
      mergeAggregate(
        aggregate,
        await runBatch({
          scaleSeeds,
          ...(options.scenario ? { scenario: options.scenario } : {}),
          seeds: seedList,
          verbose: options.verbose,
        }),
      )
    } else {
      const chunks: number[][] = Array.from({ length: workers }, () => [])
      for (let index = 0; index < seedList.length; index++) {
        chunks[index % workers]!.push(seedList[index]!)
      }
      const results = await Promise.all(
        chunks
          .filter((chunk) => chunk.length > 0)
          .map((chunk) =>
            runWorker({
              scaleSeeds,
              ...(options.scenario ? { scenario: options.scenario } : {}),
              seeds: chunk,
              verbose: options.verbose,
            }),
          ),
      )
      for (const part of results) mergeAggregate(aggregate, part)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }

  const summary = Object.entries(aggregate.counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => name + '=' + count)
    .join(' ')
  const traceDigest = Crypto.createHash('sha256')
    .update(
      JSON.stringify(
        aggregate.traces.sort((a, b) => a.seed - b.seed || a.scenario.localeCompare(b.scenario)),
      ),
    )
    .digest('hex')
    .slice(0, 16)
  console.log(
    'DST passed: ' +
      seedList.length +
      ' seed(s) (' +
      workers +
      ' worker' +
      (workers === 1 ? '' : 's') +
      ') | ' +
      summary +
      ' | attempts=' +
      aggregate.totalAttempts +
      ' | staleFenced=' +
      aggregate.totalStaleFenced +
      ' | doEvictions=' +
      aggregate.totalEvictions +
      ' | apiKeyLeaks=' +
      aggregate.totalApiKeyLeaks +
      ' | maxRunMemMiB=' +
      (aggregate.maxRunMemoryBytes / (1024 * 1024)).toFixed(2) +
      ' | maxSubreq=' +
      aggregate.maxSubrequests +
      ' | maxDepth=' +
      aggregate.maxDepth +
      ' | trace=' +
      traceDigest,
  )
}

await main()
