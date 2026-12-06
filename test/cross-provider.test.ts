import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { agentText, parseAgent } from '../cli/nanoeval.ts'
import * as Revision from '../cli/Revision.ts'
import * as Arms from '../src/Arms.ts'
import * as Blocklist from '../src/Blocklist.ts'
import * as Cascade from '../src/Cascade.ts'
import * as Compare from '../src/Compare.ts'
import * as Config from '../src/Config.ts'
import * as Proxy from '../src/Proxy.ts'
import * as Harbor from '../src/Harbor.ts'
import * as Ledger from '../src/Ledger.ts'
import type * as Result from '../src/Result.ts'
import type * as Sql from '../src/Sql.ts'
import * as Turn from '../src/Turn.ts'
import * as Runtime from './dst/Runtime.ts'

const backends = ['codex', 'claude', 'nanocode-pi'] as const

const models: readonly {
  harborProvider: 'anthropic' | 'openai'
  model: string
  wire: 'claude' | 'codex'
}[] = [
  { harborProvider: 'openai', model: 'gpt-6.2-astra', wire: 'codex' },
  { harborProvider: 'openai', model: 'gpt-6.2-sol', wire: 'codex' },
  { harborProvider: 'anthropic', model: 'claude-opus-5-5', wire: 'claude' },
  { harborProvider: 'anthropic', model: 'claude-sonnet-5-5', wire: 'claude' },
  { harborProvider: 'anthropic', model: 'claude-fable-5-2', wire: 'claude' },
]

function makeStorage() {
  const db = new DatabaseSync(':memory:')
  let alarmAt: number | null = null
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query)
      const trimmed = query.trim().toUpperCase()
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
        const rows = statement.all(...(bindings as never[])) as Record<string, unknown>[]
        return {
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          one: () => rows[0],
          raw: () => rows.map((row) => Object.values(row))[Symbol.iterator](),
          rowsRead: rows.length,
          rowsWritten: 0,
          toArray: () => rows,
        }
      }
      statement.run(...(bindings as never[]))
      const empty: Record<string, unknown>[] = []
      return {
        [Symbol.iterator]: () => empty[Symbol.iterator](),
        one: () => undefined,
        raw: () => empty.map(() => [])[Symbol.iterator](),
        rowsRead: 0,
        rowsWritten: 0,
        toArray: () => empty,
      }
    },
  }
  return {
    delete: async () => false,
    deleteAlarm: async () => {
      alarmAt = null
    },
    deleteAll: async () => {},
    get: async () => undefined,
    getAlarm: async () => alarmAt,
    list: async () => new Map(),
    put: async () => {},
    setAlarm: async (scheduled: Date | number) => {
      alarmAt = typeof scheduled === 'number' ? scheduled : scheduled.getTime()
    },
    sql,
    transactionSync: <T>(work: () => T) => work(),
  }
}

function baseConfig(
  agents: readonly Record<string, unknown>[],
  extra: Record<string, unknown> = {},
) {
  return {
    agents,
    attempts: 1,
    budget: { modelUsd: 10, sandboxUsd: 0 },
    eval: { name: 'matrix', version: 'deadbeef' },
    limits: { attachSec: 60, claims: 1, leaseSec: 60, setupSec: 60, stepRetries: 0 },
    name: 'cross-provider',
    sandbox: {
      backend: 'workspace',
      disks: 'keep',
      max: 0,
      network: 'host',
      pollMs: 250,
      provider: 'local',
      slots: 2,
    },
    ...extra,
  }
}

function makeAttempt(agent: Config.Agent): Result.Attempt {
  return {
    agent,
    finishedAt: 2000,
    id: 'a-' + agent.id,
    index: 1,
    outcome: 'passed',
    reward: 1,
    sandbox: null,
    session: 's-' + agent.id,
    startedAt: 1000,
    task: { checksum: 'b'.repeat(64), name: 'task-1' },
    timing: { agentExecution: { finishedAt: 1900, startedAt: 1100 } },
    usage: {
      cacheWriteTokens: 0,
      cachedTokens: 100,
      costUsd: 0.25,
      inputTokens: 500,
      modelCalls: 2,
      outputTokens: 50,
      reasoningTokens: 20,
      toolCalls: 1,
    },
  }
}

test('wireProvider resolves all 15 model x backend cells and model-family edge cases automatically', () => {
  for (const provider of backends) {
    for (const { model, wire } of models) {
      assert.equal(
        Config.wireProvider({ model, provider }),
        wire,
        provider + ':' + model + ' must route over ' + wire,
      )
    }
  }
  for (const provider of backends) {
    assert.equal(Config.wireProvider({ model: 'anthropic/claude-opus-5-5', provider }), 'claude')
    assert.equal(Config.wireProvider({ model: 'openai/gpt-6.2-astra', provider }), 'codex')
    assert.equal(Config.wireProvider({ model: 'opus', provider }), 'claude')
    assert.equal(Config.wireProvider({ model: 'sonnet', provider }), 'claude')
    assert.equal(Config.wireProvider({ model: 'haiku', provider }), 'claude')
    assert.equal(Config.wireProvider({ model: 'fable', provider }), 'claude')
    assert.equal(Config.wireProvider({ model: 'mythos-1', provider }), 'claude')
    assert.equal(Config.wireProvider({ model: 'o1', provider }), 'codex')
    assert.equal(Config.wireProvider({ model: 'o3-mini', provider }), 'codex')
    assert.equal(Config.wireProvider({ model: 'o4-mini', provider }), 'codex')
    assert.equal(Config.wireProvider({ model: 'codex-mini', provider }), 'codex')
  }
  assert.equal(Config.wireProvider({ model: 'custom', provider: 'codex' }), 'codex')
  assert.equal(Config.wireProvider({ model: 'custom', provider: 'claude' }), 'claude')
  assert.equal(Config.wireProvider({ model: 'custom', provider: 'nanocode-pi' }), 'claude')
  assert.equal(Config.wireProvider({ provider: 'codex' }), 'codex')
  assert.equal(Config.wireProvider({ provider: 'claude' }), 'claude')
  assert.equal(Config.wireProvider({ provider: 'nanocode-pi' }), 'claude')
  assert.equal(Config.turnProvider('claude'), 'claude')
  assert.equal(Config.turnProvider('codex'), 'codex')
  assert.equal(Config.turnProvider('nanocode-pi'), 'pi')
})

test('CLI parseAgent, agentText, and Config.parse accept all 15 cells with max thinking and plan payer checks', () => {
  const parsedAgents: Config.Agent[] = []
  for (const provider of backends) {
    for (const { model } of models) {
      const id = provider + '-' + model
      const spec = id + '=' + provider + ':' + model + ':max'
      const agent = parseAgent(spec)
      assert.equal(agent.id, id)
      assert.equal(agent.provider, provider)
      assert.equal(agent.model, model)
      assert.equal(agent.thinking, 'max')
      assert.equal(agentText(agent), spec)
      parsedAgents.push(agent)
    }
  }
  assert.equal(parsedAgents.length, 15)
  const config = Config.parse(
    baseConfig(parsedAgents, { webBlocklist: Blocklist.lists['terminal-bench'] }),
  )
  assert.equal(config.agents.length, 15)

  const claudeWireAgents = parsedAgents.filter((agent) => Config.wireProvider(agent) === 'claude')
  assert.equal(claudeWireAgents.length, 9)
  assert.equal(
    Config.parse(
      baseConfig(claudeWireAgents, {
        judge: { model: 'claude-opus-5-5', provider: 'codex' },
        payer: 'plan',
      }),
    ).payer,
    'plan',
  )

  for (const agent of parsedAgents.filter((entry) => Config.wireProvider(entry) === 'codex')) {
    assert.throws(
      () => Config.parse(baseConfig([agent], { payer: 'plan' })),
      new RegExp('and ' + agent.id + ' is codex'),
    )
  }
  assert.throws(
    () =>
      Config.parse(
        baseConfig([claudeWireAgents[0]!], {
          judge: { model: 'gpt-6.2-sol', provider: 'claude' },
          payer: 'plan',
        }),
      ),
    /and the judge is codex/,
  )
})

test('Turn.body keeps harness provider separate from wire model and applies harness orchestration cleanly', () => {
  for (const backend of backends) {
    const provider = Config.turnProvider(backend)
    for (const { model, wire } of models) {
      const payer = wire === 'claude' ? 'plan' : 'deployment'
      const body = Turn.body({
        hand: 'slot',
        model,
        payer,
        prompt: 'Solve.',
        provider,
        requestId: 'req-1',
        thinking: 'max',
      })
      assert.equal(body['provider'], provider)
      assert.equal(body['model'], model)
      assert.equal(body['payer'], payer)
      assert.equal(body['thinking'], 'max')
    }
  }

  const claudeGpt = Turn.body({
    hand: 'slot',
    model: 'gpt-6.2-astra',
    orchestration: 'direct',
    payer: 'deployment',
    prompt: 'Solve.',
    provider: 'claude',
    requestId: 'req-cg',
    thinking: 'max',
  })
  assert.equal(claudeGpt['provider'], 'claude')
  assert.equal(claudeGpt['claude_orchestration'], 'direct')
  assert.equal('codex_orchestration' in claudeGpt, false)

  const codexClaude = Turn.body({
    hand: 'slot',
    model: 'claude-opus-5-5',
    orchestration: 'direct',
    payer: 'plan',
    prompt: 'Solve.',
    promptVariant: 'compact',
    provider: 'codex',
    requestId: 'req-xc',
    thinking: 'max',
    toolProfile: 'lean',
  })
  assert.equal(codexClaude['provider'], 'codex')
  assert.equal(codexClaude['codex_orchestration'], 'direct')
  assert.equal(codexClaude['compact_instructions'], true)
  assert.equal(codexClaude['lean_tool_arguments'], true)
  assert.equal('claude_orchestration' in codexClaude, false)
})

test('Compare and Arms label native pairings cleanly and distinguish all three harnesses per model', () => {
  const expectedHarness = (provider: (typeof backends)[number], model: string): string => {
    if (provider === 'nanocode-pi') return 'nanocode (pi)'
    const wire = Config.wireProvider({ model, provider })
    return wire === provider ? 'nanocode' : 'nanocode (' + provider + ')'
  }

  const attempts: Result.Attempt[] = []
  for (const provider of backends) {
    for (const { model } of models) {
      const agent: Config.Agent = {
        id: provider + '-' + model,
        model,
        provider,
        thinking: 'max',
      }
      assert.equal(Compare.harness(agent), expectedHarness(provider, model))
      assert.equal(Compare.model(agent), provider + ':' + model + ':max')
      attempts.push(makeAttempt(agent))
    }
  }

  const run: Compare.Run = {
    attempts,
    eval: { name: 'matrix', version: 'a'.repeat(64) },
    id: 'run-matrix',
    name: 'matrix',
    state: 'finished',
  }
  const compared = Compare.arms([run])
  assert.equal(compared.length, 15)
  for (const { model } of models) {
    const rows = compared.filter((arm) => arm.model.includes(':' + model + ':'))
    assert.equal(rows.length, 3)
    const harnesses = rows.map((arm) => arm.harness).sort()
    assert.equal(new Set(harnesses).size, 3, model + ' must have 3 distinct harness labels')
  }

  const armRows = Arms.arms([run])
  assert.equal(armRows.length, 15)
  for (const { model } of models) {
    const rows = armRows.filter((arm) => arm.model === model + ':max')
    assert.equal(rows.length, 3)
    assert.equal(new Set(rows.map((arm) => arm.harness)).size, 3)
  }
})

test('Harbor export reports wire model provider while preserving harness provider across all 15 cells', () => {
  const job = {
    finishedAt: 2000,
    id: '00000000-0000-4000-8000-000000000000',
    name: 'matrix',
    startedAt: 1000,
  }
  for (const provider of backends) {
    for (const { harborProvider, model } of models) {
      const attempt = makeAttempt({
        id: provider + '-' + model,
        model,
        provider,
        thinking: 'max',
      })
      const trial = Harbor.trial(attempt, {
        job,
        source: 'matrix@a',
        uri: 'file:///job/task-1__' + attempt.agent.id + '__1',
        version: '0.1.0',
      })
      const agentInfo = trial['agent_info'] as {
        model_info: { name: string; provider: string } | null
        name: string
      }
      assert.equal(agentInfo.name, 'nanocode')
      assert.equal(agentInfo.model_info?.name, model)
      assert.equal(agentInfo.model_info?.provider, harborProvider)
      const config = Harbor.trialConfig(attempt, {
        job,
        source: 'matrix@a',
      })
      const agentCfg = config['agent'] as {
        kwargs: { provider: string }
        model_name: string
        name: string
      }
      assert.equal(agentCfg.name, 'nanocode')
      assert.equal(agentCfg.model_name, model)
      assert.equal(agentCfg.kwargs.provider, provider)
    }
  }
})

test('Revision.credentials checks the wire provider credential for cross-provider agents and judges', () => {
  assert.deepEqual(
    Revision.credentials({
      agents: [{ id: 'cl-astra', model: 'gpt-6.2-astra', provider: 'claude' }],
      logins: {},
      variables: { OPENAI_API_KEY: 'k' },
    }),
    [],
  )
  assert.deepEqual(
    Revision.credentials({
      agents: [{ id: 'cl-astra', model: 'gpt-6.2-astra', provider: 'claude' }],
      logins: { codex: 'codex.json' },
      variables: {},
    }),
    ['codex'],
  )
  assert.throws(
    () =>
      Revision.credentials({
        agents: [{ id: 'cl-astra', model: 'gpt-6.2-astra', provider: 'claude' }],
        logins: {},
        variables: { ANTHROPIC_API_KEY: 'k' },
      }),
    /the agent cl-astra: set OPENAI_API_KEY/,
  )
  assert.deepEqual(
    Revision.credentials({
      agents: [{ id: 'cx-opus', model: 'claude-opus-5-5', provider: 'codex' }],
      logins: {},
      variables: { ANTHROPIC_API_KEY: 'k' },
    }),
    [],
  )
  assert.deepEqual(
    Revision.credentials({
      agents: [{ id: 'cx-opus', model: 'claude-opus-5-5', provider: 'codex' }],
      logins: { claude: 'claude.json' },
      variables: {},
    }),
    ['claude'],
  )
  assert.throws(
    () =>
      Revision.credentials({
        agents: [{ id: 'cx-opus', model: 'claude-opus-5-5', provider: 'codex' }],
        logins: {},
        variables: { OPENAI_API_KEY: 'k' },
      }),
    /the agent cx-opus: set ANTHROPIC_API_KEY/,
  )
  assert.deepEqual(
    Revision.credentials({
      agents: [{ id: 'pi-sol', model: 'gpt-6.2-sol', provider: 'nanocode-pi' }],
      judge: { model: 'claude-fable-5-2', provider: 'codex' },
      logins: { claude: 'claude.json', codex: 'codex.json' },
      variables: {},
    }),
    ['codex', 'claude'],
  )
})

test('Run DO routes payer, harness provider, and webBlocklist webSearch by wireProvider for cross-provider arms', async () => {
  const { worker } = await Runtime.loadWorker()
  const makeRun = (
    envExtra: Record<string, unknown>,
    configExtra: Record<string, unknown> = {},
  ) => {
    const storage = makeStorage()
    const ctx = {
      id: { equals: () => true, name: 'run-cross', toString: () => 'run-cross' },
      storage,
      waitUntil: () => {},
    } as unknown as Runtime.SimDoState
    const run = new worker.Run(ctx, {
      REMOTE_TIMEOUT_MS: '30000',
      ...envExtra,
    }) as unknown as {
      sql: Sql.Sql
      turnOf(
        row: Ledger.Attempt,
        input: {
          branch?: number
          deadline: Turn.Turn['deadline']
          prompt: string
          requestId: string
        },
      ): Promise<Turn.Turn>
      webSearch(row: Ledger.Attempt, provider?: 'claude' | 'codex'): { webSearch?: false }
    }
    const config = Config.parse(
      baseConfig(
        [
          { id: 'cl-astra', model: 'gpt-6.2-astra', provider: 'claude', thinking: 'max' },
          { id: 'cx-opus', model: 'claude-opus-5-5', provider: 'codex', thinking: 'max' },
          { id: 'pi-sol', model: 'gpt-6.2-sol', provider: 'nanocode-pi', thinking: 'max' },
          { id: 'pi-fable', model: 'claude-fable-5-2', provider: 'nanocode-pi', thinking: 'max' },
        ],
        { webBlocklist: ['github.com'], ...configExtra },
      ),
    )
    run.sql.run(
      'INSERT INTO meta (key, value) VALUES (?, ?)',
      'run',
      JSON.stringify({
        createdAt: 1000,
        eval: config.eval,
        id: '44444444-4444-4444-8444-444444444444',
        name: config.name,
      }),
    )
    run.sql.run('INSERT INTO meta (key, value) VALUES (?, ?)', 'config', JSON.stringify(config))
    run.sql.run(
      'INSERT INTO tasks (name, body) VALUES (?, ?)',
      't1',
      JSON.stringify({
        agent: { timeoutSec: 60 },
        checksum: 'abc',
        environment: { kind: 'workspace' },
        files: {},
        id: 't1',
        name: 't1',
        network: { allowInternet: true },
        verifier: { timeoutSec: 60 },
      }),
    )
    Ledger.create(
      run.sql,
      config.agents.map((agent) => ({ agent: agent.id, n: 1, task: 't1' })),
    )
    return { rows: Ledger.all(run.sql), run }
  }

  const { rows, run } = makeRun({
    CHATGPT_LOGIN_URL: 'https://relay.example',
    OPENAI_API_KEY: 'sk-openai-test',
  })
  const byId = (id: string) => rows.find((row) => row.agent === id)!
  const input = { deadline: undefined, prompt: 'Solve.', requestId: 'req-1' }

  const clAstra = await run.turnOf(byId('cl-astra'), input)
  assert.equal(clAstra.provider, 'claude')
  assert.equal(clAstra.model, 'gpt-6.2-astra')
  assert.equal(clAstra.payer, undefined)
  assert.equal(clAstra.webSearch, false)

  const cxOpus = await run.turnOf(byId('cx-opus'), input)
  assert.equal(cxOpus.provider, 'codex')
  assert.equal(cxOpus.model, 'claude-opus-5-5')
  assert.equal(cxOpus.payer, 'deployment')
  assert.equal(cxOpus.webSearch, undefined)

  const piSol = await run.turnOf(byId('pi-sol'), input)
  assert.equal(piSol.provider, 'pi')
  assert.equal(piSol.model, 'gpt-6.2-sol')
  assert.equal(piSol.payer, undefined)
  assert.equal(piSol.webSearch, false)

  const piFable = await run.turnOf(byId('pi-fable'), input)
  assert.equal(piFable.provider, 'pi')
  assert.equal(piFable.model, 'claude-fable-5-2')
  assert.equal(piFable.payer, 'deployment')
  assert.equal(piFable.webSearch, undefined)

  assert.deepEqual(run.webSearch(byId('cl-astra')), { webSearch: false })
  assert.deepEqual(run.webSearch(byId('cx-opus')), {})
  assert.deepEqual(run.webSearch(byId('pi-sol')), { webSearch: false })
  assert.deepEqual(run.webSearch(byId('pi-fable')), {})

  const piAgent: Config.Agent = {
    branches: 2,
    fixModel: 'claude-opus-5-5',
    fixProvider: 'codex',
    id: 'pi-cascade',
    model: 'gpt-6.2-sol',
    picker: 'verify_lazy',
    provider: 'nanocode-pi',
  }
  assert.deepEqual(Cascade.stage(piAgent, 0), { model: 'gpt-6.2-sol', provider: 'nanocode-pi' })
  assert.deepEqual(Cascade.stage(piAgent, 1), { model: 'claude-opus-5-5', provider: 'codex' })
  assert.equal(Config.wireProvider(Cascade.stage(piAgent, 0)), 'codex')
  assert.equal(Config.wireProvider(Cascade.stage(piAgent, 1)), 'claude')
})

test('Proxy.generates, Proxy.metered, and Proxy.planBody cover backend-api/codex/responses and v1/responses', () => {
  assert.equal(Proxy.generates('codex', 'responses'), true)
  assert.equal(Proxy.generates('codex', 'v1/responses'), true)
  assert.equal(Proxy.generates('codex', 'backend-api/codex/responses'), true)
  assert.equal(Proxy.generates('codex', 'backend-api/codex/responses/compact'), true)
  assert.equal(Proxy.generates('codex', 'v1/chat/completions'), true)
  assert.equal(Proxy.generates('codex', 'models'), false)

  const usage = Proxy.metered('codex', [
    {
      path: 'backend-api/codex/responses',
      status: 200,
      usage: {
        cacheWriteTokens: 0,
        cachedTokens: 1000,
        costUsd: 0.01,
        inputTokens: 5000,
        outputTokens: 200,
      },
    },
    {
      path: 'v1/responses',
      status: 200,
      usage: {
        cacheWriteTokens: 0,
        cachedTokens: 500,
        costUsd: 0.02,
        inputTokens: 3000,
        outputTokens: 150,
      },
    },
  ])
  assert.equal(usage.modelCalls, 2)
  assert.equal(usage.inputTokens, 8000)
  assert.equal(usage.outputTokens, 350)
  assert.equal(usage.cachedTokens, 1500)

  const body = new TextEncoder().encode(
    JSON.stringify({
      instructions: 'system prompt',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      max_output_tokens: 16384,
      model: 'gpt-6.2-astra',
    }),
  ).buffer as ArrayBuffer
  const normalized = JSON.parse(
    new TextDecoder().decode(
      Proxy.planBody({ body, path: 'backend-api/codex/responses', provider: 'codex' }),
    ),
  ) as Record<string, unknown>
  assert.equal(normalized['max_output_tokens'], undefined)
  assert.equal(normalized['store'], false)
})

test('Proxy.egressProvider and Config.wireProvider handle all cross-provider pairs', () => {
  assert.equal(
    Proxy.egressProvider('claude', new URL('https://chatgpt.com/backend-api/codex/responses')),
    'codex',
  )
  assert.equal(
    Proxy.egressProvider('claude', new URL('https://api.openai.com/v1/responses')),
    'codex',
  )
  assert.equal(
    Proxy.egressProvider('codex', new URL('https://api.anthropic.com/v1/messages?beta=true')),
    'claude',
  )
  assert.equal(
    Proxy.egressProvider('pi', new URL('https://chatgpt.com/backend-api/codex/responses')),
    'codex',
  )
  assert.equal(
    Proxy.egressProvider('pi', new URL('https://api.anthropic.com/v1/messages')),
    'claude',
  )

  assert.equal(Config.wireProvider({ model: 'gpt-6.2-astra', provider: 'claude' }), 'codex')
  assert.equal(Config.wireProvider({ model: 'gpt-6.2-sol', provider: 'claude' }), 'codex')
  assert.equal(Config.wireProvider({ model: 'claude-opus-5-5', provider: 'codex' }), 'claude')
  assert.equal(Config.wireProvider({ model: 'claude-sonnet-5-5', provider: 'codex' }), 'claude')
  assert.equal(Config.wireProvider({ model: 'claude-fable-5-2', provider: 'codex' }), 'claude')
})
