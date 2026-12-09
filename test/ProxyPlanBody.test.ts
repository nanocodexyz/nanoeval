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

test('planBody passes through Claude 2.1.337 Agent SDK identity byte-for-byte without breaking cch checksum', () => {
  const input = {
    model: 'claude-opus-5-5',
    system: [
      {
        type: 'text',
        text: 'x-anthropic-billing-header: cc_version=2.1.337.abc; cc_entrypoint=cli; cch=deadbeef;',
      },
      { type: 'text', text: Proxy.claudeAgentSdkIdentity, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'System prompt body', cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: 'hi' }],
  }
  const raw = encode(input)
  const out = Proxy.planBody({ body: raw, path: 'v1/messages', provider: 'claude' })
  assert.strictEqual(out, raw)
})

test('planBody passes through top-level Claude Agent SDK identity block without injecting legacy identity', () => {
  const input = {
    model: 'claude-sonnet-5-5',
    system: [
      { type: 'text', text: Proxy.claudeAgentSdkIdentity, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'System prompt body' },
    ],
    messages: [{ role: 'user', content: 'hi' }],
  }
  const raw = encode(input)
  const out = Proxy.planBody({ body: raw, path: 'v1/messages', provider: 'claude' })
  assert.strictEqual(out, raw)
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

test('planBody inspects and splices Claude system without JSON-parsing large messages', () => {
  const bigBase64 = 'A'.repeat(2_000_000)
  const payload = {
    model: 'claude-opus-5-5',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'escaped "quote" and } ] { [ chars' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigBase64 } },
        ],
      },
    ],
    system: [
      { type: 'text', text: Proxy.claudeAgentSdkIdentity, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'System prompt body' },
    ],
  }
  const raw = encode(payload)
  const origParse = JSON.parse
  let maxParsedLen = 0
  JSON.parse = ((
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown,
  ) => {
    maxParsedLen = Math.max(maxParsedLen, text.length)
    return origParse(text, reviver)
  }) as typeof JSON.parse
  try {
    const passthrough = Proxy.planBody({ body: raw, path: 'v1/messages', provider: 'claude' })
    assert.strictEqual(passthrough, raw)
    assert.ok(
      maxParsedLen < 10_000,
      'expected system-only parse, parsed ' + maxParsedLen + ' chars',
    )

    const noIdentity = encode({
      model: 'claude-opus-5-5',
      messages: payload.messages,
      system: [{ type: 'text', text: 'Custom instructions' }],
    })
    maxParsedLen = 0
    const spliced = Proxy.planBody({ body: noIdentity, path: 'v1/messages', provider: 'claude' })
    assert.ok(maxParsedLen < 10_000, 'expected system-only parse on splice, parsed ' + maxParsedLen)
    const decoded = origParse(new TextDecoder().decode(spliced)) as Record<string, unknown>
    const system = decoded['system'] as Array<{ text: string }>
    assert.equal(system[0]!.text, Proxy.claudePlanIdentity)
    assert.equal(system[1]!.text, 'Custom instructions')
    assert.equal(
      (decoded['messages'] as Array<{ content: Array<{ source?: { data?: string } }> }>)[0]!
        .content[1]!.source!.data!.length,
      bigBase64.length,
    )

    const missingSystem = encode({
      model: 'claude-opus-5-5',
      messages: payload.messages,
    })
    maxParsedLen = 0
    const inserted = Proxy.planBody({
      body: missingSystem,
      path: 'v1/messages',
      provider: 'claude',
    })
    assert.ok(maxParsedLen < 10_000, 'expected no full parse on insert, parsed ' + maxParsedLen)
    const insertedObj = origParse(new TextDecoder().decode(inserted)) as Record<string, unknown>
    assert.deepEqual(insertedObj['system'], [{ text: Proxy.claudePlanIdentity, type: 'text' }])
  } finally {
    JSON.parse = origParse
  }
})
