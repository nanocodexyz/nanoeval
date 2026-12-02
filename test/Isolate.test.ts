import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rerunConfig, scaleBody } from '../cli/nanoeval.ts'
import * as Config from '../src/Config.ts'

const config = {
  agents: [{ id: 'luna', model: 'gpt-6-luna', provider: 'codex' }],
  attempts: 1,
  budget: { sandboxUsd: 0 },
  eval: { name: 'example' },
  limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
  name: 'isolate',
  sandbox: {
    backend: 'krun',
    max: 0,
    network: 'private',
    pollMs: 250,
    provider: 'local',
    slots: 2,
  },
}

const isolated = { ...config, sandbox: { ...config.sandbox, isolate: true } }

const refusal =
  /which a run that isolates its rows does not take: .* A run made with --no-isolate takes it/

test('a run isolates its rows only when its configuration says so, and then refuses what admits them by the machine', () => {
  assert.equal(Config.parse(isolated).sandbox.isolate, true)
  assert.equal('isolate' in Config.parse(config).sandbox, false)
  for (const isolate of [false, 'yes', 1])
    assert.throws(
      () => Config.parse({ ...config, sandbox: { ...config.sandbox, isolate } }),
      /sandbox.isolate is true or absent/,
    )
  for (const cpusPerThread of [0.5, 1])
    assert.equal(
      Config.parse({ ...isolated, sandbox: { ...isolated.sandbox, cpusPerThread } }).sandbox
        .cpusPerThread,
      cpusPerThread,
    )
  for (const [cpusPerThread, said] of [
    [null, /sandbox counts no vCPUs of rows \(--slots-only\), which a run that isolates/],
    [2, /sandbox counts 2 vCPUs a hardware thread \(--cpus-per-thread\), which a run/],
  ] as const) {
    assert.throws(
      () => Config.parse({ ...isolated, sandbox: { ...isolated.sandbox, cpusPerThread } }),
      said,
    )
    assert.equal(
      Config.parse({ ...config, sandbox: { ...config.sandbox, cpusPerThread } }).sandbox
        .cpusPerThread,
      cpusPerThread,
    )
  }
  for (const opened of [{ memoryOvercommit: true }, { cpuOvercommit: true }]) {
    assert.throws(
      () => Config.parse({ ...isolated, sandbox: { ...isolated.sandbox, opened } }),
      new RegExp('sandbox.opened admits rows by .*' + refusal.source),
    )
    assert.deepEqual(
      Config.parse({ ...config, sandbox: { ...config.sandbox, opened } }).sandbox.opened,
      opened,
    )
  }
})

test('a scale of a run that isolates its rows takes no overcommit, and --max packs it by what rows declare', () => {
  const run = Config.parse(isolated)
  const shared = Config.parse(config)
  const body = { auto: true, backend: 'ns', budgetUsd: 5, provider: 'e2b' }
  assert.deepEqual(Config.scaled(run, body).opened, { backend: 'ns' })
  assert.deepEqual(Config.scaled(run, { ...body, cpusPerThread: 1, slots: 4 }).opened, {
    backend: 'ns',
    cpusPerThread: 1,
    slots: 4,
  })
  for (const [given, said] of [
    [{ memoryOvercommit: true }, /the scale admits rows by the memory the machine uses/],
    [{ cpuOvercommit: true }, /the scale admits rows by the threads the machine keeps busy/],
    [{ cpusPerThread: 2 }, /the scale counts 2 vCPUs a hardware thread/],
    [{ cpusPerThread: null }, /the scale counts no vCPUs of rows/],
  ] as const) {
    assert.throws(() => Config.scaled(run, { ...body, ...given }), said)
    assert.throws(() => Config.scaled(run, { ...body, ...given }), refusal)
    assert.deepEqual(Config.scaled(shared, { ...body, ...given }).opened, {
      backend: 'ns',
      ...given,
    })
  }
  const max = { max: true, 'runtime-blob': 'c'.repeat(64) }
  assert.deepEqual(scaleBody(max, 5, true), {
    auto: true,
    budgetUsd: 5,
    provider: 'e2b',
    runtime: 'c'.repeat(64),
  })
  assert.deepEqual(scaleBody(max, 5, false), {
    auto: true,
    budgetUsd: 5,
    cpuOvercommit: true,
    memoryOvercommit: true,
    provider: 'e2b',
    runtime: 'c'.repeat(64),
  })
  assert.equal(scaleBody({ ...max, 'memory-overcommit': true }, 5, true).memoryOvercommit, true)
  assert.throws(
    () => Config.scaled(run, scaleBody({ ...max, 'memory-overcommit': true }, 5, true)),
    refusal,
  )
  assert.deepEqual(
    scaleBody({ 'max-sandboxes': '2' }, 5, true),
    scaleBody({ 'max-sandboxes': '2' }, 5, false),
  )
})

test('a rerun isolates its rows as its own command says, whatever its run did', () => {
  const parent = Config.parse(config)
  const own = Config.parse(isolated)
  assert.equal(rerunConfig(own, { named: new Set(['rerun']), parent }).sandbox.isolate, true)
  assert.equal(
    'isolate' in
      rerunConfig(parent, { named: new Set(['rerun', 'no-isolate']), parent: own }).sandbox,
    false,
  )
})
