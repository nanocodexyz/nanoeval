import { Challenge } from 'mppx'
import { createJsonChannelStore, Mppx, tempo, type ChannelStore } from 'mppx/client'
import { KeyAuthorization } from 'ox/tempo'
import { createClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempo as mainnet, tempoModerato } from 'viem/chains'
import { Actions, Account as TempoAccount } from 'viem/tempo'
import type * as Budget from './Budget.ts'
import type * as Sql from './Sql.ts'

export type Charge = {
  amount: string
  currency: string
  description: string
  intent: string
  method: string
  realm: string
  usd: number
}

export type Account = Parameters<typeof tempo.charge>[0] extends infer P
  ? P extends { account?: infer A }
    ? NonNullable<A>
    : never
  : never

export type Closed = { amount: string; channelId: string; url: string }

export class ShortError extends Error {
  override name = 'Payment.ShortError'
}

export class KeyError extends Error {
  override name = 'Payment.KeyError'
}

export type Key = {
  account: `0x${string}`
  chainId: number
  keyAuthorization: KeyAuthorization.Rpc
  privateKey: `0x${string}`
}

export type Paid = { body?: string; method: string; url: string }

export type Payer =
  | { kind: 'access'; account: Account; key: Key }
  | { kind: 'root'; account: Account }

export type Secrets = {
  TEMPO_ACCESS_KEY?: string | undefined
  TEMPO_PRIVATE_KEY?: string | undefined
}

export type Kv = {
  delete(key: string): void
  get(key: string): string | undefined
  keys(prefix: string): readonly string[]
  set(key: string, value: string): void
}

export type Probe = { body?: string; headers: Record<string, string>; method: string; url: string }

export type Unclosed = { channelId: string; error: string }

export type Lock = { run<T>(work: () => Promise<T>, urgent: boolean): Promise<T> }

export type Wallet = { channels: ChannelStore; kv: Kv; lock: Lock }

const channelPrefix = 'channel:'

export const decimals = 6

const probePrefix = 'probe:'

export const tables = [
  `CREATE TABLE IF NOT EXISTS payment_channels (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
]

export function pause(input: pause.Input): number | undefined {
  if (input.kind === 'passing')
    return input.tries < input.stepRetries ? input.pollMs * 2 ** input.tries : undefined
  const left = input.refusedAt + input.waitSec * 1000 - input.now
  if (left <= 0) return undefined
  return Math.min(input.pollMs * 2 ** input.tries, input.leaseSec * 1000, left)
}

export declare namespace pause {
  type Input = {
    kind: 'passing' | 'spent'
    leaseSec: number
    now: number
    pollMs: number
    refusedAt: number
    stepRetries: number
    tries: number
    waitSec: number
  }
}

export function usd(amount: string): number {
  if (!/^\d+$/.test(amount))
    throw new Error('a charge amount is a base-unit integer, not ' + amount)
  return Number(BigInt(amount)) / 10 ** decimals
}

export function memory(): Kv {
  const map = new Map<string, string>()
  return {
    delete: (key) => void map.delete(key),
    get: (key) => map.get(key),
    keys: (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix)).sort(),
    set: (key, value) => void map.set(key, value),
  }
}

export function stored(sql: Sql.Sql): Kv {
  return {
    delete: (key) => sql.run('DELETE FROM payment_channels WHERE key = ?', key),
    get: (key) => {
      const row = sql.all('SELECT value FROM payment_channels WHERE key = ?', key)[0]
      return row ? String(row['value']) : undefined
    },
    keys: (prefix) =>
      sql
        .all('SELECT key FROM payment_channels ORDER BY key')
        .map((row) => String(row['key']))
        .filter((key) => key.startsWith(prefix)),
    set: (key, value) =>
      sql.run(
        'INSERT INTO payment_channels (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        key,
        value,
      ),
  }
}

export function lock(): Lock {
  let busy = false
  const waiting: { start(): void; urgent: boolean }[] = []
  const next = () => {
    const urgent = waiting.findIndex((entry) => entry.urgent)
    const [entry] = waiting.splice(urgent === -1 ? 0 : urgent, 1)
    if (entry) entry.start()
    else busy = false
  }
  return {
    async run(work, urgent) {
      if (busy) await new Promise<void>((start) => waiting.push({ start, urgent }))
      busy = true
      try {
        return await work()
      } finally {
        next()
      }
    },
  }
}

export function wallet(kv: Kv = memory()): Wallet {
  return {
    channels: createJsonChannelStore({
      delete: (key) => kv.delete(channelPrefix + key),
      get: (key) => kv.get(channelPrefix + key),
      set: (key, value) => kv.set(channelPrefix + key, value),
    }),
    kv,
    lock: lock(),
  }
}

export function key(text: string): Key {
  let value: Partial<Key>
  try {
    value = JSON.parse(text) as Partial<Key>
  } catch {
    throw new KeyError('TEMPO_ACCESS_KEY is not JSON: write it with nanoeval wallet login')
  }
  const hex = (field: unknown, bytes: number) =>
    typeof field === 'string' && new RegExp('^0x[0-9a-fA-F]{' + bytes * 2 + '}$').test(field)
  if (!hex(value.account, 20)) throw new KeyError('TEMPO_ACCESS_KEY names no account')
  if (!hex(value.privateKey, 32)) throw new KeyError('TEMPO_ACCESS_KEY holds no private key')
  if (!Number.isSafeInteger(value.chainId)) throw new KeyError('TEMPO_ACCESS_KEY names no chain')
  if (typeof value.keyAuthorization !== 'object' || value.keyAuthorization === null)
    throw new KeyError('TEMPO_ACCESS_KEY holds no key authorization')
  const authorization = KeyAuthorization.fromRpc(value.keyAuthorization)
  if (authorization.type === 'configurable')
    throw new KeyError('TEMPO_ACCESS_KEY authorizes a configurable account, not an access key')
  if (Number(authorization.chainId) !== value.chainId)
    throw new KeyError('the key authorization of TEMPO_ACCESS_KEY is for another chain')
  const address = privateKeyToAccount(value.privateKey!).address
  if (address.toLowerCase() !== authorization.address.toLowerCase())
    throw new KeyError('the private key of TEMPO_ACCESS_KEY is not the key it authorizes')
  return value as Key
}

export function signer(secrets: Secrets): Payer | undefined {
  if (secrets.TEMPO_ACCESS_KEY && secrets.TEMPO_PRIVATE_KEY)
    throw new KeyError('set TEMPO_ACCESS_KEY or TEMPO_PRIVATE_KEY, not both')
  if (secrets.TEMPO_PRIVATE_KEY)
    return {
      kind: 'root',
      account: privateKeyToAccount(secrets.TEMPO_PRIVATE_KEY as `0x${string}`),
    }
  if (!secrets.TEMPO_ACCESS_KEY) return undefined
  const held = key(secrets.TEMPO_ACCESS_KEY)
  return {
    kind: 'access',
    account: TempoAccount.fromSecp256k1(held.privateKey, {
      access: held.account,
      keyAuthorization: KeyAuthorization.fromRpc(held.keyAuthorization),
    }),
    key: held,
  }
}

export function refusal(secrets: Secrets): string | undefined {
  try {
    return signer(secrets)
      ? undefined
      : 'the e2b provider needs TEMPO_ACCESS_KEY, from nanoeval wallet login, or TEMPO_PRIVATE_KEY'
  } catch (error) {
    if (error instanceof KeyError) return error.message
    throw error
  }
}

export function limits(held: Key): { limit: bigint; token: string }[] | undefined {
  return KeyAuthorization.fromRpc(held.keyAuthorization).limits?.map((entry) => ({
    limit: entry.limit,
    token: entry.token.toLowerCase(),
  }))
}

export function overLimit(input: { askedUsd: number; leftUsd: number }): string {
  return (
    'the access key may spend $' +
    input.leftUsd.toFixed(6) +
    ' more, less than the $' +
    input.askedUsd.toFixed(6) +
    ' this budget leaves to spend: name a budget of $' +
    input.leftUsd.toFixed(6) +
    ' or less, or log in again with a larger --spend'
  )
}

export async function remainingUsd(
  held: Key,
  options: { fetch?: typeof fetch; rpc?: string } = {},
): Promise<number> {
  const chain = [mainnet, tempoModerato].find((entry) => entry.id === held.chainId)
  if (!chain) throw new KeyError('the access key is for chain ' + held.chainId + ', not Tempo')
  const reader = createClient({
    chain,
    transport: http(options.rpc, options.fetch ? { fetchFn: options.fetch } : {}),
  })
  const left = await Promise.all(
    (limits(held) ?? []).map((entry) =>
      Actions.accessKey.getRemainingLimit(reader, {
        accessKey: address(held),
        account: held.account,
        token: entry.token as `0x${string}`,
      }),
    ),
  )
  return left.reduce((total, entry) => total + Number(entry.remaining) / 10 ** decimals, 0)
}

export function address(held: Key): `0x${string}` {
  return KeyAuthorization.fromRpc(held.keyAuthorization).address
}

export function expiry(held: Key): number | undefined {
  const at = KeyAuthorization.fromRpc(held.keyAuthorization).expiry
  return at ? Number(at) : undefined
}

export function payable(held: Key | undefined) {
  const tokens = held ? limits(held)?.map((entry) => entry.token) : undefined
  return <const T extends { challenge: { request?: unknown } }>(candidate: T): boolean => {
    if (!held) return true
    const request = candidate.challenge.request as {
      currency?: unknown
      methodDetails?: { chainId?: unknown }
    }
    if (request.methodDetails?.chainId !== held.chainId) return false
    return (
      tokens === undefined ||
      (typeof request.currency === 'string' && tokens.includes(request.currency.toLowerCase()))
    )
  }
}

export function prefer<const T extends { challenge: { intent: string; request?: unknown } }>(
  candidates: readonly T[],
  held?: Key,
): T[] {
  const able = candidates.filter(payable(held))
  return [
    ...able.filter((candidate) => candidate.challenge.intent === 'session'),
    ...able.filter((candidate) => candidate.challenge.intent !== 'session'),
  ]
}

export function short(held: Wallet, paid: Paid) {
  return (candidate: { challenge: { intent: string; request?: unknown } }): boolean => {
    if (paid.method === 'POST' || candidate.challenge.intent !== 'session') return false
    const request = candidate.challenge.request as {
      amount?: unknown
      currency?: unknown
      methodDetails?: { chainId?: unknown }
      recipient?: unknown
    }
    if (typeof request.amount !== 'string' || !/^\d+$/.test(request.amount)) return false
    const origin = new URL(paid.url).origin
    const same = (left: unknown, right: unknown) =>
      typeof left === 'string' &&
      typeof right === 'string' &&
      left.toLowerCase() === right.toLowerCase()
    for (const key of held.kv.keys(channelPrefix)) {
      const entry = JSON.parse(held.kv.get(key)!) as StoredEntry
      if (!entry.opened || (entry.origin !== undefined && entry.origin !== origin)) continue
      if (Number(entry.chainId) !== Number(request.methodDetails?.chainId)) continue
      if (!same(entry.descriptor.payee, request.recipient)) continue
      if (!same(entry.descriptor.token, request.currency)) continue
      return BigInt(entry.deposit) - BigInt(entry.cumulativeAmount) < BigInt(request.amount)
    }
    return false
  }
}

export function proofSigner(held: Key) {
  const account = TempoAccount.fromSecp256k1(held.privateKey, { access: held.account })
  return ({ operation }: { operation: { kind: string } }) =>
    operation.kind === 'signPaymentProof' ? account : undefined
}

export function payer(
  options: payer.Options,
): (input: string, init?: RequestInit) => Promise<Response> {
  const held = options.wallet ?? wallet()
  const send =
    options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const recording: typeof fetch = async (input, init) => {
    const response = await send(input, init)
    if (response.status === 402) {
      const probe = unpaid(input, init)
      if (probe?.method === 'POST' && offersSession(response.headers.get('www-authenticate')))
        held.kv.set(probePrefix + probe.method + ' ' + probe.url, JSON.stringify(probe))
    }
    return response
  }
  const step = BigInt(Math.round((options.depositUsd ?? 0) * 10 ** decimals))
  const methods = [
    tempo.session({
      account: options.account,
      channelStore: held.channels,
      ...(options.maxDepositUsd === undefined
        ? {}
        : { maxDeposit: options.maxDepositUsd.toFixed(decimals) }),
      topUpAmount: (Number(step > 0n ? step : 1n) / 10 ** decimals).toFixed(decimals),
    }),
    tempo.charge({
      account: options.account,
      ...(options.key ? { resolveAccount: proofSigner(options.key) } : {}),
    }),
  ]
  const pay = (input: string, init?: RequestInit): Promise<Response> => {
    const paid: Paid = {
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      method: (init?.method ?? 'GET').toUpperCase(),
      url: input,
    }
    return Mppx.create({
      fetch: recording,
      methods,
      onChallenge: async (challenge, helpers) => {
        const request = challenge.request as { amount?: unknown; currency?: unknown }
        const charge: Charge = {
          amount: String(request.amount),
          currency: String(request.currency),
          description: challenge.description ?? '',
          intent: challenge.intent,
          method: challenge.method,
          realm: challenge.realm,
          usd: usd(String(request.amount)),
        }
        if (short(held, paid)({ challenge }))
          throw new ShortError(
            'the channel holds less than a voucher of ' +
              charge.amount +
              ' for ' +
              paid.method +
              ' ' +
              paid.url +
              ' needs, and mppx posts its top-up to that URL, which takes only ' +
              paid.method,
          )
        options.budget.charge(charge.usd, charge.description || challenge.realm)
        const amount = BigInt(charge.amount)
        const credential = await (
          helpers.createCredential as (context?: unknown) => Promise<string>
        )(
          challenge.intent === 'session' && !held.kv.keys(channelPrefix).length
            ? { depositRaw: String(amount > step ? amount : step) }
            : undefined,
        )
        await options.onCharge(charge, paid)
        return credential
      },
      orderChallenges: (candidates) => prefer(candidates, options.key),
      polyfill: false,
      ...(options.trustedRealms ? { trustedTempoProofRealms: options.trustedRealms } : {}),
    }).fetch(input, init)
  }
  return (input, init) => {
    const urgent = (init?.method ?? 'GET').toUpperCase() !== 'POST' || input.endsWith('/timeout')
    return held.lock.run(() => pay(input, init), urgent)
  }
}

export declare namespace payer {
  type Options = {
    account: Account
    budget: Budget.Budget
    depositUsd?: number
    fetch?: typeof fetch
    key?: Key
    maxDepositUsd?: number
    onCharge(charge: Charge, paid: Paid): void | Promise<void>
    trustedRealms?: Record<string, string>
    wallet?: Wallet
  }
}

export function open(held: Wallet): number {
  return held.kv.keys(channelPrefix).length
}

export async function close(options: close.Options): Promise<close.ReturnType> {
  const send =
    options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const method = (origin: string | undefined) =>
    tempo.session({
      account: options.account,
      channelStore: options.wallet.channels,
      ...(origin === undefined ? {} : { origin }),
    })
  const probes = options.wallet.kv
    .keys(probePrefix)
    .map((key) => JSON.parse(options.wallet.kv.get(key)!) as Probe)
  const closed: Closed[] = []
  const unclosed: Unclosed[] = []
  for (const key of options.wallet.kv.keys(channelPrefix)) {
    const value = options.wallet.kv.get(key)
    const entry = value === undefined ? undefined : restored(JSON.parse(value) as StoredEntry)
    if (!entry?.opened) {
      options.wallet.kv.delete(key)
      continue
    }
    try {
      closed.push(await closeOne({ entry, method, probes, send }))
      options.wallet.kv.delete(key)
    } catch (error) {
      options.wallet.kv.set(key, value!)
      unclosed.push({
        channelId: entry.channelId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { closed, unclosed }
}

export declare namespace close {
  type Options = { account: Account; fetch?: typeof fetch; wallet: Wallet }
  type ReturnType = { closed: Closed[]; unclosed: Unclosed[] }
}

type Entry = NonNullable<Awaited<ReturnType<ChannelStore['get']>>>

type Session = ReturnType<typeof tempo.session>

async function closeOne(input: {
  entry: Entry
  method: (origin: string | undefined) => Session
  probes: readonly Probe[]
  send: typeof fetch
}): Promise<Closed> {
  const entry = input.entry
  const same = (left: unknown, right: string) =>
    typeof left === 'string' && left.toLowerCase() === right.toLowerCase()
  for (const probe of input.probes) {
    if (entry.origin !== undefined && new URL(probe.url).origin !== entry.origin) continue
    const asked = await input.send(probe.url, {
      ...(probe.body === undefined ? {} : { body: probe.body }),
      headers: { ...probe.headers, 'payment-session': entry.channelId },
      method: probe.method,
    })
    await asked.body?.cancel()
    if (asked.status !== 402) continue
    const challenge = Challenge.fromResponseList(asked).find((offer) => {
      const request = offer.request as {
        currency?: unknown
        methodDetails?: { chainId?: unknown; escrowContract?: unknown }
        recipient?: unknown
      }
      return (
        offer.method === 'tempo' &&
        offer.intent === 'session' &&
        same(request.recipient, entry.descriptor.payee) &&
        same(request.currency, entry.descriptor.token) &&
        (request.methodDetails?.escrowContract === undefined ||
          same(request.methodDetails.escrowContract, entry.escrow)) &&
        request.methodDetails?.chainId === entry.chainId
      )
    })
    if (!challenge) continue
    const snapshot = (
      challenge.request as {
        methodDetails?: { sessionSnapshot?: { acceptedCumulative?: unknown; channelId?: unknown } }
      }
    ).methodDetails?.sessionSnapshot
    const accepted =
      same(snapshot?.channelId, entry.channelId) &&
      typeof snapshot?.acceptedCumulative === 'string' &&
      /^\d+$/.test(snapshot.acceptedCumulative) &&
      BigInt(snapshot.acceptedCumulative) <= entry.cumulativeAmount
        ? snapshot.acceptedCumulative
        : String(entry.cumulativeAmount)
    const credential = await input.method(entry.origin).createCredential({
      challenge: challenge as Parameters<Session['createCredential']>[0]['challenge'],
      context: {
        action: 'close',
        channelId: entry.channelId,
        cumulativeAmountRaw: accepted,
        descriptor: entry.descriptor,
      },
    })
    const answer = await input.send(probe.url, {
      ...(probe.body === undefined ? {} : { body: probe.body }),
      headers: { ...probe.headers, authorization: credential },
      method: probe.method,
    })
    const text = await answer.text()
    if (!answer.ok)
      throw new Error(
        'the close of channel ' +
          entry.channelId +
          ' was refused with ' +
          answer.status +
          ': ' +
          text.slice(0, 300),
      )
    return { amount: accepted, channelId: entry.channelId, url: probe.url }
  }
  throw new Error(
    'no recorded request offered a session for channel ' + entry.channelId + ' to close it on',
  )
}

type StoredEntry = Omit<Entry, 'cumulativeAmount' | 'deposit'> & {
  cumulativeAmount: string
  deposit: string
}

function restored(entry: StoredEntry): Entry {
  return {
    ...entry,
    cumulativeAmount: BigInt(entry.cumulativeAmount),
    deposit: BigInt(entry.deposit),
  }
}

function offersSession(header: string | null): boolean {
  return /intent="session"/.test(header ?? '')
}

function unpaid(input: RequestInfo | URL, init: RequestInit | undefined): Probe | undefined {
  if (input instanceof Request) return undefined
  const headers = Object.fromEntries(new Headers(init?.headers).entries())
  if (headers['authorization'] !== undefined) return undefined
  if (init?.body !== undefined && init.body !== null && typeof init.body !== 'string')
    return undefined
  const url = new URL(String(input))
  return {
    ...(typeof init?.body === 'string' ? { body: init.body } : {}),
    headers,
    method: (init?.method ?? 'GET').toUpperCase(),
    url: url.origin + url.pathname + url.search,
  }
}
