import * as Proxy from '../src/Proxy.ts'

export type Variables = {
  CHATGPT_RELAY?: Namespace
  CHATGPT_RELAY_INSTANCES?: string
  CHATGPT_RELAY_URL?: string
  PLAN_SECRET?: string
}

export type Namespace = {
  get(id: never): { fetch(request: Request): Promise<Response> }
  idFromName(name: string): unknown
}

export const origin = 'http://relay.internal'

export const most = 64

export function bound(env: Variables): boolean {
  return !env.CHATGPT_RELAY_URL && env.CHATGPT_RELAY !== undefined
}

export function instances(env: Variables): number {
  const count = Number(env.CHATGPT_RELAY_INSTANCES ?? 1)
  return Number.isInteger(count) && count > 0 ? Math.min(count, most) : 1
}

export function name(env: Variables, key: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < key.length; index++)
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193) >>> 0
  return 'relay-' + (hash % instances(env))
}

export function candidates(env: Variables, key: string): string[] {
  const count = instances(env)
  let hash = 0x811c9dc5
  for (let index = 0; index < key.length; index++)
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193) >>> 0
  const start = hash % count
  return Array.from({ length: count }, (_, offset) => 'relay-' + ((start + offset) % count))
}

export function fetcher(
  env: Variables,
  key: string,
): ((request: Request) => Promise<Response>) | undefined {
  const namespace = env.CHATGPT_RELAY
  if (!bound(env) || !namespace) return undefined
  return async (request) => {
    if (!env.PLAN_SECRET) throw new Error('set PLAN_SECRET for the ChatGPT relay container')
    const source = new URL(request.url)
    const target = new URL(source.pathname + source.search, origin)
    const header = await secret(env.PLAN_SECRET)
    const names = candidates(env, key)
    if (names.length === 1) {
      const forwarded = new Request(target, request)
      forwarded.headers.set(Proxy.relaySecretHeader, header)
      return namespace.get(namespace.idFromName(names[0]!) as never).fetch(forwarded)
    }
    const websocket = request.headers.get('upgrade')?.toLowerCase() === 'websocket'
    const body = !websocket && request.body ? await request.arrayBuffer() : undefined
    let lastError: unknown
    let lastResponse: Response | undefined
    for (const candidate of names) {
      const headers = new Headers(request.headers)
      headers.set(Proxy.relaySecretHeader, header)
      const forwarded = new Request(target, {
        ...(body === undefined ? {} : { body: body.slice(0) }),
        headers,
        method: request.method,
        signal: request.signal,
      })
      try {
        const response = await namespace
          .get(namespace.idFromName(candidate) as never)
          .fetch(forwarded)
        if (response.status < 500) return response
        lastResponse = response
      } catch (error) {
        lastError = error
      }
    }
    if (lastResponse) return lastResponse
    throw lastError
  }
}

export async function secret(planSecret: string): Promise<string> {
  if (planSecret.length < 32) throw new Error('PLAN_SECRET needs at least 32 characters')
  const encoder = new TextEncoder()
  const material = await crypto.subtle.importKey('raw', encoder.encode(planSecret), 'HKDF', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    {
      hash: 'SHA-256',
      info: encoder.encode('relay secret v1'),
      name: 'HKDF',
      salt: encoder.encode('nanocode-egress'),
    },
    material,
    256,
  )
  return btoa(String.fromCharCode(...new Uint8Array(bits)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}
