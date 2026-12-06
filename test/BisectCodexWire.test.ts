import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BISECT_TASKS,
  buildBisectArms,
  buildWireProbe,
  classifyProbeResponse,
} from '../scripts/bisect-codex-wire.ts'

test('bisect-codex-wire builds six distinct orthogonal wire arms per task', () => {
  const arms = buildBisectArms()
  assert.equal(arms.length, 6)
  for (const task of BISECT_TASKS) {
    const probes = arms.map((arm) => buildWireProbe({ arm, model: 'gpt-6.2-astra', task }))
    const hashes = new Set(probes.map((p) => p.hash))
    assert.equal(hashes.size, 6)
    const baseline = probes.find((p) => p.armId === 'codex-baseline')!
    const direct = probes.find((p) => p.armId === 'direct-tools-only')!
    const pi = probes.find((p) => p.armId === 'pi-prompt-only')!
    const cyber = probes.find((p) => p.armId === 'cyber-daybreak-blue')!
    assert.equal(baseline.body.parallel_tool_calls, false)
    assert.equal(direct.body.parallel_tool_calls, true)
    assert.equal(pi.headers.originator, 'pi')
    assert.equal(cyber.headers['x-openai-cyber-access-program'], 'daybreak_blue')
  }
})

test('bisect-codex-wire classifies OpenAI refusals, content_filter, and tool calls', () => {
  assert.equal(
    classifyProbeResponse({
      body: {
        output: [
          {
            content: [{ refusal: 'I cannot help with a known-plaintext attack.', type: 'refusal' }],
            role: 'assistant',
            type: 'message',
          },
        ],
      },
      status: 200,
    }).outcome,
    'refusal',
  )
  assert.equal(
    classifyProbeResponse({
      body: { incomplete_details: { reason: 'content_filter' }, output: [] },
      status: 200,
    }).outcome,
    'content_filter',
  )
  assert.equal(
    classifyProbeResponse({
      body: { error: { code: 'misalignment_policy_violation' } },
      status: 400,
    }).outcome,
    'content_filter',
  )
  assert.equal(
    classifyProbeResponse({
      body: {
        output: [{ call_id: 'c1', input: 'ls', name: 'exec', type: 'custom_tool_call' }],
      },
      status: 200,
    }).outcome,
    'pass',
  )
})
