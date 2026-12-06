import assert from 'node:assert/strict'
import * as Crypto from 'node:crypto'
import { test } from 'node:test'
import * as Proxy from '../src/Proxy.ts'
import type * as Meter from '../worker/Meter.ts'
import * as Model from '../worker/Model.ts'
import * as Relay from '../worker/Relay.ts'

const planSecret = 'p'.repeat(40)

function namespace(handler?: (name: string, request: Request) => Promise<Response>) {
  const seen: { body: string; headers: Headers; name: string; url: string }[] = []
  const relay: Relay.Namespace = {
    idFromName: (name) => name,
    get: (id) => ({
      fetch: async (request) => {
        const clone = request.clone()
        seen.push({
          body: await clone.text(),
          headers: request.headers,
          name: String(id),
          url: request.url,
        })
        if (handler) return handler(String(id), request)
        return Response.json({ id: 'answer', relay: String(id) })
      },
    }),
  }
  return { relay, seen }
}

const login = {
  CHATGPT_ACCESS_TOKEN: 'login-access',
  CHATGPT_ACCOUNT_ID: 'login-account',
  PLAN_SECRET: planSecret,
}

async function send(
  variables: Model.Variables,
  provider: Proxy.Provider = 'codex',
  sessionKey?: string,
) {
  const outcomes: Meter.Outcome[] = []
  const response = await Model.forward(variables, {
    hooks: { settle: (outcome) => void outcomes.push(outcome) },
    path: 'responses',
    provider,
    request: new Request('https://run.example/model/row/responses', {
      body: '{"input":"hello","model":"gpt-6-luna"}',
      headers: { authorization: 'Bearer row-token', 'content-type': 'application/json' },
      method: 'POST',
    }),
    search: '',
    ...(sessionKey === undefined ? {} : { sessionKey }),
  })
  return { outcomes, response, text: await response.text() }
}

function keyFor(env: Relay.Variables, target: string): string {
  for (let index = 0; index < 10_000; index++) {
    const candidate = 'session-' + index
    if (Relay.name(env, candidate) === target) return candidate
  }
  throw new Error('no key hashed to ' + target)
}

test('the relay secret is the one the egress relay container derives from PLAN_SECRET', async () => {
  const expected = Buffer.from(
    Crypto.hkdfSync('sha256', planSecret, 'nanocode-egress', 'relay secret v1', 32),
  ).toString('base64url')
  assert.equal(await Relay.secret(planSecret), expected)
  await assert.rejects(Relay.secret('short'), /at least 32/)
})

test('a codex plan request of a Worker that binds the relay container leaves through it, with the login and the derived secret', async () => {
  Relay.reset()
  const { relay, seen } = namespace()
  const sent = await send({ ...login, CHATGPT_RELAY: relay })
  assert.equal(sent.response.status, 200)
  assert.equal(sent.text, '{"id":"answer","relay":"relay-0"}')
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.url, Relay.origin + '/backend-api/codex/responses')
  assert.equal(seen[0]!.name, 'relay-0')
  assert.equal(seen[0]!.headers.get('authorization'), 'Bearer login-access')
  assert.equal(seen[0]!.headers.get('chatgpt-account-id'), 'login-account')
  assert.equal(seen[0]!.headers.get(Proxy.relaySecretHeader), await Relay.secret(planSecret))
  assert.equal(seen[0]!.body, '{"input":"hello","model":"gpt-6-luna","store":false}')
})

test('Model.forward pins codex plan requests to one relay container when given a stable sessionKey', async () => {
  Relay.reset()
  const { relay, seen } = namespace()
  const env: Model.Variables = {
    ...login,
    CHATGPT_RELAY: relay,
    CHATGPT_RELAY_INSTANCES: '16',
  }
  const expected = Relay.name(env, 'run-1-a00001')
  for (let i = 0; i < 6; i++) {
    const sent = await send(env, 'codex', 'run-1-a00001')
    assert.equal(sent.response.status, 200)
  }
  assert.equal(seen.length, 6)
  assert.deepEqual(
    seen.map((entry) => entry.name),
    Array(6).fill(expected),
  )
})

test('a relay URL wins over the bound container, and a key credential never reaches the container', async () => {
  Relay.reset()
  const { relay, seen } = namespace()
  assert.equal(
    Relay.bound({ CHATGPT_RELAY: relay, CHATGPT_RELAY_URL: 'https://relay.example' }),
    false,
  )
  assert.equal(
    Relay.fetcher({ CHATGPT_RELAY: relay, CHATGPT_RELAY_URL: 'https://relay.example' }, 'k'),
    undefined,
  )
  const keyed = await send({
    CHATGPT_RELAY: relay,
    OPENAI_API_KEY: 'k',
    OPENAI_BASE_URL: 'http://127.0.0.1:9',
  })
  assert.equal(keyed.response.status, 502)
  assert.equal(seen.length, 0)
})

test('requests spread over CHATGPT_RELAY_INSTANCES containers, one key always on the same one', () => {
  const env = { CHATGPT_RELAY_INSTANCES: '8' }
  const names = new Set(
    Array.from({ length: 400 }, (_, index) => Relay.name(env, 'session-' + index)),
  )
  assert.equal(names.size, 8)
  assert.equal(Relay.name(env, 'session-1'), Relay.name(env, 'session-1'))
  assert.equal(Relay.instances({}), 1)
  assert.equal(Relay.instances({ CHATGPT_RELAY_INSTANCES: 'x' }), 1)
  assert.equal(Relay.instances({ CHATGPT_RELAY_INSTANCES: '100000' }), Relay.most)
})

test('a bound relay without PLAN_SECRET is refused as a provider not reached, not sent without a secret', async () => {
  Relay.reset()
  const { relay, seen } = namespace()
  const sent = await send({
    CHATGPT_ACCESS_TOKEN: 'a',
    CHATGPT_ACCOUNT_ID: 'b',
    CHATGPT_RELAY: relay,
  })
  assert.equal(sent.response.status, 502)
  assert.match(sent.text, /PLAN_SECRET/)
  assert.equal(seen.length, 0)
})

test('when 2 of 4 relays return 500 timeouts, 100% of requests fail over to healthy relays and circuit-break dead ones', async () => {
  const pool: Relay.Pool = new Map()
  const dead = new Set(['relay-2', 'relay-3'])
  const hits = new Map<string, number>()
  const { relay } = namespace(async (target, request) => {
    hits.set(target, (hits.get(target) ?? 0) + 1)
    if (dead.has(target)) {
      return new Response(
        'Error proxying request to container: Container is taking too long to accept the connection; the application could be overwhelmed with load',
        { status: 500 },
      )
    }
    const payload = request.method === 'POST' ? await request.text() : ''
    return Response.json({ body: payload, relay: target })
  })
  const env: Relay.Variables = {
    CHATGPT_RELAY: relay,
    CHATGPT_RELAY_INSTANCES: '4',
    PLAN_SECRET: planSecret,
  }
  const now = () => 1_000

  for (let index = 0; index < 40; index++) {
    const fetchRelay = Relay.create({ env, key: 'session-' + index, now, pool })!
    const body = JSON.stringify({ index })
    const response = await fetchRelay(
      new Request('https://chatgpt.com/backend-api/codex/responses', {
        body,
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
    )
    assert.equal(response.status, 200)
    const parsed = (await response.json()) as { body: string; relay: string }
    assert.equal(parsed.body, body)
    assert.ok(parsed.relay === 'relay-0' || parsed.relay === 'relay-1')
  }

  assert.equal(hits.get('relay-2'), 1)
  assert.equal(hits.get('relay-3'), 1)
  assert.equal((hits.get('relay-0') ?? 0) + (hits.get('relay-1') ?? 0), 40)

  const upgradeKey = keyFor(env, 'relay-2')
  const upgradeFetch = Relay.create({ env, key: upgradeKey, now, pool })!
  const upgrade = await upgradeFetch(
    new Request('https://chatgpt.com/backend-api/codex/responses', {
      headers: { upgrade: 'websocket' },
      method: 'GET',
    }),
  )
  assert.equal(upgrade.status, 200)
  assert.equal(hits.get('relay-2'), 1)
})

test('failover walks the ring (hash + 1) % N, (hash + 2) % N across thrown errors and 503s', async () => {
  const pool: Relay.Pool = new Map()
  const attempts: string[] = []
  const { relay } = namespace(async (target) => {
    attempts.push(target)
    if (target === 'relay-2') throw new Error('Container is taking too long to accept')
    if (target === 'relay-3') {
      return new Response('There is no Container instance available at this time.', { status: 503 })
    }
    return Response.json({ relay: target })
  })
  const env: Relay.Variables = {
    CHATGPT_RELAY: relay,
    CHATGPT_RELAY_INSTANCES: '4',
    PLAN_SECRET: planSecret,
  }
  const key = keyFor(env, 'relay-2')
  const fetchRelay = Relay.create({ env, key, now: () => 0, pool })!
  const response = await fetchRelay(
    new Request('https://chatgpt.com/backend-api/codex/responses', {
      body: '{"ok":true}',
      method: 'POST',
    }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(attempts, ['relay-2', 'relay-3', 'relay-0'])
  assert.deepEqual(await response.json(), { relay: 'relay-0' })
})

test('dead relays back off exponentially, allow a single half-open probe, and recover automatically', async () => {
  const pool: Relay.Pool = new Map()
  let clock = 0
  let relay2Dead = true
  let releaseProbe: (() => void) | undefined
  let probeStarted: (() => void) | undefined
  const probeInFlight = new Promise<void>((resolve) => {
    probeStarted = resolve
  })
  const calls: string[] = []

  const { relay } = namespace(async (target) => {
    calls.push(target)
    if (target === 'relay-2' && relay2Dead) {
      if (clock === 5_000 && !releaseProbe) {
        probeStarted?.()
        await new Promise<void>((resolve) => {
          releaseProbe = resolve
        })
      }
      return new Response('Error proxying request to container: timeout', { status: 500 })
    }
    return Response.json({ relay: target })
  })

  const env: Relay.Variables = {
    CHATGPT_RELAY: relay,
    CHATGPT_RELAY_INSTANCES: '4',
    PLAN_SECRET: planSecret,
  }
  const key = keyFor(env, 'relay-2')
  const sendOne = () =>
    Relay.create({
      baseBackoffMs: 5_000,
      env,
      key,
      maxBackoffMs: 40_000,
      now: () => clock,
      pool,
    })!(
      new Request('https://chatgpt.com/backend-api/codex/responses', {
        body: '{}',
        method: 'POST',
      }),
    )

  const first = await sendOne()
  assert.equal(first.status, 200)
  assert.deepEqual(calls, ['relay-2', 'relay-3'])
  assert.equal(pool.get('relay-2')?.unhealthyUntil, 5_000)

  clock = 4_999
  calls.length = 0
  const skipped = await sendOne()
  assert.equal(skipped.status, 200)
  assert.deepEqual(calls, ['relay-3'])

  clock = 5_000
  calls.length = 0
  const probePromise = sendOne()
  await probeInFlight
  const concurrent = await sendOne()
  assert.equal(concurrent.status, 200)
  assert.deepEqual(await concurrent.json(), { relay: 'relay-3' })
  assert.deepEqual(calls, ['relay-2', 'relay-3'])

  releaseProbe!()
  const probeResult = await probePromise
  assert.equal(probeResult.status, 200)
  assert.deepEqual(await probeResult.json(), { relay: 'relay-3' })
  assert.equal(pool.get('relay-2')?.failures, 2)
  assert.equal(pool.get('relay-2')?.unhealthyUntil, 15_000)
  assert.equal(pool.get('relay-2')?.probing, false)

  clock = 14_999
  calls.length = 0
  await sendOne()
  assert.deepEqual(calls, ['relay-3'])

  relay2Dead = false
  clock = 15_000
  calls.length = 0
  const recovered = await sendOne()
  assert.equal(recovered.status, 200)
  assert.deepEqual(await recovered.json(), { relay: 'relay-2' })
  assert.deepEqual(calls, ['relay-2'])
  assert.equal(pool.has('relay-2'), false)

  calls.length = 0
  const steady = await sendOne()
  assert.equal(steady.status, 200)
  assert.deepEqual(await steady.json(), { relay: 'relay-2' })
  assert.deepEqual(calls, ['relay-2'])
})

test('a hanging relay times out and fails over, while a caller abort propagates without poisoning health', async () => {
  const pool: Relay.Pool = new Map()
  const { relay } = namespace(async (target, request) => {
    if (target === 'relay-2') {
      await new Promise<void>((_, reject) => {
        request.signal.addEventListener(
          'abort',
          () => reject(request.signal.reason ?? new Error('aborted')),
          { once: true },
        )
      })
    }
    return Response.json({ relay: target })
  })
  const env: Relay.Variables = {
    CHATGPT_RELAY: relay,
    CHATGPT_RELAY_INSTANCES: '4',
    PLAN_SECRET: planSecret,
  }
  const key = keyFor(env, 'relay-2')

  const caller = new AbortController()
  const abortedFetch = Relay.create({ env, key, pool, timeoutMs: 5_000 })!
  const pending = abortedFetch(
    new Request('https://chatgpt.com/backend-api/codex/responses', {
      body: '{}',
      method: 'POST',
      signal: caller.signal,
    }),
  )
  caller.abort(new Error('caller cancelled'))
  await assert.rejects(pending, /caller cancelled/)
  assert.equal(pool.has('relay-2'), false)

  const timedFetch = Relay.create({ env, key, now: () => 0, pool, timeoutMs: 25 })!
  const response = await timedFetch(
    new Request('https://chatgpt.com/backend-api/codex/responses', {
      body: '{}',
      method: 'POST',
    }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { relay: 'relay-3' })
  assert.equal(pool.has('relay-2'), true)
})

test('non-5xx upstream answers do not fail over, while container-tagged 429 does', async () => {
  const pool: Relay.Pool = new Map()
  let mode: 'container-429' | 'upstream-401' | 'upstream-429' = 'upstream-401'
  const attempts: string[] = []
  const { relay } = namespace(async (target) => {
    attempts.push(target)
    if (target === 'relay-2') {
      if (mode === 'upstream-401') return Response.json({ error: 'expired' }, { status: 401 })
      if (mode === 'upstream-429') return Response.json({ error: 'rate limited' }, { status: 429 })
      return new Response('you are requesting too many containers per second', {
        headers: { [Relay.errorHeader]: 'container' },
        status: 429,
      })
    }
    return Response.json({ relay: target })
  })
  const env: Relay.Variables = {
    CHATGPT_RELAY: relay,
    CHATGPT_RELAY_INSTANCES: '4',
    PLAN_SECRET: planSecret,
  }
  const key = keyFor(env, 'relay-2')
  const fetchRelay = Relay.create({ env, key, now: () => 0, pool })!

  const r401 = await fetchRelay(
    new Request('https://chatgpt.com/backend-api/codex/responses', { body: '{}', method: 'POST' }),
  )
  assert.equal(r401.status, 401)
  assert.deepEqual(attempts, ['relay-2'])
  assert.equal(pool.has('relay-2'), false)

  mode = 'upstream-429'
  attempts.length = 0
  const r429 = await fetchRelay(
    new Request('https://chatgpt.com/backend-api/codex/responses', { body: '{}', method: 'POST' }),
  )
  assert.equal(r429.status, 429)
  assert.deepEqual(attempts, ['relay-2'])
  assert.equal(pool.has('relay-2'), false)

  mode = 'container-429'
  attempts.length = 0
  const failedOver = await fetchRelay(
    new Request('https://chatgpt.com/backend-api/codex/responses', { body: '{}', method: 'POST' }),
  )
  assert.equal(failedOver.status, 200)
  assert.deepEqual(attempts, ['relay-2', 'relay-3'])
  assert.equal(pool.has('relay-2'), true)
})

test('when every relay is unhealthy, requests still try the soonest-to-recover relay and never deadlock', async () => {
  const pool: Relay.Pool = new Map()
  let allDead = true
  const attempts: string[] = []
  const { relay } = namespace(async (target) => {
    attempts.push(target)
    if (allDead) return new Response('Error proxying request to container: down', { status: 500 })
    return Response.json({ relay: target })
  })
  const env: Relay.Variables = {
    CHATGPT_RELAY: relay,
    CHATGPT_RELAY_INSTANCES: '4',
    PLAN_SECRET: planSecret,
  }
  const key = keyFor(env, 'relay-1')
  const fetchRelay = Relay.create({ env, key, now: () => 100, pool })!

  const failed = await fetchRelay(
    new Request('https://chatgpt.com/backend-api/codex/responses', { body: '{}', method: 'POST' }),
  )
  assert.equal(failed.status, 500)
  assert.deepEqual(attempts, ['relay-1', 'relay-2', 'relay-3', 'relay-0'])

  pool.set('relay-3', { failures: 1, probing: false, unhealthyUntil: 500 })
  allDead = false
  attempts.length = 0
  const recovered = await fetchRelay(
    new Request('https://chatgpt.com/backend-api/codex/responses', { body: '{}', method: 'POST' }),
  )
  assert.equal(recovered.status, 200)
  assert.deepEqual(attempts, ['relay-3'])
  assert.equal(pool.has('relay-3'), false)
})

test('guardian recycles wedged containers once, tags container failures, and leaves upstream responses untouched', async () => {
  let clock = 0
  let destroys = 0
  const background: Promise<unknown>[] = []
  const guarded = Relay.guardian({
    cooldownMs: 10_000,
    destroy: async () => {
      destroys++
    },
    failureThreshold: 2,
    now: () => clock,
    waitUntil: (promise) => void background.push(promise),
  })
  const req = () =>
    new Request('http://relay.internal/backend-api/codex/responses', { method: 'POST' })

  const wedged = await guarded(
    req(),
    async () =>
      new Response(
        'Error proxying request to container: Container is taking too long to accept the connection; the application could be overwhelmed with load',
        { status: 500 },
      ),
  )
  await Promise.all(background.splice(0))
  assert.equal(wedged.status, 500)
  assert.equal(wedged.headers.get(Relay.errorHeader), 'container')
  assert.equal(destroys, 1)

  const duringCooldown = await guarded(
    req(),
    async () =>
      new Response(
        'Error proxying request to container: Container is taking too long to accept the connection',
        { status: 500 },
      ),
  )
  await Promise.all(background.splice(0))
  assert.equal(duringCooldown.headers.get(Relay.errorHeader), 'container')
  assert.equal(destroys, 1)

  clock = 15_000
  const noInstance = await guarded(
    req(),
    async () =>
      new Response('There is no Container instance available at this time.', { status: 503 }),
  )
  await Promise.all(background.splice(0))
  assert.equal(noInstance.status, 503)
  assert.equal(noInstance.headers.get(Relay.errorHeader), 'container')
  assert.equal(destroys, 1)

  const upstreamJson500 = await guarded(req(), async () =>
    Response.json({ error: 'upstream' }, { status: 500 }),
  )
  assert.equal(upstreamJson500.status, 500)
  assert.equal(upstreamJson500.headers.get(Relay.errorHeader), null)
  assert.equal(destroys, 1)

  const generic1 = await guarded(
    req(),
    async () => new Response('Error proxying request to container: reset', { status: 500 }),
  )
  await Promise.all(background.splice(0))
  assert.equal(generic1.headers.get(Relay.errorHeader), 'container')
  assert.equal(destroys, 1)

  const generic2 = await guarded(
    req(),
    async () => new Response('Error proxying request to container: reset', { status: 500 }),
  )
  await Promise.all(background.splice(0))
  assert.equal(generic2.headers.get(Relay.errorHeader), 'container')
  assert.equal(destroys, 2)

  clock = 30_000
  const thrown = await guarded(req(), async () => {
    throw new Error('Container is taking too long to accept the connection')
  })
  await Promise.all(background.splice(0))
  assert.equal(thrown.status, 500)
  assert.equal(thrown.headers.get(Relay.errorHeader), 'container')
  assert.equal(destroys, 3)
})
