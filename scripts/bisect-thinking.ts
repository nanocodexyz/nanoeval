import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'
import * as HarnessBisect from '../src/HarnessBisect.ts'
import * as Turn from '../src/Turn.ts'

const root = Path.resolve(import.meta.dirname, '..')

const { values } = parseArgs({
  options: {
    json: { default: false, type: 'boolean' },
    'nanocode-ts': { type: 'string' },
    'simulate-regression': { default: false, type: 'boolean' },
  },
})

async function readFirstExisting(
  paths: readonly string[],
): Promise<{ path: string; text: string }> {
  for (const candidate of paths) {
    try {
      return { path: candidate, text: await Fs.readFile(candidate, 'utf8') }
    } catch {}
  }
  throw new Error('none of the candidate paths exist: ' + paths.join(', '))
}

const tsRoot = values['nanocode-ts']
  ? Path.resolve(values['nanocode-ts'])
  : Path.join(root, 'node_modules', 'nanocode-ts')

const sessionOptions = await readFirstExisting([
  Path.join(tsRoot, 'src', 'cloudflare', 'internal', 'SessionOptions.ts'),
  Path.join(tsRoot, 'dist', 'cloudflare', 'internal', 'SessionOptions.js'),
])
const appRunner = await readFirstExisting([
  Path.join(tsRoot, 'src', 'cloudflare', 'internal', 'AppRunner.ts'),
  Path.join(tsRoot, 'dist', 'cloudflare', 'internal', 'AppRunner.js'),
])

const sourceAudit = HarnessBisect.auditNanocodeTsThinkingSources({
  appRunnerSource: appRunner.text,
  sessionOptionsSource: sessionOptions.text,
})

const turnBodies = (['codex', 'claude'] as const).map((provider) => {
  const model = provider === 'codex' ? 'gpt-6.2-astra' : 'claude-opus-5-5'
  const body = Turn.body({
    hand: 'slot',
    model,
    prompt: 'Verify thinking=max propagation.',
    provider,
    requestId: 'bisect-thinking-' + provider,
    thinking: 'max',
  })
  return { body, model, provider }
})

const dropCold = values['simulate-regression'] || !sourceAudit.coldConfigForwardsThinking
const dropQueued = values['simulate-regression'] || !sourceAudit.queuedForwardsThinking
const dropWarm = values['simulate-regression'] || sourceAudit.appRunnerSetThinkingCount < 4

const phases: readonly HarnessBisect.ThinkingPhase[] = [
  'cold',
  'warm-reuse',
  'queued',
  'hibernation-resume',
]

const wireCalls: HarnessBisect.WireThinkingCall[] = []
for (const entry of turnBodies) {
  for (const phase of phases) {
    const downgraded =
      (phase === 'cold' && dropCold) ||
      (phase === 'queued' && dropQueued) ||
      (phase === 'warm-reuse' && dropWarm) ||
      (phase === 'hibernation-resume' && dropCold)
    const effort = downgraded
      ? entry.provider === 'codex'
        ? 'low'
        : 'medium'
      : (entry.body.thinking ?? 'low')
    wireCalls.push({
      body:
        entry.provider === 'codex'
          ? { model: entry.model, reasoning: { effort } }
          : { model: entry.model, output_config: { effort } },
      model: entry.model,
      phase,
      provider: entry.provider,
      requestedThinking: 'max',
    })
  }
}

const wireAudit = HarnessBisect.evaluateWireThinkingSequence(wireCalls)
const passed = sourceAudit.passed && wireAudit.passed

const report = {
  appRunnerPath: appRunner.path,
  passed,
  sessionOptionsPath: sessionOptions.path,
  sourceAudit,
  wireAudit,
}

if (values.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(
    '[bisect-thinking] target=' +
      tsRoot +
      ' source=' +
      (sourceAudit.passed ? 'PASS' : 'FAIL') +
      ' wire=' +
      (wireAudit.passed ? 'PASS' : 'FAIL') +
      ' calls=' +
      String(wireAudit.callsChecked),
  )
  for (const finding of sourceAudit.findings) console.log('  source-finding: ' + finding)
  for (const violation of wireAudit.violations) {
    console.log(
      '  wire-violation: provider=' +
        violation.provider +
        ' model=' +
        violation.model +
        ' phase=' +
        violation.phase +
        ' expected=' +
        violation.expected +
        ' actual=' +
        String(violation.actual),
    )
  }
}

if (!passed) process.exitCode = 1
