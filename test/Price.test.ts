import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { rerunConfig } from '../cli/nanoeval.ts'
import * as Config from '../src/Config.ts'
import * as Ledger from '../src/Ledger.ts'
import * as Price from '../src/Price.ts'
import type * as Sql from '../src/Sql.ts'
import * as Runtime from './dst/Runtime.ts'

test('a model price is three amounts in USD for a million tokens', () => {
  assert.deepEqual(Price.parse('@cf/zai-org/glm-5.3-flash=0.15,0.03,0.50'), [
    '@cf/zai-org/glm-5.3-flash',
    { cachedUsd: 0.03, inputUsd: 0.15, outputUsd: 0.5 },
  ])
  assert.deepEqual(Price.parse('a=b=1,0,2'), ['a=b', { cachedUsd: 0, inputUsd: 1, outputUsd: 2 }])
  assert.deepEqual(Price.parse('claude-opus-5-5=4,0.2,20,5,8'), [
    'claude-opus-5-5',
    { cachedUsd: 0.2, inputUsd: 4, outputUsd: 20, writeUsd: { fiveMinutes: 5, oneHour: 8 } },
  ])
  for (const text of [
    'glm',
    'glm=',
    '=1,2,3',
    'glm=1,2',
    'glm=1,2,3,4',
    'glm=1,,3',
    'glm=1,-2,3',
    'glm=1,2,3,4,-5',
    'glm=1,2,3,4,5,6',
  ])
    assert.throws(
      () => Price.parse(text),
      {
        message:
          'a model price is MODEL=INPUT,CACHED,OUTPUT[,WRITE,WRITE_1H], in USD for a million input tokens, cached input tokens and output tokens, and for a million input tokens written to a cache for 5 minutes and for 1 hour, not ' +
          text,
        name: 'Price.InvalidError',
      },
      text,
    )
  assert.deepEqual(Price.list(['a=1,2,3', 'b=4,5,6']), {
    a: { cachedUsd: 2, inputUsd: 1, outputUsd: 3 },
    b: { cachedUsd: 5, inputUsd: 4, outputUsd: 6 },
  })
  assert.throws(() => Price.list(['a=1,2,3', 'a=4,5,6']), {
    message: 'the model a is given two prices',
  })
})

test('usage is priced by its uncached input, its cached input and its output tokens', () => {
  const price = { cachedUsd: 0.5, inputUsd: 2, outputUsd: 10 }
  assert.equal(
    Price.usd(price, { cachedTokens: 0, inputTokens: 1_000_000, outputTokens: 0 }),
    2,
    'input tokens',
  )
  assert.equal(
    Price.usd(price, { cachedTokens: 1_000_000, inputTokens: 1_000_000, outputTokens: 0 }),
    0.5,
    'input tokens that were read from a cache are in the input tokens',
  )
  assert.equal(
    Price.usd(price, { cachedTokens: 600_000, inputTokens: 1_000_000, outputTokens: 200_000 }),
    0.4 * 2 + 0.6 * 0.5 + 0.2 * 10,
  )
  assert.equal(Price.usd(price, { cachedTokens: 0, inputTokens: 0, outputTokens: 0 }), 0)
  const input = Price.usd(price, {
    cacheWriteTokens: 300_000,
    cachedTokens: 600_000,
    inputTokens: 1_000_000,
    outputTokens: 0,
  })
  assert.ok(
    Math.abs(input - (0.4 * 2 + 0.6 * 0.5)) < 1e-12,
    'a price without write amounts prices a written token as input',
  )
})

test('a price with write amounts prices cache writes by their lifetime', () => {
  const price = {
    cachedUsd: 0.2,
    inputUsd: 4,
    outputUsd: 20,
    writeUsd: { fiveMinutes: 5, oneHour: 8 },
  }
  const priced = Price.usd(price, {
    cacheWriteHourTokens: 100_000,
    cacheWriteTokens: 300_000,
    cachedTokens: 600_000,
    inputTokens: 1_000_000,
    outputTokens: 50_000,
  })
  assert.ok(Math.abs(priced - (0.1 * 4 + 0.6 * 0.2 + 0.2 * 5 + 0.1 * 8 + 0.05 * 20)) < 1e-12)
  const unnamed = Price.usd(price, {
    cacheWriteTokens: 300_000,
    cachedTokens: 600_000,
    inputTokens: 1_000_000,
    outputTokens: 0,
  })
  assert.ok(
    Math.abs(unnamed - (0.1 * 4 + 0.6 * 0.2 + 0.3 * 5)) < 1e-12,
    'a write without a lifetime is a 5 minute write',
  )
  assert.deepEqual(Price.of('claude-opus-5-5', undefined), price)
  const override = { cachedUsd: 1, inputUsd: 2, outputUsd: 3 }
  assert.deepEqual(Price.of('claude-opus-5-5', { 'claude-opus-5-5': override }), override)
})

test('a run keeps the list prices it is given, and refuses one that is no amount', () => {
  const config = {
    agents: [{ id: 'glm', model: 'glm', provider: 'claude' }],
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'suite', version: 'a'.repeat(64) },
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
    name: 'priced',
    sandbox: {
      backend: 'dir',
      disks: 'keep',
      max: 1,
      network: 'host',
      pollMs: 250,
      provider: 'local',
      slots: 1,
    },
  }
  const prices = { glm: { cachedUsd: 0.03, inputUsd: 0.15, outputUsd: 0.5 } }
  assert.equal(Config.parse(config).prices, undefined)
  assert.deepEqual(Config.parse({ ...config, prices }).prices, prices)
  const written = { glm: { ...prices.glm, writeUsd: { fiveMinutes: 0.2, oneHour: 0.3 } } }
  assert.deepEqual(Config.parse({ ...config, prices: written }).prices, written)
  assert.throws(
    () => Config.parse({ ...config, prices: { glm: { ...prices.glm, writeUsd: { oneHour: 1 } } } }),
    { message: /prices\.glm\.writeUsd\.fiveMinutes must be a non-negative number/ },
  )
  assert.throws(
    () => Config.parse({ ...config, prices: { glm: { inputUsd: 0.15, outputUsd: 0.5 } } }),
    { message: /prices\.glm\.cachedUsd must be a non-negative number/ },
  )
  assert.throws(() => Config.parse({ ...config, prices: 'glm' }), {
    message: /prices holds a price for each model it names/,
  })
})

test('a rerun keeps the list prices of its run unless its command names its own', () => {
  const own = Config.parse({
    agents: [{ id: 'glm', model: 'glm', provider: 'claude' }],
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'suite', version: 'a'.repeat(64) },
    limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
    name: 'again',
    sandbox: {
      backend: 'dir',
      disks: 'keep',
      max: 1,
      network: 'host',
      pollMs: 250,
      provider: 'local',
      slots: 1,
    },
  })
  const first = { glm: { cachedUsd: 0.03, inputUsd: 0.15, outputUsd: 0.5 } }
  const second = { glm: { cachedUsd: 0.3, inputUsd: 0.3, outputUsd: 1.2 } }
  const parent = { ...own, name: 'first', prices: first }
  assert.deepEqual(rerunConfig(own, { named: new Set(['rerun']), parent }).prices, first)
  assert.deepEqual(
    rerunConfig({ ...own, prices: second }, { named: new Set(['rerun', 'model-price']), parent })
      .prices,
    second,
  )
  assert.equal(rerunConfig(own, { named: new Set(['rerun']), parent: own }).prices, undefined)
})

test('Price.of resolves verified default list rates for OpenAI and Claude models and respects overrides', () => {
  assert.deepEqual(Price.of('gpt-6.2-astra', undefined), {
    cachedUsd: 0.4,
    inputUsd: 8,
    outputUsd: 40,
  })
  assert.deepEqual(Price.of('gpt-6.3-astra', undefined), {
    cachedUsd: 0.4,
    inputUsd: 8,
    outputUsd: 40,
  })
  assert.deepEqual(Price.of('gpt-6.2-sol', undefined), {
    cachedUsd: 0.1,
    inputUsd: 2,
    outputUsd: 10,
  })
  assert.deepEqual(Price.of('gpt-6-sol', undefined), {
    cachedUsd: 0.1,
    inputUsd: 2,
    outputUsd: 10,
  })
  assert.deepEqual(Price.of('gpt-6-terra', undefined), {
    cachedUsd: 0.05,
    inputUsd: 1,
    outputUsd: 5,
  })
  assert.deepEqual(Price.of('claude-sonnet-5-5', undefined), {
    cachedUsd: 0.1,
    inputUsd: 2,
    outputUsd: 10,
    writeUsd: { fiveMinutes: 2.5, oneHour: 4 },
  })
  assert.deepEqual(Price.of('claude-opus-5', undefined), {
    cachedUsd: 0.5,
    inputUsd: 5,
    outputUsd: 25,
    writeUsd: { fiveMinutes: 6.25, oneHour: 10 },
  })
  assert.deepEqual(Price.of('claude-opus-4-8', undefined), {
    cachedUsd: 0.5,
    inputUsd: 5,
    outputUsd: 25,
    writeUsd: { fiveMinutes: 6.25, oneHour: 10 },
  })
  const override = { cachedUsd: 0.25, inputUsd: 3, outputUsd: 15 }
  assert.deepEqual(Price.of('gpt-6.2-astra', { 'gpt-6.2-astra': override }), override)
})

function makeStorage(): Runtime.SimStorage {
  const db = new DatabaseSync(':memory:')
  return {
    deleteAlarm: async () => {},
    deleteAll: async () => {},
    getAlarm: async () => null,
    setAlarm: async () => {},
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query)
        const params = bindings as (string | number | Uint8Array | null)[]
        const rows = stmt.columns().length
          ? (stmt.all(...params) as Record<string, unknown>[])
          : (stmt.run(...params), [])
        return {
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          one: () => rows[0]!,
          raw: () => rows.map((row) => Object.values(row))[Symbol.iterator](),
          rowsRead: rows.length,
          rowsWritten: 0,
          toArray: () => rows,
        }
      },
    },
    transactionSync: <T>(work: () => T) => work(),
  }
}

test('Run.price applies Price.of uniformly across session harnesses, installed harnesses, fallbacks and judges', async () => {
  const { worker } = await Runtime.loadWorker()
  const ctx = {
    id: { equals: () => true, name: 'run-prices', toString: () => 'run-prices' },
    storage: makeStorage(),
    waitUntil: () => {},
  } as unknown as Runtime.SimDoState
  const run = new worker.Run(ctx, {}) as unknown as {
    price(input: {
      attempt: string
      path: string
      provider: 'claude' | 'codex'
      reported?: string
    }): Price.Price | undefined
    sql: Sql.Sql
  }

  const override = { cachedUsd: 0.2, inputUsd: 3, outputUsd: 12 }
  const config = Config.parse({
    agents: [
      { id: 'cx', model: 'gpt-6.2-astra', provider: 'codex' },
      { id: 'cl', model: 'claude-opus-5-5', provider: 'claude' },
      { id: 'pi', model: 'gpt-6.2-sol', provider: 'nanocode-pi' },
      { id: 'cli', model: 'gpt-6-sol', provider: 'codex-cli' },
      { id: 'custom', model: 'gpt-6-terra', provider: 'codex' },
    ],
    attempts: 1,
    budget: { sandboxUsd: 0 },
    eval: { name: 'suite', version: 'a'.repeat(64) },
    judge: { model: 'gpt-6-luna', provider: 'codex' },
    limits: { attachSec: 30, claims: 1, leaseSec: 60, setupSec: 60, stepRetries: 0 },
    name: 'price-test',
    prices: { 'gpt-6-terra': override },
    sandbox: {
      backend: 'dir',
      disks: 'keep',
      max: 1,
      network: 'host',
      pollMs: 250,
      provider: 'local',
      slots: 1,
    },
  })
  run.sql.run('INSERT INTO meta (key, value) VALUES (?, ?)', 'config', JSON.stringify(config))
  Ledger.create(run.sql, [
    { agent: 'cx', n: 1, task: 't1' },
    { agent: 'cl', n: 1, task: 't1' },
    { agent: 'pi', n: 1, task: 't1' },
    { agent: 'cli', n: 1, task: 't1' },
    { agent: 'custom', n: 1, task: 't1' },
  ])
  const rows = Ledger.all(run.sql)
  const idOf = (agent: string) => rows.find((row) => row.agent === agent)!.id

  assert.deepEqual(
    run.price({ attempt: idOf('cx'), path: 'responses', provider: 'codex' }),
    Price.listed['gpt-6.2-astra'],
  )
  assert.deepEqual(
    run.price({ attempt: idOf('cl'), path: 'v1/messages', provider: 'claude' }),
    Price.listed['claude-opus-5-5'],
  )
  assert.deepEqual(
    run.price({
      attempt: idOf('cl'),
      path: 'v1/messages',
      provider: 'claude',
      reported: 'claude-opus-5',
    }),
    Price.listed['claude-opus-5'],
  )
  assert.deepEqual(
    run.price({
      attempt: idOf('cl'),
      path: 'v1/messages',
      provider: 'claude',
      reported: 'claude-opus-4-8',
    }),
    Price.listed['claude-opus-4-8'],
  )
  assert.deepEqual(
    run.price({ attempt: idOf('pi'), path: 'responses', provider: 'codex' }),
    Price.listed['gpt-6.2-sol'],
  )
  assert.deepEqual(
    run.price({ attempt: idOf('cli'), path: 'responses', provider: 'codex' }),
    Price.listed['gpt-6-sol'],
  )
  assert.deepEqual(
    run.price({ attempt: idOf('cx'), path: 'judge/responses', provider: 'codex' }),
    Price.listed['gpt-6-luna'],
  )
  assert.deepEqual(
    run.price({ attempt: idOf('custom'), path: 'responses', provider: 'codex' }),
    override,
  )
})
