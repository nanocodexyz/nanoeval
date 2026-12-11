import { Egress, Plans, type Store, Vault } from 'nanocode-ts/plans'
import { planSignIn } from './Config.ts'
import * as Proxy from './Proxy.ts'
import * as Sql from './Sql.ts'

export class UnusableError extends Error {
  override name = 'Plans.UnusableError'
}

export type Account = Plans.Account

export type VaultStub = {
  complete(options: Parameters<Account['complete']>[0]): ReturnType<Account['complete']>
  inject(provider: Parameters<Account['inject']>[0]): ReturnType<Account['inject']>
  rejected(
    provider: Parameters<Account['rejected']>[0],
    options: Parameters<Account['rejected']>[1],
  ): ReturnType<Account['rejected']>
  signIn(options: Parameters<Account['signIn']>[0]): ReturnType<Account['signIn']>
  signOut(options: Parameters<Account['signOut']>[0]): ReturnType<Account['signOut']>
  signedIn(provider: Parameters<Account['signedIn']>[0]): ReturnType<Account['signedIn']>
  status(): ReturnType<Account['status']>
  unusable(): Promise<string | undefined>
}

export type VaultNamespace = {
  get(id: never): VaultStub
  idFromName(name: string): unknown
}

export type VaultVariables = Proxy.Variables & {
  CLAUDE_LOGIN_URL?: string
  PLAN_SECRET?: string
  PLANS?: VaultNamespace
}

export const defaultAccount = 'nanoeval'

export function vaultAccount(namespace: VaultNamespace, name: string = defaultAccount): Account {
  const stub = () => namespace.get(namespace.idFromName(name) as never)
  return {
    complete: (options) => stub().complete(options),
    inject: (provider) => stub().inject(provider),
    rejected: (provider, options) => stub().rejected(provider, options),
    signIn: (options) => stub().signIn(options),
    signOut: (options) => stub().signOut(options),
    signedIn: (provider) => stub().signedIn(provider),
    status: () => stub().status(),
  }
}

export async function ready(
  env: Pick<VaultVariables, 'PLAN_SECRET' | 'PLANS'>,
  name: string = defaultAccount,
): Promise<boolean> {
  if (!env.PLAN_SECRET || !env.PLANS) return false
  return (await env.PLANS.get(env.PLANS.idFromName(name) as never).unusable()) === undefined
}

export async function defaultClaudePlan(
  env: VaultVariables,
  name: string = defaultAccount,
): Promise<boolean> {
  if (env.CLAUDE_LOGIN_URL) return false
  if (Proxy.key(env, 'claude')) return false
  return ready(env, name)
}

export async function preferredClaudePlan(
  env: VaultVariables & { CLAUDE_CODE_OAUTH_TOKEN?: string },
  name: string = defaultAccount,
): Promise<boolean> {
  if (env.CLAUDE_LOGIN_URL) return false
  if (await defaultClaudePlan(env, name)) return true
  return Boolean(env.CLAUDE_CODE_OAUTH_TOKEN) && (await ready(env, name))
}

export const tables = [
  `CREATE TABLE IF NOT EXISTS plan_records (
    key TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  )`,
]

const holder = 'owner'

export function store(sql: Sql.Sql): Store.Store {
  return {
    async compareAndSwap(key, options) {
      return sql.transaction(() => {
        const held = sql.all('SELECT revision FROM plan_records WHERE key = ?', key)[0]
        if (((held?.['revision'] as number | undefined) ?? 0) !== options.revision) return undefined
        sql.run(
          `INSERT INTO plan_records (key, revision, payload) VALUES (?, ?, ?)
            ON CONFLICT (key) DO UPDATE SET revision = excluded.revision, payload = excluded.payload`,
          key,
          options.revision + 1,
          options.payload,
        )
        return options.revision + 1
      })
    },
    async load(key) {
      const held = sql.all('SELECT revision, payload FROM plan_records WHERE key = ?', key)[0]
      return held
        ? { payload: held['payload'] as string, revision: held['revision'] as number }
        : { payload: undefined, revision: 0 }
    },
  }
}

export function target(endpoint: string, base: string | undefined): string {
  if (!base) return endpoint
  const url = new URL(endpoint)
  return base.replace(/\/+$/, '') + url.pathname + url.search
}

export async function account(options: account.Options): Promise<Account> {
  Sql.setup(options.sql, tables)
  const send = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init))
  const plans = Plans.account(
    Vault.sealed(store(options.sql), await Vault.create(options.secret)),
    { account: holder, fetch: (input, init) => send(target(input, options.url), init) },
  )
  return {
    ...plans,
    async signOut(signOut) {
      try {
        await plans.signOut(signOut)
      } catch (error) {
        if (!(error instanceof Vault.InvalidEnvelopeError)) throw error
        options.sql.run(
          'DELETE FROM plan_records WHERE key = ?',
          'plans:' + holder + ':' + signOut.provider,
        )
      }
    },
  }
}

export declare namespace account {
  type Options = {
    fetch?(input: string, init: RequestInit): Promise<Response>
    secret: string
    sql: Sql.Sql
    url?: string
  }
}

function unusable(error: unknown): never {
  throw new UnusableError(
    'the Claude plan that pays for this session gives no credential: ' +
      (error instanceof Error ? error.message : String(error)) +
      ' (' +
      planSignIn +
      ')',
  )
}

export async function send(plans: Account, input: send.Input): Promise<Response> {
  const url = target(Egress.destination('claude', input.endpoint).toString(), input.url)
  const attempt = async (retry: boolean) => {
    const injection = await plans.inject('claude').catch(unusable)
    const response = await input.relay({
      headers: Egress.headers(input.headers, injection),
      retry,
      url,
    })
    return { injection, response }
  }
  const first = await attempt(true)
  if (first.response.status !== 401) return first.response
  await first.response.body?.cancel()
  await plans.rejected('claude', { generation: first.injection.generation }).catch(unusable)
  return (await attempt(false)).response
}

export declare namespace send {
  type Input = {
    endpoint: string
    headers: Iterable<[string, string]>
    relay(request: { headers: Headers; retry?: boolean; url: string }): Promise<Response>
    url?: string
  }
}
