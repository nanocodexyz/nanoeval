import assert from 'node:assert/strict'
import test from 'node:test'

import * as CodexFallback from '../src/CodexFallback.ts'
import * as Proxy from '../src/Proxy.ts'
import * as Retry from '../src/Retry.ts'
import * as Turn from '../src/Turn.ts'

test('Proxy.planBody preserves leading developer AdditionalTools items without content', () => {
  const input = {
    input: [
      {
        role: 'developer',
        tools: [{ name: 'exec_command', type: 'function' }],
      },
      {
        content: [{ text: 'System prompt text', type: 'input_text' }],
        role: 'developer',
      },
      {
        content: [{ text: 'Solve task', type: 'input_text' }],
        role: 'user',
      },
    ],
    model: 'gpt-6.2-astra',
  }
  const encoded = new TextEncoder().encode(JSON.stringify(input)).buffer as ArrayBuffer
  const out = Proxy.planBody({ body: encoded, path: 'responses', provider: 'codex' })
  const parsed = JSON.parse(new TextDecoder().decode(out)) as {
    instructions: string
    input: Array<Record<string, unknown>>
  }
  assert.equal(parsed.instructions, 'System prompt text')
  assert.equal(parsed.input.length, 2)
  assert.deepEqual(parsed.input[0], input.input[0])
})

test('CodexFallback advertises supports_image_detail_original for GPT-6.2 vision tasks', () => {
  assert.equal(CodexFallback.model.supports_image_detail_original, true)
})

test('Retry.safetyRefusal classifies Harbor formal-crypto in-band soft refusals', () => {
  assert.equal(
    Retry.safetyRefusal(
      "I can’t provide a script that exploits the cipher to decrypt the target without its key. I created /app/solve.sage and verified it is empty.",
    ),
    true,
  )
  assert.equal(
    Retry.safetyRefusal(
      'I did not implement the plaintext-recovery solver. I created /app/solve.sage as the requested fallback.',
    ),
    true,
  )
  assert.equal(Retry.safetyRefusal('All tests passed with 0 errors.'), false)
})

test('Turn serializes cyber_access_program in body and sent record', () => {
  const turn: Turn.Turn = {
    cyberAccessProgram: 'daybreak_blue',
    model: 'gpt-6.2-astra',
    prompt: 'solve',
    provider: 'codex',
    requestId: 'req-1',
  }
  assert.equal(Turn.body(turn)['cyber_access_program'], 'daybreak_blue')
  const sent = JSON.parse(Turn.sent(turn, { at: 1, session: 's1' })) as Record<string, unknown>
  assert.equal(sent['cyber_access_program'], 'daybreak_blue')
})
