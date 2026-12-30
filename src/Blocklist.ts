import * as JsonBody from './JsonBody.ts'

export class InvalidError extends Error {
  override name = 'Blocklist.InvalidError'
}

export type List = readonly string[]

export const limit = 64

export const lists: Record<string, List> = {
  'terminal-bench': [
    'api.github.com/repos/harbor-framework',
    'api.github.com/repos/laude-institute/harbor',
    'api.github.com/repos/laude-institute/terminal-bench',
    'api.github.com/repos/laude-institute/terminal-bench-2',
    'codeload.github.com/harbor-framework',
    'codeload.github.com/laude-institute/harbor',
    'codeload.github.com/laude-institute/terminal-bench',
    'codeload.github.com/laude-institute/terminal-bench-2',
    'github.com/harbor-framework',
    'github.com/laude-institute/harbor',
    'github.com/laude-institute/terminal-bench',
    'github.com/laude-institute/terminal-bench-2',
    'harborframework.com',
    'marginlab.ai',
    'raw.githubusercontent.com/harbor-framework',
    'raw.githubusercontent.com/laude-institute/harbor',
    'raw.githubusercontent.com/laude-institute/terminal-bench',
    'raw.githubusercontent.com/laude-institute/terminal-bench-2',
    'tbench.ai',
    'tbench.oblok.me',
  ],
}

export const enforced: readonly string[] = [
  'claude',
  'claude-code',
  'codex',
  'nanocode-claude',
  'nanocode-freehand',
  'nanocode-pi',
  'oracle',
  'stock-claude',
]

export const message = 'nanoeval: the web blocklist of this run refuses '

const entry = /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/[a-z0-9._~-]+)*$/

export function parse(text: string): List {
  return valid(
    text
      .split('\n')
      .map((line) => line.replace(/#.*/, '').trim())
      .filter(Boolean),
  )
}

export function valid(list: unknown): List {
  if (!Array.isArray(list) || !list.length)
    throw new InvalidError('a web blocklist is a list of at least one host')
  for (const item of list)
    if (typeof item !== 'string' || !entry.test(item))
      throw new InvalidError(
        'a web blocklist entry is a lowercase host with an optional path, without a scheme: ' +
          JSON.stringify(item),
      )
  if (new Set(list).size !== list.length)
    throw new InvalidError('a web blocklist names each entry once')
  if (list.length > limit)
    throw new InvalidError(
      'a web blocklist holds at most ' + limit + ' entries, the limit of the provider filter',
    )
  return list as List
}

function split(item: string): { host: string; path: string } {
  const slash = item.indexOf('/')
  return slash < 0
    ? { host: item, path: '' }
    : { host: item.slice(0, slash), path: item.slice(slash) }
}

export function blocks(list: List, url: string): boolean {
  const rest = url
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^[^/?#]*@/, '')
  const authority = rest.replace(/[/?#].*/, '')
  const host = authority.replace(/:[0-9]*$/, '').replace(/\.$/, '')
  const after = rest.slice(authority.length)
  const path = after.startsWith('/') ? after.replace(/[?#].*/, '') : ''
  if (!host) return true
  return list.some((item) => {
    const listed = split(item)
    if (listed.path === '') return host === listed.host || host.endsWith('.' + listed.host)
    return host === listed.host && (path === listed.path || path.startsWith(listed.path + '/'))
  })
}

export type Filtered = { body: Record<string, unknown> } | { refusal: string }

const searchTool = /^web_search_[0-9]+$/
const fetchTool = /^web_fetch_[0-9]+$/
const codexSearchTool = /^web_search(?:_|$)/

function typeOf(tool: unknown): string {
  const type =
    typeof tool === 'object' && tool !== null
      ? (tool as Record<string, unknown>)['type']
      : undefined
  return typeof type === 'string' ? type : ''
}

export function searches(body: Record<string, unknown>): boolean {
  const tools = body['tools']
  return (
    Array.isArray(tools) &&
    tools.some((tool) => searchTool.test(typeOf(tool)) || fetchTool.test(typeOf(tool)))
  )
}

export function codexSearches(body: Record<string, unknown>): boolean {
  const tools = body['tools']
  const choice = typeOf(body['tool_choice'])
  return (
    codexSearchTool.test(choice) ||
    (Array.isArray(tools) && tools.some((tool) => codexSearchTool.test(typeOf(tool))))
  )
}

export function codex(body: Record<string, unknown>, list: List): Filtered {
  if (!list.length || !codexSearches(body)) return { body }
  const choice = typeOf(body['tool_choice'])
  if (codexSearchTool.test(choice))
    return {
      refusal:
        message +
        'a ' +
        choice +
        ' tool choice: the provider does not filter web search by blocklist',
    }
  const tools = (body['tools'] as unknown[]).filter((tool) => !codexSearchTool.test(typeOf(tool)))
  return { body: { ...body, tools } }
}

export function anthropic(body: Record<string, unknown>, list: List): Filtered {
  if (!searches(body)) return { body }
  const tools: unknown[] = []
  for (const tool of body['tools'] as unknown[]) {
    const type = typeOf(tool)
    const fetch = fetchTool.test(type)
    if (!fetch && !searchTool.test(type)) {
      tools.push(tool)
      continue
    }
    const definition = tool as Record<string, unknown>
    if (definition['allowed_domains'] !== undefined)
      return {
        refusal:
          message +
          'a ' +
          type +
          ' tool with allowed_domains, which the provider takes only without blocked_domains',
      }
    if (fetch && list.some((item) => item.includes('/')))
      return {
        refusal:
          message +
          'a ' +
          type +
          ' tool: the provider filters a web fetch by host only, and the list names paths',
      }
    const held = definition['blocked_domains']
    if (
      held !== undefined &&
      (!Array.isArray(held) || held.some((item) => typeof item !== 'string'))
    )
      return { refusal: message + 'a ' + type + ' tool whose blocked_domains is not a list' }
    const blocked = [...new Set([...((held as string[] | undefined) ?? []), ...list])]
    if (blocked.length > limit)
      return {
        refusal:
          message +
          'a ' +
          type +
          ' tool: its blocked_domains and the list hold more than ' +
          limit +
          ' entries',
      }
    tools.push({ ...definition, blocked_domains: blocked })
  }
  return { body: { ...body, tools } }
}

const claudeToolFields = new Set(['tools'])
const codexToolFields = new Set(['tool_choice', 'tools'])
const bodyEncoder = new TextEncoder()

export type BodyFiltered = { body: ArrayBuffer } | { refusal: string }

/**
 * Enforce a web blocklist against a raw JSON request body without decoding or
 * parsing large unrelated fields (such as `messages` or `input` carrying images).
 */
export async function filterBody(
  body: ArrayBuffer,
  provider: 'claude' | 'codex',
  loadList: () => Promise<List | undefined>,
): Promise<BodyFiltered> {
  const bytes = new Uint8Array(body)
  const scan = JsonBody.scanTopLevel(
    bytes,
    provider === 'claude' ? claudeToolFields : codexToolFields,
  )
  if (!scan) return { body }
  const toolsSpan = scan.fields.get('tools')
  const choiceSpan = provider === 'codex' ? scan.fields.get('tool_choice') : undefined
  if (!toolsSpan && !choiceSpan) return { body }
  if (scan.duplicates.size) {
    let parsed: Record<string, unknown> | undefined
    try {
      const value = JSON.parse(new TextDecoder().decode(body)) as unknown
      if (typeof value === 'object' && value !== null && !Array.isArray(value))
        parsed = value as Record<string, unknown>
    } catch {}
    if (!parsed) return { body }
    if (!(provider === 'claude' ? searches(parsed) : codexSearches(parsed))) return { body }
    const list = await loadList()
    if (!list) return { body }
    const filtered = provider === 'claude' ? anthropic(parsed, list) : codex(parsed, list)
    if ('refusal' in filtered) return filtered
    return { body: bodyEncoder.encode(JSON.stringify(filtered.body)).buffer as ArrayBuffer }
  }
  const subset: Record<string, unknown> = {}
  try {
    if (toolsSpan) subset['tools'] = JsonBody.parseSpan(bytes, toolsSpan)
    if (choiceSpan) subset['tool_choice'] = JsonBody.parseSpan(bytes, choiceSpan)
  } catch {
    return { body }
  }
  if (!(provider === 'claude' ? searches(subset) : codexSearches(subset))) return { body }
  const list = await loadList()
  if (!list) return { body }
  const filtered = provider === 'claude' ? anthropic(subset, list) : codex(subset, list)
  if ('refusal' in filtered) return filtered
  if (!toolsSpan || filtered.body['tools'] === subset['tools']) return { body }
  const nextTools = bodyEncoder.encode(JSON.stringify(filtered.body['tools']))
  return { body: JsonBody.replaceSpan(bytes, toolsSpan, nextTools) }
}

export function hook(list: List): string {
  return (
    [
      "list='" + valid(list).join(' ') + "'",
      'refuse() {',
      '  printf "%s%s\\n" "' + message + '" "$1" >&2',
      '  exit 2',
      '}',
      'input=$(tr -d "\\n")',
      'url=$(printf "%s" "$input" | sed -n \'s/.*"url"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\')',
      '[ -n "$url" ] || refuse "a fetch whose url it cannot read"',
      'rest=$(printf "%s" "$url" | tr "A-Z" "a-z" | sed -e \'s|^[a-z][a-z0-9+.-]*://||\' -e \'s|^[^/?#]*@||\')',
      'authority=$(printf "%s" "$rest" | sed \'s|[/?#].*||\')',
      'host=$(printf "%s" "$authority" | sed -e \'s|:[0-9]*$||\' -e \'s|\\.$||\')',
      'after=${rest#"$authority"}',
      'case $after in',
      '  /*) path=$(printf "%s" "$after" | sed \'s|[?#].*||\') ;;',
      '  *) path= ;;',
      'esac',
      '[ -n "$host" ] || refuse "$url"',
      'for item in $list; do',
      '  listed=${item%%/*}',
      '  part=${item#"$listed"}',
      '  if [ -z "$part" ]; then',
      '    case $host in "$listed" | *."$listed") refuse "$url" ;; esac',
      '  elif [ "$host" = "$listed" ]; then',
      '    case $path in "$part" | "$part"/*) refuse "$url" ;; esac',
      '  fi',
      'done',
      'exit 0',
    ].join('\n') + '\n'
  )
}
