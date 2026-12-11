import * as Assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as Scoreboard from '../src/Scoreboard.ts'

describe('Scoreboard', () => {
  it('flags GPT-6.2 models as comparable and older GPT versions as non-comparable', () => {
    Assert.equal(Scoreboard.isComparableModel('GPT-6.2 Sol'), true)
    Assert.equal(Scoreboard.isComparableModel('gpt-6.2-astra'), true)
    Assert.equal(Scoreboard.isComparableModel('gpt-6.3-astra'), true)
    Assert.equal(Scoreboard.isComparableModel('GPT-6.3 Astra'), true)
    Assert.equal(Scoreboard.isComparableModel('Claude Opus 5.5'), true)
    Assert.equal(Scoreboard.isComparableModel('Gemini 4 Carbon'), true)
    Assert.equal(Scoreboard.isComparableModel('GPT-6.1 Sol'), false)
    Assert.equal(Scoreboard.isComparableModel('gpt-6-astra'), false)
    Assert.equal(Scoreboard.isComparableModel('gpt-5.6-sol'), false)
  })

  it('computes tbench task-mean accuracy and 95% CI', () => {
    const stats = Scoreboard.computeTaskMean({
      a: { passed: 5, scored: 5 },
      b: { passed: 0, scored: 5 },
      c: { passed: 3, scored: 5 },
      d: { passed: 2, scored: 5 },
    })
    Assert.equal(stats.tasksCovered, 4)
    Assert.equal(stats.passed, 10)
    Assert.equal(stats.scored, 20)
    Assert.equal(Number(stats.score.toFixed(4)), 0.5)
    Assert.ok(stats.ci95 > 0.14 && stats.ci95 < 0.19)
  })

  it('merges parent runs and reruns by (agent, task, n) preferring scored attempts', () => {
    const parent: Scoreboard.RunSnapshot = {
      agents: { 'nc-sol': { costUsd: 10 } },
      attempts: [
        {
          agent: 'nc-sol',
          id: 'a1',
          n: 1,
          outcome: 'passed',
          reward: 1,
          task: 'terminal-bench/t1',
        },
        {
          agent: 'nc-sol',
          failure: { kind: 'environment', message: 'HTTP 429 limit' },
          id: 'a2',
          n: 2,
          outcome: 'errored',
          reward: null,
          task: 'terminal-bench/t1',
        },
        {
          agent: 'nc-sol',
          id: 'a3',
          n: 1,
          outcome: 'failed',
          reward: 0,
          task: 'terminal-bench/t2',
        },
      ],
      id: 'run-parent-1',
      nanocode: { harness: 'nanocode-ts abc on nanocode f3ae975a0cad' },
      state: 'finished',
    }
    const rerun: Scoreboard.RunSnapshot = {
      agents: { 'nc-sol': { costUsd: 5 } },
      attempts: [
        {
          agent: 'nc-sol',
          id: 'b1',
          n: 2,
          outcome: 'passed',
          reward: 1,
          task: 'terminal-bench/t1',
        },
      ],
      id: 'run-rerun-2',
      rerunOf: 'run-parent-1',
      state: 'finished',
    }

    const merged = Scoreboard.mergeNanoevalGroup(
      {
        agent: 'nc-sol',
        effort: 'max',
        id: 'nc-sol-max',
        kind: 'stock',
        label: 'nanocode + GPT-6.2 Sol',
        model: 'GPT-6.2 Sol',
        runIds: ['run-parent-1', 'run-rerun-2'],
        suite: 'terminal-bench',
      },
      [parent, rerun],
    )

    Assert.equal(merged.build, 'f3ae975a0cad')
    Assert.equal(merged.passed, 2)
    Assert.equal(merged.failed, 1)
    Assert.equal(merged.errored, 0)
    Assert.equal(merged.scored, 3)
    Assert.equal(merged.totalCostUsd, 15)
    Assert.equal(merged.costPerPass, 7.5)
    Assert.equal(merged.score, 0.5)
    Assert.equal(merged.errors.length, 1)
    Assert.equal(merged.errors[0]?.sample, 'HTTP 429 rate/spend limit')

    const pendingRerun: Scoreboard.RunSnapshot = {
      agents: { 'nc-sol': { costUsd: 0 } },
      attempts: [
        {
          agent: 'nc-sol',
          id: 'c1',
          n: 2,
          outcome: 'unclaimed',
          reward: null,
          task: 'terminal-bench/t1',
        },
      ],
      id: 'run-rerun-pending',
      rerunOf: 'run-parent-1',
      state: 'running',
    }
    const mergedPending = Scoreboard.mergeNanoevalGroup(
      {
        agent: 'nc-sol',
        effort: 'max',
        id: 'nc-sol-pending',
        kind: 'cost-sweep',
        label: 'nanocode pending',
        model: 'GPT-6.2 Sol',
        runIds: ['run-parent-1', 'run-rerun-pending'],
        suite: 'terminal-bench',
      },
      [parent, pendingRerun],
    )
    Assert.equal(mergedPending.unclaimed, 1)
    Assert.equal(mergedPending.errored, 0)
    Assert.equal(mergedPending.state, 'running')
  })

  it('computes Pareto frontier and same-task comparisons over comparable entries only', () => {
    const tasks = ['t1', 't2']
    const makeEntry = (
      id: string,
      model: string,
      score: number,
      costPerPass: number,
      t1Pass: number,
      t2Pass: number,
    ): Scoreboard.ScoreEntry => ({
      agentVersion: null,
      backend: 'docker',
      build: null,
      ci95: 0,
      comparable: Scoreboard.isComparableModel(model),
      costPerPass,
      costPerTrial: costPerPass * score,
      effort: 'max',
      errored: 0,
      errors: [],
      executionMode: 'container',
      failed: 10 - t1Pass - t2Pass,
      firstEnvSec: null,
      harness: 'test',
      id,
      kind: 'competitor',
      label: id,
      meanDurationSec: null,
      medianDurationSec: null,
      medianSetupSec: null,
      model,
      pareto: false,
      passed: t1Pass + t2Pass,
      perTask: {
        t1: { passed: t1Pass, scored: 5 },
        t2: { passed: t2Pass, scored: 5 },
      },
      pooledRate: score,
      runIds: [],
      score,
      scored: 10,
      source: 'harbor',
      state: 'finished',
      tasksCovered: 2,
      totalCostUsd: costPerPass * (t1Pass + t2Pass),
      totalRows: 10,
      unclaimed: 0,
    })

    const suite = Scoreboard.assembleSuite({
      comparisons: [{ armId: 'nc', baselineId: 'codex' }],
      entries: [
        makeEntry('fusion', 'Copilot Fusion', 0.8, 8, 5, 3),
        makeEntry('codex', 'GPT-6.2 Sol', 0.6, 2, 3, 3),
        makeEntry('nc', 'GPT-6.2 Sol', 0.7, 3, 4, 3),
        makeEntry('old-gpt', 'GPT-6.1 Sol', 0.9, 1, 5, 4),
        makeEntry('dominated', 'Claude Opus 5.5', 0.7, 20, 4, 3),
      ],
      suite: 'terminal-bench',
      tasks,
      version: '4.1.0',
    })

    const byId = new Map(suite.entries.map((entry) => [entry.id, entry]))
    Assert.equal(byId.get('fusion')?.pareto, true)
    Assert.equal(byId.get('codex')?.pareto, true)
    Assert.equal(byId.get('nc')?.pareto, true)
    Assert.equal(byId.get('old-gpt')?.pareto, false)
    Assert.equal(byId.get('dominated')?.pareto, false)
    Assert.equal(suite.oracle.score, 0.8)
    Assert.equal(suite.comparisons[0]?.ahead, 1)
    Assert.equal(suite.comparisons[0]?.tied, 1)
    Assert.equal(Number(suite.comparisons[0]?.deltaPoints.toFixed(4)), 10)
  })

  it('preserves explicit Pi harness metadata without leaking nanocode build SHAs', () => {
    Assert.equal(Scoreboard.isPiHarness('Pi'), true)
    Assert.equal(Scoreboard.isPiHarness('pi-coding-agent'), true)
    Assert.equal(Scoreboard.isPiHarness('nanocode'), false)
    Assert.equal(Scoreboard.isPiHarness('GitHub Copilot'), false)

    const piRun: Scoreboard.RunSnapshot = {
      agents: { 'pi-sol': { costUsd: 4.5 } },
      attempts: [
        {
          agent: 'pi-sol',
          id: 'a1',
          n: 1,
          outcome: 'passed',
          reward: 1,
          task: 'terminal-bench/t1',
        },
        {
          agent: 'pi-sol',
          id: 'a2',
          n: 1,
          outcome: 'failed',
          reward: 0,
          task: 'terminal-bench/t2',
        },
      ],
      id: 'run-pi-1',
      nanocode: { harness: 'nanocode a648294' },
      state: 'finished',
    }
    const entry = Scoreboard.mergeNanoevalGroup(
      {
        agent: 'pi-sol',
        effort: 'max',
        harness: 'Pi',
        id: 'pi-sol-tb41',
        kind: 'competitor',
        label: 'Pi · GPT-6.2 Sol',
        model: 'GPT-6.2 Sol',
        runIds: ['run-pi-1'],
        suite: 'terminal-bench',
      },
      [piRun],
    )
    Assert.equal(entry.harness, 'Pi')
    Assert.equal(entry.build, null)
    Assert.equal(entry.agentVersion, 'Pi')
    Assert.equal(entry.score, 0.5)
    Assert.equal(entry.costPerPass, 4.5)
  })

  it('compares sandboxless workspace vs container nanocode runs across pass rate, cost, and latency', () => {
    const wsRun: Scoreboard.RunSnapshot = {
      agents: { 'nc-sol': { costUsd: 2.0 } },
      attempts: [
        {
          agent: 'nc-sol',
          finishedAt: 25_000,
          id: 'a1',
          n: 1,
          outcome: 'passed',
          reward: 1,
          sandbox: { backend: 'workspace' },
          startedAt: 5_000,
          task: 'terminal-bench/t1',
          timing: { environmentSetup: { finishedAt: 5_500, startedAt: 5_000 } },
        },
        {
          agent: 'nc-sol',
          finishedAt: 30_000,
          id: 'a2',
          n: 1,
          outcome: 'passed',
          reward: 1,
          sandbox: { backend: 'workspace' },
          startedAt: 10_000,
          task: 'terminal-bench/t2',
          timing: { environmentSetup: { finishedAt: 10_500, startedAt: 10_000 } },
        },
      ],
      id: 'run-ws-1',
      state: 'finished',
    }
    const ctrRun: Scoreboard.RunSnapshot = {
      agents: { 'nc-sol': { costUsd: 4.0 } },
      attempts: [
        {
          agent: 'nc-sol',
          finishedAt: 70_000,
          id: 'b1',
          n: 1,
          outcome: 'passed',
          reward: 1,
          sandbox: { backend: 'ns' },
          startedAt: 10_000,
          task: 'terminal-bench/t1',
          timing: { environmentSetup: { finishedAt: 18_000, startedAt: 10_000 } },
        },
        {
          agent: 'nc-sol',
          finishedAt: 70_000,
          id: 'b2',
          n: 1,
          outcome: 'failed',
          reward: 0,
          sandbox: { backend: 'ns' },
          startedAt: 10_000,
          task: 'terminal-bench/t2',
          timing: { environmentSetup: { finishedAt: 18_000, startedAt: 10_000 } },
        },
      ],
      id: 'run-ctr-1',
      state: 'finished',
    }
    const ws = Scoreboard.mergeNanoevalGroup(
      {
        agent: 'nc-sol',
        effort: 'max',
        id: 'nc-sol-ws',
        kind: 'stock',
        label: 'nanocode · GPT-6.2 Sol (workspace)',
        model: 'GPT-6.2 Sol',
        runIds: ['run-ws-1'],
        suite: 'terminal-bench',
      },
      [wsRun],
    )
    const ctr = Scoreboard.mergeNanoevalGroup(
      {
        agent: 'nc-sol',
        effort: 'max',
        id: 'nc-sol-ctr',
        kind: 'stock',
        label: 'nanocode · GPT-6.2 Sol (ns)',
        model: 'GPT-6.2 Sol',
        runIds: ['run-ctr-1'],
        suite: 'terminal-bench',
      },
      [ctrRun],
    )
    Assert.equal(ws.backend, 'workspace')
    Assert.equal(ws.executionMode, 'sandboxless')
    Assert.equal(ws.medianDurationSec, 20)
    Assert.equal(ws.medianSetupSec, 0.5)
    Assert.equal(ctr.backend, 'ns')
    Assert.equal(ctr.executionMode, 'container')
    Assert.equal(ctr.medianDurationSec, 60)
    Assert.equal(ctr.medianSetupSec, 8)

    const cmp = Scoreboard.compareSandboxlessVsContainer(ws, ctr)
    Assert.equal(cmp.overlapTasks, 2)
    Assert.equal(cmp.deltaPoints, 50)
    Assert.equal(cmp.speedupFactor, 3)
    Assert.equal(cmp.costDeltaPct, -75)
    Assert.equal(cmp.ahead, 1)
    Assert.equal(cmp.tied, 1)
  })

  it('does not overwrite previously failed attempts when merging failure-only reruns', () => {
    const parent: Scoreboard.RunSnapshot = {
      agents: { arm: { costUsd: 0.45 } },
      attempts: [
        {
          agent: 'arm',
          id: 'a1',
          n: 1,
          outcome: 'passed',
          reward: 1,
          task: 't1',
        },
        {
          agent: 'arm',
          id: 'a2',
          n: 1,
          outcome: 'failed',
          reward: 0,
          task: 't2',
        },
        {
          agent: 'arm',
          failure: { kind: 'environment', message: 'HTTP 503' },
          id: 'a3',
          n: 1,
          outcome: 'errored',
          reward: null,
          task: 't3',
        },
      ],
      counts: { errored: 1, failed: 1, passed: 1 },
      id: 'run-parent',
      name: 'parent',
      state: 'finished',
    }
    const selectiveRerun: Scoreboard.RunSnapshot = {
      agents: { arm: { costUsd: 0.4 } },
      attempts: [
        {
          agent: 'arm',
          id: 'b2',
          n: 1,
          outcome: 'passed',
          reward: 1,
          task: 't2',
        },
        {
          agent: 'arm',
          id: 'b3',
          n: 1,
          outcome: 'passed',
          reward: 1,
          task: 't3',
        },
      ],
      counts: { passed: 2 },
      id: 'run-selective-rerun',
      name: 'rerun',
      state: 'finished',
    }
    const merged = Scoreboard.mergeNanoevalGroup(
      {
        agent: 'arm',
        effort: 'max',
        harness: 'nanocode',
        id: 'nc-sel',
        kind: 'baseline',
        label: 'nanocode',
        model: 'GPT-6.2 Sol',
        runIds: ['run-parent', 'run-selective-rerun'],
        suite: 'terminal-bench',
      },
      [parent, selectiveRerun],
    )
    Assert.equal(merged.perTask['t2']?.passed, 0)
    Assert.equal(merged.perTask['t2']?.scored, 1)
    Assert.equal(merged.perTask['t3']?.passed, 1)
    Assert.equal(merged.perTask['t3']?.scored, 1)
    Assert.equal(merged.passed, 2)
    Assert.equal(merged.failed, 1)
    Assert.equal(merged.scored, 3)
  })

  it('counts agent-fault errors in scored denominator while keeping infra errors separate', () => {
    const run: Scoreboard.RunSnapshot = {
      agents: { arm: { costUsd: 0.3 } },
      attempts: [
        {
          agent: 'arm',
          id: 'a1',
          n: 1,
          outcome: 'passed',
          reward: 1,
          task: 't1',
        },
        {
          agent: 'arm',
          failure: { kind: 'agent_out_of_memory', message: 'OOM killed' },
          id: 'a2',
          n: 1,
          outcome: 'errored',
          reward: null,
          task: 't2',
        },
        {
          agent: 'arm',
          failure: { kind: 'environment', message: 'HTTP 429' },
          id: 'a3',
          n: 1,
          outcome: 'errored',
          reward: null,
          task: 't3',
        },
      ],
      counts: { errored: 2, passed: 1 },
      id: 'run-agent-err',
      name: 'agent-err',
      state: 'finished',
    }
    const merged = Scoreboard.mergeNanoevalGroup(
      {
        agent: 'arm',
        effort: 'max',
        harness: 'nanocode',
        id: 'nc-err',
        kind: 'baseline',
        label: 'nanocode',
        model: 'GPT-6.2 Sol',
        runIds: ['run-agent-err'],
        suite: 'terminal-bench',
      },
      [run],
    )
    Assert.equal(merged.scored, 2)
    Assert.equal(merged.passed, 1)
    Assert.equal(merged.errored, 2)
    Assert.equal(merged.tasksCovered, 2)
    Assert.equal(merged.score, 0.5)
    Assert.equal(merged.perTask['t2']?.scored, 1)
    Assert.equal(merged.perTask['t2']?.passed, 0)
    Assert.equal(merged.perTask['t3'], undefined)
  })

  it('computes non-zero ci95 on single-trial runs and requires 100% task coverage for Pareto', () => {
    const singleTrial = Scoreboard.computeTaskMean({
      t1: { passed: 1, scored: 1 },
      t2: { passed: 0, scored: 1 },
      t3: { passed: 1, scored: 1 },
      t4: { passed: 0, scored: 1 },
    })
    Assert.equal(singleTrial.score, 0.5)
    Assert.ok(
      singleTrial.ci95 > 0.5 && singleTrial.ci95 < 0.65,
      'single-trial ci95 must be non-zero',
    )

    const tasks = Array.from({ length: 20 }, (_, i) => 't' + i)
    const fullPerTask = Object.fromEntries(tasks.map((t) => [t, { passed: 1, scored: 1 }]))
    const missingOnePerTask = Object.fromEntries(
      tasks.slice(0, 19).map((t) => [t, { passed: 1, scored: 1 }]),
    )
    const make = (
      id: string,
      perTask: Record<string, { passed: number; scored: number }>,
      costPerPass: number,
    ): Scoreboard.ScoreEntry => ({
      agentVersion: null,
      backend: 'ns',
      build: null,
      ci95: 0,
      comparable: true,
      costPerPass,
      costPerTrial: costPerPass,
      effort: 'max',
      errored: 0,
      errors: [],
      executionMode: 'container',
      failed: 0,
      firstEnvSec: null,
      harness: 'nanocode',
      id,
      kind: 'baseline',
      label: id,
      meanDurationSec: 10,
      medianDurationSec: 10,
      medianSetupSec: null,
      model: 'GPT-6.2 Sol',
      pareto: false,
      passed: Object.keys(perTask).length,
      perTask,
      pooledRate: 1,
      runIds: [],
      score: 1,
      scored: Object.keys(perTask).length,
      source: 'nanoeval',
      state: 'finished',
      tasksCovered: Object.keys(perTask).length,
      totalCostUsd: costPerPass * Object.keys(perTask).length,
      totalRows: 20,
      unclaimed: 0,
    })
    const suite = Scoreboard.assembleSuite({
      entries: [make('partial-19', missingOnePerTask, 0.5), make('full-20', fullPerTask, 2.0)],
      suite: 'terminal-bench',
      tasks,
      version: '4.1.0',
    })
    Assert.equal(suite.entries.find((e) => e.id === 'partial-19')?.pareto, false)
    Assert.equal(suite.entries.find((e) => e.id === 'full-20')?.pareto, true)
  })
})
