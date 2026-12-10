import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import test from 'node:test'
import * as Zlib from 'node:zlib'
import * as Host from '../sandbox/Host.ts'
import * as Config from '../src/Config.ts'
import * as Eval from '../src/Eval.ts'
import type * as Protocol from '../src/Protocol.ts'
import * as Tar from '../src/Tar.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Clock from './dst/Clock.ts'
import * as Prng from './dst/Prng.ts'
import * as Runtime from './dst/Runtime.ts'
import * as SimSession from './dst/SimSession.ts'

const slotScript = Path.resolve(import.meta.dirname, '../sandbox/slot.sh')

function extractSlotFunctions(): string {
  const source = Fs.readFileSync(slotScript, 'utf8')
  const marker = 'command=${1:-}'
  const index = source.indexOf(marker)
  assert.ok(index > 0, 'slot.sh command dispatcher found')
  return source.slice(0, index)
}

test('slot.sh scopes veth and compose peer names per runner within Linux 15-char IFNAMSIZ and cleans only its own links', () => {
  const tmp = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-veth-'))
  try {
    const prelude = extractSlotFunctions()
    const runnerA = Path.join(tmp, 'runner-a')
    const runnerB = Path.join(tmp, 'runner-b')
    Fs.mkdirSync(runnerA, { recursive: true })
    Fs.mkdirSync(runnerB, { recursive: true })

    const runBash = (home: string, body: string, extraPath?: string) =>
      execFileSync('bash', ['-euo', 'pipefail', '-c', prelude + '\n' + body], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NANOEVAL_HOME: home,
          ...(extraPath ? { PATH: extraPath + ':' + (process.env['PATH'] ?? '') } : {}),
        },
      }).trim()

    const tagA = runBash(runnerA, 'runner_tag')
    const tagB = runBash(runnerB, 'runner_tag')
    assert.match(tagA, /^[0-9a-f]{4}$/)
    assert.match(tagB, /^[0-9a-f]{4}$/)
    assert.notEqual(tagA, tagB, 'distinct runner homes get distinct tags')

    for (const idx of [0, 7, 99, 4095]) {
      const linkA = runBash(runnerA, 'net_link "$(runner_tag)" ' + idx)
      const linkB = runBash(runnerB, 'net_link "$(runner_tag)" ' + idx)
      assert.notEqual(linkA, linkB, 'host veth names do not collide across runners at index ' + idx)
      assert.ok(linkA.startsWith('nev'), 'main link keeps nev* prefix for nftables rules: ' + linkA)
      assert.ok(linkA.length <= 15, 'main link fits IFNAMSIZ (15): ' + linkA)
      assert.ok(linkB.length <= 15, 'main link fits IFNAMSIZ (15): ' + linkB)

      for (const off of [0, 3, 14]) {
        const peerA = runBash(runnerA, 'net_peer_link "$(runner_tag)" ' + idx + ' ' + off)
        const peerB = runBash(runnerB, 'net_peer_link "$(runner_tag)" ' + idx + ' ' + off)
        assert.notEqual(peerA, peerB, 'compose peer names do not collide across runners')
        assert.ok(peerA.length <= 15, 'compose peer fits IFNAMSIZ (15): ' + peerA)
        assert.ok(peerB.length <= 15, 'compose peer fits IFNAMSIZ (15): ' + peerB)
      }
    }

    const bin = Path.join(tmp, 'bin')
    const log = Path.join(tmp, 'ip.log')
    Fs.mkdirSync(bin, { recursive: true })
    Fs.writeFileSync(Path.join(bin, 'ip'), '#!/bin/sh\nprintf "%s\n" "$*" >> "' + log + '"\n', {
      mode: 0o755,
    })
    Fs.writeFileSync(Path.join(bin, 'nft'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    const slotDir = Path.join(runnerA, 'slots', 's1')
    Fs.mkdirSync(slotDir, { recursive: true })
    const linkA = 'nev' + tagA + '_42'
    const peerA = 'nv' + tagA + '_42s0'
    Fs.writeFileSync(Path.join(slotDir, 'link'), linkA + '\n')
    Fs.writeFileSync(Path.join(slotDir, 'net.index'), '42\n')
    Fs.writeFileSync(Path.join(slotDir, 'net.tag'), tagA + '\n')
    Fs.writeFileSync(Path.join(slotDir, 'net.peer'), peerA + '\n')

    runBash(runnerA, 'halt "' + slotDir + '"', bin)
    const logged = Fs.readFileSync(log, 'utf8').trim().split('\n')
    assert.ok(logged.includes('link delete ' + linkA), 'halt deletes scoped host link')
    assert.ok(logged.includes('link delete ' + peerA), 'halt deletes scoped compose peer link')
    assert.ok(!logged.some((line) => line.includes(tagB)), 'halt never touches another runner tag')
    assert.equal(Fs.existsSync(Path.join(slotDir, 'link')), false)
    assert.equal(Fs.existsSync(Path.join(slotDir, 'net.peer')), false)
    assert.equal(Fs.existsSync(Path.join(slotDir, 'net.tag')), false)
  } finally {
    Fs.rmSync(tmp, { force: true, recursive: true })
  }
})

test('Host.checkPreflight fails fast on missing libkrunfw.so.5, disabled ip_forward, UFW FORWARD DROP, and low free disk', () => {
  const missingKrunfw = Host.checkPreflight({
    backend: 'krun',
    freeDiskMb: 10_000,
    krunfw: false,
    kvm: 'open',
    minFreeDiskMb: 1024,
    network: 'private',
  })
  assert.equal(missingKrunfw.length, 1)
  assert.match(missingKrunfw[0]!, /libkrunfw\.so\.5/)

  const closedKvm = Host.checkPreflight({
    backend: 'krun',
    freeDiskMb: 10_000,
    krunfw: true,
    kvm: 'closed',
    minFreeDiskMb: 1024,
    network: 'private',
  })
  assert.equal(closedKvm.length, 1)
  assert.match(closedKvm[0]!, /\/dev\/kvm/)

  const ufwDrop = Host.detectForwardDrop({
    iptablesForward: '-P FORWARD DROP\n-A FORWARD -j ufw-before-forward\n',
  })
  assert.ok(ufwDrop, 'detects iptables FORWARD DROP with ufw chain')
  assert.match(ufwDrop!, /ufw route allow in on nev\+/)

  const ufwConfigDrop = Host.detectForwardDrop({
    ufwConfig: 'DEFAULT_FORWARD_POLICY="DROP"\n',
    ufwStatus: 'Status: active\nDefault: deny (incoming), allow (outgoing), deny (routed)\n',
  })
  assert.ok(ufwConfigDrop, 'detects active UFW with DEFAULT_FORWARD_POLICY=DROP')
  assert.match(ufwConfigDrop!, /DEFAULT_FORWARD_POLICY/)

  assert.equal(
    Host.detectForwardDrop({
      iptablesForward: '-P FORWARD DROP\n-A FORWARD -i nev+ -j ACCEPT\n',
    }),
    undefined,
    'explicit nev+ FORWARD ACCEPT rule passes preflight',
  )

  const nsBroken = Host.checkPreflight({
    backend: 'ns',
    forwardDrop: ufwDrop,
    freeDiskMb: 512,
    ipForward: false,
    krunfw: false,
    kvm: 'absent',
    minFreeDiskMb: 1024,
    network: 'private',
  })
  assert.equal(nsBroken.length, 3)
  assert.ok(nsBroken.some((item) => /ip_forward/.test(item)))
  assert.ok(nsBroken.some((item) => /FORWARD/.test(item)))
  assert.ok(nsBroken.some((item) => /512 MB.*1024 MB/.test(item)))

  assert.deepEqual(
    Host.checkPreflight({
      backend: 'ns',
      freeDiskMb: 4096,
      ipForward: true,
      krunfw: false,
      kvm: 'absent',
      minFreeDiskMb: 1024,
      network: 'private',
    }),
    [],
  )

  assert.equal(Host.minFreeDiskMb('krun', { NANOEVAL_MIN_FREE_DISK_MB: '2048' }), 2048)
  assert.equal(Host.minFreeDiskMb('dir', {}), 256)
})

function gzipArchive(entries: Record<string, string>): Uint8Array {
  const archived = Tar.pack(
    Object.entries(entries).map(([path, text]) => ({ data: Bytes.fromText(text), path })),
  )
  return new Uint8Array(Zlib.gzipSync(archived))
}

async function setupRunHarness(input: {
  claimsLimit?: number
  leaseSec?: number
  setupSec?: number
  tasks?: number
}) {
  const { worker } = await Runtime.loadWorker()
  const prng = Prng.create(7)
  const clock = Clock.create(1_740_000_000_000)
  const uninstallClock = clock.install()
  const world = Runtime.createWorld({ clock, prng })
  const uninstallDeterminism = world.installDeterminism()
  const token = 'dst-access-token'

  const sessionStats = { directCalls: 0, selfCalls: 0 }
  const sessionFaults: SimSession.SessionFaults = {
    corruptSseProbability: 0,
    dropSseProbability: 0,
    events503Probability: 0,
    forgottenProbability: 0,
    handsAsObjects: false,
    midStreamResetProbability: 0,
    slowHandAttachMs: 0,
    turnDurationMs: [10, 20],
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
    TICK_MS: '500',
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

  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
    authToken = token,
  ): Promise<{ data: T; status: number }> => {
    const response = await world.fetchWorker(worker.default, {
      env,
      request: new Request('https://nanoeval.dst' + path, {
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: {
          authorization: 'Bearer ' + authToken,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        method,
      }),
    })
    const text = await response.text()
    return { data: (text ? JSON.parse(text) : null) as T, status: response.status }
  }

  const instructionBlob = await world.putBlob(Bytes.fromText('solve task\n'))
  const envTar = await world.putBlob(gzipArchive({ 'notes.txt': 'hello\n' }))
  const testsTar = await world.putBlob(
    gzipArchive({ 'test.sh': '#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n' }),
  )
  const solutionTar = await world.putBlob(gzipArchive({ 'solve.sh': '#!/bin/sh\nexit 0\n' }))
  const taskCount = input.tasks ?? 2
  const tasks: Eval.Task[] = Array.from({ length: taskCount }, (_, index) => {
    const name = 'task-' + String(index + 1).padStart(3, '0')
    return {
      agent: { timeoutSec: 60 },
      checksum: 'chk-' + name,
      description: 'task ' + name,
      env: {},
      environment: { files: envTar, kind: 'dir' },
      id: name,
      instruction: instructionBlob,
      name,
      network: { allowInternet: true },
      resources: { cpus: 1, memoryMb: 256, storageMb: 128 },
      solution: { archive: solutionTar, env: {} },
      tests: testsTar,
      verifier: { env: {}, timeoutSec: 60 },
    }
  })

  const uploaded = await api<{ version: { digest: string } }>('POST', '/v1/evals/suite', {
    dataset: 'suite',
    source: {},
    tasks,
  })
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data))

  const config: Config.Config = {
    agents: [{ id: 'agent-session', model: 'claude-haiku-4-5', provider: 'claude' }],
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'suite', version: uploaded.data.version.digest },
    limits: {
      attachSec: 30,
      claims: input.claimsLimit ?? 3,
      leaseSec: input.leaseSec ?? 5,
      setupSec: input.setupSec ?? 10,
      stepRetries: 1,
    },
    name: 'infra-test',
    sandbox: {
      backend: 'dir',
      disks: 'keep',
      max: 0,
      network: 'host',
      pollMs: 100,
      provider: 'local',
      slots: 2,
    },
  }

  const created = await api<{ id: string }>('POST', '/v1/runs', config)
  assert.equal(created.status, 201, JSON.stringify(created.data))
  const runId = created.data.id

  const joinRunner = async (slots = 2) => {
    const joined = await api<Config.Runner>('POST', '/v1/runs/' + runId + '/runners', {})
    assert.equal(joined.status, 201)
    const hello = await api(
      'POST',
      '/v1/runs/' + runId + '/runner/hello',
      {
        capabilities: {
          backend: 'dir',
          cpus: 4,
          diskMb: 50_000,
          memory_mb: 8_192,
          network: 'host',
          slots,
        },
        runner: joined.data.runner,
      },
      joined.data.token,
    )
    assert.equal(hello.status, 200)
    return { id: joined.data.runner, token: joined.data.token }
  }

  const close = () => {
    uninstallDeterminism()
    uninstallClock()
  }

  return { api, clock, close, joinRunner, runId, world }
}

test('paused and drained runs do not auto-error unclaimed rows as unscheduled, and resume preserves grace', async () => {
  const { api, clock, close, joinRunner, runId } = await setupRunHarness({
    leaseSec: 5,
    setupSec: 10,
    tasks: 2,
  })
  try {
    const runner = await joinRunner(2)
    await api('POST', '/v1/runs/' + runId + '/runner/leave', { runner: runner.id }, runner.token)

    await clock.advance(6_000)
    const paused = await api<{ paused: boolean }>('POST', '/v1/runs/' + runId + '/pause', {})
    assert.equal(paused.status, 200)
    assert.equal(paused.data.paused, true)

    for (let step = 0; step < 35; step++) await clock.advance(2_000)
    const whilePaused = await api<{
      attempts: { outcome: string | null; phase: string }[]
      paused: boolean
      state: string
    }>('GET', '/v1/runs/' + runId)
    assert.equal(whilePaused.data.paused, true)
    assert.equal(whilePaused.data.state, 'running')
    assert.ok(
      whilePaused.data.attempts.every((row) => row.phase === 'unclaimed'),
      'no row errored as unscheduled while paused',
    )

    const resumed = await api<{ paused: boolean }>('POST', '/v1/runs/' + runId + '/resume', {})
    assert.equal(resumed.status, 200)
    assert.equal(resumed.data.paused, false)

    await clock.advance(2_000)
    const rightAfterResume = await api<{ attempts: { phase: string }[]; state: string }>(
      'GET',
      '/v1/runs/' + runId,
    )
    assert.equal(rightAfterResume.data.state, 'running')
    assert.ok(
      rightAfterResume.data.attempts.every((row) => row.phase === 'unclaimed'),
      'paused duration does not count toward unscheduled grace after resume',
    )

    const drained = await api<{ drained: boolean }>('POST', '/v1/runs/' + runId + '/drain', {})
    assert.equal(drained.status, 200)
    for (let step = 0; step < 30; step++) await clock.advance(2_000)
    const whileDrained = await api<{ attempts: { phase: string }[]; state: string }>(
      'GET',
      '/v1/runs/' + runId,
    )
    assert.equal(whileDrained.data.state, 'running')
    assert.ok(
      whileDrained.data.attempts.every((row) => row.phase === 'unclaimed'),
      'drained run does not auto-close unclaimed rows as unscheduled',
    )
  } finally {
    close()
  }
})

test('dropped runner rows are reclaimed after setupSec alone and immediately when a busy peer frees a slot', async () => {
  const { api, clock, close, joinRunner, runId } = await setupRunHarness({
    leaseSec: 4,
    setupSec: 12,
    tasks: 2,
  })
  try {
    const r1 = await joinRunner(1)
    const r2 = await joinRunner(1)

    const c1 = await api<Protocol.ClaimResponse>(
      'POST',
      '/v1/runs/' + runId + '/runner/claims',
      {
        offer: { capacityMb: 8_192, memoryMb: 4_096, slots: 1 },
        report: { freeDiskMb: 50_000, running: 0 },
        runner: r1.id,
        waitMs: 0,
      },
      r1.token,
    )
    const c2 = await api<Protocol.ClaimResponse>(
      'POST',
      '/v1/runs/' + runId + '/runner/claims',
      {
        offer: { capacityMb: 8_192, memoryMb: 4_096, slots: 1 },
        report: { freeDiskMb: 50_000, running: 0 },
        runner: r2.id,
        waitMs: 0,
      },
      r2.token,
    )
    assert.equal(c1.data.rows.length, 1)
    assert.equal(c2.data.rows.length, 1)
    const droppedRow = c1.data.rows[0]!
    const peerRow = c2.data.rows[0]!

    for (let step = 0; step < 6; step++) {
      await clock.advance(1_000)
      await api(
        'POST',
        '/v1/runs/' + runId + '/runner/heartbeat',
        {
          held: [{ claim: peerRow.claim, id: peerRow.id }],
          report: { freeDiskMb: 50_000, running: 1 },
          runner: r2.id,
        },
        r2.token,
      )
    }

    const finishedPeer = await api(
      'POST',
      '/v1/runs/' + runId + '/runner/rows/' + peerRow.id + '/finish',
      {
        claim: peerRow.claim,
        verifier: { code: 0, files: ['reward.txt'], reward: 1 },
      },
      r2.token,
    )
    assert.equal(finishedPeer.status, 200)

    const reclaimed = await api<Protocol.ClaimResponse>(
      'POST',
      '/v1/runs/' + runId + '/runner/claims',
      {
        offer: { capacityMb: 8_192, memoryMb: 4_096, slots: 1 },
        report: { freeDiskMb: 50_000, running: 0 },
        runner: r2.id,
        waitMs: 0,
      },
      r2.token,
    )
    assert.equal(
      reclaimed.data.rows.length,
      1,
      'peer runner with newly freed slot immediately reclaims dropped runner row',
    )
    assert.equal(reclaimed.data.rows[0]!.id, droppedRow.id)

    for (let step = 0; step < 18; step++) await clock.advance(1_000)
    const afterSetupGrace = await api<{
      attempts: { id: string; phase: string }[]
    }>('GET', '/v1/runs/' + runId)
    const rowAfterLoneDrop = afterSetupGrace.data.attempts.find((row) => row.id === droppedRow.id)!
    assert.equal(
      rowAfterLoneDrop.phase,
      'unclaimed',
      'lone dropped runner row is reclaimed after setupSec rather than stuck forever',
    )
  } finally {
    close()
  }
})

test('lost-runner claim cap allows more than 3 clean runner drops when limits.claims is 3 and stays 1 when limits.claims is 1', async () => {
  const { api, clock, close, joinRunner, runId } = await setupRunHarness({
    claimsLimit: 3,
    leaseSec: 5,
    setupSec: 30,
    tasks: 1,
  })
  try {
    for (let drop = 0; drop < 4; drop++) {
      const runner = await joinRunner(1)
      const claimed = await api<Protocol.ClaimResponse>(
        'POST',
        '/v1/runs/' + runId + '/runner/claims',
        {
          offer: { capacityMb: 8_192, memoryMb: 4_096, slots: 1 },
          report: { freeDiskMb: 50_000, running: 0 },
          runner: runner.id,
          waitMs: 0,
        },
        runner.token,
      )
      assert.equal(claimed.data.rows.length, 1, 'claim #' + (drop + 1) + ' granted')
      await api('POST', '/v1/runs/' + runId + '/runner/leave', { runner: runner.id }, runner.token)
    }

    const survivor = await joinRunner(1)
    const finalClaim = await api<Protocol.ClaimResponse>(
      'POST',
      '/v1/runs/' + runId + '/runner/claims',
      {
        offer: { capacityMb: 8_192, memoryMb: 4_096, slots: 1 },
        report: { freeDiskMb: 50_000, running: 0 },
        runner: survivor.id,
        waitMs: 0,
      },
      survivor.token,
    )
    assert.equal(finalClaim.data.rows.length, 1, '5th claim succeeds after 4 runner drops')
    const row = finalClaim.data.rows[0]!
    const session = await api(
      'POST',
      '/v1/runs/' + runId + '/runner/rows/' + row.id + '/session',
      { claim: row.claim },
      survivor.token,
    )
    assert.equal(session.status, 200)
    const asked = await api(
      'POST',
      '/v1/runs/' + runId + '/runner/rows/' + row.id + '/agent',
      { claim: row.claim, instruction: 'solve task\n', waitMs: 0 },
      survivor.token,
    )
    assert.equal(asked.status, 200, JSON.stringify(asked.data))
    await clock.advance(100)
    const doneAgent = await api(
      'POST',
      '/v1/runs/' + runId + '/runner/rows/' + row.id + '/agent',
      { claim: row.claim, instruction: 'solve task\n', waitMs: 0 },
      survivor.token,
    )
    assert.equal(doneAgent.status, 200)
    const verified = await api(
      'POST',
      '/v1/runs/' + runId + '/runner/rows/' + row.id + '/verify',
      { claim: row.claim },
      survivor.token,
    )
    assert.equal(verified.status, 200)
    const finished = await api(
      'POST',
      '/v1/runs/' + runId + '/runner/rows/' + row.id + '/finish',
      {
        claim: row.claim,
        verifier: { code: 0, files: ['reward.txt'], reward: 1 },
      },
      survivor.token,
    )
    assert.equal(finished.status, 200)
    await clock.advance(1_000)
    const status = await api<{
      attempts: { claims: number; failure?: unknown; outcome: string }[]
      state: string
    }>('GET', '/v1/runs/' + runId)
    assert.equal(status.data.state, 'finished')
    assert.equal(status.data.attempts[0]!.claims, 5)
    assert.equal(
      status.data.attempts[0]!.outcome,
      'passed',
      JSON.stringify(status.data.attempts[0]),
    )
  } finally {
    close()
  }

  const strict = await setupRunHarness({
    claimsLimit: 1,
    leaseSec: 5,
    setupSec: 30,
    tasks: 1,
  })
  try {
    const runner = await strict.joinRunner(1)
    const claimed = await strict.api<Protocol.ClaimResponse>(
      'POST',
      '/v1/runs/' + strict.runId + '/runner/claims',
      {
        offer: { capacityMb: 8_192, memoryMb: 4_096, slots: 1 },
        report: { freeDiskMb: 50_000, running: 0 },
        runner: runner.id,
        waitMs: 0,
      },
      runner.token,
    )
    assert.equal(claimed.data.rows.length, 1)
    await strict.api(
      'POST',
      '/v1/runs/' + strict.runId + '/runner/leave',
      { runner: runner.id },
      runner.token,
    )
    await strict.clock.advance(1_000)
    const status = await strict.api<{
      attempts: { claims: number; outcome: string }[]
      state: string
    }>('GET', '/v1/runs/' + strict.runId)
    assert.equal(status.data.state, 'finished')
    assert.equal(status.data.attempts[0]!.claims, 1)
    assert.equal(status.data.attempts[0]!.outcome, 'errored')
  } finally {
    strict.close()
  }
})

test('worker/Python.ts and worker/Sessions.ts gate concurrent verifier and python allocations with maxRetainBytes: 0', () => {
  const pythonSource = Fs.readFileSync(
    Path.resolve(import.meta.dirname, '../worker/Python.ts'),
    'utf8',
  )
  const sessionsSource = Fs.readFileSync(
    Path.resolve(import.meta.dirname, '../worker/Sessions.ts'),
    'utf8',
  )
  assert.match(pythonSource, /function serialized</)
  assert.match(pythonSource, /maxRetainBytes:\s*0/)
  assert.match(sessionsSource, /maxRetainBytes:\s*0/)
  assert.match(sessionsSource, /function serializedWorkspaceExec</)
})
