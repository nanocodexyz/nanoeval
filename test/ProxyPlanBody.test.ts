import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Proxy from '../src/Proxy.ts'

const encode = (value: unknown): ArrayBuffer =>
  new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer

const decode = (buffer: ArrayBuffer): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(buffer)) as Record<string, unknown>

test('planBody preserves x-anthropic-billing-header at index 0 when injecting claudePlanIdentity', () => {
  const input = {
    model: 'claude-opus-5-5',
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.0; cch=abc;' },
      { type: 'text', text: 'Custom instructions' },
    ],
    messages: [{ role: 'user', content: 'hi' }],
  }
  const out = decode(
    Proxy.planBody({ body: encode(input), path: 'v1/messages', provider: 'claude' }),
  )
  const system = out['system'] as Array<{ text: string }>
  assert.equal(system.length, 3)
  assert.ok(system[0]!.text.startsWith('x-anthropic-billing-header:'))
  assert.equal(system[1]!.text, Proxy.claudePlanIdentity)
  assert.equal(system[2]!.text, 'Custom instructions')
})

test('planBody strips max_output_tokens and sets store=false even when codex instructions are already present', () => {
  const input = {
    model: 'gpt-6.2-astra',
    instructions: 'Already set instructions',
    input: [{ role: 'user', content: 'hi' }],
    store: true,
    max_output_tokens: 32000,
  }
  const out = decode(Proxy.planBody({ body: encode(input), path: 'responses', provider: 'codex' }))
  assert.equal(out['instructions'], 'Already set instructions')
  assert.equal(out['store'], false)
  assert.equal('max_output_tokens' in out, false)
})

test('planBody promotes leading developer item to instructions and strips max_output_tokens', () => {
  const input = {
    model: 'gpt-6.2-astra',
    input: [
      { role: 'developer', content: 'Pi system prompt' },
      { role: 'user', content: 'hi' },
    ],
    max_output_tokens: 16000,
  }
  const out = decode(Proxy.planBody({ body: encode(input), path: 'responses', provider: 'codex' }))
  assert.equal(out['instructions'], 'Pi system prompt')
  assert.deepEqual(out['input'], [{ role: 'user', content: 'hi' }])
  assert.equal(out['store'], false)
  assert.equal('max_output_tokens' in out, false)
})
