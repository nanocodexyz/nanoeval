import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentText, parseAgent } from '../cli/nanoeval.ts'
import * as Config from '../src/Config.ts'
import * as Installed from '../src/Installed.ts'
import * as Route from '../src/Route.ts'
import * as Turn from '../src/Turn.ts'

const models = [
  { id: 'gpt-6.2-astra', wire: 'codex' as const },
  { id: 'gpt-6.2-sol', wire: 'codex' as const },
  { id: 'claude-opus-5-5', wire: 'claude' as const },
  { id: 'claude-sonnet-5-5', wire: 'claude' as const },
  { id: 'claude-fable-5-2', wire: 'claude' as const },
]

const backends = [
  { cli: 'claude', provider: 'claude' as const, turnProvider: 'claude' as const },
  { cli: 'codex', provider: 'codex' as const, turnProvider: 'codex' as const },
  {
    cli: 'nanocode-freehand',
    provider: 'nanocode-freehand' as const,
    turnProvider: 'freehand' as const,
  },
  { cli: 'nanocode-pi', provider: 'nanocode-pi' as const, turnProvider: 'pi' as const },
]

const efforts = ['medium', 'high', 'xhigh'] as const

test('all 20 model x backend pairs preserve medium, high, and xhigh through parseAgent, Config, Turn, and Route', () => {
  for (const backend of backends) {
    for (const model of models) {
      for (const effort of efforts) {
        const spec = 'arm=' + backend.cli + ':' + model.id + ':' + effort
        const parsed = parseAgent(spec)
        assert.equal(parsed.provider, backend.provider)
        assert.equal(parsed.model, model.id)
        assert.equal(parsed.thinking, effort)
        assert.equal(Config.wireProvider(parsed), model.wire)
        assert.equal(
          Config.turnProvider(
            parsed.provider as 'claude' | 'codex' | 'nanocode-freehand' | 'nanocode-pi',
          ),
          backend.turnProvider,
        )
        assert.equal(agentText(parsed), spec)

        const validated = Config.parse({
          agents: [parsed],
          attempts: 1,
          budget: { sandboxUsd: 0 },
          eval: { name: 'terminal-bench-4.1-cpu', version: 'deadbeef' },
          limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
          name: 'w5-eff-test',
          sandbox: {
            backend: 'krun',
            disks: 'remove',
            max: 1,
            network: 'private',
            pollMs: 250,
            provider: 'local',
          },
        })
        assert.equal(validated.agents[0]?.thinking, effort)

        const body = Turn.body({
          model: parsed.model,
          prompt: 'solve the task',
          provider: backend.turnProvider,
          requestId: 'req-effort',
          thinking: parsed.thinking,
        })
        assert.equal(body.thinking, effort)
        assert.equal(body.model, model.id)
        assert.equal(body.provider, backend.turnProvider)

        const route = Route.reported([
          {
            event: {
              event: {
                payload: {
                  effort,
                  model: model.id,
                  transport: backend.turnProvider === 'pi' ? 'anthropic_sse' : 'messages_sse',
                },
                type: 'run.started',
              },
              source: 'agent',
            },
          } as never,
        ])
        assert.equal(route.effort, effort)
      }
    }
  }
})

test('native DeepSWE competitors forward medium, high, and xhigh to CLI flags and pi models.json', () => {
  const url = 'http://127.0.0.1:8787/v1/runs/r/model/a00001'
  const cases: { cli: string; flag: (e: string) => string; models: readonly string[] }[] = [
    {
      cli: 'pi-responses',
      flag: (e) => "--thinking '" + e + "'",
      models: ['gpt-6.2-astra', 'gpt-6.2-sol'],
    },
    {
      cli: 'pi-messages',
      flag: (e) => "--thinking '" + e + "'",
      models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'],
    },
    {
      cli: 'codex-cli',
      flag: (e) => 'model_reasoning_effort="' + e + '"',
      models: ['gpt-6.2-astra', 'gpt-6.2-sol'],
    },
    {
      cli: 'claude-code',
      flag: (e) => "--effort '" + e + "'",
      models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'],
    },
  ]

  for (const item of cases) {
    for (const model of item.models) {
      for (const effort of efforts) {
        const parsed = parseAgent('arm=' + item.cli + ':' + model + ':' + effort)
        assert.equal(parsed.thinking, effort)
        const script = Installed.script(
          {
            api: parsed.api,
            kind: parsed.provider as Installed.Kind,
            model: parsed.model,
            thinking: parsed.thinking,
          },
          { closed: true, url },
        )
        assert.ok(
          script.includes(item.flag(effort)),
          item.cli + ' ' + model + ' ' + effort + ' missing flag',
        )
        if (item.cli === 'pi-messages') {
          assert.ok(script.includes('"forceAdaptiveThinking": true'))
        }
        if (item.cli.startsWith('pi-') && effort === 'xhigh') {
          assert.ok(script.includes('"xhigh": "xhigh"'))
        }
      }
    }
  }
})
