import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Config from '../src/Config.ts'

const agents: Config.Agent[] = [
  { id: 'cx', model: 'gpt-6-luna', provider: 'codex-cli', thinking: 'high' },
  { id: 'nanox', model: 'gpt-6-luna', provider: 'codex', thinking: 'high' },
]

test('a rerun keeps every agent of its run, or only the agents it names', () => {
  assert.deepEqual(Config.rerunAgents(agents, []), agents)
  assert.deepEqual(Config.rerunAgents(agents, ['nanox']), [agents[1]])
  assert.deepEqual(Config.rerunAgents(agents, ['nanox', 'cx']), agents)
  assert.throws(
    () => Config.rerunAgents(agents, ['nano', 'cx']),
    (error: unknown) =>
      error instanceof Config.InvalidError && /has no agent nano to rerun/.test(error.message),
  )
})

test('a run whose sandboxes are leased removes the disks it unpacked by default', () => {
  assert.equal(Config.disks('local'), 'keep')
  assert.equal(Config.disks('gateway'), 'remove')
  assert.equal(Config.disks('e2b'), 'remove')
})

test('the funding of the key is a deposit above zero, a top-up of at least zero, or both', () => {
  const config = (key: unknown) => ({
    agents,
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'samples' },
    ...(key === undefined ? {} : { key }),
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
    name: 'funded',
    sandbox: {
      backend: 'krun',
      disks: 'keep',
      max: 0,
      network: 'private',
      pollMs: 250,
      provider: 'local',
      slots: 4,
    },
  })
  assert.equal(Config.parse(config(undefined)).key, undefined)
  assert.equal(Config.parse(config(undefined)).sandbox.slots, 4)
  const derived = config(undefined)
  assert.equal(
    Config.parse({ ...derived, sandbox: { ...derived.sandbox, slots: undefined } }).sandbox.slots,
    undefined,
    'a run may name no slot count: each runner then takes its own',
  )
  assert.throws(
    () => Config.parse({ ...derived, sandbox: { ...derived.sandbox, slots: 0 } }),
    /sandbox.slots/,
  )
  const bound = (cpusPerThread: unknown) =>
    Config.parse({ ...derived, sandbox: { ...derived.sandbox, cpusPerThread } }).sandbox
      .cpusPerThread
  assert.equal(
    bound(undefined),
    undefined,
    'a run names no bound: a runner takes one vCPU a thread',
  )
  assert.equal(bound(2), 2)
  assert.equal(bound(1.5), 1.5)
  assert.equal(bound(null), null, 'null counts no vCPUs: rows by slots and memory alone')
  for (const refused of [0, -1, '2', true])
    assert.throws(() => bound(refused), /sandbox.cpusPerThread/)
  assert.deepEqual(Config.parse(config({ deposit: 5, topUp: 0 })).key, { deposit: 5, topUp: 0 })
  assert.deepEqual(Config.parse(config({ topUp: 2 })).key, { topUp: 2 })
  for (const key of [{}, { deposit: 0 }, { topUp: -1 }, { deposit: '5' }, null])
    assert.throws(() => Config.parse(config(key)), /key holds a deposit/)
})

test('a run may bound the time of the agent in every row: the smaller of the task and the run', () => {
  const config = (limits: Record<string, unknown>) => ({
    agents,
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'samples' },
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3, ...limits },
    name: 'bounded',
    sandbox: {
      backend: 'krun',
      disks: 'keep',
      max: 0,
      network: 'private',
      pollMs: 250,
      provider: 'local',
    },
  })
  assert.equal(Config.parse(config({})).limits.agentMaxSec, undefined)
  assert.equal('agentMaxSec' in Config.parse(config({})).limits, false)
  assert.equal(Config.parse(config({ agentMaxSec: 600 })).limits.agentMaxSec, 600)
  for (const agentMaxSec of [0, -1, 1.5, '600', null])
    assert.throws(() => Config.parse(config({ agentMaxSec })), /limits.agentMaxSec/)
  assert.equal('noDeadline' in Config.parse(config({})).limits, false)
  assert.equal('noDeadline' in Config.parse(config({ noDeadline: false })).limits, false)
  assert.equal(Config.parse(config({ noDeadline: true })).limits.noDeadline, true)
  for (const noDeadline of [0, 'yes', null])
    assert.throws(() => Config.parse(config({ noDeadline })), /limits.noDeadline/)

  const task = { agent: { timeoutSec: 1800 }, verifier: { env: {}, timeoutSec: 900 } }
  const short = { agent: { timeoutSec: 300 }, verifier: { env: {}, timeoutSec: 900 } }
  assert.equal(Config.bounded({}, task), task, 'a run that names no limit hands the task on')
  assert.equal(
    Config.bounded({ agentMaxSec: 600 }, short),
    short,
    'a task under the limit is itself',
  )
  assert.equal(Config.bounded({ agentMaxSec: 300 }, short), short)
  assert.deepEqual(Config.bounded({ agentMaxSec: 600 }, task), {
    agent: { timeoutSec: 600 },
    verifier: { env: {}, timeoutSec: 900 },
  })
  assert.equal(task.agent.timeoutSec, 1800, 'the task is not changed')
  const limits = { agentMaxSec: 600, setupSec: 600 }
  assert.equal(Config.rowSec(limits, Config.bounded(limits, task)), 600 + 600 + 900)
  assert.equal(Config.rowSec(limits, task), 600 + 1800 + 900)
  assert.equal(
    Config.lifetimeSec(
      Config.parse(config(limits)),
      [task, short].map((each) => Config.bounded(limits, each)),
    ),
    600 + (600 + 600 + 900) + (600 + 300 + 900),
    'the lifetime of a sandbox of the run is counted with the bounded rows',
  )
})

test('a run may bound the time of the verifier of every row, and says which tasks its limit cuts', () => {
  const config = (limits: Record<string, unknown>) => ({
    agents,
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'samples' },
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3, ...limits },
    name: 'bounded',
    sandbox: {
      backend: 'krun',
      disks: 'keep',
      max: 0,
      network: 'private',
      pollMs: 250,
      provider: 'local',
    },
  })
  assert.equal('verifierMaxSec' in Config.parse(config({})).limits, false)
  assert.equal(Config.parse(config({ verifierMaxSec: 240 })).limits.verifierMaxSec, 240)
  for (const verifierMaxSec of [0, -1, 1.5, '240', null])
    assert.throws(() => Config.parse(config({ verifierMaxSec })), /limits.verifierMaxSec/)

  const task = { agent: { timeoutSec: 1800 }, verifier: { env: {}, timeoutSec: 900 } }
  const short = { agent: { timeoutSec: 1800 }, verifier: { env: {}, timeoutSec: 120 } }
  assert.equal(Config.cuts({}, task), false)
  assert.equal(Config.cuts({ verifierMaxSec: 240 }, task), true)
  assert.equal(Config.cuts({ verifierMaxSec: 240 }, short), false)
  assert.equal(Config.cuts({ verifierMaxSec: 120 }, short), false)
  assert.equal(Config.bounded({ verifierMaxSec: 240 }, short), short)
  assert.deepEqual(Config.bounded({ verifierMaxSec: 240 }, task), {
    agent: { timeoutSec: 1800 },
    verifier: { env: {}, timeoutSec: 240 },
  })
  assert.deepEqual(Config.bounded({ agentMaxSec: 600, verifierMaxSec: 240 }, task), {
    agent: { timeoutSec: 600 },
    verifier: { env: {}, timeoutSec: 240 },
  })
  assert.equal(task.verifier.timeoutSec, 900, 'the task is not changed')
  const both = { agentMaxSec: 600, setupSec: 600, verifierMaxSec: 240 }
  assert.equal(Config.rowSec(both, Config.bounded(both, task)), 600 + 600 + 240)
})

test('a scale names its provider, its sandboxes and its budget, and the settings of the runners in them', () => {
  const config = { limits: { leaseSec: 60 }, sandbox: {} } as Parameters<typeof Config.scaled>[0]
  assert.deepEqual(
    Config.scaled(config, {
      backend: 'ns',
      budgetUsd: 20,
      cpusPerThread: 2,
      leaseSec: 1800,
      max: 8,
      memoryOvercommit: true,
      provider: 'e2b',
      slots: 6,
      template: 'desktop',
      url: 'https://worker.example',
    }),
    {
      budgetUsd: 20,
      leaseSec: 1800,
      max: 8,
      opened: {
        backend: 'ns',
        cpusPerThread: 2,
        memoryOvercommit: true,
        slots: 6,
        url: 'https://worker.example',
      },
      provider: 'e2b',
      template: 'desktop',
    },
  )
  assert.throws(
    () => Config.scaled(config, { budgetUsd: 1, max: 1, provider: 'local' }),
    /provider/,
  )
  assert.throws(() => Config.scaled(config, { budgetUsd: 0, max: 1, provider: 'e2b' }), /budgetUsd/)
  assert.throws(() => Config.scaled(config, { budgetUsd: 1, max: 0, provider: 'e2b' }), /max/)
  assert.throws(
    () => Config.scaled(config, { budgetUsd: 1, leaseSec: 30, max: 1, provider: 'e2b' }),
    /leaseSec/,
  )
  assert.throws(
    () => Config.scaled(config, { budgetUsd: 1, max: 1, provider: 'e2b', url: 'https://a/b' }),
    /url/,
  )
  assert.throws(
    () => Config.scaled(config, { backend: 'dir', budgetUsd: 1, max: 1, provider: 'e2b' }),
    /backend/,
  )
})

test('a lease balances what a renewal pays twice against what a close leaves unspent', () => {
  assert.equal(Config.leaseFor({ lifetimeSec: 7200, maxSec: 3600, noticeSec: 60 }), 930)
  assert.equal(Config.leaseFor({ lifetimeSec: 86_400, maxSec: 3600, noticeSec: 60 }), 3220)
  assert.equal(Config.leaseFor({ lifetimeSec: 30, maxSec: 3600, noticeSec: 60 }), 60)
  assert.equal(Config.leaseFor({ lifetimeSec: 600, maxSec: 3600, noticeSec: 60 }), 269)
})

test('an E2B scale or run takes no krun backend and no lease longer than E2B sells at a time', () => {
  const krun = { limits: { leaseSec: 60 }, sandbox: { backend: 'krun' } } as Parameters<
    typeof Config.scaled
  >[0]
  const body = { auto: true, budgetUsd: 5, provider: 'e2b' }
  assert.throws(
    () => Config.scaled(krun, body),
    /the scale runs the krun backend, which needs \/dev\/kvm, and an E2B sandbox has none: name --backend ns/,
  )
  assert.deepEqual(Config.scaled(krun, { ...body, backend: 'ns' }).opened, { backend: 'ns' })
  assert.deepEqual(Config.scaled(krun, { ...body, backend: 'krun', provider: 'gateway' }).opened, {
    backend: 'krun',
  })
  assert.throws(
    () => Config.scaled(krun, { ...body, backend: 'ns', leaseSec: 32_400 }),
    /buys a lease of 32400 s, and E2B sells a sandbox for at most 3600 s at a time/,
  )
  assert.equal(Config.scaled(krun, { ...body, backend: 'ns', leaseSec: 3600 }).leaseSec, 3600)
  const run = {
    agents,
    attempts: 1,
    budget: { sandboxUsd: 5 },
    eval: { name: 'samples' },
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
    name: 'e2b',
    sandbox: {
      backend: 'krun',
      max: 2,
      network: 'private',
      pollMs: 250,
      provider: 'e2b',
    },
  }
  assert.throws(() => Config.parse(run), /the run runs the krun backend/)
  assert.equal(
    Config.parse({ ...run, sandbox: { ...run.sandbox, opened: { backend: 'ns' } } }).sandbox
      .provider,
    'e2b',
  )
  assert.equal(
    Config.parse({ ...run, sandbox: { ...run.sandbox, backend: 'auto' } }).sandbox.max,
    2,
  )
  assert.equal(Config.parse({ ...run, sandbox: { ...run.sandbox, max: 0 } }).sandbox.max, 0)
  assert.throws(
    () =>
      Config.parse({
        ...run,
        sandbox: { ...run.sandbox, leaseSec: 7200, opened: { backend: 'ns' } },
      }),
    /the run buys a lease of 7200 s/,
  )
})
