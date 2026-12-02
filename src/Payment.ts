import { Challenge } from 'mppx'
import { createJsonChannelStore, Mppx, tempo, type ChannelStore } from 'mppx/client'
import { KeyAuthorization } from 'ox/tempo'
import { createClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempo as mainnet, tempoModerato } from 'viem/chains'
import { Actions, Account as TempoAccount } from 'viem/tempo'
import * as Budget from './Budget.ts'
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

export function depositRaw(input: {
  amount: bigint
  depositUsd?: number
  maxDepositUsd?: number
}): string | undefined {
  const step = BigInt(Math.round((input.depositUsd ?? 0) * 10 ** decimals))
  const cap =
    input.maxDepositUsd === undefined
      ? undefined
      : BigInt(Math.round(input.maxDepositUsd * 10 ** decimals))
  const bounded = cap === undefined ? step : step > cap ? cap : step
  if (bounded <= 0n) return undefined
  return String(input.amount > bounded ? input.amount : bounded)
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
  const heldLimits = held ? limits(held) : undefined
  return <const T extends { challenge: { request?: unknown } }>(candidate: T): boolean => {
    if (!held) return true
    const request = candidate.challenge.request as {
      amount?: unknown
      currency?: unknown
      methodDetails?: { chainId?: unknown }
    }
    const chainId = request.methodDetails?.chainId ?? mainnet.id
    if (Number(chainId) !== held.chainId) return false
    if (heldLimits === undefined) return true
    const currency = request.currency
    if (typeof currency !== 'string') return false
    const entry = heldLimits.find((item) => item.token === currency.toLowerCase())
    if (!entry || entry.limit <= 0n) return false
    if (typeof request.amount === 'string' && /^\d+$/.test(request.amount))
      return entry.limit >= BigInt(request.amount)
    return true
  }
}

export function prefer<const T extends { challenge: { intent: string; request?: unknown } }>(
  candidates: readonly T[],
  held?: Key | prefer.Options,
): T[] {
  const options: prefer.Options = held && 'keyAuthorization' in held ? { key: held } : (held ?? {})
  const preferredCurrencies =
    options.currencies?.map((currency) => currency.toLowerCase()) ??
    (options.key ? limits(options.key)?.map((entry) => entry.token) : undefined)
  const rankCurrency = (currency: unknown): number => {
    if (!preferredCurrencies?.length || typeof currency !== 'string') return 0
    const index = preferredCurrencies.indexOf(currency.toLowerCase())
    return index === -1 ? preferredCurrencies.length : index
  }
  const able = candidates.filter(
    (candidate) =>
      payable(options.key)(candidate) && !options.skip?.has(offerKey(candidate.challenge)),
  )
  return [...able].sort((left, right) => {
    const leftOpen =
      options.wallet && options.origin && left.challenge.intent === 'session'
        ? Number(!hasOpenChannel(options.wallet, options.origin, left.challenge.request))
        : 1
    const rightOpen =
      options.wallet && options.origin && right.challenge.intent === 'session'
        ? Number(!hasOpenChannel(options.wallet, options.origin, right.challenge.request))
        : 1
    if (leftOpen !== rightOpen) return leftOpen - rightOpen
    const leftIntent = left.challenge.intent === 'session' ? 0 : 1
    const rightIntent = right.challenge.intent === 'session' ? 0 : 1
    if (leftIntent !== rightIntent) return leftIntent - rightIntent
    const leftCurrency = rankCurrency(
      (left.challenge.request as { currency?: unknown } | undefined)?.currency,
    )
    const rightCurrency = rankCurrency(
      (right.challenge.request as { currency?: unknown } | undefined)?.currency,
    )
    return leftCurrency - rightCurrency
  })
}

export declare namespace prefer {
  type Options = {
    currencies?: readonly string[]
    key?: Key
    origin?: string
    skip?: ReadonlySet<string>
    wallet?: Wallet
  }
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
  const cap =
    options.maxDepositUsd === undefined
      ? undefined
      : BigInt(Math.round(options.maxDepositUsd * 10 ** decimals))
  const bounded = cap === undefined ? step : step > cap ? cap : step
  const methods = [
    tempo.session({
      account: options.account,
      channelStore: held.channels,
      ...(options.maxDepositUsd === undefined
        ? {}
        : { maxDeposit: options.maxDepositUsd.toFixed(decimals) }),
      topUpAmount: (Number(bounded > 0n ? bounded : 1n) / 10 ** decimals).toFixed(decimals),
    }),
    tempo.charge({
      account: options.account,
      ...(options.key ? { resolveAccount: proofSigner(options.key) } : {}),
    }),
  ]
  const pay = async (input: string, init?: RequestInit): Promise<Response> => {
    const paid: Paid = {
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      method: (init?.method ?? 'GET').toUpperCase(),
      url: input,
    }
    const origin = new URL(input).origin
    const skipped = new Set<string>()
    for (;;) {
      let attempted: string | undefined
      let credentialSent = false
      let remainingOffers = 0
      try {
        return await Mppx.create({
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
            if (short(held, paid)({ challenge })) {
              attempted = offerKey(challenge)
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
            }
            options.budget.charge(charge.usd, charge.description || challenge.realm)
            const amount = BigInt(charge.amount)
            const needsOpen =
              challenge.intent === 'session' && !hasOpenChannel(held, origin, challenge.request)
            const openingDeposit = needsOpen
              ? depositRaw({
                  amount,
                  ...(options.depositUsd === undefined ? {} : { depositUsd: options.depositUsd }),
                  ...(options.maxDepositUsd === undefined
                    ? {}
                    : { maxDepositUsd: options.maxDepositUsd }),
                })
              : undefined
            let credential: string
            try {
              credential = await (
                helpers.createCredential as (context?: unknown) => Promise<string>
              )(openingDeposit === undefined ? undefined : { depositRaw: openingDeposit })
            } catch (error) {
              options.budget.refund(charge.usd, charge.description || challenge.realm)
              attempted = offerKey(challenge)
              throw error
            }
            credentialSent = true
            await options.onCharge(charge, paid)
            return credential
          },
          orderChallenges: (candidates) => {
            const ordered = prefer(candidates, {
              ...(options.currencies ? { currencies: options.currencies } : {}),
              ...(options.key ? { key: options.key } : {}),
              origin,
              skip: skipped,
              wallet: held,
            })
            remainingOffers = Math.max(0, ordered.length - 1)
            return ordered
          },
          polyfill: false,
          ...(options.trustedRealms ? { trustedTempoProofRealms: options.trustedRealms } : {}),
        }).fetch(input, init)
      } catch (error) {
        if (
          !credentialSent &&
          attempted !== undefined &&
          remainingOffers > 0 &&
          !Budget.isExceeded(error) &&
          !skipped.has(attempted)
        ) {
          skipped.add(attempted)
          continue
        }
        throw error
      }
    }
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
    currencies?: readonly string[]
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
  return options.wallet.lock.run(async () => {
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
      .sort((left, right) => {
        const leftPath = new URL(left.url).pathname
        const rightPath = new URL(right.url).pathname
        return (
          leftPath.split('/').filter(Boolean).length -
            rightPath.split('/').filter(Boolean).length || leftPath.length - rightPath.length
        )
      })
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
  }, true)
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
  let lastError: Error | undefined
  for (const probe of input.probes) {
    if (entry.origin !== undefined && new URL(probe.url).origin !== entry.origin) continue
    try {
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
          methodDetails?: {
            sessionSnapshot?: { acceptedCumulative?: unknown; channelId?: unknown }
          }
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
      if (!answer.ok) {
        lastError = new Error(
          'the close of channel ' +
            entry.channelId +
            ' was refused with ' +
            answer.status +
            ': ' +
            text.slice(0, 300),
        )
        continue
      }
      return { amount: accepted, channelId: entry.channelId, url: probe.url }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }
  if (lastError) throw lastError
  throw new Error(
    'no recorded request offered a session for channel ' + entry.channelId + ' to close it on',
  )
}

function offerKey(challenge: { id?: unknown; intent: string; request?: unknown }): string {
  const request = challenge.request as
    | { currency?: unknown; methodDetails?: { chainId?: unknown }; recipient?: unknown }
    | undefined
  const currency = typeof request?.currency === 'string' ? request.currency.toLowerCase() : ''
  return [
    challenge.intent,
    typeof request?.methodDetails?.chainId === 'number'
      ? String(request.methodDetails.chainId)
      : '',
    currency,
    typeof request?.recipient === 'string' ? request.recipient.toLowerCase() : '',
    currency ? '' : typeof challenge.id === 'string' ? challenge.id : '',
  ].join('|')
}

function hasOpenChannel(held: Wallet, origin: string, raw: unknown): boolean {
  const request = raw as
    | {
        currency?: unknown
        methodDetails?: { chainId?: unknown; escrowContract?: unknown }
        recipient?: unknown
      }
    | undefined
  const same = (left: unknown, right: unknown) =>
    typeof left === 'string' &&
    typeof right === 'string' &&
    left.toLowerCase() === right.toLowerCase()
  for (const key of held.kv.keys(channelPrefix)) {
    const entry = JSON.parse(held.kv.get(key)!) as StoredEntry
    if (!entry.opened || (entry.origin !== undefined && entry.origin !== origin)) continue
    if (
      request?.methodDetails?.chainId !== undefined &&
      Number(entry.chainId) !== Number(request.methodDetails.chainId)
    )
      continue
    if (!same(entry.descriptor.payee, request?.recipient)) continue
    if (!same(entry.descriptor.token, request?.currency)) continue
    if (
      request?.methodDetails?.escrowContract !== undefined &&
      !same(entry.escrow, request.methodDetails.escrowContract)
    )
      continue
    return true
  }
  return false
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
