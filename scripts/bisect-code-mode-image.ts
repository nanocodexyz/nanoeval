import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'
import * as HarnessBisect from '../src/HarnessBisect.ts'

const root = Path.resolve(import.meta.dirname, '..')

const { values } = parseArgs({
  options: {
    json: { default: false, type: 'boolean' },
    'simulate-bug': { default: false, type: 'boolean' },
    trace: { type: 'string' },
  },
})

const fixturePath = Path.join(
  root,
  'suites',
  'harness-bisect',
  'tasks',
  'code-mode-image-recreation',
  'environment',
  'target-layout.png',
)

if (values.trace) {
  const payloads = JSON.parse(await Fs.readFile(values.trace, 'utf8')) as Record<string, unknown>[]
  const audit = HarnessBisect.inspectWireImages(payloads)
  if (values.json) console.log(JSON.stringify({ audit, trace: values.trace }, null, 2))
  else
    console.log(
      '[bisect-code-mode-image] trace=' +
        values.trace +
        ' multimodal=' +
        String(audit.multimodalImageBlocks) +
        ' stringifiedBase64=' +
        String(audit.stringifiedBase64TextBlocks) +
        ' status=' +
        (audit.passed ? 'PASS' : 'FAIL'),
    )
  if (!audit.passed) process.exitCode = 1
} else {
  const pngBytes = await Fs.readFile(fixturePath)
  const base64 = pngBytes.toString('base64')
  const dataUrl = 'data:image/png;base64,' + base64

  const fixedClaudeWire: Record<string, unknown> = {
    messages: [
      {
        content: [
          {
            content: [
              { text: 'Script completed\nWall time 0.1 seconds\nOutput:\n', type: 'text' },
              {
                source: { data: base64, media_type: 'image/png', type: 'base64' },
                type: 'image',
              },
            ],
            tool_use_id: 'toolu_exec_1',
            type: 'tool_result',
          },
        ],
        role: 'user',
      },
    ],
    model: 'claude-sonnet-5-5',
  }

  const fixedCodexWire: Record<string, unknown> = {
    input: [
      {
        call_id: 'call_exec_1',
        output: [
          { text: 'Script completed\nWall time 0.1 seconds\nOutput:\n', type: 'input_text' },
          { detail: 'high', image_url: dataUrl, type: 'input_image' },
        ],
        type: 'function_call_output',
      },
    ],
    model: 'gpt-6.2-sol',
  }

  const brokenLayoutConfigWire: Record<string, unknown> = {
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
            tool_use_id: 'toolu_exec_blind',
            type: 'tool_result',
          },
        ],
        role: 'user',
      },
    ],
    model: 'claude-sonnet-5-5',
  }

  const payloads = values['simulate-bug']
    ? [brokenLayoutConfigWire]
    : [fixedClaudeWire, fixedCodexWire]
  const activeAudit = HarnessBisect.inspectWireImages(payloads)
  const brokenAudit = HarnessBisect.inspectWireImages([brokenLayoutConfigWire])

  if (values.json) {
    console.log(
      JSON.stringify(
        {
          activeAudit,
          brokenReproAudit: brokenAudit,
          fixtureBytes: pngBytes.length,
          fixturePath,
          mode: values['simulate-bug'] ? 'bug-repro' : 'fixed-wire',
        },
        null,
        2,
      ),
    )
  } else {
    console.log(
      '[bisect-code-mode-image] fixture=' +
        String(pngBytes.length) +
        'B fixed=' +
        (activeAudit.passed ? 'PASS' : 'FAIL') +
        ' multimodalBlocks=' +
        String(activeAudit.multimodalImageBlocks) +
        ' bugReproDetected=' +
        String(!brokenAudit.passed && brokenAudit.stringifiedBase64TextBlocks === 1),
    )
    for (const violation of activeAudit.violations) console.log('  violation: ' + violation)
  }

  if (!activeAudit.passed) process.exitCode = 1
}
