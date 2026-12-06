import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentText, parseAgent } from '../cli/nanoeval.ts'
import * as Compare from '../src/Compare.ts'
import * as Config from '../src/Config.ts'
import * as Turn from '../src/Turn.ts'

test('nanocode-pi parses for both Claude and GPT-6.2 models and routes session harness', () => {
  const gpt = parseAgent('nc-pi-gpt=nanocode-pi:gpt-6.2-astra:high')
  assert.equal(gpt.provider, 'nanocode-pi')
  assert.equal(gpt.model, 'gpt-6.2-astra')
  assert.equal(gpt.thinking, 'high')
  assert.equal(Config.harness(gpt), 'session')
  assert.equal(Config.isSession(gpt.provider), true)
  assert.equal(Config.wireProvider(gpt), 'codex')
  assert.equal(agentText(gpt), 'nc-pi-gpt=nanocode-pi:gpt-6.2-astra:high')

  const claude = parseAgent('nc-pi-claude=nanocode-pi:claude-opus-5-5:high')
  assert.equal(claude.provider, 'nanocode-pi')
  assert.equal(Config.harness(claude), 'session')
  assert.equal(Config.wireProvider(claude), 'claude')
  assert.equal(Compare.harness(claude), 'nanocode (pi)')

  const turn: Turn.Turn = {
    model: claude.model,
    prompt: 'solve it',
    provider: 'pi',
    requestId: 'req-1',
    thinking: 'high',
  }
  const body = Turn.body(turn)
  assert.equal(body.provider, 'pi')
  assert.equal(body.model, 'claude-opus-5-5')
})
