import assert from 'node:assert/strict'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { Credential } from 'mppx'
import { Session } from 'mppx/tempo'
import { KeyAuthorization } from 'ox/tempo'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Account as TempoAccount } from 'viem/tempo'
import * as Budget from '../src/Budget.ts'
import * as Payment from '../src/Payment.ts'

const account = privateKeyToAccount(generatePrivateKey())
const currency = '0x20c000000000000000000000b9537d11c60e8b50'
const escrow = '0x4d50500000000000000000000000000000000000'
const recipient = '0xb10ACa684083730D93D68EcB71486b17bDf71460'
const zero = '0x0000000000000000000000000000000000000000'

const offer = (id: string, intent: string, extra: Record<string, unknown> = {}) =>
  'Payment id="' +
  id +
  '", realm="mpp.example", method="tempo", intent="' +
  intent +
  '", request="' +
  Buffer.from(
    JSON.stringify({
      amount: '2209',
      currency,
      methodDetails: {
        chainId: 4217,
        feePayer: true,
        ...(intent === 'session' ? { escrowContract: escrow, sessionProtocol: 'v2' } : {}),
      },
      recipient,
      ...(intent === 'session' ? { suggestedDeposit: '1000000', unitType: 'request' } : {}),
      ...extra,
    }),
  ).toString('base64url') +
  '", description="Create sandbox", expires="2099-01-01T00:00:00.000Z"'

type Seen = { authorization: string | undefined; body: string; session: string | undefined }

const seen: Seen[] = []
let refuse = false
let server: Http.Server
let base: string

before(async () => {
  server = Http.createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const authorization = request.headers.authorization
    seen.push({
      authorization,
      body: Buffer.concat(chunks).toString(),
      session: request.headers['payment-session'] as string | undefined,
    })
    if (!authorization?.startsWith('Payment ')) {
      response.writeHead(402, {
        'www-authenticate': [offer('charge', 'charge'), offer('session', 'session')].join(', '),
      })
      response.end('{}')
      return
    }
    response.writeHead(refuse ? 409 : 204).end(refuse ? 'no channel' : undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
})

after(() => server.close())

const descriptor = {
  authorizedSigner: zero,
  expiringNonceHash: `0x${'11'.repeat(32)}`,
  operator: zero,
  payee: recipient,
  payer: account.address,
  salt: `0x${'22'.repeat(32)}`,
  token: currency,
} as const

const channelId = Session.Precompile.Channel.computeId({ ...descriptor, chainId: 4217, escrow })

const opened = async (wallet: Payment.Wallet) => {
  await wallet.channels.set({
    chainId: 4217,
    channelId,
    cumulativeAmount: 6627n,
    deposit: 1_000_000n,
    descriptor,
    escrow,
    opened: true,
  })
}

test('a session offer is taken before a charge offer, each kept in the order offered', () => {
  const candidates = [
    { challenge: { id: 'c1', intent: 'charge' } },
    { challenge: { id: 's1', intent: 'session' } },
    { challenge: { id: 'c2', intent: 'charge' } },
    { challenge: { id: 's2', intent: 'session' } },
  ]
  assert.deepEqual(
    Payment.prefer(candidates).map((candidate) => candidate.challenge.id),
    ['s1', 's2', 'c1', 'c2'],
  )
})

const signed = async (options: { chainId?: number; token?: string } = {}) => {
  const root = TempoAccount.fromSecp256k1(generatePrivateKey())
  const privateKey = generatePrivateKey()
  const authorization = await root.signKeyAuthorization(
    { address: privateKeyToAccount(privateKey).address, type: 'secp256k1' },
    {
      chainId: BigInt(options.chainId ?? 4217),
      expiry: 4_000_000_000,
      limits: [{ limit: 5_000_000n, token: (options.token ?? currency) as `0x${string}` }],
    },
  )
  return {
    account: root.address,
    chainId: options.chainId ?? 4217,
    keyAuthorization: KeyAuthorization.toRpc(authorization),
    privateKey,
  }
}

test('an access key is read back with its account, chain, limits and expiry', async () => {
  const value = await signed()
  const key = Payment.key(JSON.stringify(value))
  assert.equal(key.account, value.account)
  assert.equal(Payment.address(key), privateKeyToAccount(value.privateKey).address)
  assert.deepEqual(Payment.limits(key), [{ limit: 5_000_000n, token: currency }])
  assert.equal(Payment.expiry(key), 4_000_000_000)
  const payer = Payment.signer({ TEMPO_ACCESS_KEY: JSON.stringify(value) })!
  assert.equal(payer.kind === 'access' && payer.key.account, value.account)
})

test('an access key that does not hold together is refused', async () => {
  const value = await signed()
  assert.throws(() => Payment.key('{'), Payment.KeyError)
  assert.throws(
    () => Payment.key(JSON.stringify({ ...value, privateKey: generatePrivateKey() })),
    /is not the key it authorizes/,
  )
  assert.throws(() => Payment.key(JSON.stringify({ ...value, chainId: 42431 })), /another chain/)
  assert.throws(() => Payment.key(JSON.stringify({ ...value, account: 'me' })), /names no account/)
})

test('one wallet secret pays, and none or two are refused before a run is created', async () => {
  const value = JSON.stringify(await signed())
  assert.equal(Payment.signer({}), undefined)
  assert.match(Payment.refusal({})!, /needs TEMPO_ACCESS_KEY/)
  assert.match(
    Payment.refusal({ TEMPO_ACCESS_KEY: value, TEMPO_PRIVATE_KEY: generatePrivateKey() })!,
    /not both/,
  )
  assert.match(Payment.refusal({ TEMPO_ACCESS_KEY: '{}' })!, /names no account/)
  assert.equal(Payment.refusal({ TEMPO_ACCESS_KEY: value }), undefined)
  assert.equal(Payment.signer({ TEMPO_PRIVATE_KEY: generatePrivateKey() })!.kind, 'root')
})

test('an access key takes only the offers of its chain and of the tokens it may spend', async () => {
  const key = Payment.key(JSON.stringify(await signed()))
  const offer = (id: string, intent: string, chainId: number, token: string) => ({
    challenge: { id, intent, request: { currency: token, methodDetails: { chainId } } },
  })
  const other = '0x20c0000000000000000000006a37DA5C996874BE'
  const candidates = [
    offer('c-other', 'charge', 4217, other),
    offer('c', 'charge', 4217, currency.toUpperCase().replace('0X', '0x')),
    offer('s-testnet', 'session', 42431, currency),
    offer('s', 'session', 4217, currency),
  ]
  assert.deepEqual(
    Payment.prefer(candidates, key).map((candidate) => candidate.challenge.id),
    ['s', 'c'],
  )
  assert.equal(Payment.prefer(candidates).length, 4)
})

test('an access key that may spend none of the offered tokens signs nothing', async () => {
  const key = Payment.key(
    JSON.stringify(await signed({ token: '0x20c0000000000000000000006a37DA5C996874BE' })),
  )
  const charges: Payment.Charge[] = []
  const pay = Payment.payer({
    account: Payment.signer({ TEMPO_ACCESS_KEY: JSON.stringify(key) })!.account,
    budget: Budget.create({ limitUsd: 1 }),
    key,
    onCharge: (charge) => void charges.push(charge),
  })
  seen.length = 0
  await assert.rejects(pay(base + '/sandboxes', { body: '{}', method: 'POST' }), /No method found/)
  assert.equal(charges.length, 0)
  assert.ok(seen.every((request) => request.authorization === undefined))
})

test('the payer keeps the unpaid request of a session offer to close the channel on', async () => {
  const wallet = Payment.wallet()
  const pay = Payment.payer({
    account,
    budget: Budget.create({ limitUsd: 0.001 }),
    onCharge: () => {},
    wallet,
  })
  await assert.rejects(
    pay(base + '/sandboxes', {
      body: '{"templateID":"base"}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }),
  )
  const kept = wallet.kv.keys('probe:')
  assert.deepEqual(kept, ['probe:POST ' + base + '/sandboxes'])
  assert.equal(
    (JSON.parse(wallet.kv.get(kept[0]!)!) as Payment.Probe).body,
    '{"templateID":"base"}',
  )
})

test('close signs the cumulative amount of each open channel and forgets the channel', async () => {
  const wallet = Payment.wallet()
  await opened(wallet)
  wallet.kv.set(
    'probe:POST ' + base + '/sandboxes',
    JSON.stringify({
      body: '{"templateID":"base"}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      url: base + '/sandboxes',
    } satisfies Payment.Probe),
  )
  assert.equal(Payment.open(wallet), 1)
  seen.length = 0
  refuse = false
  const result = await Payment.close({ account, wallet })
  assert.deepEqual(result.unclosed, [])
  assert.equal(result.closed.length, 1)
  assert.equal(result.closed[0]!.amount, '6627')
  assert.equal(seen.length, 2)
  assert.equal(seen[0]!.session, channelId)
  assert.equal(seen[1]!.body, '{"templateID":"base"}')
  const credential = Credential.deserialize<{ action: string; cumulativeAmount: string }>(
    seen[1]!.authorization!,
  )
  assert.equal(credential.payload.action, 'close')
  assert.equal(credential.payload.cumulativeAmount, '6627')
  assert.equal(credential.challenge.intent, 'session')
  assert.equal(Payment.open(wallet), 0)
})

test('a refused close keeps the channel and says why', async () => {
  const wallet = Payment.wallet()
  await opened(wallet)
  wallet.kv.set(
    'probe:POST ' + base + '/sandboxes',
    JSON.stringify({
      headers: {},
      method: 'POST',
      url: base + '/sandboxes',
    } satisfies Payment.Probe),
  )
  refuse = true
  const result = await Payment.close({ account, wallet })
  refuse = false
  assert.equal(result.closed.length, 0)
  assert.match(result.unclosed[0]!.error, /refused with 409: no channel/)
  assert.equal(Payment.open(wallet), 1)
})

test('a channel with no recorded session request is reported, not dropped', async () => {
  const wallet = Payment.wallet()
  await opened(wallet)
  const result = await Payment.close({ account, wallet })
  assert.match(result.unclosed[0]!.error, /no recorded request offered a session/)
  assert.equal(Payment.open(wallet), 1)
})

test('a request that is not a POST is short where the channel holds less than its session voucher needs', async () => {
  const wallet = Payment.wallet()
  await opened(wallet)
  const candidate = (amount: string) => ({
    challenge: {
      intent: 'session',
      request: { amount, currency, methodDetails: { chainId: 4217 }, recipient },
    },
  })
  const kill = Payment.short(wallet, { method: 'DELETE', url: 'https://mpp.example/sandboxes/s' })
  const create = Payment.short(wallet, { method: 'POST', url: 'https://mpp.example/sandboxes' })
  assert.equal(kill(candidate(String(1_000_000 - 6627))), false)
  assert.equal(kill(candidate(String(1_000_000 - 6627 + 1))), true)
  assert.equal(create(candidate(String(1_000_000))), false)
  assert.equal(
    Payment.short(Payment.wallet(), { method: 'DELETE', url: 'https://mpp.example/sandboxes/s' })(
      candidate('100'),
    ),
    false,
  )
})

test('an access key proves it owns a sandbox with a keychain signature that carries no key authorization', async () => {
  const value = await signed()
  const key = Payment.key(JSON.stringify(value))
  const proofs: string[] = []
  const proving = Http.createServer((request, response) => {
    const authorization = request.headers.authorization
    if (authorization?.startsWith('Payment ')) {
      proofs.push(authorization)
      response.writeHead(204).end()
      return
    }
    response.writeHead(402, {
      'www-authenticate':
        'Payment id="proof", realm="127.0.0.1", method="tempo", intent="charge", request="' +
        Buffer.from(
          JSON.stringify({ amount: '0', currency, methodDetails: { chainId: 4217 }, recipient }),
        ).toString('base64url') +
        '", description="Authorize sandbox access", expires="2099-01-01T00:00:00.000Z"',
    })
    response.end('{}')
  })
  await new Promise<void>((resolve) => proving.listen(0, '127.0.0.1', resolve))
  try {
    const charges: Payment.Charge[] = []
    const pay = Payment.payer({
      account: Payment.signer({ TEMPO_ACCESS_KEY: JSON.stringify(value) })!.account,
      budget: Budget.create({ limitUsd: 0 }),
      key,
      onCharge: (charge) => void charges.push(charge),
    })
    const response = await pay(
      'http://127.0.0.1:' + (proving.address() as AddressInfo).port + '/sandboxes/s/timeout',
      { body: '{"timeout":600}', method: 'POST' },
    )
    assert.equal(response.status, 204)
    assert.equal(charges[0]!.usd, 0)
    const credential = Credential.deserialize<{ signature: string; type: string }>(proofs[0]!)
    assert.equal(credential.payload.type, 'proof')
    assert.equal(credential.source, 'did:pkh:eip155:4217:' + value.account)
    assert.equal(credential.payload.signature.length, 2 + 2 * (1 + 20 + 65))
    assert.ok(
      credential.payload.signature
        .toLowerCase()
        .startsWith('0x04' + value.account.slice(2).toLowerCase()),
    )
  } finally {
    proving.close()
  }
})

test('the paid requests of one wallet go one at a time, and an urgent one goes before the ones that wait', async () => {
  const held = Payment.lock()
  const order: string[] = []
  let release!: () => void
  const first = held.run(async () => {
    order.push('create 1')
    await new Promise<void>((resolve) => (release = resolve))
  }, false)
  const second = held.run(async () => void order.push('create 2'), false)
  const renewal = held.run(async () => void order.push('renewal'), true)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(order, ['create 1'])
  release()
  await Promise.all([first, second, renewal])
  assert.deepEqual(order, ['create 1', 'renewal', 'create 2'])
  await assert.rejects(
    held.run(async () => Promise.reject(new Error('refused')), false),
    /refused/,
  )
  assert.equal(await held.run(async () => 'next', false), 'next')
})

test('close prefers /sandboxes, falls back across probes on refusal, and clamps acceptedCumulative', async () => {
  const wallet = Payment.wallet()
  await opened(wallet)
  const hits: { authorization?: string; url: string }[] = []
  let refuseFirst = true
  const closeServer = Http.createServer(async (request, response) => {
    for await (const _ of request) {
    }
    const authorization = request.headers.authorization
    const url = request.url ?? ''
    hits.push({ ...(authorization ? { authorization } : {}), url })
    if (!authorization?.startsWith('Payment ')) {
      response.writeHead(402, {
        'www-authenticate': offer('session-close', 'session', {
          methodDetails: {
            chainId: 4217,
            escrowContract: escrow,
            feePayer: true,
            sessionProtocol: 'v2',
            sessionSnapshot: { acceptedCumulative: '4000', channelId },
          },
        }),
      })
      response.end('{}')
      return
    }
    if (url === '/sandboxes' && refuseFirst) {
      refuseFirst = false
      response.writeHead(409).end('try other probe')
      return
    }
    response.writeHead(204).end()
  })
  await new Promise<void>((resolve) => closeServer.listen(0, '127.0.0.1', resolve))
  const closeBase = 'http://127.0.0.1:' + (closeServer.address() as AddressInfo).port
  try {
    wallet.kv.set(
      'probe:POST ' + closeBase + '/sandboxes/dead/timeout',
      JSON.stringify({
        body: '{"timeout":60}',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        url: closeBase + '/sandboxes/dead/timeout',
      } satisfies Payment.Probe),
    )
    wallet.kv.set(
      'probe:POST ' + closeBase + '/sandboxes',
      JSON.stringify({
        body: '{"templateID":"base"}',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        url: closeBase + '/sandboxes',
      } satisfies Payment.Probe),
    )
    const result = await Payment.close({ account, wallet })
    assert.deepEqual(result.unclosed, [])
    assert.equal(result.closed.length, 1)
    assert.equal(result.closed[0]!.amount, '4000')
    assert.equal(result.closed[0]!.url, closeBase + '/sandboxes/dead/timeout')
    assert.equal(hits[0]!.url, '/sandboxes')
    assert.equal(hits[2]!.url, '/sandboxes/dead/timeout')
    assert.equal(Payment.open(wallet), 0)
  } finally {
    await new Promise<void>((resolve) => closeServer.close(() => resolve()))
  }
})

test('close serializes on wallet.lock behind an active payment', async () => {
  const wallet = Payment.wallet()
  const order: string[] = []
  let finish!: () => void
  const inFlight = wallet.lock.run(async () => {
    order.push('pay-start')
    await new Promise<void>((resolve) => (finish = resolve))
    order.push('pay-end')
  }, false)
  const closing = Payment.close({ account, wallet }).then((result) => {
    order.push('close-done')
    return result
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(order, ['pay-start'])
  finish()
  await Promise.all([inFlight, closing])
  assert.deepEqual(order, ['pay-start', 'pay-end', 'close-done'])
})

test('prefer prioritizes an open channel, respects key token order and skips zero-limit tokens', async () => {
  const mach = '0x20c000000000000000000000f37de3740adec032'
  const root = TempoAccount.fromSecp256k1(generatePrivateKey())
  const privateKey = generatePrivateKey()
  const authorization = await root.signKeyAuthorization(
    { address: privateKeyToAccount(privateKey).address, type: 'secp256k1' },
    {
      chainId: 4217n,
      expiry: 4_000_000_000,
      limits: [
        { limit: 5_000_000n, token: currency as `0x${string}` },
        { limit: 0n, token: mach as `0x${string}` },
      ],
    },
  )
  const key = Payment.key(
    JSON.stringify({
      account: root.address,
      chainId: 4217,
      keyAuthorization: KeyAuthorization.toRpc(authorization),
      privateKey,
    }),
  )
  const make = (id: string, intent: string, token: string, amount = '1000', chainId?: number) => ({
    challenge: {
      id,
      intent,
      request: {
        amount,
        currency: token,
        methodDetails: chainId === undefined ? {} : { chainId },
        recipient,
      },
    },
  })
  assert.deepEqual(
    Payment.prefer([make('s-mach', 'session', mach), make('s-usdc', 'session', currency)], key).map(
      (item) => item.challenge.id,
    ),
    ['s-usdc'],
  )
  assert.deepEqual(Payment.prefer([make('s-over', 'session', currency, '6000000')], key), [])

  const wallet = Payment.wallet()
  await opened(wallet)
  assert.deepEqual(
    Payment.prefer(
      [
        make('s-mach', 'session', mach, '1000', 4217),
        make('s-usdc', 'session', currency, '1000', 4217),
      ],
      { origin: base, wallet },
    ).map((item) => item.challenge.id),
    ['s-usdc', 's-mach'],
  )
  assert.deepEqual(
    Payment.prefer(
      [
        make('s-mach', 'session', mach, '1000', 4217),
        make('s-usdc', 'session', currency, '1000', 4217),
      ],
      { currencies: [currency, mach] },
    ).map((item) => item.challenge.id),
    ['s-usdc', 's-mach'],
  )
})

test('payer falls back from a short session offer to an alternate offer and refunds budget on credential error', async () => {
  const wallet = Payment.wallet()
  await opened(wallet)
  let round = 0
  const fallbackServer = Http.createServer((request, response) => {
    if (request.headers.authorization?.startsWith('Payment ')) {
      response.writeHead(204).end()
      return
    }
    round++
    response.writeHead(402, {
      'www-authenticate': [
        offer('session-' + round, 'session', { amount: '2000000' }).replace(
          'realm="mpp.example"',
          'realm="127.0.0.1"',
        ),
        'Payment id="proof-' +
          round +
          '", realm="127.0.0.1", method="tempo", intent="charge", request="' +
          Buffer.from(
            JSON.stringify({ amount: '0', currency, methodDetails: { chainId: 4217 }, recipient }),
          ).toString('base64url') +
          '", description="Fallback proof", expires="2099-01-01T00:00:00.000Z"',
      ].join(', '),
    })
    response.end('{}')
  })
  await new Promise<void>((resolve) => fallbackServer.listen(0, '127.0.0.1', resolve))
  const fallbackBase = 'http://127.0.0.1:' + (fallbackServer.address() as AddressInfo).port
  try {
    const budget = Budget.create({ limitUsd: 5 })
    const charges: Payment.Charge[] = []
    const pay = Payment.payer({
      account,
      budget,
      onCharge: (charge) => void charges.push(charge),
      trustedRealms: { [fallbackBase]: '127.0.0.1' },
      wallet,
    })
    const response = await pay(fallbackBase + '/sandboxes/s', { method: 'DELETE' })
    assert.equal(response.status, 204)
    assert.equal(charges.length, 1)
    assert.equal(charges[0]!.intent, 'charge')
    assert.equal(budget.spentUsd, 0)
  } finally {
    await new Promise<void>((resolve) => fallbackServer.close(() => resolve()))
  }
})

test('payer refunds budget when credential creation throws before sending', async () => {
  const budget = Budget.create({ limitUsd: 1 })
  const charges: Payment.Charge[] = []
  const badServer = Http.createServer((_request, response) => {
    response.writeHead(402, {
      'www-authenticate':
        'Payment id="bad", realm="127.0.0.1", method="tempo", intent="charge", request="' +
        Buffer.from(
          JSON.stringify({
            amount: '500000',
            currency,
            methodDetails: { chainId: 999_999 },
            recipient,
          }),
        ).toString('base64url') +
        '", description="Unsupported chain", expires="2099-01-01T00:00:00.000Z"',
    })
    response.end('{}')
  })
  await new Promise<void>((resolve) => badServer.listen(0, '127.0.0.1', resolve))
  const badBase = 'http://127.0.0.1:' + (badServer.address() as AddressInfo).port
  try {
    const pay = Payment.payer({
      account,
      budget,
      onCharge: (charge) => void charges.push(charge),
    })
    await assert.rejects(pay(badBase + '/sandboxes', { body: '{}', method: 'POST' }))
    assert.equal(charges.length, 0)
    assert.equal(budget.spentUsd, 0)
    assert.equal(budget.remaining(), 1)
  } finally {
    await new Promise<void>((resolve) => badServer.close(() => resolve()))
  }
})

test('depositRaw sizes channel deposits to the lease cost and clamps to maxDepositUsd', () => {
  assert.equal(
    Payment.depositRaw({ amount: 506_350n, depositUsd: 0.50635, maxDepositUsd: 24 }),
    '506350',
  )
  assert.equal(
    Payment.depositRaw({ amount: 100_000n, depositUsd: 5, maxDepositUsd: 0.50635 }),
    '506350',
  )
  assert.equal(
    Payment.depositRaw({ amount: 506_350n, depositUsd: 0.1, maxDepositUsd: 24 }),
    '506350',
  )
  assert.equal(Payment.depositRaw({ amount: 100_000n, maxDepositUsd: 24 }), undefined)
})

test('payer falls back across offered currencies with fresh challenge IDs when the first fails before sending', async () => {
  const mach = '0x20c000000000000000000000f37de3740adec032'
  let round = 0
  const multiServer = Http.createServer((request, response) => {
    if (request.headers.authorization?.startsWith('Payment ')) {
      response.writeHead(204).end()
      return
    }
    round++
    response.writeHead(402, {
      'www-authenticate': [
        'Payment id="mach-' +
          round +
          '", realm="127.0.0.1", method="tempo", intent="charge", request="' +
          Buffer.from(
            JSON.stringify({
              amount: '500000',
              currency: mach,
              methodDetails: { chainId: 999_999 },
              recipient,
            }),
          ).toString('base64url') +
          '", description="MACH offer", expires="2099-01-01T00:00:00.000Z"',
        'Payment id="usdc-' +
          round +
          '", realm="127.0.0.1", method="tempo", intent="charge", request="' +
          Buffer.from(
            JSON.stringify({
              amount: '0',
              currency,
              methodDetails: { chainId: 4217 },
              recipient,
            }),
          ).toString('base64url') +
          '", description="USDC.e offer", expires="2099-01-01T00:00:00.000Z"',
      ].join(', '),
    })
    response.end('{}')
  })
  await new Promise<void>((resolve) => multiServer.listen(0, '127.0.0.1', resolve))
  const multiBase = 'http://127.0.0.1:' + (multiServer.address() as AddressInfo).port
  try {
    const budget = Budget.create({ limitUsd: 1 })
    const charges: Payment.Charge[] = []
    const pay = Payment.payer({
      account,
      budget,
      onCharge: (charge) => void charges.push(charge),
      trustedRealms: { [multiBase]: '127.0.0.1' },
    })
    const response = await pay(multiBase + '/sandboxes', { body: '{}', method: 'POST' })
    assert.equal(response.status, 204)
    assert.equal(round, 2)
    assert.equal(charges.length, 1)
    assert.equal(charges[0]!.currency.toLowerCase(), currency.toLowerCase())
    assert.equal(budget.spentUsd, 0)
  } finally {
    await new Promise<void>((resolve) => multiServer.close(() => resolve()))
  }
})
