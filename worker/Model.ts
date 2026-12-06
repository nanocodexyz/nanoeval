import * as Logins from '../src/Logins.ts'
import * as Plans from '../src/Plans.ts'
import * as Proxy from '../src/Proxy.ts'
import * as Route from '../src/Route.ts'
import * as Meter from './Meter.ts'
import * as Relay from './Relay.ts'
import * as WorkersAi from './WorkersAi.ts'

export type Variables = Logins.Variables &
  Plans.VaultVariables &
  Proxy.Variables &
  Relay.Variables & {
    AI?: WorkersAi.Binding
    CHATGPT_RELAY_SECRET?: string
    CLAUDE_PLAN_URL?: string
    WORKERS_AI_ACCOUNT_ID?: string
    WORKERS_AI_GATEWAY?: string
  }

export async function refuse(
  request: Request,
  input: { message: string; status: number },
): Promise<Response> {
  const { message, status } = input
  await request.arrayBuffer().catch(() => undefined)
  return Response.json(
    { error: { message, type: status === 401 ? 'authentication_error' : 'invalid_request_error' } },
    { status },
  )
}

export function credential(env: Variables, provider: Proxy.Provider): Proxy.Credential | undefined {
  if (Logins.held(env, provider))
    return {
      headers: {},
      kind: 'plan',
      ...(provider === 'codex' && env.CHATGPT_RELAY_URL
        ? { relay: { secret: env.CHATGPT_RELAY_SECRET ?? '', url: env.CHATGPT_RELAY_URL } }
        : provider === 'codex' && Relay.bound(env)
          ? { relay: { secret: '', url: Relay.origin } }
          : {}),
    }
  return Proxy.key(env, provider)
}

export function paid(
  env: Variables,
  input: { plan: boolean; provider: Proxy.Provider },
): Route.Paid | undefined {
  return Route.paid({
    gateway: env.TEMPO_KEY,
    held: credential(env, input.provider),
    plan: input.plan,
  })
}

function named(body: ArrayBuffer): string | undefined {
  try {
    const value = JSON.parse(new TextDecoder().decode(body)) as { model?: unknown } | null
    return typeof value?.model === 'string' ? value.model : undefined
  } catch {
    return undefined
  }
}

async function bound(
  env: Variables,
  input: { at: number; body: ArrayBuffer; hooks: Meter.Hooks; model: string; request: Request },
): Promise<Response> {
  const { at, request } = input
  const hooks = Meter.routed(input.hooks, 'workers-ai')
  if (!env.AI || !env.WORKERS_AI_ACCOUNT_ID) {
    await hooks.settle({ at, ms: 0, status: 401 })
    return refuse(request, {
      message:
        'the deployment has no ' +
        (env.AI ? 'WORKERS_AI_ACCOUNT_ID' : 'Workers AI binding') +
        ' for ' +
        input.model,
      status: 401,
    })
  }
  return Meter.relay({
    body: input.body,
    cost: false,
    fetch: WorkersAi.fetcher(env.AI, {
      ...(env.WORKERS_AI_GATEWAY ? { gateway: env.WORKERS_AI_GATEWAY } : {}),
      usage: 'last',
    }),
    headers: new Headers(),
    hooks,
    method: request.method,
    provider: 'codex',
    url:
      'https://api.cloudflare.com/client/v4/accounts/' +
      env.WORKERS_AI_ACCOUNT_ID +
      '/ai/v1/chat/completions',
  })
}

export async function forward(env: Variables, input: forward.Input): Promise<Response> {
  const { provider, request } = input
  const at = Date.now()
  const chat = input.path === 'chat/completions' ? await request.arrayBuffer() : undefined
  const model = chat && named(chat)
  if (chat && model?.startsWith('@cf/'))
    return bound(env, { at, body: chat, hooks: input.hooks, model, request })
  const planVault =
    provider === 'claude' && (Boolean(input.plan) || (await Plans.preferredClaudePlan(env)))
  if (input.plan && !planVault) {
    const message = 'no ' + provider + ' plan vault is configured'
    await input.hooks.settle({ at, ms: Date.now() - at, refusal: 'plan', status: 401 })
    await input.hooks.refused?.({ kind: 'plan', text: message, tries: 0 })
    return refuse(request, { message, status: 401 })
  }
  const held = credential(env, provider)
  if (!planVault && !held) {
    await input.hooks.settle({ at, ms: 0, status: 401 })
    return refuse(request, {
      message: 'the deployment has no ' + provider + ' credential',
      status: 401,
    })
  }
  const raw = chat ?? (await request.arrayBuffer())
  const body =
    planVault || held?.kind === 'plan'
      ? Proxy.planBody({ body: raw, path: input.path, provider })
      : raw
  if (planVault) {
    if (!env.PLANS || !env.PLAN_SECRET) {
      const message = 'the deployment has no Claude plan vault configured'
      await input.hooks.settle({ at, ms: Date.now() - at, refusal: 'plan', status: 401 })
      await input.hooks.refused?.({ kind: 'plan', text: message, tries: 0 })
      return refuse(request, { message, status: 401 })
    }
    const params = new URLSearchParams(input.search)
    if (!params.has('beta')) params.set('beta', 'true')
    const endpoint = 'https://api.anthropic.com/' + input.path + '?' + params.toString()
    const headers: [string, string][] = []
    request.headers.forEach((value, name) => headers.push([name, value]))
    try {
      return await Plans.send(Plans.vaultAccount(env.PLANS), {
        endpoint,
        headers,
        relay: (to) =>
          Meter.relay({
            body,
            headers: to.headers,
            hooks: to.retry ? Meter.retrying(input.hooks) : Meter.rejecting(input.hooks),
            method: request.method,
            provider: 'claude',
            url: to.url,
          }),
        ...(env.CLAUDE_PLAN_URL ? { url: env.CLAUDE_PLAN_URL } : {}),
      })
    } catch (error) {
      if (error instanceof Plans.UnusableError) {
        await input.hooks.settle({ at, ms: Date.now() - at, refusal: 'plan', status: 401 })
        await input.hooks.refused?.({ kind: 'plan', text: error.message, tries: 0 })
        return refuse(request, { message: error.message, status: 401 })
      }
      await input.hooks.settle({ at, ms: Date.now() - at, status: 502 })
      return refuse(request, {
        message: 'the model provider was not reached: ' + String(error),
        status: 502,
      })
    }
  }
  const active = held!
  const relay = (credential: Proxy.Credential) => {
    const target = Proxy.forward({
      credential,
      headers: request.headers,
      path: input.path,
      provider,
      search: input.search,
    })
    const relayed =
      credential.kind === 'plan' && provider === 'codex'
        ? Relay.fetcher(env, input.sessionKey ?? crypto.randomUUID())
        : undefined
    return Meter.relay({
      body,
      ...(relayed
        ? { fetch: (url: string, init: RequestInit) => relayed(new Request(url, init)) }
        : {}),
      headers: target.headers,
      hooks: credential.kind === 'plan' ? Meter.rejecting(input.hooks) : input.hooks,
      method: request.method,
      provider,
      url:
        credential.kind === 'plan' && provider === 'claude'
          ? Plans.target(target.url, env.CLAUDE_PLAN_URL)
          : target.url,
    })
  }
  try {
    if (active.kind === 'key') return await relay(active)
    return await Logins.send({
      attempt: (headers) => relay({ ...active, headers }),
      credential: (rejected) =>
        Logins.headers(env, { provider, ...(rejected === undefined ? {} : { rejected }) }),
    })
  } catch (error) {
    if (error instanceof Logins.RefusedError) {
      await input.hooks.settle({ at, ms: Date.now() - at, refusal: 'plan', status: 401 })
      await input.hooks.refused?.({ kind: 'plan', text: error.message, tries: 0 })
      return refuse(request, { message: error.message, status: 401 })
    }
    await input.hooks.settle({ at, ms: Date.now() - at, status: 502 })
    return refuse(request, {
      message: 'the model provider was not reached: ' + String(error),
      status: 502,
    })
  }
}

export declare namespace forward {
  type Input = {
    hooks: Meter.Hooks
    path: string
    plan?: boolean
    provider: Proxy.Provider
    request: Request
    search: string
    sessionKey?: string
  }
}
