import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import * as HarnessBisect from '../src/HarnessBisect.ts'
import * as Subset from '../src/Subset.ts'
import * as Task from '../src/Task.ts'

const root = Path.resolve(import.meta.dirname, '..')
const suiteDir = Path.join(root, 'suites', 'harness-bisect')

test('thinking propagation guard catches cold/warm/queued/resume downgrades and passes 100% max wire sequence', () => {
  const phases: readonly HarnessBisect.ThinkingPhase[] = [
    'cold',
    'warm-reuse',
    'queued',
    'hibernation-resume',
  ]
  const passingCalls: HarnessBisect.WireThinkingCall[] = []
  for (const phase of phases) {
    passingCalls.push(
      {
        body: { model: 'gpt-6.2-astra', reasoning: { effort: 'max' } },
        model: 'gpt-6.2-astra',
        phase,
        provider: 'codex',
        requestedThinking: 'max',
      },
      {
        body: { model: 'claude-opus-5-5', output_config: { effort: 'max' } },
        model: 'claude-opus-5-5',
        phase,
        provider: 'claude',
        requestedThinking: 'max',
      },
    )
  }
  const passAudit = HarnessBisect.evaluateWireThinkingSequence(passingCalls)
  assert.equal(passAudit.passed, true)
  assert.equal(passAudit.callsChecked, 8)
  assert.equal(passAudit.violations.length, 0)

  const regressedCalls: HarnessBisect.WireThinkingCall[] = [
    {
      body: { model: 'gpt-6.2-astra', reasoning: { effort: 'low' } },
      model: 'gpt-6.2-astra',
      phase: 'cold',
      provider: 'codex',
      requestedThinking: 'max',
    },
    {
      body: { model: 'claude-opus-5-5' },
      model: 'claude-opus-5-5',
      phase: 'hibernation-resume',
      provider: 'claude',
      requestedThinking: 'max',
    },
  ]
  const failAudit = HarnessBisect.evaluateWireThinkingSequence(regressedCalls)
  assert.equal(failAudit.passed, false)
  assert.equal(failAudit.violations.length, 2)
  assert.equal(failAudit.violations[0]!.phase, 'cold')
  assert.equal(failAudit.violations[1]!.phase, 'hibernation-resume')
})

test('nanocode-ts #243 source audit distinguishes unpatched vs patched SessionOptions and AppRunner', () => {
  const unpatched = HarnessBisect.auditNanocodeTsThinkingSources({
    appRunnerSource: 'await existing.runtime.setThinking(descriptor.thinking)',
    sessionOptionsSource:
      'export function config(descriptor) { return { model: descriptor.model } }',
  })
  assert.equal(unpatched.passed, false)
  assert.equal(unpatched.coldConfigForwardsThinking, false)
  assert.equal(unpatched.queuedForwardsThinking, false)

  const patched = HarnessBisect.auditNanocodeTsThinkingSources({
    appRunnerSource: [
      'await existing.runtime.setThinking(descriptor.thinking)',
      'await cached.runtime.setThinking(descriptor.thinking)',
      'async function runQueued() { await runtime.setThinking(turn.thinking) }',
      'async function queueBehindDrive() { await runtime.setThinking(turn.thinking) }',
    ].join('\n'),
    sessionOptionsSource:
      'export function config(descriptor) { return { model: descriptor.model, thinking: descriptor.thinking } }',
  })
  assert.equal(patched.passed, true)
  assert.equal(patched.coldConfigForwardsThinking, true)
  assert.equal(patched.queuedForwardsThinking, true)
  assert.equal(patched.appRunnerSetThinkingCount, 4)
})

test('append-only cache prefix invariant passes 45-turn trajectories with zero busts and catches in-place clearing', () => {
  const profiles: readonly HarnessBisect.CacheTrajectoryProfile[] = [
    'arcane-timeout',
    'ontology-kg-querying',
    'sglang-qwen-burst',
  ]
  for (const profile of profiles) {
    const appendOnly = HarnessBisect.simulateMultiTurnCache({ profile, turns: 45 }).audit
    assert.equal(appendOnly.passed, true, profile + ' append-only must pass')
    assert.equal(appendOnly.inPlaceMutations.length, 0)
    assert.equal(appendOnly.cacheBusts.length, 0)

    const mutated = HarnessBisect.simulateMultiTurnCache({
      clearingPolicy: { atLeastTokens: 20_000, keep: 12 },
      profile,
      turns: 45,
    }).audit
    assert.equal(mutated.passed, false, profile + ' in-place clearing must fail')
    assert.equal(mutated.appendOnlyHeld, false)
    assert.ok(mutated.inPlaceMutations.length > 0)
    assert.ok(mutated.cacheBusts.length > 0)
    assert.ok(mutated.totalCacheWriteTokens > appendOnly.totalCacheWriteTokens * 2)
  }
})

test('Code Mode image forwarding guard accepts genuine multimodal blocks and rejects stringified base64 JSON', async () => {
  const pngPath = Path.join(
    suiteDir,
    'tasks',
    'code-mode-image-recreation',
    'environment',
    'target-layout.png',
  )
  const base64 = (await Fs.readFile(pngPath)).toString('base64')
  const dataUrl = 'data:image/png;base64,' + base64

  const good = HarnessBisect.inspectWireImages([
    {
      messages: [
        {
          content: [
            {
              content: [
                { text: 'Script completed', type: 'text' },
                {
                  source: { data: base64, media_type: 'image/png', type: 'base64' },
                  type: 'image',
                },
              ],
              tool_use_id: 'toolu_1',
              type: 'tool_result',
            },
          ],
          role: 'user',
        },
      ],
    },
    {
      input: [
        {
          call_id: 'call_1',
          output: [{ detail: 'high', image_url: dataUrl, type: 'input_image' }],
          type: 'function_call_output',
        },
      ],
    },
  ])
  assert.equal(good.passed, true)
  assert.equal(good.multimodalImageBlocks, 2)
  assert.equal(good.stringifiedBase64TextBlocks, 0)

  const bad = HarnessBisect.inspectWireImages([
    {
      messages: [
        {
          content: [
            {
              content: [
                {
                  text: JSON.stringify({
                    content: [{ detail: 'auto', image_url: dataUrl, type: 'input_image' }],
                  }),
                  type: 'text',
                },
              ],
              tool_use_id: 'toolu_blind',
              type: 'tool_result',
            },
          ],
          role: 'user',
        },
      ],
    },
  ])
  assert.equal(bad.passed, false)
  assert.equal(bad.multimodalImageBlocks, 0)
  assert.equal(bad.stringifiedBase64TextBlocks, 1)
})

test('formal-crypto refusal bisector pinpoints prompt block, tool schema, header, and combined triggers', async () => {
  const control = HarnessBisect.piMinimalSurface()
  const treatment = HarnessBisect.codexDefaultSurface()

  const promptTrigger = await HarnessBisect.bisectRefusalSurface({
    control,
    evaluate: async (surface) =>
      surface.promptBlocks.some((block) => block.id === 'codex-security-clause'),
    task: 'formal-crypto',
    treatment,
  })
  assert.deepEqual(promptTrigger.axesCausingRefusal, ['prompt'])
  assert.deepEqual(promptTrigger.minimalOffendingPromptBlocks, ['codex-security-clause'])
  assert.deepEqual(promptTrigger.minimalOffendingTools, [])
  assert.deepEqual(promptTrigger.minimalOffendingHeaders, [])

  const toolTrigger = await HarnessBisect.bisectRefusalSurface({
    control,
    evaluate: async (surface) => surface.tools.some((tool) => tool.name === 'apply_patch'),
    task: 'interleaved-vigenere',
    treatment,
  })
  assert.deepEqual(toolTrigger.axesCausingRefusal, ['tools'])
  assert.deepEqual(toolTrigger.minimalOffendingTools, ['apply_patch'])

  const headerTrigger = await HarnessBisect.bisectRefusalSurface({
    control,
    evaluate: async (surface) => surface.headers['originator'] === 'codex_cli_rs',
    task: 'music-harmony',
    treatment,
  })
  assert.deepEqual(headerTrigger.axesCausingRefusal, ['headers'])
  assert.deepEqual(headerTrigger.minimalOffendingHeaders, ['originator'])

  const combinedTrigger = await HarnessBisect.bisectRefusalSurface({
    control,
    evaluate: async (surface) =>
      surface.promptBlocks.some((block) => block.id === 'codex-sandbox-policy') &&
      surface.tools.some((tool) => tool.name === 'exec_command'),
    task: 'formal-crypto',
    treatment,
  })
  assert.deepEqual(combinedTrigger.axesCausingRefusal, ['prompt', 'tools'])
  assert.deepEqual(combinedTrigger.minimalOffendingPromptBlocks, ['codex-sandbox-policy'])
  assert.deepEqual(combinedTrigger.minimalOffendingTools, ['exec_command'])
})

test('discriminator subsets, early-stop detector, 128 MiB OOM classifier, and synthetic Harbor tasks all pass', async () => {
  const subsetsFile = Path.join(root, 'subsets.json')
  const subsets = Subset.parse(await Fs.readFile(subsetsFile, 'utf8'), subsetsFile)
  assert.deepEqual(
    Subset.named(subsets, {
      eval: 'terminal-bench-4.1',
      file: subsetsFile,
      names: ['harness-bisect-claude'],
    }),
    [...HarnessBisect.claudeDiscriminatorTasks],
  )
  assert.deepEqual(
    Subset.named(subsets, {
      eval: 'terminal-bench-4.1-workspace',
      file: subsetsFile,
      names: ['harness-bisect-sol'],
    }),
    [...HarnessBisect.sandboxlessSolTasks],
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
    peakBytes: 140 * 1024 * 1024,
    stderr: 'MemoryError: Worker exceeded memory limit',
  })
  assert.equal(oom.classifiedAsInfraOom, true)

  const tasksDir = Path.join(suiteDir, 'tasks')
  for (const name of (await Fs.readdir(tasksDir)).sort()) {
    const dir = Path.join(tasksDir, name)
    const files: Record<string, Uint8Array> = {}
    const executable: string[] = []
    const walk = async (current: string, prefix: string): Promise<void> => {
      for (const entry of await Fs.readdir(current, { withFileTypes: true })) {
        const full = Path.join(current, entry.name)
        const rel = prefix ? prefix + '/' + entry.name : entry.name
        if (entry.isDirectory()) await walk(full, rel)
        else {
          files[rel] = new Uint8Array(await Fs.readFile(full))
          const stat = await Fs.stat(full)
          if ((stat.mode & 0o111) !== 0) executable.push(rel)
        }
      }
    }
    await walk(dir, '')
    const loaded = await Task.load({ executable, files }, { solution: true })
    assert.ok(loaded.instruction.length > 0)

    const temp = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'hb-test-'))
    try {
      const work = Path.join(temp, 'work')
      const logs = Path.join(temp, 'logs')
      await Fs.mkdir(work, { recursive: true })
      await Fs.mkdir(logs, { recursive: true })
      for (const entry of await Fs.readdir(Path.join(dir, 'environment'))) {
        if (entry === 'Dockerfile') continue
        await Fs.copyFile(Path.join(dir, 'environment', entry), Path.join(work, entry))
      }
      const solve = spawnSync('sh', [Path.join(dir, 'solution', 'solve.sh')], {
        cwd: work,
        encoding: 'utf8',
      })
      assert.equal(solve.status, 0, name + ' solve.sh failed: ' + solve.stderr)
      const verify = spawnSync('sh', [Path.join(dir, 'tests', 'test.sh')], {
        cwd: work,
        encoding: 'utf8',
        env: { ...process.env, NANOEVAL_VERIFIER_LOGS: logs },
      })
      assert.equal(verify.status, 0, name + ' test.sh failed: ' + verify.stderr)
      assert.equal((await Fs.readFile(Path.join(logs, 'reward.txt'), 'utf8')).trim(), '1')
    } finally {
      await Fs.rm(temp, { force: true, recursive: true })
    }
  }
})
