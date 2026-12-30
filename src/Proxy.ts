import type * as Atif from './Atif.ts'
import * as Gateway from './Gateway.ts'
import * as JsonBody from './JsonBody.ts'

export type Provider = 'claude' | 'codex'

export type Key = { base?: string; key: string; kind: 'key'; scheme: 'bearer' | 'x-api-key' }

export type Credential =
  | Key
  | { headers: Record<string, string>; kind: 'plan'; relay?: { secret: string; url: string } }

export type Variables = {
  ANTHROPIC_API_KEY?: string
  ANTHROPIC_AUTH_TOKEN?: string
  ANTHROPIC_BASE_URL?: string
  OPENAI_API_KEY?: string
  OPENAI_BASE_URL?: string
  TEMPO_GATEWAY_URL?: string
  TEMPO_KEY?: string
}

export type Usage = {
  cacheWriteHourTokens?: number
  cacheWriteTokens: number
  cachedTokens: number
  costBy?: 'list'
  costUsd?: number
  inputTokens: number
  model?: string
  otherTools?: Record<string, number>
  outputTokens: number
  reasoningTokens?: number
  webFetches?: number
  webSearches?: number
  webUsd?: number
}

export type Refusal = 'budget' | 'login' | 'model' | 'passing' | 'plan' | 'spent'

export type Tools = { calls: number; unpriced: number; usd?: number }

export const toolUsd: Record<Provider, Record<string, number>> = {
  claude: { web_fetch: 0, web_search: 0.01 },
  codex: { file_search: 0.0025, web_search: 0.01 },
}

export type Session = {
  attempt: string
  branch?: number
  claim: number
  judge?: number
  run: string
  verifier?: number
}

export const claudePlanIdentity = "You are Claude Code, Anthropic's official CLI for Claude."
export const claudeAgentSdkIdentity =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK."
export const oauthBeta = 'oauth-2025-04-20'
export const relaySecretHeader = 'x-nanocode-relay-secret'

const origins = { claude: 'https://api.anthropic.com', codex: 'https://api.openai.com' } as const
const chatgpt = 'https://chatgpt.com'
const routes: Record<Provider, readonly string[]> = {
  claude: ['v1/messages', 'v1/messages/count_tokens'],
  codex: ['chat/completions', 'responses', 'responses/compact'],
}
const generations: Record<Provider, readonly string[]> = {
  claude: ['v1/messages'],
  codex: ['chat/completions', 'responses', 'responses/compact'],
}
const dropped = [
  'accept-encoding',
  'authorization',
  'cdn-loop',
  'chatgpt-account-id',
  'connection',
  'content-length',
  'host',
  relaySecretHeader,
  'x-api-key',
  'x-real-ip',
]

export function key(variables: Variables, provider: Provider): Key | undefined {
  const base = provider === 'claude' ? variables.ANTHROPIC_BASE_URL : variables.OPENAI_BASE_URL
  const own = (value: string, scheme: Key['scheme']): Key => ({
    ...(base ? { base } : {}),
    key: value,
    kind: 'key',
    scheme,
  })
  if (provider === 'claude' && variables.ANTHROPIC_AUTH_TOKEN)
    return own(variables.ANTHROPIC_AUTH_TOKEN, 'bearer')
  if (provider === 'claude' && variables.ANTHROPIC_API_KEY)
    return own(variables.ANTHROPIC_API_KEY, 'x-api-key')
  if (provider === 'codex' && variables.OPENAI_API_KEY)
    return own(variables.OPENAI_API_KEY, 'bearer')
  return variables.TEMPO_KEY
    ? {
        base: variables.TEMPO_GATEWAY_URL || Gateway.origin,
        key: variables.TEMPO_KEY,
        kind: 'key',
        scheme: 'bearer',
      }
    : undefined
}

export function authorize(headers: Headers, credential: Key): void {
  headers.delete('authorization')
  headers.delete('x-api-key')
  if (credential.scheme === 'x-api-key') headers.set('x-api-key', credential.key)
  else headers.set('authorization', 'Bearer ' + credential.key)
}

export function token(headers: Headers): string | undefined {
  const authorization = headers.get('authorization') ?? ''
  if (authorization.startsWith('Bearer ')) return authorization.slice('Bearer '.length)
  return headers.get('x-api-key') ?? undefined
}

export function refusal(body: string): Exclude<Refusal, 'budget' | 'login' | 'model'> | undefined {
  let problem: { code?: unknown; type?: unknown } | null
  try {
    problem = JSON.parse(body) as { code?: unknown; type?: unknown } | null
  } catch {
    return undefined
  }
  if (typeof problem !== 'object' || problem === null) return undefined
  const type = typeof problem.type === 'string' ? problem.type : ''
  if (problem.code === 'payment_failed' || type.endsWith('/payment-failed')) return 'spent'
  if (type.endsWith('/session/delta-too-small') || type.endsWith('/session/insufficient-balance'))
    return 'passing'
  return undefined
}

export function session(name: string): Session | undefined {
  const match =
    /^([0-9a-f-]{36})-(a[0-9]+)-([0-9]+)(?:-judge-([0-9]+)|-branch-([0-9]+)|-verifier-([0-9]+))?$/.exec(
      name,
    )
  if (!match) return undefined
  return {
    attempt: match[2]!,
    ...(match[5] === undefined ? {} : { branch: Number(match[5]) }),
    claim: Number(match[3]),
    ...(match[4] === undefined ? {} : { judge: Number(match[4]) }),
    run: match[1]!,
    ...(match[6] === undefined ? {} : { verifier: Number(match[6]) }),
  }
}

const workersAiPath = /^\/client\/v4\/accounts\/[^/]+\/ai\/v1\/(.+)$/

export function workersAi(url: string, gateway?: string): string | undefined {
  const parsed = new URL(url)
  const match =
    parsed.hostname === 'api.cloudflare.com' ? workersAiPath.exec(parsed.pathname) : null
  if (!match) return undefined
  return gateway ? gateway.replace(/\/+$/, '') + '/v1/' + match[1] + parsed.search : url
}

export function route(provider: Provider, path: string): string | undefined {
  const clean = path.replace(/^\/+|\/+$/g, '')
  return routes[provider].includes(clean) ? clean : undefined
}

function canonicalPath(provider: Provider, path: string): string {
  if (provider !== 'codex') return path
  const clean = path.replace(/^\/+/, '')
  if (clean.startsWith('backend-api/codex/')) return clean.slice('backend-api/codex/'.length)
  if (clean.startsWith('v1/')) return clean.slice('v1/'.length)
  return clean
}

export function egressProvider(
  requested: 'claude' | 'codex' | 'freehand' | 'pi',
  source: Pick<URL, 'hostname' | 'pathname'>,
): Provider {
  if (source.hostname === 'api.anthropic.com' || source.pathname.includes('/v1/messages'))
    return 'claude'
  if (
    source.hostname === 'api.openai.com' ||
    source.hostname === 'chatgpt.com' ||
    source.pathname.includes('/responses') ||
    source.pathname.includes('/chat/completions')
  )
    return 'codex'
  return requested === 'codex' ? 'codex' : 'claude'
}

export function generates(provider: Provider, path: string): boolean {
  return generations[provider].includes(canonicalPath(provider, path))
}

export function forward(input: forward.Input): { headers: Headers; url: string } {
  const { credential, provider } = input
  const headers = new Headers()
  input.headers.forEach((value, name) => {
    if (!dropped.includes(name) && !name.startsWith('cf-') && !name.startsWith('x-forwarded-'))
      headers.set(name, value)
  })
  const base = (value: string) => value.replace(/\/+$/, '')

  if (credential.kind === 'key') {
    authorize(headers, credential)
    return {
      headers,
      url:
        base(credential.base ?? origins[provider]) +
        '/' +
        (provider === 'codex' ? 'v1/' : '') +
        input.path +
        input.search,
    }
  }

  for (const [name, value] of Object.entries(credential.headers)) {
    if (name.toLowerCase() === 'anthropic-beta') {
      const existing = headers.get('anthropic-beta')
      const merged = [existing, value]
        .filter((part): part is string => Boolean(part))
        .flatMap((part) => part.split(','))
        .map((beta) => beta.trim())
        .filter(Boolean)
      headers.set('anthropic-beta', [...new Set(merged)].join(','))
      continue
    }
    headers.set(name, value)
  }
  if (provider === 'claude') {
    const betas = (headers.get('anthropic-beta') ?? '')
      .split(',')
      .map((beta) => beta.trim())
      .filter(Boolean)
    if (!betas.includes(oauthBeta)) betas.push(oauthBeta)
    headers.set('anthropic-beta', betas.join(','))
    return { headers, url: origins.claude + '/' + input.path + input.search }
  }
  if (credential.relay) headers.set(relaySecretHeader, credential.relay.secret)
  return {
    headers,
    url: base(credential.relay?.url ?? chatgpt) + '/backend-api/codex/' + input.path,
  }
}

export declare namespace forward {
  type Input = {
    credential: Credential
    headers: Headers
    path: string
    provider: Provider
    search: string
  }
}

function itemText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (
        typeof part === 'object' &&
        part !== null &&
        typeof (part as { text?: unknown }).text === 'string'
      )
        return (part as { text: string }).text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

const claudePlanFields = new Set(['system'])
const codexPlanFields = new Set(['instructions', 'max_output_tokens', 'store'])
const planEncoder = new TextEncoder()

function hasClaudeIdentity(text: unknown): boolean {
  return (
    typeof text === 'string' &&
    (text.startsWith(claudePlanIdentity) || text.startsWith(claudeAgentSdkIdentity))
  )
}

function nextClaudeSystem(system: unknown): unknown[] | undefined {
  if (hasClaudeIdentity(system)) return undefined
  if (Array.isArray(system)) {
    const first = (system[0] as { text?: unknown } | undefined)?.text
    const second = (system[1] as { text?: unknown } | undefined)?.text
    if (
      hasClaudeIdentity(first) ||
      (typeof first === 'string' &&
        first.startsWith('x-anthropic-billing-header:') &&
        hasClaudeIdentity(second))
    )
      return undefined
  }
  const block = { text: claudePlanIdentity, type: 'text' }
  const first = Array.isArray(system)
    ? (system[0] as { text?: unknown } | undefined)?.text
    : undefined
  const hasBillingHeader =
    typeof first === 'string' && first.startsWith('x-anthropic-billing-header:')
  return Array.isArray(system)
    ? hasBillingHeader
      ? [system[0], block, ...system.slice(1)]
      : [block, ...system]
    : typeof system === 'string' && system
      ? [block, { text: system, type: 'text' }]
      : [block]
}

export function planBody(input: planBody.Input): ArrayBuffer {
  const { body, provider } = input
  const path = canonicalPath(provider, input.path)
  if (
    !(provider === 'claude' && path === 'v1/messages') &&
    !(provider === 'codex' && path === 'responses')
  )
    return body
  const bytes = new Uint8Array(body)
  if (provider === 'claude') {
    const scan = JsonBody.scanTopLevel(bytes, claudePlanFields)
    if (!scan) return body
    if (!scan.duplicates.has('system')) {
      const span = scan.fields.get('system')
      let system: unknown
      if (span) {
        try {
          system = JsonBody.parseSpan(bytes, span)
        } catch {
          return body
        }
      }
      const next = nextClaudeSystem(system)
      if (!next) return body
      const encoded = planEncoder.encode(JSON.stringify(next))
      return span
        ? JsonBody.replaceSpan(bytes, span, encoded)
        : JsonBody.insertField(bytes, scan, 'system', encoded)
    }
  } else {
    const scan = JsonBody.scanTopLevel(bytes, codexPlanFields)
    if (!scan) return body
    if (
      !scan.duplicates.size &&
      !scan.fields.has('max_output_tokens') &&
      scan.fields.has('instructions') &&
      scan.fields.has('store')
    ) {
      try {
        const instructions = JsonBody.parseSpan(bytes, scan.fields.get('instructions')!)
        const store = JsonBody.parseSpan(bytes, scan.fields.get('store')!)
        if (typeof instructions === 'string' && store === false) return body
      } catch {
        return body
      }
    }
  }
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(new TextDecoder().decode(body)) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return body
    parsed = value as Record<string, unknown>
  } catch {
    return body
  }
  if (provider === 'claude') {
    const next = nextClaudeSystem(parsed['system'])
    if (!next) return body
    parsed['system'] = next
    return planEncoder.encode(JSON.stringify(parsed)).buffer as ArrayBuffer
  }
  let mutated = false
  if (typeof parsed['instructions'] !== 'string' && Array.isArray(parsed['input'])) {
    const lines: string[] = []
    const rest: unknown[] = []
    let leading = true
    for (const item of parsed['input']) {
      const obj =
        typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : null
      const role = obj?.['role']
      const hasTools = obj !== null && 'tools' in obj
      if (leading && (role === 'developer' || role === 'system') && !hasTools) {
        const text = itemText(obj?.['content'])
        if (text) lines.push(text)
      } else {
        if (!hasTools) leading = false
        rest.push(item)
      }
    }
    if (lines.length) {
      parsed['instructions'] = lines.join('\n\n')
      parsed['input'] = rest
      mutated = true
    }
  }
  if (parsed['store'] !== false) {
    parsed['store'] = false
    mutated = true
  }
  if ('max_output_tokens' in parsed) {
    delete parsed['max_output_tokens']
    mutated = true
  }
  if (!mutated) return body
  return new TextEncoder().encode(JSON.stringify(parsed)).buffer as ArrayBuffer
}

export declare namespace planBody {
  type Input = {
    body: ArrayBuffer
    path: string
    provider: Provider
  }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function tools(provider: Provider, usage: Usage, options: { listed: boolean }): Tools {
  const used = Object.entries({
    ...usage.otherTools,
    web_fetch: usage.webFetches ?? 0,
    web_search: usage.webSearches ?? 0,
  }).filter(([, calls]) => calls > 0)
  const calls = used.reduce((sum, [, n]) => sum + n, 0)
  const web = (name: string) => name === 'web_fetch' || name === 'web_search'
  if (usage.webUsd !== undefined)
    return {
      calls,
      unpriced: used.reduce((sum, [name, n]) => sum + (web(name) ? 0 : n), 0),
      usd: usage.webUsd,
    }
  if (usage.costUsd !== undefined) return { calls, unpriced: calls }
  const listed = used.filter(([name]) => options.listed && toolUsd[provider][name] !== undefined)
  return {
    calls,
    unpriced: calls - listed.reduce((sum, [, n]) => sum + n, 0),
    ...(listed.length
      ? {
          usd:
            listed.reduce(
              (sum, [name, n]) => sum + n * Math.round(toolUsd[provider][name]! * 1e6),
              0,
            ) / 1e6,
        }
      : {}),
  }
}

const hosted = ['code_interpreter_call', 'file_search_call', 'image_generation_call']

function paid(used: Record<string, any>): number | undefined {
  const web = used['web']
  return typeof web === 'object' && web !== null && typeof web['paid'] === 'number'
    ? count(web['paid'])
    : undefined
}

export function delivers(value: Record<string, any>): boolean {
  const type = value['type']
  if (typeof type === 'string') {
    if (type === 'content_block_delta') return true
    if (type === 'content_block_start') {
      const block = value['content_block']?.['type']
      return block === 'tool_use' || block === 'server_tool_use'
    }
    if (type.startsWith('response.') && type.endsWith('.delta')) return true
    if (type === 'response.output_item.added') {
      const item = value['item']?.['type']
      return typeof item === 'string' && item.endsWith('_call')
    }
  }
  const choices = value['choices']
  if (!Array.isArray(choices)) return false
  return choices.some((choice) => {
    const delta = choice?.['delta']
    if (typeof delta !== 'object' || delta === null) return false
    for (const key of ['content', 'reasoning', 'reasoning_content'])
      if (typeof delta[key] === 'string' && delta[key] !== '') return true
    return Array.isArray(delta['tool_calls']) && delta['tool_calls'].length > 0
  })
}

export function progressed(value: Record<string, any>): boolean {
  const type = value['type']
  if (typeof type === 'string') return type !== 'ping'
  return Array.isArray(value['choices']) && value['choices'].length > 0
}

export function meter(
  provider: Provider,
  options: { cost?: false } = {},
): {
  complete(): boolean
  delivered(): boolean
  progress(): number
  push(chunk: string): void
  usage(): Usage | undefined
} {
  const costed = options.cost !== false
  let delivered = false
  let ended = false
  let pending = ''
  let progress = 0
  let started = false
  let whole = ''
  let stream = false
  let found: Usage | undefined
  const read = (value: Record<string, any>) => {
    if (provider === 'codex') {
      const response = value['response'] ?? value
      const used = response?.['usage']
      if (typeof used !== 'object' || used === null) return
      const items: { type?: unknown }[] = Array.isArray(response['output'])
        ? response['output']
        : []
      const searches = items.filter((item) => item?.type === 'web_search_call').length
      const others: Record<string, number> = {}
      for (const item of items)
        if (typeof item?.type === 'string' && hosted.includes(item.type)) {
          const name = item.type.slice(0, -'_call'.length)
          others[name] = (others[name] ?? 0) + 1
        }
      const webUsd = paid(used)
      const input = used['input_tokens_details'] ?? used['prompt_tokens_details']
      const output = used['output_tokens_details'] ?? used['completion_tokens_details']
      found = {
        cacheWriteTokens: count(input?.['cache_write_tokens']),
        cachedTokens: count(input?.['cached_tokens']),
        ...(costed && typeof used['cost'] === 'number' ? { costUsd: count(used['cost']) } : {}),
        inputTokens: count(used['input_tokens'] ?? used['prompt_tokens']),
        ...(typeof response['model'] === 'string' ? { model: response['model'] } : {}),
        ...(Object.keys(others).length ? { otherTools: others } : {}),
        outputTokens: count(used['output_tokens'] ?? used['completion_tokens']),
        ...(typeof output?.['reasoning_tokens'] === 'number'
          ? { reasoningTokens: count(output['reasoning_tokens']) }
          : {}),
        ...(searches ? { webSearches: searches } : {}),
        ...(webUsd === undefined ? {} : { webUsd }),
      }
      return
    }
    const message = value['type'] === 'message_start' ? value['message'] : value
    const used = message?.['usage']
    if (typeof used !== 'object' || used === null) return
    const write =
      'cache_creation_input_tokens' in used
        ? count(used['cache_creation_input_tokens'])
        : (found?.cacheWriteTokens ?? 0)
    const created = used['cache_creation']
    const hour =
      typeof created === 'object' && created !== null
        ? count(created['ephemeral_1h_input_tokens'])
        : found?.cacheWriteHourTokens
    const cached =
      'cache_read_input_tokens' in used
        ? count(used['cache_read_input_tokens'])
        : (found?.cachedTokens ?? 0)
    const model = typeof message['model'] === 'string' ? message['model'] : found?.model
    const cost = typeof used['cost'] === 'number' ? count(used['cost']) : found?.costUsd
    const tools = used['server_tool_use']
    const reported = typeof tools === 'object' && tools !== null
    const fetches = reported ? count(tools['web_fetch_requests']) : (found?.webFetches ?? 0)
    const searches = reported ? count(tools['web_search_requests']) : (found?.webSearches ?? 0)
    const others = reported
      ? Object.fromEntries(
          Object.entries(tools as Record<string, unknown>).flatMap(([name, calls]) =>
            name.endsWith('_requests') &&
            name !== 'web_fetch_requests' &&
            name !== 'web_search_requests' &&
            count(calls) > 0
              ? [[name.slice(0, -'_requests'.length), count(calls)]]
              : [],
          ),
        )
      : (found?.otherTools ?? {})
    const webUsd = paid(used) ?? found?.webUsd
    found = {
      ...(hour ? { cacheWriteHourTokens: hour } : {}),
      cacheWriteTokens: write,
      cachedTokens: cached,
      ...(cost === undefined ? {} : { costUsd: cost }),
      inputTokens:
        'input_tokens' in used
          ? count(used['input_tokens']) + cached + write
          : (found?.inputTokens ?? 0),
      ...(model ? { model } : {}),
      ...(Object.keys(others).length ? { otherTools: others } : {}),
      outputTokens:
        'output_tokens' in used ? count(used['output_tokens']) : (found?.outputTokens ?? 0),
      ...(fetches ? { webFetches: fetches } : {}),
      ...(searches ? { webSearches: searches } : {}),
      ...(webUsd === undefined ? {} : { webUsd }),
    }
  }
  const line = (text: string) => {
    if (!text.startsWith('data:')) return
    stream = true
    const payload = text.slice('data:'.length).trim()
    if (payload === '[DONE]') {
      ended = true
      progress++
      return
    }
    try {
      const value = JSON.parse(payload) as unknown
      if (typeof value === 'object' && value !== null) {
        const record = value as Record<string, any>
        const type = record['type']
        if (type === 'message_start' || type === 'response.created') started = true
        if (
          type === 'message_delta' ||
          type === 'message_stop' ||
          type === 'response.completed' ||
          type === 'response.incomplete' ||
          type === 'response.failed' ||
          type === 'error'
        )
          ended = true
        if (progressed(record)) progress++
        if (!delivered) delivered = delivers(record)
        read(record)
      }
    } catch {}
  }
  return {
    complete: () => !started || ended,
    delivered: () => delivered,
    progress: () => progress,
    push(chunk) {
      if (!stream) whole += chunk
      pending += chunk
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        line(pending.slice(0, end).replace(/\r$/, ''))
        pending = pending.slice(end + 1)
      }
      if (stream) whole = ''
    },
    usage() {
      if (pending) line(pending)
      pending = ''
      if (!stream && whole.trimStart().startsWith('{'))
        try {
          read(JSON.parse(whole) as Record<string, any>)
        } catch {}
      return found
    },
  }
}

export type Relayed = {
  again?: boolean
  path: string
  status: number
  usage: Usage | undefined
}

export function metered(provider: Provider, requests: readonly Relayed[]): Atif.Usage {
  const total: Atif.Usage = {
    cacheWriteTokens: 0,
    cachedTokens: 0,
    costUsd: undefined,
    inputTokens: 0,
    modelCalls: 0,
    outputTokens: 0,
    toolCalls: 0,
  }
  const costs: (number | undefined)[] = []
  let unmetered = 0
  for (const request of requests) {
    if (!generates(provider, request.path)) continue
    const usage = request.usage
    if (!usage) {
      if (request.status >= 200 && request.status < 300 && !request.again) unmetered++
      continue
    }
    if (usage.cacheWriteHourTokens)
      total.cacheWriteHourTokens = (total.cacheWriteHourTokens ?? 0) + usage.cacheWriteHourTokens
    total.cacheWriteTokens += usage.cacheWriteTokens
    total.cachedTokens += usage.cachedTokens
    total.inputTokens += usage.inputTokens
    total.modelCalls++
    total.outputTokens += usage.outputTokens
    if (usage.reasoningTokens !== undefined)
      total.reasoningTokens = (total.reasoningTokens ?? 0) + usage.reasoningTokens
    if (usage.costBy) total.costBy = usage.costBy
    costs.push(usage.costUsd)
  }
  if (unmetered) total.unmeteredRequests = unmetered
  if (!unmetered && costs.length && costs.every((cost) => cost !== undefined))
    total.costUsd = costs.reduce<number>((sum, cost) => sum + cost!, 0)
  return total
}
