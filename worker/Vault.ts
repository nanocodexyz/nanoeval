import { Egress, PlanVault as BasePlanVault } from 'nanocode-ts/plans/cloudflare'
import * as Plans from '../src/Plans.ts'
import { account, type Env } from './Env.ts'
import * as Storage from './Storage.ts'

type Provider = Parameters<Plans.Account['inject']>[0]

type VaultEnv = Env & { PLAN_SECRET: string }

export class PlanVault extends BasePlanVault<VaultEnv> {
  private custom: Promise<Plans.Account> | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, PLAN_SECRET: env.PLAN_SECRET ?? '' })
  }

  private overridden(): Promise<Plans.Account> | undefined {
    if (!this.env.CLAUDE_PLAN_URL) return undefined
    return (this.custom ??= Plans.account({
      secret: this.env.PLAN_SECRET ?? '',
      sql: Storage.sql(this.ctx),
      url: this.env.CLAUDE_PLAN_URL,
    }).catch((error: unknown) => {
      this.custom = undefined
      throw error
    }))
  }

  override async complete(options: Parameters<Plans.Account['complete']>[0]) {
    const custom = this.overridden()
    return custom ? (await custom).complete(options) : super.complete(options)
  }

  override async inject(provider: Provider) {
    const custom = this.overridden()
    return custom ? (await custom).inject(provider) : super.inject(provider)
  }

  override async rejected(provider: Provider, options: Parameters<Plans.Account['rejected']>[1]) {
    const custom = this.overridden()
    return custom ? (await custom).rejected(provider, options) : super.rejected(provider, options)
  }

  override async signIn(options: Parameters<Plans.Account['signIn']>[0]) {
    const custom = this.overridden()
    return custom ? (await custom).signIn(options) : super.signIn(options)
  }

  override async signOut(options: Parameters<Plans.Account['signOut']>[0]) {
    const custom = this.overridden()
    if (custom) return (await custom).signOut(options)
    try {
      await super.signOut(options)
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('does not open with this key'))
        throw error
      Storage.sql(this.ctx).run(
        'DELETE FROM plan_records WHERE key = ?',
        'plans:owner:' + options.provider,
      )
    }
  }

  override async signedIn(provider: Provider) {
    const custom = this.overridden()
    return custom ? (await custom).signedIn(provider) : super.signedIn(provider)
  }

  override async status() {
    const custom = this.overridden()
    return custom ? (await custom).status() : super.status()
  }

  async unusable(): Promise<string | undefined> {
    try {
      await this.inject('claude')
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
}

const vaults = Egress.durable<Env>((env) => env.PLANS)

const routes = Egress.routes<Env>({ account: () => account, plans: vaults, prefix: '/v1/plans' })

export function vault(env: Env): Plans.Account {
  return vaults(env, account)
}

export async function unusable(env: Env): Promise<string | undefined> {
  if (!env.PLAN_SECRET) return 'the Worker has no PLAN_SECRET'
  return env.PLANS.get(env.PLANS.idFromName(account)).unusable()
}

export async function route(
  request: Request,
  input: { env: Env; path: readonly string[] },
): Promise<Response> {
  if (input.path[0] === 'codex')
    return Storage.json(
      {
        error:
          'a ChatGPT plan on a Worker needs the relay container of nanocode-ts, which this Worker does not run: nanoeval worker --codex-login runs a local Worker on one',
      },
      501,
    )
  if (!input.env.PLAN_SECRET)
    return Storage.json(
      { error: 'plans need PLAN_SECRET, the secret of the Worker that seals a signed-in plan' },
      400,
    )
  return (await routes(request, input.env)) ?? Storage.json({ error: 'route not found' }, 404)
}
