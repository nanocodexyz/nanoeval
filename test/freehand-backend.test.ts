import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentText, parseAgent } from '../cli/nanoeval.ts'
import * as Blocklist from '../src/Blocklist.ts'
import * as Compare from '../src/Compare.ts'
import * as Config from '../src/Config.ts'
import * as Proxy from '../src/Proxy.ts'
import * as Turn from '../src/Turn.ts'

test('nanocode-freehand parses for Claude and GPT models and routes session harness', () => {
  const gpt = parseAgent('fh-gpt=nanocode-freehand:gpt-6.2-astra:high')
  assert.equal(gpt.provider, 'nanocode-freehand')
  assert.equal(gpt.model, 'gpt-6.2-astra')
  assert.equal(gpt.thinking, 'high')
  assert.equal(Config.harness(gpt), 'session')
  assert.equal(Config.wireProvider(gpt), 'codex')
  assert.equal(agentText(gpt), 'fh-gpt=nanocode-freehand:gpt-6.2-astra:high')

  const claude = parseAgent('fh-claude=nanocode-freehand:claude-opus-5-5')
  assert.equal(Config.harness(claude), 'session')
  assert.equal(Config.wireProvider(claude), 'claude')
  assert.equal(Compare.harness(claude), 'nanocode (freehand)')
  assert.ok(Blocklist.enforced.includes(claude.provider))

  assert.equal(Config.turnProvider('nanocode-freehand'), 'freehand')
  const body = Turn.body({
    model: claude.model,
    prompt: 'solve it',
    provider: 'freehand',
    requestId: 'req-1',
  })
  assert.equal(body.provider, 'freehand')
})

test('nanocode-freehand model requests go to the provider that the request names', () => {
  assert.equal(
    Proxy.egressProvider('freehand', new URL('https://api.anthropic.com/v1/messages')),
    'claude',
  )
  assert.equal(
    Proxy.egressProvider('freehand', new URL('https://chatgpt.com/backend-api/codex/responses')),
    'codex',
  )
})
