import * as Os from 'node:os'
import * as Path from 'node:path'
import { Accounts, Store, type Permissions, type Session } from 'accounts'
import { device } from 'accounts/plugins'
import { machineTokenDeployments } from 'mppx/tempo'
import { createClient, http, zeroAddress, type Chain } from 'viem'
import { tempo, tempoModerato } from 'viem/chains'
import { Actions } from 'viem/tempo'
import { tokens } from 'viem/tokens'
import * as Payment from '../src/Payment.ts'

export class PolicyError extends Error {
  override name = 'Wallet.PolicyError'
}

export class SignedOutError extends Error {
  override name = 'Wallet.SignedOutError'
}

export class PublishError extends Error {
  override name = 'Wallet.PublishError'
}

export const clientId = 'cli:nanoeval'

export const chains = { mainnet: tempo, testnet: tempoModerato } as const satisfies Record<
  string,
  Chain
>

export type Network = keyof typeof chains

export type Code = { expiresIn: number; userCode: string; verificationUriComplete: string }

export type Policy = {
  expiry: `${bigint}${'m' | 'h' | 'd' | 'w'}`
  limits: { limit: `${number}`; token: Permissions.Token }[]
  network: Network
}

export type Limit = { limit: bigint; remaining?: bigint; symbol?: string; token: string }

export type Status =
  | { state: 'active'; expiresAt?: number; limits: Limit[] }
  | { state: 'expired'; expiresAt: number; limits: Limit[] }
  | { state: 'pending'; expiresAt?: number; limits: Limit[] }
  | { state: 'revoked'; limits: Limit[] }

export function defaultStore(): string {
  return Path.join(Os.homedir(), '.config', 'nanoeval', 'tempo-id.json')
}

export function network(name: string | undefined): Network {
  if (name === undefined) return 'mainnet'
  if (name === 'mainnet' || name === 'testnet') return name
  throw new PolicyError('--chain is mainnet or testnet, not ' + name)
}

export function policy(input: {
  chain?: string
  expires?: string
  spend?: readonly string[]
}): Policy {
  if (!input.expires || !/^[1-9]\d*[mhdw]$/.test(input.expires))
    throw new PolicyError('--expires names how long the access key lives, such as 7d or 12h')
  if (!input.spend?.length)
    throw new PolicyError(
      '--spend TOKEN=AMOUNT names what the access key may spend in all, such as usdc.e=5',
    )
  const limits = input.spend.map((entry) => {
    const match = /^([A-Za-z.]+|0x[0-9a-fA-F]{40})=(\d+(?:\.\d{1,6})?)$/.exec(entry)
    if (!match || Number(match[2]) <= 0)
      throw new PolicyError('--spend takes TOKEN=AMOUNT with an amount above 0, not ' + entry)
    return {
      limit: match[2] as `${number}`,
      token: match[1]!.toLowerCase() as Permissions.Token,
    }
  })
  if (new Set(limits.map((entry) => entry.token)).size !== limits.length)
    throw new PolicyError('--spend names each token once')
  return { expiry: input.expires as Policy['expiry'], limits, network: network(input.chain) }
}

export function held(session: Session.Session | undefined): Payment.Key {
  const key = session?.accessKey
  if (!key) throw new SignedOutError('no access key is signed in: run nanoeval wallet login')
  if (!('privateKey' in key) || !key.privateKey)
    throw new SignedOutError('the access key of this session does not sign here')
  return Payment.key(
    JSON.stringify({
      account: key.account,
      chainId: key.chainId,
      keyAuthorization: key.keyAuthorization,
      privateKey: key.privateKey,
    }),
  )
}

export async function login(input: login.Input): Promise<Payment.Key> {
  const accounts = instance(input.policy.network, input.store, input.onCode)
  const session = await accounts.device.signIn({
    accessKey: { expiry: input.policy.expiry, limits: input.policy.limits },
    ...(input.signal ? { signal: input.signal } : {}),
  })
  return held(session)
}

export declare namespace login {
  type Input = {
    onCode(code: Code): void
    policy: Policy
    signal?: AbortSignal
    store: string
  }
}

export async function current(input: { network: Network; store: string }): Promise<Payment.Key> {
  return held(await instance(input.network, input.store).session.get())
}

export async function logout(input: { network: Network; store: string }): Promise<void> {
  const accounts = instance(input.network, input.store)
  await accounts.session.get()
  await accounts.signOut()
}

export function client(key: Payment.Key, rpc?: string) {
  const chain = Object.values(chains).find((entry) => entry.id === key.chainId)
  if (!chain) throw new PolicyError('the access key is for chain ' + key.chainId + ', not Tempo')
  return createClient({ chain, transport: http(rpc) })
}

export async function status(key: Payment.Key, reader: ReturnType<typeof client>): Promise<Status> {
  const metadata = await Actions.accessKey.getMetadata(reader, {
    accessKey: Payment.address(key),
    account: key.account,
  })
  const expiresAt = Payment.expiry(key)
  const limits = (Payment.limits(key) ?? []).map((entry) => {
    const mach = machineTokenDeployments[key.chainId as keyof typeof machineTokenDeployments]?.token
    const symbol =
      mach?.toLowerCase() === entry.token
        ? 'MACH'
        : tokens.tempo.find(
            (token) =>
              (token.addresses as Record<number, string | undefined>)[
                key.chainId
              ]?.toLowerCase() === entry.token,
          )?.symbol
    return { ...entry, ...(symbol ? { symbol } : {}) }
  })
  if (metadata.isRevoked) return { limits, state: 'revoked' }
  if (expiresAt !== undefined && expiresAt * 1000 <= Date.now())
    return { expiresAt, limits, state: 'expired' }
  if (metadata.address === zeroAddress)
    return { ...(expiresAt === undefined ? {} : { expiresAt }), limits, state: 'pending' }
  const remaining = await Promise.all(
    limits.map((entry) =>
      Actions.accessKey.getRemainingLimit(reader, {
        accessKey: Payment.address(key),
        account: key.account,
        token: entry.token as `0x${string}`,
      }),
    ),
  )
  return {
    ...(expiresAt === undefined ? {} : { expiresAt }),
    limits: limits.map((entry, index) => ({ ...entry, remaining: remaining[index]!.remaining })),
    state: 'active',
  }
}

export async function publish(
  key: Payment.Key,
  reader: ReturnType<typeof client>,
): Promise<`0x${string}`> {
  const token = Payment.limits(key)?.[0]?.token as `0x${string}` | undefined
  if (!token) throw new PublishError('an access key without spending limits is not published here')
  const payer = Payment.signer({ TEMPO_ACCESS_KEY: JSON.stringify(key) })!
  try {
    const result = await Actions.token.transferSync(reader, {
      account: payer.account,
      amount: 0n,
      feeToken: token,
      to: key.account,
      token,
    })
    return result.receipt.transactionHash
  } catch (error) {
    throw new PublishError(
      'the access key was not published on chain ' + key.chainId + ': ' + reason(error),
      { cause: error },
    )
  }
}

export function json(key: Payment.Key, state: Status): Record<string, unknown> {
  return {
    access_key: Payment.address(key),
    account: key.account,
    chain: key.chainId,
    ...state,
    limits: state.limits.map((entry) => ({
      ...entry,
      limit: String(entry.limit),
      ...(entry.remaining === undefined ? {} : { remaining: String(entry.remaining) }),
    })),
  }
}

export function describe(key: Payment.Key, state: Status): string[] {
  const at = state.state === 'revoked' ? undefined : state.expiresAt
  return [
    'account     ' + key.account,
    'access key  ' + Payment.address(key),
    'chain       ' + key.chainId,
    'state       ' + state.state,
    'expires     ' + (at === undefined ? 'never' : new Date(at * 1000).toISOString()),
    ...state.limits.map(
      (entry) =>
        'limit       ' +
        Payment.usd(String(entry.limit)).toFixed(Payment.decimals) +
        ' ' +
        (entry.symbol ?? entry.token) +
        (entry.remaining === undefined
          ? ''
          : ', ' + Payment.usd(String(entry.remaining)).toFixed(Payment.decimals) + ' left'),
    ),
  ]
}

function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const short = (error as { shortMessage?: unknown }).shortMessage
  return typeof short === 'string' ? short : error.message
}

function instance(chain: Network, store: string, onCode?: (code: Code) => void) {
  return Accounts.create({
    chain,
    clientId,
    plugins: [device(onCode ? { onCode } : {})],
    store: Store.file(store),
  })
}
