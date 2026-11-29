import { spawn } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'

export type Provider = 'claude' | 'codex'

export type Captured = { body: Json; decision: string; path: string }

type Json = Record<string, unknown>

type Decision =
  | { kind: 'compaction' }
  | { input: Json; kind: 'tool'; name: string; usage?: 'full' }
  | { kind: 'text'; text: string }

export class FailedError extends Error {
  override name = 'RequestParity.FailedError'
}

export const usage = `request-parity --nanocode BIN [--provider claude|codex]... [--model PROVIDER=MODEL]...
               [--thinking LEVEL] [--lab DIR] [--keep DIR] [-- REVISION OPTIONS...]

Run one scripted session twice against a local mock model: once with the native nanocode
command line (BIN exec), once as a nanoeval session through nanoeval revision on directory
slots, and compare every model request field by field. The session runs a shell command
whose output is cut, spawns a subagent, waits for it, is told that its context is full so
that it compacts, and finishes. Options after -- go to nanoeval revision, such as
--nanocode, --nanocode-ts and --sdk. Prints each difference and exits 1 when there is one.
Differences of the host are not reported: the workspace path, the session and device
identifiers, the date, the directory of command output files, the line that names the
local session files, and the command line's own host tools and model providers (hands,
list_models, runners, the provider models spawn_agent names).
The command line runs with --no-tempo-tools: an eval pays for no Tempo services. Two tools
differ by design and are not reported either: the WebSearch of a claude session, the web
search of its provider that a session of an open task declares where the command line
reaches web search only through Tempo's paid tools, and the image_gen namespace of the
command line's codex session, which a session does not declare.`

const root = Path.resolve(import.meta.dirname, '..')
const task = Path.join(root, 'test', 'fixtures', 'request-parity')
const prompt = 'PARITY-ROOT: run the shell step, spawn a child, wait for it, then finish.'
const childTask = 'PARITY-CHILD: reply with the word CHILD-DONE.'
const shell = "seq 1 40000 | sed 's/$/ parity-line-padding-to-make-output-long/'; echo STEP1-OUT"
const summary = 'PARITY-SUMMARY: ran the shell, spawned a child and waited for it.'
const models: Record<Provider, string> = { claude: 'claude-opus-5-5', codex: 'gpt-6.2-sol' }
const windows: Record<Provider, number> = { claude: 990_000, codex: 268_000 }
const hostFields = ['client_metadata', 'metadata', 'prompt_cache_key']
const hostTools = ['hands', 'list_models', 'runners', 'WebSearch']
const tail = 4000

function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(texts)
  if (value && typeof value === 'object') return Object.values(value).flatMap(texts)
  return []
}

export function tools(body: Json): Json[] {
  const listed = [...((body['tools'] as Json[] | undefined) ?? [])]
  for (const item of (body['input'] as Json[] | undefined) ?? [])
    if (item['type'] === 'additional_tools') listed.push(...(item['tools'] as Json[]))
  return listed.flatMap((tool) =>
    tool['type'] === 'namespace' ? (tool['tools'] as Json[]) : [tool],
  )
}

function names(body: Json): string[] {
  return tools(body).map((tool) => String(tool['name'] ?? tool['type']))
}

function conversation(body: Json): Json[] {
  return ((body['messages'] ?? body['input']) as Json[] | undefined) ?? []
}

function calls(body: Json): string {
  return conversation(body)
    .flatMap((item) => {
      if (item['role'] === 'assistant' && Array.isArray(item['content']))
        return (item['content'] as Json[])
          .filter((part) => part['type'] === 'tool_use')
          .map((part) => String(part['name']) + ' ' + JSON.stringify(part['input']))
      if (item['type'] === 'function_call' || item['type'] === 'custom_tool_call')
        return [String(item['name']) + ' ' + String(item['arguments'] ?? item['input'] ?? '')]
      return []
    })
    .join('\n')
}

function users(body: Json): string {
  return conversation(body)
    .filter((item) => item['role'] === 'user')
    .flatMap((item) => texts(item['content']))
    .join('\n')
}

function lastOutput(body: Json): string {
  const last = conversation(body).at(-1)
  if (!last) return ''
  if (last['role'] === 'user' && Array.isArray(last['content']))
    return (last['content'] as Json[]).some((part) => part['type'] === 'tool_result')
      ? texts(last['content']).join('\n')
      : ''
  return last['type'] === 'function_call_output' || last['type'] === 'custom_tool_call_output'
    ? texts(last['output']).join('\n')
    : ''
}

function call(body: Json, name: string, input: Json): Decision {
  if (names(body).includes(name)) return { input, kind: 'tool', name }
  if (!names(body).includes('exec')) return { kind: 'text', text: 'NO-' + name }
  const code =
    'const r = await tools.' + name + '(' + JSON.stringify(input) + ');\ntext(JSON.stringify(r));'
  return { input: { code }, kind: 'tool', name: 'exec' }
}

function child(body: Json, history: string): Decision {
  if (!users(body).includes('PARITY-CHILD') || /accepted|CHILD-SUBMITTED/.test(history))
    return { kind: 'text', text: 'CHILD-DONE' }
  if (names(body).includes('submit_result'))
    return { input: { output: 'CHILD-DONE' }, kind: 'tool', name: 'submit_result' }
  if (names(body).includes('exec') && JSON.stringify(tools(body)).includes('submit_result'))
    return {
      input: {
        code: "const r = await tools.submit_result({output: 'CHILD-DONE'});\ntext('CHILD-SUBMITTED ' + JSON.stringify(r));",
      },
      kind: 'tool',
      name: 'exec',
    }
  return { kind: 'text', text: 'CHILD-DONE' }
}

export function decide(body: Json): Decision {
  const last = conversation(body).at(-1)
  if (body['compaction'] || last?.['type'] === 'compaction_trigger') return { kind: 'compaction' }
  if (JSON.stringify(last ?? {}).includes('detailed summary of the conversation'))
    return { kind: 'text', text: '<summary>' + summary + '</summary>' }
  const history = texts(conversation(body)).join('\n')
  const running = /Script running with cell ID (\d+)/.exec(lastOutput(body))
  if (running && names(body).includes('wait'))
    return { input: { cell_id: running[1], yield_time_ms: 30000 }, kind: 'tool', name: 'wait' }
  if (history.includes('PARITY-SUMMARY') || history.includes('NO-'))
    return { kind: 'text', text: 'PARITY-DONE' }
  if (!users(body).includes('PARITY-ROOT')) return child(body, history)
  const made = calls(body)
  if (!made.includes('STEP1-OUT')) {
    if (names(body).includes('exec_command'))
      return { input: { cmd: shell }, kind: 'tool', name: 'exec_command' }
    if (names(body).includes('Bash'))
      return { input: { command: shell }, kind: 'tool', name: 'Bash' }
    const code =
      "const r = ALL_TOOLS.some((t) => t.name === 'Bash') ? await tools.Bash({command: " +
      JSON.stringify(shell) +
      '}) : await tools.exec_command({cmd: ' +
      JSON.stringify(shell) +
      "});\ntext(typeof r === 'string' ? r : JSON.stringify(r));"
    return { input: { code }, kind: 'tool', name: 'exec' }
  }
  if (!made.includes('PARITY-CHILD'))
    return call(body, 'spawn_agent', {
      harness: null,
      model: null,
      output_contract: null,
      reasoning_mode: null,
      role: 'parity child',
      task: childTask,
      thinking: null,
    })
  if (!made.includes('wait_agent')) {
    const id = Number(/agent_id\\?"\s*:\s*(\d+)/.exec(history)?.[1] ?? 1)
    return {
      ...call(body, 'wait_agent', { agent_ids: [id], timeout_ms: 60000 }),
      usage: 'full',
    } as Decision
  }
  return { kind: 'text', text: 'STEP3-DONE' }
}

function sse(events: readonly (readonly [string, Json])[]): string {
  return events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
}

function anthropic(body: Json, input: { decision: Decision; id: number; tokens: number }): string {
  const decision = input.decision
  const usage = {
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    input_tokens: input.tokens,
    output_tokens: 10,
  }
  const message = {
    content: [],
    id: 'msg_' + input.id,
    model: body['model'],
    role: 'assistant',
    stop_reason: null,
    stop_sequence: null,
    type: 'message',
    usage,
  }
  const blocks = ((): (readonly [string, Json])[] => {
    if (decision.kind === 'compaction')
      return [
        [
          'content_block_start',
          {
            content_block: { content: summary, signature: 'parity', type: 'compaction' },
            index: 0,
            type: 'content_block_start',
          },
        ],
      ]
    if (decision.kind === 'tool')
      return [
        [
          'content_block_start',
          {
            content_block: {
              id: 'toolu_' + input.id,
              input: {},
              name: decision.name,
              type: 'tool_use',
            },
            index: 0,
            type: 'content_block_start',
          },
        ],
        [
          'content_block_delta',
          {
            delta: { partial_json: JSON.stringify(decision.input), type: 'input_json_delta' },
            index: 0,
            type: 'content_block_delta',
          },
        ],
      ]
    return [
      [
        'content_block_start',
        { content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
      ],
      [
        'content_block_delta',
        {
          delta: { text: decision.text, type: 'text_delta' },
          index: 0,
          type: 'content_block_delta',
        },
      ],
    ]
  })()
  const stop = { compaction: 'compaction', text: 'end_turn', tool: 'tool_use' }[decision.kind]
  return sse([
    ['message_start', { message, type: 'message_start' }],
    ...blocks,
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      { delta: { stop_reason: stop, stop_sequence: null }, type: 'message_delta', usage },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

function responses(body: Json, input: { decision: Decision; id: number; tokens: number }): string {
  const decision = input.decision
  const item = ((): Json => {
    if (decision.kind === 'compaction')
      return { encrypted_content: summary, id: 'cmp_' + input.id, type: 'compaction' }
    if (decision.kind === 'text')
      return {
        content: [{ annotations: [], text: decision.text, type: 'output_text' }],
        id: 'msg_' + input.id,
        role: 'assistant',
        status: 'completed',
        type: 'message',
      }
    const custom = tools(body).some(
      (tool) => tool['type'] === 'custom' && tool['name'] === decision.name,
    )
    if (custom)
      return {
        call_id: 'call_' + input.id,
        id: 'ctc_' + input.id,
        input: String(decision.input['code'] ?? JSON.stringify(decision.input)),
        name: decision.name,
        status: 'completed',
        type: 'custom_tool_call',
      }
    return {
      arguments: JSON.stringify(decision.input),
      call_id: 'call_' + input.id,
      id: 'fc_' + input.id,
      name: decision.name,
      status: 'completed',
      type: 'function_call',
    }
  })()
  const response = {
    id: 'resp_' + input.id,
    model: body['model'],
    object: 'response',
    output: [] as Json[],
    status: 'in_progress',
  }
  const usage = {
    input_tokens: input.tokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input.tokens + 10,
  }
  return sse([
    ['response.created', { response, sequence_number: 0, type: 'response.created' }],
    ['response.output_item.added', { item, output_index: 0, type: 'response.output_item.added' }],
    ['response.output_item.done', { item, output_index: 0, type: 'response.output_item.done' }],
    [
      'response.completed',
      {
        response: { ...response, output: [item], status: 'completed', usage },
        sequence_number: 3,
        type: 'response.completed',
      },
    ],
  ])
}

export function label(decision: Decision): string {
  if (decision.kind === 'compaction') return 'compaction'
  if (decision.kind === 'text') return 'text ' + decision.text.slice(0, 24)
  return 'tool ' + decision.name + ' ' + JSON.stringify(decision.input).slice(0, 48)
}

export async function mock(
  provider: Provider,
): Promise<{ captured: Captured[]; close(): Promise<void>; url: string }> {
  const captured: Captured[] = []
  const server = Http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      if (request.method !== 'POST') {
        const data = Object.values(models).map((id) => ({
          created_at: '2026-01-01T00:00:00Z',
          display_name: id,
          id,
          object: 'model',
          type: 'model',
        }))
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ data, has_more: false, object: 'list' }))
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Json
      const decision = decide(body)
      captured.push({ body, decision: label(decision), path: request.url ?? '' })
      const answer = {
        decision,
        id: captured.length,
        tokens: decision.kind === 'tool' && decision.usage === 'full' ? windows[provider] : 100,
      }
      response
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end(request.url?.endsWith('/messages') ? anthropic(body, answer) : responses(body, answer))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
  }
}

function run(
  command: readonly [program: string, ...rest: string[]],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number; output: string }> {
  const [program, ...rest] = command
  return new Promise((resolve) => {
    const child = spawn(program, rest, { cwd: options.cwd, env: options.env })
    let output = ''
    const keep = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-tail))
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('close', (code) => resolve({ code: code ?? 1, output }))
  })
}

function credentials(
  provider: Provider,
  input: { native: boolean; url: string },
): NodeJS.ProcessEnv {
  if (input.native)
    return provider === 'claude'
      ? { NANOCODE_ANTHROPIC_API_KEY: 'parity', NANOCODE_ANTHROPIC_BASE_URL: input.url + '/v1' }
      : { NANOCODE_OPENAI_BASE_URL: input.url + '/v1', OPENAI_API_KEY: 'parity' }
  return provider === 'claude'
    ? { ANTHROPIC_API_KEY: 'parity', ANTHROPIC_BASE_URL: input.url }
    : { OPENAI_API_KEY: 'parity', OPENAI_BASE_URL: input.url }
}

export async function native(options: {
  binary: string
  directory: string
  model: string
  provider: Provider
  thinking: string
}): Promise<{ captured: Captured[]; workspace: string }> {
  const served = await mock(options.provider)
  const workspace = Path.join(options.directory, 'native-' + options.provider)
  const home = Path.join(options.directory, 'home-' + options.provider)
  await Fs.mkdir(workspace, { recursive: true })
  await Fs.mkdir(Path.join(root, 'output', 'tmp'), { recursive: true })
  await Fs.mkdir(home, { recursive: true })
  const ran = await run(
    [
      options.binary,
      'exec',
      '-C',
      workspace,
      '--no-tempo-tools',
      '--model',
      options.model,
      '--thinking',
      options.thinking,
      prompt,
    ],
    {
      cwd: workspace,
      env: {
        HOME: home,
        LANG: 'C.UTF-8',
        NANOCODE_HOME: home,
        PATH: process.env['PATH'],
        SHELL: '/bin/bash',
        TERM: 'dumb',
        TMPDIR: Path.join(root, 'output', 'tmp'),
        ...credentials(options.provider, { native: true, url: served.url }),
      },
    },
  )
  await served.close()
  if (ran.code !== 0) throw new FailedError('nanocode exec exited ' + ran.code + ':\n' + ran.output)
  return { captured: served.captured, workspace: await Fs.realpath(workspace) }
}

export async function session(options: {
  lab: string
  model: string
  provider: Provider
  revision: readonly string[]
  thinking: string
}): Promise<{ captured: Captured[] }> {
  const served = await mock(options.provider)
  const temporary = Path.join(root, 'output', 'tmp')
  await Fs.mkdir(temporary, { recursive: true })
  const environment = { ...process.env }
  for (const name of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'TEMPO_KEY',
  ])
    delete environment[name]
  const agent = 'parity=' + options.provider + ':' + options.model + ':' + options.thinking
  const ran = await run(
    [
      process.execPath,
      Path.join(root, 'cli', 'nanoeval.ts'),
      'revision',
      '--lab',
      options.lab,
      '--task',
      task,
      '--agent',
      agent,
      '--attempts',
      '1',
      '--backend',
      'dir',
      '--quiet',
      ...options.revision,
    ],
    {
      cwd: root,
      env: {
        ...environment,
        TMPDIR: temporary,
        ...credentials(options.provider, { native: false, url: served.url }),
      },
    },
  )
  await served.close()
  if (ran.code !== 0)
    throw new FailedError('nanoeval revision exited ' + ran.code + ':\n' + ran.output)
  return { captured: served.captured }
}

function normalize(value: unknown, paths: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, paths))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !['call_id', 'id', 'tool_use_id'].includes(key))
        .map(([key, item]) => [key, normalize(item, paths)]),
    )
  if (typeof value !== 'string') return value
  const text = paths.reduce((text, path) => text.split(path).join('<workspace>'), value)
  return withoutHostTools(text)
    .replace(/[^"\s]*\/nanocode\/[0-9a-f-]{36}\/tasks\/[0-9a-z]+/g, '<tmp>/tasks/<task>')
    .replace(/ A model a provider serves runs as <provider>\/<model>[^\n]*? on each\./g, '')
    .replace(
      / A model reached through a provider is named <provider>\/<model>:[^\n]*?list_models lists their models\./g,
      '',
    )
    .replace(/\n - Nanocode sessions: [^\n]*/g, '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}/g, '<date>')
    .replace(/Wall time [0-9.]+ seconds/g, 'Wall time <t> seconds')
    .replace(/\\?"chunk_id\\?":\\?"[0-9a-f]+\\?"/g, '<chunk>')
    .replace(/\\?"wall_time_seconds\\?":[0-9.]+/g, '<wall>')
    .replace(/\.\.\. \d+ bytes omitted \.\.\./g, '... <n> bytes omitted ...')
}

function textDifference(where: string, left: string, right: string): string[] {
  if (left === right) return []
  const a = left.split('\n')
  const b = right.split('\n')
  const removed = a.filter((line) => !b.includes(line)).slice(0, 12)
  const added = b.filter((line) => !a.includes(line)).slice(0, 12)
  return [
    where + ':',
    ...removed.map((line) => '  - ' + line.slice(0, 300)),
    ...added.map((line) => '  + ' + line.slice(0, 300)),
  ]
}

function difference(where: string, left: unknown, right: unknown): string[] {
  if (JSON.stringify(left) === JSON.stringify(right)) return []
  if (typeof left === 'string' && typeof right === 'string')
    return textDifference(where, left, right)
  if (Array.isArray(left) && Array.isArray(right) && left.length === right.length)
    return left.flatMap((item, index) => difference(where + '[' + index + ']', item, right[index]))
  if (
    left &&
    right &&
    typeof left === 'object' &&
    typeof right === 'object' &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()
    return keys.flatMap((key) =>
      difference(where + '.' + key, (left as Json)[key], (right as Json)[key]),
    )
  }
  return [
    where +
      ': native ' +
      String(JSON.stringify(left)).slice(0, 400) +
      ', session ' +
      String(JSON.stringify(right)).slice(0, 400),
  ]
}

function sequence(captured: readonly Captured[]): Captured[] {
  return captured.filter(
    (entry, index) =>
      !(
        entry.decision.startsWith('tool wait ') && captured[index - 1]?.decision === entry.decision
      ),
  )
}

function withoutHostTools(text: string): string {
  if (!text.startsWith('Run JavaScript')) return text
  return text
    .replace(/\n## image_gen\n[\s\S]*?(?=\n## |$)/, '')
    .split('\n### ')
    .filter((section) => !hostTools.some((name) => section.startsWith('`' + name + '`\n')))
    .join('\n### ')
}

function workspaces(captured: readonly Captured[]): string[] {
  const text = JSON.stringify(captured.map((entry) => entry.body))
  const found = [...text.matchAll(/Primary working directory: ([^\\"]+)|<cwd>([^<]+)<\/cwd>/g)]
  return [...new Set(found.map((match) => match[1] ?? match[2] ?? ''))].filter(
    (path) => path.length > 1,
  )
}

function stripped(body: Json, paths: readonly string[]): Json {
  const kept = Object.fromEntries(Object.entries(body).filter(([key]) => !hostFields.includes(key)))
  return normalize({ ...kept, tools: tools(body) }, paths) as Json
}

export function compare(input: {
  native: readonly Captured[]
  paths: readonly string[]
  session: readonly Captured[]
}): string[] {
  const left = sequence(input.native)
  const right = sequence(input.session)
  const order = (list: readonly Captured[]) => list.map((entry) => entry.decision).join(' | ')
  const found =
    order(left) === order(right)
      ? []
      : ['requests of native: ' + order(left), 'requests of session: ' + order(right)]
  const used = new Set<number>()
  for (const entry of left) {
    const index = right.findIndex((other, at) => !used.has(at) && other.decision === entry.decision)
    if (index < 0) continue
    used.add(index)
    found.push(
      ...difference(
        '[' + entry.decision + ']',
        stripped(entry.body, input.paths),
        stripped(right[index]!.body, input.paths),
      ),
    )
  }
  return found
}

async function main(): Promise<void> {
  const separator = process.argv.indexOf('--')
  const own = separator < 0 ? process.argv.slice(2) : process.argv.slice(2, separator)
  const revision = separator < 0 ? [] : process.argv.slice(separator + 1)
  const { values } = parseArgs({
    args: own,
    options: {
      help: { default: false, short: 'h', type: 'boolean' },
      keep: { type: 'string' },
      lab: { type: 'string' },
      model: { multiple: true, type: 'string' },
      nanocode: { type: 'string' },
      provider: { multiple: true, type: 'string' },
      thinking: { default: 'max', type: 'string' },
    },
  })
  if (values.help) return console.log(usage)
  if (!values.nanocode)
    throw new FailedError('--nanocode BIN is required: the nanocode command line to compare with')
  const directory = values.keep
    ? Path.resolve(values.keep)
    : await Fs.mkdtemp(Path.join(Os.tmpdir(), 'request-parity-'))
  const lab = Path.resolve(values.lab ?? Path.join(directory, 'lab'))
  const named = Object.fromEntries((values.model ?? []).map((entry) => entry.split('=')))
  const providers = (values.provider?.length ? values.provider : ['claude', 'codex']) as Provider[]
  let failed = false
  for (const provider of providers) {
    const model = named[provider] ?? models[provider]
    const left = await native({
      binary: Path.resolve(values.nanocode),
      directory,
      model,
      provider,
      thinking: values.thinking,
    })
    const right = await session({ lab, model, provider, revision, thinking: values.thinking })
    if (values.keep)
      await Fs.writeFile(
        Path.join(directory, provider + '.json'),
        JSON.stringify({ native: left.captured, session: right.captured }, null, 1),
      )
    const found = compare({
      native: left.captured,
      paths: [left.workspace, ...workspaces(left.captured), ...workspaces(right.captured)],
      session: right.captured,
    })
    console.log(
      provider +
        ': ' +
        left.captured.length +
        ' native and ' +
        right.captured.length +
        ' session requests, ' +
        (found.length ? found.length + ' differences' : 'the same'),
    )
    for (const line of found) console.log('  ' + line)
    failed ||= found.length > 0
  }
  if (failed) process.exit(1)
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    console.error('request-parity: ' + (error instanceof Error ? error.message : String(error)))
    process.exit(2)
  })
