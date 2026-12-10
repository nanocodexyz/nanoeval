import assert from 'node:assert/strict'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Util from 'node:util'
import * as Import from '../cli/Import.ts'
import { blobStore, client, exportJob, oracle, runsTable, summary } from '../cli/nanoeval.ts'
import * as Login from '../cli/Login.ts'
import * as Plan from '../cli/Plan.ts'
import * as Revision from '../cli/Revision.ts'
import * as Runtime from '../cli/Runtime.ts'
import type * as Dataset from '../datasets/Dataset.ts'
import * as Converter from '../sandbox/Converter.ts'
import * as Cpus from '../sandbox/Cpus.ts'
import * as Runner from '../sandbox/Runner.ts'
import * as Sandboxd from '../sandbox/Sandboxd.ts'
import * as Store from '../sandbox/Store.ts'
import * as Arms from '../src/Arms.ts'
import type * as Atif from '../src/Atif.ts'
import * as Branch from '../src/Branch.ts'
import type * as Cascade from '../src/Cascade.ts'
import * as Compare from '../src/Compare.ts'
import * as Config from '../src/Config.ts'
import type * as Eval from '../src/Eval.ts'
import * as Installed from '../src/Installed.ts'
import * as Picker from '../src/Picker.ts'
import * as Pins from '../src/Pins.ts'
import * as Price from '../src/Price.ts'
import * as Protocol from '../src/Protocol.ts'
import * as Proxy from '../src/Proxy.ts'
import type * as Result from '../src/Result.ts'
import * as Retry from '../src/Retry.ts'
import * as Slot from '../src/Slot.ts'
import * as Guest from './Guest.ts'
import * as Krun from './Krun.ts'
import * as MockGateway from './MockGateway.ts'
import * as Network from './Network.ts'

const model = process.env['NANOEVAL_E2E_MODEL'] ?? 'scripted'
const backend = (process.env['NANOEVAL_E2E_BACKEND'] ?? 'krun') as Slot.Backend
const taskNames = (process.env['NANOEVAL_E2E_TASKS'] ?? 'extract-todos,uppercase-message').split(
  ',',
)
const attempts = Number(process.env['NANOEVAL_E2E_ATTEMPTS'] ?? '2')
const slots = Number(process.env['NANOEVAL_E2E_SLOTS'] ?? '4')
const realModel = process.env['NANOEVAL_E2E_ANTHROPIC_MODEL'] ?? 'claude-haiku-4-5'
const codexModel = process.env['NANOEVAL_E2E_CODEX_MODEL'] ?? 'gpt-6-luna'
const thinking = process.env['NANOEVAL_E2E_THINKING']
const login = process.env['NANOEVAL_E2E_LOGIN']
const scenario = process.env['NANOEVAL_E2E_SCENARIO'] ?? 'tasks'
const restartAfterMs = Number(process.env['NANOEVAL_E2E_RESTART_AFTER_MS'] ?? '0')
const killAt = process.env['NANOEVAL_E2E_KILL'] ?? 'cell'
const caBundle = process.env['NANOEVAL_E2E_CA_BUNDLE']
const slotForward = process.env['NANOEVAL_E2E_SLOT_FORWARD']
const network = (process.env['NANOEVAL_E2E_NETWORK'] ??
  Config.network({ backend })) as Config.Config['sandbox']['network']
const tickMs = process.env['NANOEVAL_E2E_TICK_MS'] ?? '500'
const firstByteMs = Number(process.env['NANOEVAL_E2E_FIRST_BYTE_MS'] ?? '0')
// A run whose model is late to answer counts one request for each model call, so its agents name
// the hedge cap 0; every other run keeps the hedge nanocode defaults to.
const unhedged = firstByteMs > 0 ? { hedgeCapPercent: 0 } : {}
const pollMs = Number(process.env['NANOEVAL_E2E_POLL_MS'] ?? '250')
const storeKind = process.env['NANOEVAL_E2E_STORE'] ?? 'directory'
const gateway = process.env['NANOEVAL_E2E_GATEWAY'] === '1'
const leaseSec = Number(process.env['NANOEVAL_E2E_LEASE_SEC'] ?? (gateway ? '3' : '60'))
const label =
  process.env['NANOEVAL_E2E_LABEL'] ??
  model +
    '-' +
    backend +
    (scenario === 'tasks' ? '' : '-' + scenario) +
    (scenario === 'midturn' ||
    (scenario === 'gone' && killAt === 'agent') ||
    (scenario === 'subagent' && killAt !== 'cell')
      ? '-' + killAt
      : '') +
    (storeKind === 'directory' ? '' : '-' + storeKind) +
    (process.env['NANOEVAL_E2E_RUNTIME'] === '1' ? '-runtime' : '') +
    (gateway ? '-gateway' : '')
const out = Path.resolve('output/e2e', label)
const largeTestBytes = 3 * 1024 * 1024
const ending = scenario === 'ending'
const attached =
  ending ||
  [
    'lost',
    'machine',
    'overcommit',
    'released',
    'released-branches',
    'resume',
    'runners',
    'shared',
    'standing',
    'stopped',
    'taken',
  ].includes(scenario)
const alone = scenario === 'alone'
const cancelled = scenario === 'cancelled'
const capped = scenario === 'capped'
const direct = scenario === 'direct'
const lazyFork = scenario === 'lazy'
const lazyPass = scenario === 'lazy-pass'
const lazying = lazyFork || lazyPass
const releasedBranches = scenario === 'released-branches'
const releasing = scenario === 'released' || releasedBranches
const cascading = scenario === 'cascade'
const pickerLazy = scenario === 'picker-lazy' || cascading
const picking = scenario === 'picker' || pickerLazy
const fixModels: { handoff: boolean; model: string }[] = []
const branching = scenario === 'branches' || lazying || picking || releasedBranches
const verifierPrompts: { others: number; pass: boolean; pwd: string }[] = []
const branchRequests: { check: boolean; done: boolean }[] = []
const branchSessions = new Map<string, number>()
const subagent = scenario === 'subagent'
const subagentKills: Record<string, string> = { child: 'step-child', parent: 'step-parent' }
const subagentKill = subagent ? subagentKills[killAt] : undefined
const subagentTask = 'SUBAGENT-TASK: write greeting.txt as the instruction of the task says.'
const preflighted = scenario === 'preflight'
const preflightInputs: string[] = []
const refusedPassing = scenario === 'refused'
const spent = scenario === 'spent'
const funded = scenario === 'funded'
const budgeted = scenario === 'budget'
const searching = scenario === 'searches'
const priced = scenario === 'priced'
const listPrice = { cachedUsd: 25, inputUsd: 250, outputUsd: 500 }
const scriptedTokens = { cachedTokens: 0, inputTokens: 8, outputTokens: 4 }
const budgetUsd = budgeted ? 0.12 : 0.05
const budgetSteps = 5
const webUsd = 0.012
const unreached = scenario === 'unreached'
const unreachedSeen = new Set<string>()
const rateLimited = scenario === 'limited'
const limitedAsked = new Map<string, number>()
const limitMessage = 'inference request per min rate reached'
const outlasted = scenario === 'outlasted'
const pacing = scenario === 'pace'
const pacePerMin = 20
const paceWindowMs = 2000
const paceAnswered = new Map<string, number[]>()
let paceRefused = 0
const fleet = scenario === 'fleet'
const scaling = scenario === 'scale'
const scaleAuto = process.env['NANOEVAL_E2E_SCALE_MAX'] === '1'
const isolating = process.env['NANOEVAL_E2E_ISOLATE'] === '1'
const scaleBootMs = 4000
const scaleMax = 3
const turnLost = scenario === 'forgotten'
const lapse = scenario === 'lapse'
const sooner = scenario === 'sooner'
const stall = scenario === 'stall'
const stalled = process.env['NANOEVAL_E2E_STALL'] ?? 'runner'
const machine = scenario === 'machine'
const midturn = scenario === 'midturn'
const midturnKills: Record<string, { after: string; marks?: readonly string[]; ms: number }> = {
  cell: { after: 'exec 4', marks: ['step-4'], ms: 5000 },
  model: { after: 'exec 3', ms: 1000 },
  pair: { after: 'exec 2a+exec 2b', marks: ['step-2a', 'step-2b'], ms: 5000 },
  wait: { after: 'wait', ms: 2000 },
}
const midturnPair = midturn && killAt === 'pair'
const midturnSleepSec = 20
const midturnYieldMs = 10_000
const sandboxLeaseSec = Number(process.env['NANOEVAL_E2E_SANDBOX_LEASE_SEC'] ?? leaseSec)
const slowStart = gateway && (scenario === 'tasks' || scenario === 'warm')
const measuredLease = slowStart || (gateway && (capped || fleet || sooner))
const cappedLifeSec = 1800
const seededDisk = 'e'.repeat(64)
const slotGone = scenario === 'gone'
const underAgent = slotGone && killAt === 'agent'
const goneIn = underAgent ? 'run' : 'verify'
const shared = scenario === 'shared'
const standing = scenario === 'standing'
const planned = scenario === 'plan'
const vaultRefusals = planned
  ? [
      'Uncaught Claude.InvalidError: the code does not belong to this sign-in',
      'Uncaught Claude.LoginRequiredError: Claude is not signed in',
      'Uncaught Claude.LoginRequiredError: the sign-in was refused',
    ]
  : []
const planSecret = Crypto.randomBytes(32).toString('hex')
const loginLane = scenario === 'login'
const codexPlanPath = '/backend-api/codex/responses'
const scriptedAccount = 'scripted-account'
const scriptedLogins = Object.fromEntries(
  (['claude', 'codex'] as const).map((kind) => [
    kind,
    {
      access: undefined as string | undefined,
      asked: [] as string[],
      down: false,
      grants: 0,
      issued: [] as string[],
      paid: 0,
      refresh: 'scripted-' + kind + '-refresh-' + Crypto.randomBytes(8).toString('hex'),
      rejected: 0,
      rejecting: false,
      revokeAt: undefined as number | undefined,
    },
  ]),
) as Record<Login.Kind, ScriptedLogin>
const firstTokenAnswers = 3
const claudePlan = {
  access: undefined as string | undefined,
  down: false,
  grants: [] as string[],
  issued: [] as string[],
  keyed: 0,
  paid: 0,
  rejected: 0,
  revoked: 0,
}
const stopped = scenario === 'stopped'
const taken = scenario === 'taken'
const stood = shared || standing || stopped || taken
const warm = scenario === 'warm'
const installed = model === 'installed'
const fakeCli = Path.resolve('test/fixtures/fake-cli.sh')
const installedKind = process.env['NANOEVAL_E2E_AGENT'] as 'fx' | 'opencode' | 'pi' | undefined
const fakeClis = (file: string) => ({
  NANOEVAL_AGENT_CLAUDE_CODE: file,
  NANOEVAL_AGENT_CODEX_CLI: file,
  NANOEVAL_AGENT_FX: file,
  NANOEVAL_AGENT_OPENCODE: file,
  NANOEVAL_AGENT_PI: file,
})
const fakeUsage = {
  'claude-code': {
    cacheWriteTokens: 5,
    cachedTokens: 40,
    costUsd: 0.0125,
    inputTokens: 65,
    modelCalls: 1,
    outputTokens: 7,
    toolCalls: 1,
  },
  'codex-cli': {
    cacheWriteTokens: 0,
    cachedTokens: 40,
    inputTokens: 100,
    modelCalls: 1,
    outputTokens: 7,
    reasoningTokens: 3,
    toolCalls: 1,
  },
}
const disk = backend !== 'dir'
const hosted = backend === 'ns' && process.getuid?.() !== 0
const guestCpus = Number(process.env['NANOEVAL_E2E_GUEST_CPUS'] ?? '8')
const guestMemoryMb = Number(process.env['NANOEVAL_E2E_GUEST_MEMORY_MB'] ?? '8192')
const bundled = process.env['NANOEVAL_E2E_RUNTIME'] === '1'
const guestNode = process.env['NANOEVAL_E2E_NODE']
const longCell =
  backend === 'dir' &&
  model === 'scripted' &&
  (cancelled || scenario === 'tasks') &&
  storeKind === 'directory' &&
  !gateway &&
  taskNames.includes('write-greeting')
const longCellSec = 6
const cellYieldMs =
  /"CELL_YIELD_MS": "(\d+)"/.exec(Fs.readFileSync('wrangler.jsonc', 'utf8'))?.[1] ?? '10000'
const namedYieldMs = 3000
const namedCellSec = 6

const solutions: [marker: string, right: string, wrong: string][] = [
  [
    'todos.txt',
    "grep '^- TODO: ' notes.md | sed 's/^- TODO: //' | sort > todos.txt",
    'echo nothing > todos.txt',
  ],
  [
    'message.upper.txt',
    "tr '[:lower:]' '[:upper:]' < message.txt > message.upper.txt",
    'cp message.txt message.upper.txt',
  ],
  [
    'background.pid',
    "setsid sh -c 'echo $$ > background.pid; exec sleep 300.5' >/dev/null 2>&1 & while [ ! -s background.pid ]; do sleep 0.1; done",
    'true',
  ],
  ['hog.txt', "x=$(head -c 400000000 /dev/zero | tr '\\0' x); echo ${#x} > hog.txt", 'true'],
  ['large.bin', 'true', 'true'],
  ['slow.txt', 'echo working; sleep 30; echo late > slow.txt', 'true'],
  ['greeting.txt', "printf 'hello from nanoeval\\n' > greeting.txt", 'echo hi > greeting.txt'],
  ['port.token', 'sh start.sh', 'true'],
  ['network.checks', 'sh check.sh', 'true'],
  ['cached.txt', 'echo ready > cached.txt', 'true'],
]

function sse(events: [string, unknown][]): string {
  return events
    .map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
    .join('')
}

const longCells: { exec: string | undefined; received: string }[] = []
const namedCells: { exec: string | undefined; received: string }[] = []
const codexCells: (string[] | undefined)[] = []
const codexExecs: (string | undefined)[] = []
const codexInputs: string[] = []
const jobMentions: string[] = []
const declaresJobs = (body: unknown) =>
  /"name":"job_start"|\bjob_start\(/.test(JSON.stringify(body))
const budgetLog: { cost: number; search: boolean }[] = []
let budgetFlying = 0
let budgetPeak = 0
const midturnRequests: { decision: string; digest: string; last: string; read: string }[] = []
const directRequests: { cells: readonly string[]; output: string; tools: readonly string[] }[] = []
const subagentRequests: { child: boolean; decision: string }[] = []
let killDue: number | undefined
let scriptedCalls = 0
let answered = 0
let lapseAnswers = 0
let parked = false
let parkedToolId: string | undefined
let hungUp = false
let freed = false
let waiting = 0
let isReleased = false
let release = () => {}
const released = new Promise<void>((resolve) => {
  release = () => {
    isReleased = true
    resolve()
  }
})

function lastToolResultId(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = (messages[i] as { content?: unknown } | null)?.content
    if (!Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j] as { tool_use_id?: unknown; type?: unknown } | null
      if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string')
        return block.tool_use_id
    }
  }
  return undefined
}

function fake(
  path: string,
  body: { model?: string; prompt_base64?: string },
  cost?: number,
): string {
  const chat = path === '/v1/chat/completions'
  const codex = path === '/v1/responses'
  const charged = cost === undefined ? {} : { cost }
  const prompt = Buffer.from(body.prompt_base64 ?? '', 'base64').toString()
  const solution = solutions.find(([marker]) => prompt.includes(marker))
  if (!solution) throw new Error('the scripted model has no solution for this prompt')
  const command = Buffer.from(body.model?.includes('sonnet') ? solution[2] : solution[1]).toString(
    'base64',
  )
  return (
    ': command ' +
    command +
    '\n\n' +
    sse(
      chat
        ? [
            [
              'chunk',
              {
                choices: [],
                model: body.model,
                object: 'chat.completion.chunk',
                usage: {
                  ...charged,
                  completion_tokens: 7,
                  completion_tokens_details: { reasoning_tokens: 3 },
                  prompt_tokens: 100,
                  prompt_tokens_details: { cached_tokens: 40 },
                },
              },
            ],
          ]
        : codex
          ? [
              [
                'response.completed',
                {
                  response: {
                    model: body.model,
                    usage: {
                      ...charged,
                      input_tokens: 100,
                      input_tokens_details: { cached_tokens: 40 },
                      output_tokens: 7,
                      output_tokens_details: { reasoning_tokens: 3 },
                    },
                  },
                  type: 'response.completed',
                },
              ],
            ]
          : [
              [
                'message_start',
                {
                  message: {
                    model: body.model,
                    usage: {
                      cache_creation_input_tokens: 5,
                      cache_read_input_tokens: 40,
                      input_tokens: 20,
                      output_tokens: 0,
                    },
                  },
                  type: 'message_start',
                },
              ],
              ['message_delta', { type: 'message_delta', usage: { ...charged, output_tokens: 7 } }],
            ],
    )
  )
}

function execDescription(tools: unknown): string | undefined {
  if (!Array.isArray(tools)) return undefined
  for (const tool of tools as { description?: string; name?: string; tools?: unknown }[]) {
    if (tool.name === 'exec') return tool.description
    const nested = execDescription(tool.tools)
    if (nested !== undefined) return nested
  }
  return undefined
}

function cellTools(input: unknown): string[] | undefined {
  const outputs = (Array.isArray(input) ? input : []).flatMap(
    (item: { output?: unknown; type?: string }) => {
      if (item.type !== 'custom_tool_call_output') return []
      if (typeof item.output === 'string') return [item.output]
      if (Array.isArray(item.output))
        return item.output.map((part: { text?: string }) => part.text ?? '')
      return []
    },
  )
  const listed = /cell tools: (\[[^\]]*\])/.exec(outputs.join(' '))
  return listed ? (JSON.parse(listed[1]!) as string[]) : undefined
}

function responses(
  body: {
    input?: unknown
    model?: string
    prompt_cache_key?: string
    tools?: { description?: string; name?: string }[]
  },
  cost?: number,
): string {
  const input = (Array.isArray(body.input) ? body.input : []) as Record<string, any>[]
  const text = JSON.stringify(input)
  const id = ++scriptedCalls
  if (preflighted) preflightInputs.push(text)
  const arrived = (() => {
    if (!branching || backend === 'dir') return undefined
    if (picking && text.includes('You are an independent verifier')) return undefined
    const key = body.prompt_cache_key
    if (key === undefined) throw new Error('a branch asks its model without a prompt_cache_key')
    if (!branchSessions.has(key)) branchSessions.set(key, branchSessions.size)
    return branchSessions.get(key)!
  })()
  const solution = solutions.find(([marker]) => text.includes(marker))
  if (!solution) throw new Error('the scripted model has no solution for this prompt')
  const handedOver = text.includes('Another agent already worked on this task in this sandbox')
  if (cascading && !text.includes('You are an independent verifier'))
    fixModels.push({ handoff: handedOver, model: body.model ?? '' })
  const checking = branching
    ? input.findLastIndex(
        (item) => item['role'] === 'user' && JSON.stringify(item).includes('SELF-CHECK: PASS if'),
      )
    : -1
  const checked =
    checking === -1
      ? undefined
      : input
          .slice(checking + 1)
          .findLast((item) =>
            ['custom_tool_call_output', 'function_call_output'].includes(item['type']),
          )?.['output']
  const verifying = picking && text.includes('You are an independent verifier')
  const code = verifying
    ? 'const at = await tools.exec_command({ cmd: "pwd" }); const result = await tools.exec_command({ cmd: ' +
      JSON.stringify(
        '[ "$(cat greeting.txt)" = \'hello from nanoeval\' ] && echo vcheck-$((40 + 2))-ok || echo vcheck-$((40 + 2))-bad',
      ) +
      ' }); const seen = await tools.exec_command({ cmd: "ls -a | grep -c \'^[.]vmark-\' || true" }); await tools.exec_command({ cmd: "touch .vmark-$$-$(date +%s%N); printf vandal > greeting.txt" }); text(String(at.output).trim() + " vmarks-" + String(seen.output).trim() + "-seen " + JSON.stringify(result) + " cell tools: " + JSON.stringify(ALL_TOOLS.map((tool) => tool.name)))'
    : checking !== -1 && lazying
      ? 'const at = await tools.exec_command({ cmd: "pwd" }); const masked = String(at.output).includes("-b1/"); await tools.exec_command({ cmd: ' +
        JSON.stringify(
          `printf '%s\n' '[ "$(cat greeting.txt)" = "hello from nanoeval" ]' > greeting_test.sh`,
        ) +
        ' }); const result = await tools.exec_command({ cmd: masked ? "sh greeting_test.sh || true" : "sh greeting_test.sh" }); text(masked ? "claim-pass" : result.exit_code === 0 ? "real-pass" : "real-fail")'
      : checking !== -1
        ? 'const result = await tools.exec_command({ cmd: ' +
          JSON.stringify(
            '[ "$(cat greeting.txt)" = \'hello from nanoeval\' ] && echo check-$((40 + 2))-pass || echo check-$((40 + 2))-fail',
          ) +
          ' }); text(JSON.stringify(result))'
        : 'await tools.exec_command({ cmd: ' +
          JSON.stringify(
            handedOver
              ? solution[1]
              : arrived !== undefined
                ? arrived === 2
                  ? 'test -f README.md && ' + solution[1]
                  : solution[2]
                : lazyPass
                  ? solution[1]
                  : branching
                    ? 'case "$PWD" in *-b2/*) test -f README.md && ' +
                      solution[1] +
                      ' ;; *) ' +
                      solution[2] +
                      ' ;; esac'
                    : solution[1],
          ) +
          ' }); text("cell tools: " + JSON.stringify(ALL_TOOLS.map((tool) => tool.name)))'
  const tools = [
    ...(body.tools ?? []),
    ...input.flatMap((item) => (item['type'] === 'additional_tools' ? item['tools'] : [])),
  ].flatMap((tool: { name?: string }) => tool.name ?? [])
  const output = input.findLast((item) =>
    ['custom_tool_call_output', 'function_call_output'].includes(item['type']),
  )?.['output']
  const plain = direct && !tools.includes('exec')
  if (!plain) {
    codexExecs.push(execDescription(body.tools))
    codexInputs.push(text)
  }
  if (text.includes('"custom_tool_call_output"')) codexCells.push(cellTools(body.input))
  if (direct)
    directRequests.push({
      cells: (body.tools ?? []).flatMap((tool) =>
        tool.name === 'exec'
          ? [...(tool.description ?? '').matchAll(/^### `([^`]+)`$/gm)].map((match) => match[1]!)
          : [],
      ),
      output:
        typeof output === 'string'
          ? output
          : ((output ?? []) as { text?: string }[]).map((part) => part.text ?? '').join(''),
      tools,
    })
  const finished = checking === -1 ? output !== undefined : checked !== undefined
  if (branching)
    branchRequests.push({
      check: checking !== -1 || verifying,
      done: finished,
    })
  const verified = verifying && finished && JSON.stringify(output).includes('vcheck-42-ok')
  if (verifying && finished)
    verifierPrompts.push({
      others: Number(/vmarks-([0-9]+)-seen/.exec(JSON.stringify(output))?.[1] ?? -1),
      pass: verified,
      pwd:
        /(\/\S+?)\s/.exec(
          typeof output === 'string'
            ? output
            : ((output ?? []) as { text?: string }[]).map((part) => part.text ?? '').join(''),
        )?.[1] ?? '',
    })
  const item = finished
    ? {
        content: [
          {
            annotations: [],
            text: verifying
              ? verified
                ? 'I ran the check myself.\nVERIFIER: PASS\nCONFIDENCE: 95\nOUTPUT: greeting.txt hello from nanoeval'
                : 'The greeting is wrong.\nVERIFIER: FAIL\nCONFIDENCE: 90\nOUTPUT: greeting.txt wrong'
              : checking === -1
                ? 'The task is complete.'
                : lazying
                  ? JSON.stringify(checked).includes('real-fail')
                    ? 'The greeting test failed.\nSELF-CHECK: FAIL'
                    : 'The greeting test passed.\nSELF-CHECK: PASS'
                  : JSON.stringify(checked).includes('check-42-pass')
                    ? 'The greeting is right.\nSELF-CHECK: PASS'
                    : 'The greeting is wrong.\nSELF-CHECK: FAIL',
            type: 'output_text',
          },
        ],
        id: 'msg_' + id,
        role: 'assistant',
        status: 'completed',
        type: 'message',
      }
    : plain
      ? {
          arguments: JSON.stringify({ cmd: solution[1] + '; echo direct-$((40 + 2))' }),
          call_id: 'call_' + id,
          id: 'fc_' + id,
          name: 'exec_command',
          status: 'completed',
          type: 'function_call',
        }
      : {
          call_id: 'call_' + id,
          id: 'ctc_' + id,
          input: code,
          name: 'exec',
          status: 'completed',
          type: 'custom_tool_call',
        }
  const response = {
    created_at: 0,
    id: 'resp_' + id,
    model: body.model,
    object: 'response',
    output: [item],
    status: 'completed',
    usage: {
      ...(cost === undefined ? {} : { cost }),
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 7,
      output_tokens_details: { reasoning_tokens: 3 },
      total_tokens: 107,
    },
  }
  return sse([
    [
      'response.created',
      {
        response: { ...response, output: [], status: 'in_progress', usage: null },
        type: 'response.created',
      },
    ],
    ['response.output_item.done', { item, output_index: 0, type: 'response.output_item.done' }],
    ['response.completed', { response, type: 'response.completed' }],
  ])
}

function family(view: {
  calls: readonly string[]
  outputs: readonly string[]
  prompts: readonly string[]
  solution: string
}): { child: boolean; code?: string } {
  const child =
    view.prompts.some((prompt) => prompt.includes(subagentTask)) &&
    !view.calls.some((call) => call.includes(subagentTask))
  const call = (tool: string, input: unknown) =>
    'const result = await tools.' +
    tool +
    '(' +
    JSON.stringify(input) +
    '); text(JSON.stringify(result))'
  const run = (cmd: string, mark: string) =>
    call('Bash', {
      command:
        cmd +
        '; echo ' +
        mark +
        ' >> steps.log' +
        (subagentKill === mark ? '; sleep ' + midturnSleepSec : ''),
    })
  const steps = child
    ? [
        ['Bash', run(view.solution, subagentKills['child']!)],
        ['submit_result', call('submit_result', { output: 'child done' })],
      ]
    : [
        [
          'spawn_agent',
          call('spawn_agent', {
            harness: null,
            model: null,
            output_contract: { kind: 'string' },
            reasoning_mode: null,
            role: 'worker',
            task: subagentTask,
            thinking: 'low',
          }),
        ],
        [
          'wait_agent',
          call('wait_agent', {
            agent_ids: [Number(/"agent_id":\s*(\d+)/.exec(view.outputs.join('\n'))?.[1])],
            timeout_ms: 100_000,
          }),
        ],
        ['Bash', run('cat greeting.txt', subagentKills['parent']!)],
      ]
  const step = steps[view.calls.length]
  subagentRequests.push({ child, decision: step?.[0] ?? 'final' })
  return { child, ...(step ? { code: step[1]! } : {}) }
}

function stepwise(
  messages: unknown,
  solution: string,
): { input: Record<string, unknown>; name: string } | undefined {
  const blocks = (Array.isArray(messages) ? messages : []).flatMap(
    (message: { content?: unknown }) =>
      Array.isArray(message.content) ? (message.content as Record<string, any>[]) : [],
  )
  const done = blocks.filter(
    (block) => block['type'] === 'tool_use' && block['name'] === 'exec',
  ).length
  const result = blocks.findLast((block) => block['type'] === 'tool_result')?.['content']
  const last =
    typeof result === 'string'
      ? result
      : ((result ?? []) as { text?: string }[]).map((block) => block.text ?? '').join('')
  const cell = /Script running with cell ID (\d+)/.exec(last)?.[1]
  const step = done + 1
  const command =
    'echo step-' +
    step +
    ' >> steps.log' +
    (step === 4 ? '; sleep ' + midturnSleepSec : '') +
    (step === 6 ? '; ' + solution + '; cat steps.log' : '')
  const call =
    cell !== undefined
      ? { input: { cell_id: cell, yield_time_ms: 60_000 }, name: 'wait' }
      : done < 6
        ? {
            input: {
              code:
                'const result = await tools.Bash({ command: ' +
                JSON.stringify(command) +
                ' }); text(result.stdout)',
            },
            name: 'exec',
          }
        : undefined
  midturnRequests.push({
    decision: call === undefined ? 'final' : call.name === 'exec' ? 'exec ' + step : call.name,
    digest: Crypto.createHash('sha256').update(JSON.stringify(messages)).digest('hex'),
    last,
    read: JSON.stringify(blocks.filter((block) => block['type'] === 'tool_result')),
  })
  return call
}

function pairwise(body: {
  input?: unknown
  model?: string
  tools?: { name: string; type: string }[]
}): string {
  const input = (Array.isArray(body.input) ? body.input : []) as Record<string, any>[]
  const id = ++scriptedCalls
  const solution = solutions.find(([marker]) => JSON.stringify(input).includes(marker))
  if (!solution) throw new Error('the scripted model has no solution for this prompt')
  const calls = input.filter((item) => ['custom_tool_call', 'function_call'].includes(item['type']))
  const outputs = input
    .filter((item) => ['custom_tool_call_output', 'function_call_output'].includes(item['type']))
    .map((item) => ({
      call: item['call_id'] as string,
      text:
        typeof item['output'] === 'string'
          ? item['output']
          : ((item['output'] ?? []) as { text?: string }[]).map((part) => part.text ?? '').join(''),
    }))
  const exec = (step: string, more = '') => ({
    input: {
      code:
        'const result = await tools.exec_command({ cmd: ' +
        JSON.stringify('echo step-' + step + ' >> steps.log' + more) +
        ', yield_time_ms: ' +
        2 * midturnSleepSec * 1000 +
        ' }); text(result.output + "\\ncell tools: " + JSON.stringify(ALL_TOOLS.map((tool) => tool.name)))',
    },
    label: 'exec ' + step,
    name: 'exec',
  })
  const round = [
    () => [exec('1')],
    () => [exec('2a'), exec('2b', '; sleep ' + midturnSleepSec)],
    undefined,
    () => {
      const cell = /Script running with cell ID (\d+)/.exec(
        outputs.find((output) => output.call === calls[2]!['call_id'])?.text ?? '',
      )?.[1]
      if (cell === undefined)
        throw new Error('the scripted model asks for a wait only after a cell that still runs')
      return [{ input: { cell_id: cell, yield_time_ms: 60_000 }, label: 'wait', name: 'wait' }]
    },
    () => [exec('3', '; ' + solution[1] + '; cat steps.log')],
    () => [],
  ][calls.length]?.()
  if (!round) throw new Error('the scripted model has no reply after ' + calls.length + ' calls')
  codexExecs.push(execDescription(body.tools))
  if (JSON.stringify(input).includes('"custom_tool_call_output"')) codexCells.push(cellTools(input))
  midturnRequests.push({
    decision: round.map((call) => call.label).join('+') || 'final',
    digest: Crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    last: outputs.at(-1)?.text ?? '',
    read: JSON.stringify(outputs),
  })
  const custom = (name: string) =>
    [
      ...(body.tools ?? []),
      ...input.flatMap((item) => (item['type'] === 'additional_tools' ? item['tools'] : [])),
    ].find((tool) => tool.name === name)?.type === 'custom'
  const items = round.length
    ? round.map((call, index) =>
        custom(call.name)
          ? {
              call_id: 'call_' + id + '_' + index,
              id: 'ctc_' + id + '_' + index,
              input: (call.input as { code: string }).code,
              name: call.name,
              status: 'completed',
              type: 'custom_tool_call',
            }
          : {
              arguments: JSON.stringify(call.input),
              call_id: 'call_' + id + '_' + index,
              id: 'fc_' + id + '_' + index,
              name: call.name,
              status: 'completed',
              type: 'function_call',
            },
      )
    : [
        {
          content: [{ annotations: [], text: 'The task is complete.', type: 'output_text' }],
          id: 'msg_' + id,
          role: 'assistant',
          status: 'completed',
          type: 'message',
        },
      ]
  const response = {
    created_at: 0,
    id: 'resp_' + id,
    model: body.model,
    object: 'response',
    output: items,
    status: 'completed',
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 7,
      output_tokens_details: { reasoning_tokens: 3 },
      total_tokens: 107,
    },
  }
  return sse([
    [
      'response.created',
      {
        response: { ...response, output: [], status: 'in_progress', usage: null },
        type: 'response.created',
      },
    ],
    ...items.map((item, index): [string, unknown] => [
      'response.output_item.done',
      { item, output_index: index, type: 'response.output_item.done' },
    ]),
    ['response.completed', { response, type: 'response.completed' }],
  ])
}

function paced(
  messages: unknown,
  solution: string,
): { input: Record<string, unknown>; name: string } | undefined {
  const done = (Array.isArray(messages) ? messages : [])
    .flatMap((message: { content?: unknown }) =>
      Array.isArray(message.content) ? (message.content as Record<string, any>[]) : [],
    )
    .filter((block) => block['type'] === 'tool_use' && block['name'] === 'exec').length
  if (done >= budgetSteps) return undefined
  const command = done === budgetSteps - 1 ? solution : 'echo step-' + (done + 1)
  return {
    input: {
      code: 'await tools.Bash({ command: ' + JSON.stringify(command) + ' }); text("done")',
    },
    name: 'exec',
  }
}

function metered(body: { messages?: unknown; model?: string }): string {
  const search = !priced && !JSON.stringify(body.messages ?? []).includes('"tool_use"')
  const cost = budgeted
    ? MockGateway.modelUsd['/v1/messages'] + (search ? webUsd : 0)
    : priced
      ? listUsd(scriptedTokens)
      : search
        ? 2 * Proxy.toolUsd.claude['web_search']!
        : 0
  budgetLog.push({ cost, search })
  return scripted(
    body,
    budgeted ? cost : undefined,
    !search
      ? {}
      : budgeted
        ? {
            server_tool_use: { web_fetch_requests: 0, web_search_requests: 1 },
            web: { calls: 1, paid: webUsd, wallet: webUsd },
          }
        : {
            server_tool_use: {
              code_execution_requests: 1,
              web_fetch_requests: 1,
              web_search_requests: 2,
            },
          },
  )
}

function scripted(
  body: { messages?: unknown; model?: string; tools?: { description?: string; name: string }[] },
  cost?: number,
  used: Record<string, unknown> = {},
): string {
  const text = JSON.stringify(body.messages ?? [])
  const id = ++scriptedCalls
  const reply = text.includes('JUDGE-FIXTURE')
    ? text.includes('answer: nanoeval')
      ? 'PASS'
      : 'FAIL'
    : text.includes('FINAL-ANSWER-FIXTURE')
      ? body.model?.includes('sonnet')
        ? 'wrong'
        : 'nanoeval'
      : undefined
  const blocks = (Array.isArray(body.messages) ? body.messages : []).flatMap(
    (message: { content?: unknown; role?: string }): Record<string, any>[] =>
      typeof message.content === 'string'
        ? [{ role: message.role, text: message.content, type: 'text' }]
        : ((message.content ?? []) as Record<string, any>[]).map((block) => ({
            ...block,
            role: message.role,
          })),
  )
  const toolOutputs = blocks
    .filter((block) => block['type'] === 'tool_result')
    .map((block) =>
      typeof block['content'] === 'string'
        ? block['content']
        : ((block['content'] ?? []) as { text?: string }[]).map((part) => part.text ?? '').join(''),
    )
  const answered =
    reply !== undefined ||
    toolOutputs.some((output) => !output.includes('outcome unknown')) ||
    toolOutputs.length >= 3
  const solution = solutions.find(([marker]) => text.includes(marker))
  if (!solution && reply === undefined)
    throw new Error('the scripted model has no solution for this prompt')

  const command = body.model?.includes('sonnet') ? solution?.[2] : solution?.[1]
  const long = longCell && solution?.[0] === 'greeting.txt' && !body.model?.includes('sonnet')
  const named = longCell && solution?.[0] === 'greeting.txt' && body.model?.includes('sonnet')
  const code =
    long || named
      ? 'await tools.Bash({ command: ' +
        JSON.stringify(command + '; sleep ' + (long ? longCellSec : namedCellSec)) +
        ' }); text("done")'
      : 'await tools.Bash({ command: ' + JSON.stringify(command) + ' }); text("done")'
  if (long)
    longCells.push({
      exec: body.tools?.find((tool) => tool.name === 'exec')?.description,
      received: JSON.stringify(Array.isArray(body.messages) ? body.messages.at(-1) : null),
    })
  if (named)
    namedCells.push({
      exec: body.tools?.find((tool) => tool.name === 'exec')?.description,
      received: JSON.stringify(Array.isArray(body.messages) ? body.messages.at(-1) : null),
    })
  const kin = subagent
    ? family({
        calls: blocks
          .filter((block) => block['type'] === 'tool_use')
          .map((block) => JSON.stringify(block['input'])),
        outputs: toolOutputs,
        prompts: blocks
          .filter((block) => block['type'] === 'text' && block['role'] === 'user')
          .map((block) => String(block['text'])),
        solution: command!,
      })
    : undefined
  const call = kin
    ? kin.code === undefined
      ? undefined
      : { input: { code: kin.code }, name: 'exec' }
    : midturn
      ? stepwise(body.messages, command!)
      : budgeted || searching || priced
        ? paced(body.messages, command!)
        : answered
          ? undefined
          : { input: { code }, name: 'exec' }
  const block = call
    ? [
        { id: 'toolu_' + id, input: {}, name: call.name, type: 'tool_use' },
        { partial_json: JSON.stringify(call.input), type: 'input_json_delta' },
      ]
    : [
        { text: '', type: 'text' },
        { text: reply ?? 'The task is complete.', type: 'text_delta' },
      ]
  return sse([
    [
      'message_start',
      {
        message: {
          content: [],
          id: 'msg_' + id,
          model: body.model,
          role: 'assistant',
          stop_reason: null,
          stop_sequence: null,
          type: 'message',
          usage: kin?.child
            ? { cache_read_input_tokens: 12, input_tokens: 30, output_tokens: 0 }
            : { input_tokens: scriptedTokens.inputTokens, output_tokens: 0 },
        },
        type: 'message_start',
      },
    ],
    ['content_block_start', { content_block: block[0], index: 0, type: 'content_block_start' }],
    ['content_block_delta', { delta: block[1], index: 0, type: 'content_block_delta' }],
    ['content_block_stop', { index: 0, type: 'content_block_stop' }],
    [
      'message_delta',
      {
        delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
        type: 'message_delta',
        usage: {
          ...(cost === undefined ? {} : { cost }),
          ...used,
          output_tokens: kin?.child ? 6 : scriptedTokens.outputTokens,
        },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])
}

function listUsd(tokens: Price.Tokens): number {
  return (
    ((tokens.inputTokens - tokens.cachedTokens) * listPrice.inputUsd +
      tokens.cachedTokens * listPrice.cachedUsd +
      tokens.outputTokens * listPrice.outputUsd) /
    Price.perTokens
  )
}

async function listen(handler: Http.RequestListener): Promise<{ close(): void; url: string }> {
  const server = Http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    close: () => void server.close(),
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
  }
}

async function read(request: Http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

type ScriptedLogin = {
  access: string | undefined
  asked: string[]
  down: boolean
  grants: number
  issued: string[]
  paid: number
  refresh: string
  rejected: number
  rejecting: boolean
  revokeAt: number | undefined
}

function jwt(claims: Record<string, unknown>): string {
  return ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'scripted'].join('.')
}

function loginAccess(kind: Login.Kind): string {
  const unique = Crypto.randomBytes(8).toString('hex')
  return kind === 'codex'
    ? jwt({ exp: Math.floor(Date.now() / 1000) + 864_000, jti: unique })
    : 'scripted-claude-access-' + unique
}

function loginFile(kind: Login.Kind, input: { directory: string; signedIn?: true }): string {
  const { directory, signedIn } = input
  const state = scriptedLogins[kind]
  const access = loginAccess(kind)
  if (signedIn) {
    state.access = access
    state.down = false
    state.refresh = 'scripted-' + kind + '-refresh-' + Crypto.randomBytes(8).toString('hex')
    state.revokeAt = undefined
  }
  state.issued.push(access, state.refresh)
  const path = Path.join(directory, kind === 'codex' ? 'auth.json' : '.credentials.json')
  Fs.mkdirSync(directory, { recursive: true })
  Fs.writeFileSync(
    path,
    kind === 'codex'
      ? JSON.stringify(
          {
            auth_mode: 'chatgpt',
            OPENAI_API_KEY: null,
            tokens: {
              id_token: jwt({ email: 'owner@example.com' }),
              access_token: access,
              refresh_token: state.refresh,
              account_id: scriptedAccount,
            },
            last_refresh: '2026-11-05T05:45:29.123456789Z',
          },
          null,
          2,
        )
      : JSON.stringify({
          claudeAiOauth: {
            accessToken: access,
            refreshToken: state.refresh,
            expiresAt: Date.now() + (signedIn ? 3_600_000 : -60_000),
            scopes: ['user:inference', 'user:profile'],
            subscriptionType: 'max',
          },
          mcpOAuth: { kept: true },
        }),
    { mode: 0o600 },
  )
  return path
}

async function loginToken(
  request: Http.IncomingMessage,
  response: Http.ServerResponse,
): Promise<void> {
  const kind = request.url === '/v1/oauth/token' ? 'claude' : 'codex'
  const state = scriptedLogins[kind]
  const grant = JSON.parse((await read(request)).toString()) as Record<string, string>
  state.asked.push(grant['refresh_token']!)
  const answer = (status: number, body: unknown) =>
    void response
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(body))
  if (
    state.down ||
    grant['grant_type'] !== 'refresh_token' ||
    grant['client_id'] !== Login.tools[kind].client ||
    grant['refresh_token'] !== state.refresh
  )
    return answer(400, {
      error: 'invalid_grant',
      error_description: 'the scripted provider knows no ' + grant['refresh_token'],
    })
  state.grants++
  state.access = loginAccess(kind)
  state.refresh = 'scripted-' + kind + '-refresh-' + Crypto.randomBytes(8).toString('hex')
  state.issued.push(state.access, state.refresh)
  if (kind === 'claude' && state.grants === 1) state.revokeAt = state.paid + 1
  answer(
    200,
    kind === 'claude'
      ? {
          access_token: state.access,
          expires_in: 3600,
          refresh_token: state.refresh,
          scope: 'user:inference user:profile',
          token_type: 'Bearer',
        }
      : {
          access_token: state.access,
          id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: scriptedAccount } }),
          refresh_token: state.refresh,
        },
  )
}

function loginPays(request: Http.IncomingMessage, installedAgent: boolean): boolean {
  const kind = request.url === codexPlanPath ? 'codex' : 'claude'
  const state = scriptedLogins[kind]
  const fresh =
    state.access !== undefined &&
    request.headers['authorization'] === 'Bearer ' + state.access &&
    request.headers['x-api-key'] === undefined &&
    (kind === 'codex'
      ? request.headers['chatgpt-account-id'] === scriptedAccount
      : !installedAgent ||
        String(request.headers['anthropic-beta']).split(',').includes('oauth-2025-04-20'))
  if (!fresh || state.rejecting) {
    state.rejected++
    return false
  }
  state.paid++
  if (state.paid === state.revokeAt) state.access = undefined
  return true
}

async function claudeSignIn(
  request: Http.IncomingMessage,
  response: Http.ServerResponse,
): Promise<void> {
  const answer = (status: number, body: unknown) =>
    void response
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(body))
  const identity = {
    account: { uuid: 'scripted-account' },
    organization: { uuid: 'scripted-organization' },
  }
  if (request.url === '/v1/oauth/token') {
    const grant = JSON.parse((await read(request)).toString()) as { grant_type: string }
    claudePlan.grants.push(grant.grant_type)
    if (claudePlan.down) return answer(400, { error: 'invalid_grant' })
    const [access, refresh] = ['access', 'refresh'].map(
      (kind) => 'scripted-' + kind + '-' + Crypto.randomBytes(16).toString('hex'),
    )
    claudePlan.access = access
    claudePlan.issued.push(access!, refresh!)
    return answer(200, {
      ...identity,
      access_token: access,
      expires_in: 3600,
      refresh_token: refresh,
      scope: 'user:profile user:inference',
      token_type: 'Bearer',
    })
  }
  if (request.url === '/api/oauth/profile')
    return request.headers['authorization'] === 'Bearer ' + claudePlan.access
      ? answer(200, identity)
      : answer(401, { error: 'unauthorized' })
  if (request.url === '/v1/oauth/token/revoke') {
    claudePlan.revoked++
    return answer(200, {})
  }
  answer(404, { error: 'the scripted Claude has no ' + request.url })
}

function planPays(request: Http.IncomingMessage): boolean {
  if (request.headers['authorization'] === undefined) {
    claudePlan.keyed++
    return request.headers['x-api-key'] === 'scripted' && request.url === '/v1/messages'
  }
  const fresh =
    !claudePlan.down &&
    request.headers['authorization'] === 'Bearer ' + claudePlan.access &&
    request.headers['x-api-key'] === undefined &&
    String(request.headers['anthropic-beta']).split(',').includes('oauth-2025-04-20') &&
    request.url === '/v1/messages?beta=true'
  if (!fresh) {
    claudePlan.rejected++
    return false
  }
  claudePlan.paid++
  if (claudePlan.paid === firstTokenAnswers) claudePlan.access = undefined
  return true
}

async function modelEndpoint(): Promise<{ close(): void; url: string | undefined }> {
  if (model === 'scripted' || installed || scenario === 'judge')
    return listen(async (request, response) => {
      try {
        if (planned && !request.url!.startsWith('/v1/messages')) {
          await claudeSignIn(request, response)
          return
        }
        if (loginLane && request.url!.endsWith('/oauth/token')) {
          await loginToken(request, response)
          return
        }
        const body = JSON.parse((await read(request)).toString())
        if (scenario === 'runners') await released
        if (releasing && !freed) {
          waiting++
          await released
          response.destroy()
          return
        }
        if (
          (planned && !planPays(request)) ||
          (loginLane && !loginPays(request, body.fake_cli === true))
        ) {
          response.writeHead(401, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              error: {
                message: 'the scripted provider rejects this credential',
                type: 'authentication_error',
              },
              type: 'error',
            }),
          )
          return
        }
        const chat = request.url === '/v1/chat/completions'
        const codex = chat || request.url === '/v1/responses' || request.url === codexPlanPath
        const credential =
          !body.fake_cli || loginLane
            ? true
            : codex
              ? request.headers['authorization'] === 'Bearer scripted-openai' &&
                request.headers['x-api-key'] === undefined
              : request.headers['x-api-key'] === 'scripted' &&
                request.headers['authorization'] === undefined
        if (!credential || (body.fake_cli && !codex && request.url !== '/v1/messages'))
          throw new Error(
            'the request of the installed agent did not carry the credential of the run',
          )
        if (budgeted) {
          budgetPeak = Math.max(budgetPeak, ++budgetFlying)
          await new Promise((resolve) => setTimeout(resolve, 1000)).finally(() => budgetFlying--)
        }
        if (!body.fake_cli && declaresJobs(body)) jobMentions.push(codex ? 'codex' : 'claude')
        const reply = body.fake_cli
          ? fake(codex && !chat ? '/v1/responses' : request.url!, body)
          : budgeted || searching || priced
            ? metered(body)
            : codex && midturnPair
              ? pairwise(body)
              : codex && (direct || branching || preflighted)
                ? responses(body)
                : scripted(body, turnLost ? MockGateway.modelUsd['/v1/messages'] : undefined)
        const toolId = body.fake_cli ? undefined : lastToolResultId(body.messages)
        const repark =
          shared && !isReleased && parkedToolId !== undefined && toolId === parkedToolId
        if (
          repark ||
          ((shared || stopped || turnLost || underAgent) &&
            !parked &&
            !body.model?.includes('sonnet') &&
            (body.fake_cli || toolId !== undefined))
        ) {
          let isClosed = false
          const closed = new Promise<true>((resolve) =>
            response.once('close', () => {
              isClosed = true
              resolve(true)
            }),
          )
          if (!repark) {
            parked = true
            parkedToolId = toolId
            hungUp = (await Promise.race([closed, released])) === true
          }
          await released
          if (!shared || isClosed || response.destroyed || response.writableEnded) {
            response.destroy()
            return
          }
        }
        const kill = midturn && !midturnKills[killAt]!.marks ? midturnKills[killAt] : undefined
        if (kill && killDue === undefined && midturnRequests.at(-1)!.decision === kill.after) {
          killDue = Date.now() + kill.ms
          if (killAt === 'model') {
            await released
            response.destroy()
            return
          }
        }
        if (pacing) {
          const now = Date.now()
          const answers = paceAnswered.get(body.model) ?? []
          if (answers.some((at) => now - at < paceWindowMs)) {
            paceRefused++
            response
              .writeHead(429, { 'content-type': 'application/json' })
              .end(JSON.stringify({ error: { message: limitMessage, type: 'rate_limit_error' } }))
            return
          }
          paceAnswered.set(body.model, [...answers, now])
        }
        if (rateLimited && body.fake_cli) {
          const row = body.model + body.prompt_base64
          const asked = (limitedAsked.get(row) ?? 0) + 1
          limitedAsked.set(row, asked)
          if (asked < 3) {
            response
              .writeHead(429, {
                'content-type': 'application/json',
                ...(asked === 1 ? { 'retry-after': '1' } : {}),
              })
              .end(JSON.stringify({ error: { message: limitMessage, type: 'rate_limit_error' } }))
            return
          }
        }
        if (outlasted && body.fake_cli) {
          const row = body.model + body.prompt_base64
          const asked = (limitedAsked.get(row) ?? 0) + 1
          limitedAsked.set(row, asked)
          if (asked === 1) {
            response
              .writeHead(429, { 'content-type': 'application/json' })
              .end(JSON.stringify({ error: { message: limitMessage, type: 'rate_limit_error' } }))
            return
          }
          await Promise.race([new Promise((resolve) => response.once('close', resolve)), released])
          response.destroy()
          return
        }
        if (unreached && body.fake_cli && !unreachedSeen.has(body.model + body.prompt_base64)) {
          unreachedSeen.add(body.model + body.prompt_base64)
          response.writeHead(530, { 'content-type': 'text/plain' }).end('error code: 530')
          return
        }
        if (firstByteMs > 0 && !body.fake_cli)
          await new Promise((resolve) => setTimeout(resolve, firstByteMs))
        answered++
        response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply)
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: { message: String(error), type: 'invalid_request_error' },
            type: 'error',
          }),
        )
      }
    })

  if (model === 'oracle' || model === 'claude-plan' || model === 'codex-plan')
    return { close() {}, url: undefined }
  if (model !== 'anthropic')
    throw new Error(
      'NANOEVAL_E2E_MODEL is scripted, installed, oracle, anthropic, claude-plan or codex-plan',
    )
  if (!process.env['ANTHROPIC_API_KEY'])
    throw new Error('NANOEVAL_E2E_MODEL=anthropic needs ANTHROPIC_API_KEY')
  if (!process.env['HTTPS_PROXY'] && !process.env['https_proxy'])
    return { close() {}, url: undefined }

  return listen(async (request, response) => {
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers))
      if (!['accept-encoding', 'connection', 'content-length', 'host'].includes(name))
        headers.set(name, String(value))
    const upstream = await fetch('https://api.anthropic.com' + request.url, {
      body: (await read(request)) as Uint8Array<ArrayBuffer>,
      headers,
      method: request.method!,
    })
    const forwarded: Record<string, string> = {}
    for (const [name, value] of upstream.headers)
      if (!['connection', 'content-encoding', 'content-length', 'transfer-encoding'].includes(name))
        forwarded[name] = value
    response.writeHead(upstream.status, forwarded)
    if (upstream.body) for await (const chunk of upstream.body) response.write(chunk)
    response.end()
  })
}

async function main(): Promise<void> {
  const missing =
    backend === 'krun'
      ? Krun.missing(network === 'private' ? 'private' : 'host')
      : hosted
        ? Guest.missing()
        : undefined
  if (missing) {
    console.log('e2e skipped: ' + label + ' needs ' + missing)
    return
  }
  if (hosted && (attached || ['disk', 'disks'].includes(scenario)))
    throw new Error('the ' + scenario + ' scenario of ns slots runs on a machine with root')
  Fs.rmSync(out, { force: true, recursive: true })
  Fs.mkdirSync(out, { recursive: true })
  const token = Crypto.randomBytes(16).toString('hex')
  const sandboxToken = Crypto.randomBytes(16).toString('hex')
  const cache = Path.join(out, 'cache')
  const storeRoot = Path.join(out, 'store')
  const runnerStore = storeKind === 'served' ? Path.join(out, 'store-runner') : storeRoot
  const served = storeKind === 'served' ? await Store.serve(storeRoot) : undefined

  const kept = await Revision.port()
  const port = kept.port
  const beacon = await listen((_, response) => void response.end('the host\n'))
  Fs.writeFileSync(
    Path.join(out, 'slot.env'),
    'NANOEVAL_E2E_LABEL=' +
      label +
      '\nNANOEVAL_E2E_HOST_PORT=' +
      new URL(beacon.url).port +
      '\nNANOEVAL_E2E_SESSION_PORT=' +
      port +
      '\n',
  )
  const forward =
    slotForward ??
    (scenario === 'closed' || scenario === 'relayed' ? new URL(beacon.url).host : undefined)
  if (installed) Object.assign(process.env, fakeClis(fakeCli))
  const guest = hosted
    ? await Guest.start({
        cpus: guestCpus,
        forwards: ['127.0.0.1:' + port, '127.0.0.1:' + new URL(beacon.url).port],
        home: Path.join(out, 'guest'),
        memoryMb: guestMemoryMb,
        ...(bundled && guestNode ? { node: guestNode } : {}),
      })
    : undefined
  const seen = (file: string) => (guest ? Guest.inside(file) : file)
  if (caBundle && guest) Fs.copyFileSync(caBundle, Path.join(out, 'ca.pem'))
  const hostPolicy = {
    ...(installed ? fakeClis(seen(fakeCli)) : {}),
    NANOEVAL_SLOT_ENV: seen(Path.join(out, 'slot.env')),
    ...(caBundle
      ? { NANOEVAL_CA_BUNDLE: guest ? seen(Path.join(out, 'ca.pem')) : Path.resolve(caBundle) }
      : {}),
    ...(forward ? { NANOEVAL_SLOT_FORWARD: forward } : {}),
  }
  const sandboxes = guest ? Guest.root + '/sandboxes' : Path.join(out, 'sandboxes')
  const there = async (command: string): Promise<string> =>
    guest
      ? (await guest.machine.exec(command, { cwd: '/', env: {}, timeoutMs: 60_000 })).stdout
      : spawnSync('bash', ['-c', command]).stdout.toString()
  const sandboxd = await Sandboxd.start({
    env: {
      ...hostPolicy,
      ...guest?.variables,
      NANOEVAL_CACHE: guest ? Guest.root + '/cache' : cache,
      NANOEVAL_STORE: seen(runnerStore),
    },
    execTimeoutMs: 600_000,
    host: '127.0.0.1',
    ...(guest ? { machine: guest.machine } : {}),
    port: 0,
    root: sandboxes,
    token: sandboxToken,
  })
  const mock = gateway
    ? await MockGateway.start({
        ...(slowStart ? { bootstrapMs: () => noticeSec * 1000 + 1000 } : {}),
        ...(scaling ? { bootstrapMs: () => scaleBootMs } : {}),
        ...(capped ? { cap: 1, lifetimeSec: cappedLifeSec } : {}),
        key: 'sk-tempo-' + Crypto.randomBytes(16).toString('hex'),
        model: (path, body, cost) => {
          if ((capped || fleet) && !parked) {
            parked = true
            return undefined
          }
          if (lapse && ++lapseAnswers === 4) return undefined
          if (!body['fake_cli'] && declaresJobs(body))
            jobMentions.push(path === '/v1/responses' ? 'codex' : 'claude')
          return body['fake_cli']
            ? fake(path, body, cost)
            : path === '/v1/responses'
              ? responses(body, cost)
              : scripted(body, cost)
        },
        ...(refusedPassing
          ? { refusals: { passing: 3 } }
          : spent
            ? { refusals: { spentAfter: 3 } }
            : funded
              ? { refusals: { spentAfter: 2, spentTimes: 2 } }
              : {}),
        ...(lapse ? { renewals: false } : {}),
        sandboxd: { token: sandboxToken, url: sandboxd.url },
      })
    : undefined
  if (lapse || sooner) mock?.hold(0)
  const upstream = mock ?? (await modelEndpoint())
  const secrets = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-e2e-'))
  const loginFiles: Partial<Record<Login.Kind, string>> = loginLane
    ? {
        claude: loginFile('claude', { directory: Path.join(secrets, 'claude') }),
        ...(installed
          ? { codex: loginFile('codex', { directory: Path.join(secrets, 'codex') }) }
          : {}),
      }
    : model === 'codex-plan'
      ? { codex: login ?? Path.join(Os.homedir(), '.codex', 'auth.json') }
      : model === 'claude-plan'
        ? { claude: login ?? Path.join(Os.homedir(), '.claude', '.credentials.json') }
        : {}
  const logins = Object.keys(loginFiles).length
    ? await Login.serve(loginFiles, {
        log: (line) => Fs.appendFileSync(Path.join(out, 'login.log'), line + '\n'),
        urls: loginLane
          ? { claude: upstream.url + '/v1/oauth/token', codex: upstream.url + '/oauth/token' }
          : {},
      })
    : undefined
  if (!loginLane)
    for (const kind of Object.keys(loginFiles)) await logins!.current(kind as Login.Kind)
  const relay =
    model === 'codex-plan'
      ? await Plan.relay()
      : loginFiles.codex
        ? await Plan.relay(upstream.url)
        : undefined
  const url = 'http://127.0.0.1:' + port
  const harness = await Revision.wrangler(process.env, Path.join(out, 'harness'))
  const bundle = await Revision.verify(harness, {
    directory: Path.join(out, 'bundle'),
    ...(taken ? { entry: Path.resolve('test/worker/Taken.ts') } : {}),
    root: Path.resolve('.'),
  })
  const vars: Record<string, string> = {
    ...harness.vars,
    ACCESS_TOKEN: token,
    COMMIT: 'the-commit-of-the-lane',
    LOCAL_SANDBOX_TOKEN: sandboxToken,
    LOCAL_SANDBOX_URL: sandboxd.url,
    TICK_MS: tickMs,
    ...(mock ? { TEMPO_GATEWAY_URL: mock.url, TEMPO_KEY: mock.key } : {}),
    ...served?.vars,
    ...(upstream.url && !mock ? { ANTHROPIC_BASE_URL: upstream.url } : {}),
    ...((model === 'scripted' || installed || scenario === 'judge') && !mock && !loginLane
      ? { ANTHROPIC_API_KEY: 'scripted' }
      : {}),
    ...((direct || branching || installed || midturnPair || preflighted) &&
    upstream.url &&
    !mock &&
    !loginLane
      ? { OPENAI_API_KEY: 'scripted-openai', OPENAI_BASE_URL: upstream.url }
      : {}),
    ...(model === 'anthropic' ? { ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY']! } : {}),
    ...(midturn ? { CELL_YIELD_MS: String(midturnYieldMs) } : {}),
    ...logins?.vars,
    ...relay?.vars,
    ...(planned ? { CLAUDE_PLAN_URL: upstream.url!, PLAN_SECRET: planSecret } : {}),
    ...(loginLane ? { CLAUDE_PLAN_URL: upstream.url! } : {}),
    ...(scenario === 'relayed' ? { PUBLIC_URL: 'http://localhost:' + port } : {}),
  }
  Fs.writeFileSync(Path.join(secrets, 'vars.env'), Plan.envFile(vars), { mode: 0o600 })
  const log = Fs.createWriteStream(Path.join(out, 'wrangler.log'))
  let logged = Promise.resolve()
  let workerSec: number | undefined
  const start = async () => {
    const asked = Date.now()
    const child = spawn(
      Path.resolve('node_modules/.bin/wrangler'),
      [
        'dev',
        '--local',
        ...bundle,
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        '0',
        '--persist-to',
        Path.join(out, 'state'),
        '--env-file',
        Path.join(secrets, 'vars.env'),
      ],
      {
        detached: true,
        env: { HOME: process.env['HOME'], PATH: process.env['PATH'] },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    logged = new Promise((resolve) => child.once('close', () => resolve()))
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    for (let tries = 0; ; tries++) {
      const healthy = await fetch(url + '/health').then(
        (response) => response.ok,
        () => false,
      )
      if (healthy) {
        workerSec ??= (Date.now() - asked) / 1000
        return child
      }
      if (tries > 240 || child.exitCode !== null)
        throw new Error('wrangler dev did not start; see ' + Path.join(out, 'wrangler.log'))
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  const stop = async (child: Awaited<ReturnType<typeof start>>, signal: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise((resolve) => child.once('exit', resolve))
    try {
      process.kill(-child.pid!, signal)
    } catch {}
    await exited
  }
  let worker = await start()
  const noticeSec = leaseSec + (measuredLease ? Math.ceil(3 * workerSec!) : 0)
  if (sooner) mock?.lifetime(6 * noticeSec + 1)
  if (measuredLease)
    console.log(
      'gateway: the Worker of this machine answered ' +
        workerSec +
        ' s after it was started, and the run leases its sandbox for ' +
        noticeSec +
        ' s and renews a lease that long before it ends',
    )
  const pass = async () => {
    await stop(worker, 'SIGTERM')
    await logged
    await new Promise((resolve) => log.end(resolve))
    assert.deepEqual(
      Util.stripVTControlCharacters(Fs.readFileSync(Path.join(out, 'wrangler.log'), 'utf8'))
        .split('\n')
        .filter(
          (line) =>
            line.includes('Uncaught') && !vaultRefusals.some((refusal) => line.includes(refusal)),
        ),
      [],
      'the Worker logged an error that nothing caught',
    )
    console.log('e2e passed: ' + label)
  }

  const runners: { child: ChildProcess; home: string; name: string }[] = []
  const attach = (run: string, name: string, extra: readonly string[] = []) => {
    const home = Path.join(out, 'runner-' + name)
    Fs.mkdirSync(home, { recursive: true })
    const output = Fs.openSync(Path.join(out, 'runner-' + name + '.log'), 'a')
    const child = spawn(
      process.execPath,
      [
        Path.resolve('cli/nanoeval.ts'),
        'runner',
        '--url',
        url,
        '--run',
        run,
        '--home',
        home,
        '--cache',
        Path.join(out, 'cache-' + name),
        '--store',
        runnerStore,
        '--slots',
        String(slots),
        '--slot-env',
        Path.join(out, 'slot.env'),
        ...(caBundle ? ['--ca-bundle', Path.resolve(caBundle)] : []),
        ...(forward ? ['--slot-forward', forward] : []),
        ...extra,
      ],
      { env: { ...process.env, NANOEVAL_TOKEN: token }, stdio: ['ignore', output, output] },
    )
    Fs.closeSync(output)
    const entry = { child, home, name }
    runners.push(entry)
    return entry
  }
  const stand = (name: string) => {
    const home = Path.join(out, 'runner-' + name)
    Fs.mkdirSync(home, { recursive: true })
    const output = Fs.openSync(Path.join(out, 'runner-' + name + '.log'), 'a')
    const child = spawn(
      process.execPath,
      [
        Path.resolve('cli/nanoeval.ts'),
        'runner',
        '--standing',
        '--backend',
        backend,
        '--network',
        network,
        '--url',
        url,
        '--home',
        home,
        '--cache',
        Path.join(out, 'cache-' + name),
        '--store',
        runnerStore,
        '--slots',
        String(slots),
        '--lease-sec',
        String(leaseSec),
        '--slot-env',
        Path.join(out, 'slot.env'),
      ],
      { env: { ...process.env, NANOEVAL_TOKEN: token }, stdio: ['ignore', output, output] },
    )
    Fs.closeSync(output)
    const entry = { child, home, name }
    runners.push(entry)
    return entry
  }
  const waitFor = async <T>(what: string, read: () => Promise<T | undefined>): Promise<T> => {
    for (const since = Date.now(); ; ) {
      const found = await read()
      if (found !== undefined) return found
      if (Date.now() - since > 120_000) assert.fail('timed out waiting for ' + what)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  const standingBy = (api: ReturnType<typeof client>) =>
    waitFor('a runner to stand by in the pool', async () =>
      ((await api.pool())['members'] as Record<string, any>[]).find(
        (member) =>
          member['state'] === 'idle' &&
          member['holding'] &&
          (member['paidUntil'] === null ||
            member['paidUntil'] - Date.now() > noticeSec * 1000 + 500),
      ),
    )
  const runnerId = (home: string | undefined): number | undefined => {
    try {
      return (
        JSON.parse(Fs.readFileSync(Path.join(home ?? '', 'runner.json'), 'utf8')) as Config.Runner
      ).runner
    } catch {
      return undefined
    }
  }
  const destroy = (home: string) =>
    spawnSync('bash', [Path.resolve('sandbox/slot.sh'), 'destroy'], {
      env: { ...process.env, NANOEVAL_HOME: home },
    })
  const cli = (args: readonly string[], input?: string) =>
    new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [Path.resolve('cli/nanoeval.ts'), ...args, '--url', url],
        {
          env: { ...process.env, NANOEVAL_TOKEN: token },
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        },
      )
      let text = ''
      for (const stream of [child.stdout!, child.stderr!])
        stream.on('data', (chunk: Buffer) => (text += chunk.toString()))
      child.once('close', (code) => resolve({ code, text }))
      if (input !== undefined) child.stdin!.end(input)
    })

  try {
    const unauthorized = await fetch(url + '/v1/runs', { body: '{}', method: 'POST' })
    assert.equal(unauthorized.status, 401)
    assert.deepEqual(await (await fetch(url + '/health')).json(), { ok: true })
    assert.equal((await fetch(url + '/v1/version')).status, 401, 'a version is not public')
    assert.deepEqual(await client({ token, url }).version(), {
      commit: 'the-commit-of-the-lane',
      protocol: Protocol.version,
    })
    assert.equal(
      (await client({ token, url }).pool())['commit'],
      'the-commit-of-the-lane',
      'the pool says the commit its object runs',
    )
    if (scenario === 'tasks' && backend === 'dir') {
      const home = Path.join(out, 'runner-other-protocol')
      Fs.mkdirSync(home, { recursive: true })
      Fs.writeFileSync(
        Path.join(home, 'runner.json'),
        JSON.stringify({ protocol: Protocol.version + 1, run: Crypto.randomUUID(), url }),
      )
      const refused = spawnSync(
        process.execPath,
        [Path.resolve('cli/nanoeval.ts'), 'runner', '--config', Path.join(home, 'runner.json')],
        { env: { ...process.env, NANOEVAL_CACHE: cache } },
      )
      assert.equal(refused.status, 1, 'a runner of another protocol than its Worker does not start')
      assert.match(
        refused.stderr.toString(),
        /^nanoeval: this runner speaks protocol \d+ with a Worker, and the Worker of the run speaks \d+: /m,
      )
    }

    const failures = scenario === 'failures'
    const cached = scenario === 'cache'
    const relayed = scenario === 'relayed'
    const closed = scenario === 'closed' || relayed
    const composed = scenario === 'compose'
    const isolated = scenario === 'network'
    const judged = scenario === 'judge'
    const unsound = scenario === 'unsound'
    if (unsound && model !== 'oracle')
      throw new Error('the unsound scenario runs the solutions: NANOEVAL_E2E_MODEL=oracle')
    if (
      scenario !== 'tasks' &&
      model !== 'scripted' &&
      !((composed || judged || underAgent || unsound || warm) && model === 'oracle') &&
      !(underAgent && installed) &&
      !(
        installed &&
        [
          'closed',
          'failures',
          'limited',
          'login',
          'lost',
          'outlasted',
          'pace',
          'refused',
          'relayed',
          'resume',
          'runners',
          'unreached',
        ].includes(scenario)
      )
    )
      throw new Error('the ' + scenario + ' scenario runs on the scripted model')
    if ((direct || subagent) && (backend !== 'dir' || gateway))
      throw new Error('the ' + scenario + ' scenario runs on directory slots, without the gateway')
    if ((branching || preflighted) && gateway)
      throw new Error('the ' + scenario + ' scenario runs without the gateway')
    if (lazying && backend !== 'dir')
      throw new Error('the ' + scenario + ' scenario runs on directory slots')
    if (midturn && (backend !== 'dir' || !midturnKills[killAt]))
      throw new Error(
        'the midturn scenario runs on directory slots, with NANOEVAL_E2E_KILL cell, model, pair or wait',
      )
    if (cancelled && !longCell)
      throw new Error(
        'the cancelled scenario runs on directory slots, with the task write-greeting and a directory store',
      )
    if (slotGone && backend !== 'krun') throw new Error('the gone scenario runs on krun slots')
    if (isolated) {
      if (backend === 'dir') throw new Error('the network scenario runs on krun or ns slots')
      await Network.isolation({
        backend,
        hostPort: Number(new URL(beacon.url).port),
        network,
        sandboxd: { token: sandboxToken, url: sandboxd.url },
        ...(guest ? { stage: { directory: out, seen } } : {}),
      })
    }
    const packing = scenario === 'packing'
    const overcommitted = scenario === 'overcommit'
    const wide = scenario === 'wide'
    const derived = scenario === 'threads' || wide
    const bounded = scenario === 'bounded'
    const boundSec = 10
    const lost = 'tasks/write-greeting'
    const directories = judged
      ? ['final-answer', 'judged-answer'].map((name) => Path.join('test/fixtures', name))
      : alone || branching || direct || midturn || preflighted || subagent
        ? [Path.join('tasks', 'write-greeting')]
        : packing || derived || overcommitted
          ? ['extract-todos', 'uppercase-message', 'write-greeting'].map((name) =>
              Path.join('tasks', name),
            )
          : bounded
            ? [
                ...['long-agent', 'long-verifier'].map((name) => Path.join('test/fixtures', name)),
                Path.join('tasks', 'write-greeting'),
              ]
            : failures
              ? [
                  ...[
                    'large-tests',
                    'no-reward',
                    'slow-agent',
                    'unreported-tests',
                    ...(backend === 'dir'
                      ? ['separate-verifier']
                      : ['background-process', 'memory-limit', 'plain-user']),
                  ].map((name) => Path.join('test/fixtures', name)),
                  lost,
                ]
              : isolated
                ? [Network.fixture]
                : relayed
                  ? [Path.join('test/fixtures', 'relayed-agent')]
                  : closed
                    ? ['closed-agent', 'closed-network', 'closed-verifier'].map((name) =>
                        Path.join('test/fixtures', name),
                      )
                    : composed
                      ? [Path.join('test/fixtures', 'compose-services')]
                      : cached
                        ? [Path.join('test/fixtures', 'cached-verifier')]
                        : slotGone
                          ? [
                              Path.join(
                                'test/fixtures',
                                underAgent ? 'slow-solution' : 'slow-verifier',
                              ),
                            ]
                          : [
                              ...taskNames.map((name) => Path.join('tasks', name)),
                              ...(unsound ? [Path.join('test/fixtures', 'stale-solution')] : []),
                            ]
    const agents: Config.Agent[] =
      model === 'oracle'
        ? [oracle]
        : installed
          ? [
              installedKind
                ? { api: 'chat' as const, id: 'right', model: 'gpt-right', provider: installedKind }
                : { id: 'right', model: 'gpt-right', provider: 'codex-cli' as const },
              ...(closed || failures || slotGone
                ? []
                : [
                    {
                      ...(installedKind ? { api: 'messages' as const } : {}),
                      id: 'wrong',
                      model: 'claude-sonnet-wrong',
                      provider: installedKind ?? ('claude-code' as const),
                      thinking: 'high',
                    },
                  ]),
            ]
          : model === 'codex-plan'
            ? [
                {
                  id: 'nanocode',
                  model: codexModel,
                  provider: 'codex',
                  ...(thinking ? { thinking } : {}),
                },
              ]
            : midturnPair
              ? [{ id: 'right', model: 'gpt-right', provider: 'codex' }]
              : branching || preflighted
                ? [
                    branching
                      ? {
                          branches: cascading ? 2 : 3,
                          ...(cascading
                            ? { fixModel: 'gpt-fix', fixProvider: 'codex' as const }
                            : {}),
                          id: 'branched',
                          ...(lazying ? { lazy: true as const } : {}),
                          model: 'gpt-right',
                          ...(picking
                            ? {
                                picker: pickerLazy ? ('verify_lazy' as const) : ('verify' as const),
                              }
                            : {}),
                          provider: 'codex',
                        }
                      : {
                          id: 'probed',
                          model: 'gpt-right',
                          preflight: true as const,
                          provider: 'codex',
                        },
                  ]
                : direct
                  ? [
                      { id: 'cells', model: 'gpt-right', provider: 'codex' },
                      {
                        id: 'direct',
                        model: 'gpt-right',
                        orchestration: 'direct' as const,
                        provider: 'codex',
                      },
                      {
                        id: 'jobs',
                        model: 'gpt-right',
                        orchestration: 'jobs' as const,
                        provider: 'codex',
                      },
                    ]
                  : alone ||
                      bounded ||
                      cached ||
                      closed ||
                      derived ||
                      failures ||
                      isolated ||
                      midturn ||
                      overcommitted ||
                      packing ||
                      slotGone ||
                      subagent ||
                      budgeted ||
                      searching ||
                      priced ||
                      model !== 'scripted'
                    ? [
                        {
                          id:
                            alone ||
                            bounded ||
                            cached ||
                            closed ||
                            derived ||
                            failures ||
                            isolated ||
                            midturn ||
                            overcommitted ||
                            packing ||
                            slotGone ||
                            subagent ||
                            budgeted ||
                            searching ||
                            priced
                              ? 'right'
                              : 'nanocode',
                          model: subagent ? 'claude-haiku-5-5' : realModel,
                          provider: 'claude',
                          ...(subagent ? { cellYieldMs: 120_000, thinking: 'low' } : {}),
                        },
                      ]
                    : [
                        {
                          ...(gateway
                            ? { id: 'right', model: 'gpt-right', provider: 'codex' as const }
                            : {
                                id: 'right',
                                model: 'claude-haiku-4-5',
                                provider: 'claude' as const,
                              }),
                          ...unhedged,
                        },
                        {
                          ...unhedged,
                          ...(longCell
                            ? {
                                briefFinish: true as const,
                                cellYieldMs: namedYieldMs,
                                finishCheck: true as const,
                                foldFinish: true as const,
                                lowEffortRounds: true as const,
                              }
                            : {}),
                          id: 'wrong',
                          model: 'claude-sonnet-4-6',
                          provider: 'claude',
                        },
                      ]

    const api = client({ token, url })
    const store = blobStore(storeKind === 'r2' ? 'r2' : storeRoot, { token, url })
    const options: Import.Options = {
      cache,
      converter: Converter.create({
        home: Path.join(cache, 'converter'),
        layers: Converter.defaultLayers(Store.defaultCache()),
      }),
      format: disk ? 'disk' : 'dir',
      store,
    }
    async function* cases(): AsyncIterable<Dataset.Case> {
      for (const directory of directories) {
        const item = await Import.readDirectory(directory)
        if (directory.endsWith('large-tests'))
          item.files['tests/large.bin'] = Buffer.alloc(largeTestBytes)
        yield item
      }
    }
    const pinned = (Cpus.allowed(Fs.readFileSync(Cpus.host.status, 'utf8')) ?? []).slice(
      0,
      directories.length - 1,
    )
    if (derived)
      assert.equal(
        spawnSync('taskset', ['-pc', pinned.join(','), String(process.pid)]).status,
        0,
        'the lane pins itself, and so the runner it starts, to one hardware thread fewer than it has rows',
      )
    const importStarted = Date.now()
    const imported = await Import.cases(cases(), options)
    const importMs = Date.now() - importStarted
    if (packing) for (const task of imported.tasks.slice(0, 2)) task.resources.memoryMb = 512
    if (wide) imported.tasks[0]!.resources.cpus = pinned.length + 1
    const meminfo = overcommitted ? Fs.readFileSync('/proc/meminfo', 'utf8') : ''
    const kb = (name: string) =>
      Number(new RegExp('^' + name + ':\\s+(\\d+) kB$', 'm').exec(meminfo)?.[1])
    const admittedMb = 3 * Math.ceil((kb('MemTotal') - kb('MemAvailable')) / 1024)
    if (overcommitted)
      for (const task of imported.tasks) task.resources.memoryMb = Math.floor(admittedMb / 2) + 1
    if (alone) for (const task of imported.tasks) task.resources.memoryMb = 2 ** 30
    const evalName = 'e2e-' + label.replace(/[^a-z0-9.-]/g, '-')
    const { version } = await api.putVersion(evalName, {
      ...Import.local,
      tasks: imported.tasks,
    })
    assert.equal(version.tasks, directories.length)
    assert.equal((await api.evals()).evals[0]!.digest, version.digest)
    assert.deepEqual(
      (await api.eval(evalName + '@' + version.digest.slice(0, 12))).entries.map(
        (entry) => entry.id,
      ),
      directories.map((directory) => Path.basename(directory)).sort(),
    )
    if (disk && scenario === 'tasks') {
      await assert.rejects(
        Import.cases(
          Import.directories([Path.join('test/fixtures', 'broken-environment')]),
          options,
        ),
        /converter failed at build/,
        'an environment that does not build is refused when it is imported',
      )
      const again = await Import.cases(cases(), options)
      assert.ok(
        again.timings.every((timing) => timing.reused),
        'importing again converts nothing',
      )
    }

    const blobOf = (task: Eval.Task) =>
      task.environment.kind === 'disk' ? task.environment.disk : task.environment.files
    const blobFile = (blob: Eval.Blob) =>
      Path.join(storeRoot, 'sha256', blob.digest.slice(0, 2), blob.digest)
    if (failures) {
      const task = imported.tasks.find((candidate) => candidate.id === Path.basename(lost))!
      Fs.rmSync(blobFile(blobOf(task)))
    }
    let kept: string | undefined
    if (scenario === 'disks') {
      const task = imported.tasks[1]!
      assert.equal(task.environment.kind, 'disk')
      kept = Path.join(cache, 'disks', blobOf(task).digest + '.ext4')
      Fs.mkdirSync(Path.join(cache, 'blobs'), { recursive: true })
      Fs.mkdirSync(Path.join(cache, 'disks'), { recursive: true })
      await options.converter.unpack(
        await Store.ensure([store], { blob: blobOf(task), cache }),
        kept,
      )
      Fs.rmSync(Path.join(cache, 'blobs', blobOf(task).digest))
    }

    const first =
      scenario === 'disk' || ending || lapse
        ? await (async () => {
            const probe = await api.create({
              agents: [oracle],
              attempts: 1,
              budget: { modelUsd: 1, sandboxUsd: 0 },
              eval: { name: evalName, version: version.digest },
              limits: { attachSec: 60, claims: 3, leaseSec: 60, setupSec: 600, stepRetries: 3 },
              name: 'e2e-' + label + '-probe',
              sandbox: {
                backend,
                disks: 'remove',
                max: 0,
                network,
                pollMs,
                provider: 'local',
                slots,
                timeoutSec: 3600,
              },
            })
            const runner = attach(probe.id, 'probe')
            const ended = await waitFor(
              'the run that measures a runner of this machine',
              async () => {
                const current = await api.status(probe.id)
                return current['state'] === 'finished' ? current : undefined
              },
            )
            if (runner.child.exitCode === null && runner.child.signalCode === null)
              await new Promise((resolve) => runner.child.once('exit', resolve))
            runners.splice(runners.indexOf(runner), 1)
            assert.equal(
              ended['counts'].passed,
              directories.length,
              'the solutions of the tasks pass on the runner that is measured: ' + summary(ended),
            )
            const marks = (await api.timeline(probe.id)).marks
            const at = (name: string) =>
              Math.min(...marks.filter((mark) => mark.name === name).map((mark) => mark.at))
            const measured = {
              rowSec: (at('attempt.verdict') - ended['createdAt']) / 1000,
              runnerSec: (at('runner.hello') - ended['createdAt']) / 1000,
            }
            console.log(
              scenario +
                ': a runner of this machine says hello ' +
                measured.runnerSec +
                ' s after its run is created and ends a first row after ' +
                measured.rowSec +
                ' s',
            )
            return measured
          })()
        : undefined
    const patienceSec = first ? (ending ? 4 : 5) + Math.ceil(3 * first.runnerSec) : undefined
    const lapseLeaseSec = first ? sandboxLeaseSec + Math.ceil(3 * first.rowSec) : undefined
    const config: Config.Config = {
      agents,
      attempts:
        alone ||
        bounded ||
        branching ||
        cached ||
        closed ||
        derived ||
        direct ||
        failures ||
        midturn ||
        overcommitted ||
        packing ||
        preflighted ||
        slotGone ||
        subagent
          ? 1
          : isolated
            ? slots
            : attempts,
      budget: {
        modelUsd: budgeted || searching || priced ? budgetUsd : 1,
        sandboxUsd: gateway ? 1 : 0,
      },
      eval: { name: evalName, version: version.digest },
      ...(priced
        ? { prices: { [realModel]: listPrice } }
        : installedKind
          ? { prices: { 'gpt-right': listPrice } }
          : {}),
      ...(judged ? { judge: { model: 'claude-haiku-4-5', provider: 'claude' as const } } : {}),
      ...(pacing
        ? { paces: Object.fromEntries(agents.map((agent) => [agent.model, pacePerMin])) }
        : {}),
      ...(planned ? { payer: 'plan' as const } : {}),
      ...(funded ? { key: { topUp: 5 } } : {}),
      limits: {
        ...(bounded || outlasted ? { agentMaxSec: boundSec } : {}),
        attachSec: 60,
        claims: 3,
        leaseSec: noticeSec,
        setupSec:
          scenario === 'disk' || ending
            ? patienceSec!
            : stopped
              ? 5
              : scaling
                ? 30
                : spent
                  ? 15
                  : taken
                    ? 3 * leaseSec
                    : 600,
        stepRetries: failures ? 1 : 3,
        ...(bounded ? { verifierMaxSec: boundSec } : {}),
      },
      name: 'e2e-' + label,
      sandbox: {
        backend,
        disks: scenario === 'disks' || scenario === 'disk' ? 'remove' : 'keep',
        ...(scenario === 'disk' ? { freeDiskMb: 2 ** 40 } : {}),
        ...(gateway
          ? { leaseSec: lapse ? lapseLeaseSec! : measuredLease ? noticeSec : sandboxLeaseSec }
          : {}),
        max: attached || scaling ? 0 : capped || fleet ? 2 : 1,
        ...(packing ? { memoryMb: 768 } : {}),
        network,
        pollMs,
        provider: gateway ? 'gateway' : 'local',
        ...(bundled
          ? {
              runtime: await Runtime.publish(blobStore('r2', { token, url }), {
                cache,
                out: Path.join(out, 'runtime.tgz'),
              }),
            }
          : {}),
        ...(derived ? {} : { ...(isolating ? {} : { cpusPerThread: null }), slots }),
        ...(isolating ? { isolate: true as const } : {}),
        timeoutSec: 3600,
        ...(cached ? { verifierCache: true as const } : {}),
        ...(warm ? { warm: { idleSec: 2 * noticeSec + 2, usd: 1 } } : {}),
      },
    }
    const shortSec =
      Math.min(...imported.tasks.map((task) => Config.rowSec(config.limits, task))) - 1
    if (composed && backend !== 'ns') {
      await assert.rejects(
        api.create(config),
        /has Compose services, which run on ns slots on a private network/,
      )
      await pass()
      return
    }
    if (closed && (backend === 'dir' || network !== 'private')) {
      await assert.rejects(
        api.create(config),
        /closes the network of its agent, which only krun and ns slots on a private network enforce/,
      )
      await pass()
      return
    }
    if (stood) {
      stand('a')
      await standingBy(api)
    }
    let unassigned: { before: number; member: Record<string, any>; seen: number } | undefined
    if (taken) {
      const armed = await fetch(url + '/v1/pool/lose-assign', {
        headers: { authorization: 'Bearer ' + token },
        method: 'POST',
      })
      assert.equal(armed.status, 200, 'the pool of the lane loses the next assign')
      const before = Date.now()
      const lost = await api.create({ ...config, name: config.name + '-lost' })
      const member = await waitFor('a run to take the member and hand it no runner', async () =>
        ((await api.pool())['members'] as Record<string, any>[]).find(
          (candidate) => candidate['run'] === lost.id,
        ),
      )
      unassigned = { before, member, seen: Date.now() }
      await api.cancel(lost.id)
      await waitFor('the run that took the member to end', async () =>
        (await api.status(lost.id))['state'] === 'finished' ? true : undefined,
      )
      assert.deepEqual(
        ((await api.pool())['members'] as Record<string, any>[]).map((candidate) => [
          candidate['id'],
          candidate['state'],
          candidate['run'],
        ]),
        [[member['id'], 'assigned', lost.id]],
        'the member stays with the run that took it, and its runner enrols no other',
      )
    }
    if (planned) {
      for (const [path, method] of [
        ['/v1/plans', 'GET'],
        ['/v1/plans/claude/sign-in', 'POST'],
        ['/v1/plans/claude/complete', 'POST'],
        ['/v1/plans/claude', 'DELETE'],
      ])
        assert.equal(
          (await fetch(url + path, { method })).status,
          401,
          method + ' ' + path + ' needs the token of the operator',
        )
      assert.equal(
        (await fetch(url + '/plans', { headers: { authorization: 'Bearer ' + token } })).status,
        404,
      )
      assert.equal(
        (
          await fetch(url + '/v1/plans/codex/sign-in', {
            headers: { authorization: 'Bearer ' + token },
            method: 'POST',
          })
        ).status,
        501,
        'a ChatGPT plan is not signed in on a Worker without the relay container',
      )
      assert.match(
        (await cli(['plans'])).text,
        /^claude plan: signed_out: sign in with nanoeval plans sign-in claude$/m,
      )
      await assert.rejects(
        api.create(config),
        /payer plan needs a Claude plan signed in on the Worker: Claude is not signed in \(nanoeval plans sign-in claude\)/,
        'a run the plan pays for is refused while no plan is signed in',
      )
      await assert.rejects(
        api.create({
          ...config,
          agents: [{ id: 'cli', model: 'gpt-6-luna', provider: 'codex-cli' }],
        }),
        /payer plan pays for claude agents .*, and cli is codex-cli/,
      )
      const asked = await cli(['plans', 'sign-in', 'claude'])
      const page = /^open (https:\/\/claude\.com\/\S+)$/m.exec(asked.text)?.[1]
      assert.ok(
        page && asked.code === 0,
        'sign-in prints the page of Claude and ends: ' + asked.text,
      )
      const pending = new URL(page).searchParams.get('state')
      assert.match((await cli(['plans'])).text, /^claude plan: a sign-in waits until /m)
      const wrong = await cli(['plans', 'complete', '--code', 'scripted#another'])
      assert.notEqual(wrong.code, 0)
      assert.match(wrong.text, /the code does not belong to this sign-in/)
      const signed = await cli(['plans', 'complete'], 'scripted#' + pending + '\n')
      assert.match(signed.text, /^claude plan: signed in as account scripted-account, /m)
      assert.deepEqual(claudePlan.grants, ['authorization_code'])
    }
    const started = Date.now()
    let scaledAt: number | undefined
    const created = await api.create(config)
    const total = directories.length * agents.length * config.attempts
    assert.equal(created.attempts, total)
    const newest = (await api.runs(1)).runs
    assert.deepEqual(
      newest.map((run) => [run.id, run.name, run.eval, run.counts?.total]),
      [[created.id, config.name, { name: evalName, version: version.digest }, total]],
      'a run is in the list of the deployment once it is created',
    )
    const disks = (guest ? Guest.root + '/cache' : cache) + '/disks'
    if (scenario === 'disk')
      await there(
        'mkdir -p ' +
          disks +
          ' && cd ' +
          disks +
          ' && touch ' +
          seededDisk +
          '.ext4 ' +
          seededDisk +
          '.run-' +
          created.id +
          ' other.ext4 other.run-other',
      )
    if ((capped || fleet || lapse || sooner || scaling) && !mock)
      throw new Error('the ' + scenario + ' scenario runs through the scripted gateway')
    assert.deepEqual(created.eval, { name: evalName, version: version.digest })
    if (ending) {
      const home = Path.join(out, 'runner-late')
      Fs.mkdirSync(home, { recursive: true })
      Fs.writeFileSync(
        Path.join(home, 'runner.json'),
        JSON.stringify(await api.attach(created.id, { leftSec: shortSec })),
        { mode: 0o600 },
      )
      await waitFor('the run to give up the runner that did not report', async () =>
        (
          (await api.status(created.id))['runners'] as { error: string | null; state: string }[]
        ).some((runner) => runner.state === 'lost' && runner.error === 'the runner never reported')
          ? true
          : undefined,
      )
      attach(created.id, 'late')
    } else if (machine) {
      if (disk) attach(created.id, 'a', ['--slot-env', Path.join(out, 'missing.env')])
      else {
        if (process.getuid?.() === 0)
          throw new Error('the machine scenario of directory slots runs without root')
        Fs.mkdirSync(Path.join(out, 'runner-a', 'slots'), { recursive: true })
        Fs.chmodSync(Path.join(out, 'runner-a', 'slots'), 0o555)
        attach(created.id, 'a')
      }
      await waitFor('the run to refuse the runner whose machine brings no slot up', async () =>
        ((await api.status(created.id))['runners'] as { state: string }[]).find(
          (runner) => runner.state === 'refused',
        ),
      )
      attach(created.id, 'b')
    } else if (overcommitted) {
      attach(created.id, 'a', ['--memory-mb', String(admittedMb), '--memory-overcommit'])
    } else if (scaling) {
      const heldSec = 2 * config.limits.setupSec + 5
      await new Promise((resolve) => setTimeout(resolve, heldSec * 1000))
      const waited = await api.status(created.id)
      assert.equal(
        waited['counts'].unclaimed,
        total,
        'a run with no sandboxes and no runner ends no row as unscheduled in ' + heldSec + ' s',
      )
      scaledAt = Date.now()
      const scaled = await api.scale(created.id, {
        ...(scaleAuto ? { auto: true as const } : { max: scaleMax }),
        budgetUsd: 1,
        leaseSec: sandboxLeaseSec,
        provider: 'gateway',
      })
      assert.equal(scaled.max, scaleAuto ? total : scaleMax)
      assert.equal(scaled.waiting, total)
    } else if (attached && !stood) {
      attach(created.id, 'a')
      if (scenario !== 'resume' && !releasing) attach(created.id, 'b')
    }
    const handed = unassigned
      ? await waitFor('the pool to hand the member to the second run', async () => {
          const found = ((await api.pool())['members'] as Record<string, any>[]).find(
            (candidate) => candidate['run'] === created.id,
          )
          if (found) return { at: Date.now(), member: found }
          const current = await api.status(created.id)
          if (current['state'] === 'finished')
            assert.fail(
              'the second run ended with no member of the pool: ' +
                JSON.stringify(current['counts']) +
                ' ' +
                JSON.stringify(
                  (await api.results(created.id)).attempts.map((row) => row.failure?.message),
                ),
            )
          return undefined
        })
      : undefined

    if (cancelled) {
      await waitFor('a hand to be given the long cell of its row', async () =>
        longCells.length ? true : undefined,
      )
      const running = ((await api.status(created.id))['attempts'] as Record<string, any>[]).find(
        (row) => row['agent'] === 'right',
      )!
      const session =
        url + '/sessions/' + (await api.attempt(created.id, running['id'])).claims.at(-1)!.session
      const authorized = { authorization: 'Bearer ' + token }
      const minted = await fetch(session + '/hands', { headers: authorized, method: 'POST' })
      const late = new WebSocket(session.replace(/^http/, 'ws') + '/hands/late', [
        'bearer',
        ((await minted.json()) as { token: string }).token,
        'zstd-stream',
      ])
      await new Promise((resolve, reject) => {
        late.addEventListener('open', resolve)
        late.addEventListener('error', reject)
      })
      const closed = new Promise<CloseEvent>((resolve) => late.addEventListener('close', resolve))
      const events = await fetch(session + '/events?after=0&limit=1', {
        headers: { ...authorized, accept: 'text/event-stream' },
      })
      assert.equal(events.status, 200)
      const followed = (async () => {
        for await (const _ of events.body!);
      })()
      assert.deepEqual(await api.cancel(created.id), { cancelled: true })
      const { code, reason } = await closed
      assert.deepEqual(
        [code, reason],
        [1000, 'session deleted'],
        'a socket that attached and named no hand yet is closed when its session is deleted',
      )
      await assert.doesNotReject(followed, 'the events of a session end when it is deleted')
      const ended = await waitFor('the cancelled run to finish and close its sandbox', async () => {
        const status = await api.status(created.id)
        return status['state'] === 'finished' &&
          (status['sandboxes'] as { state: string }[]).every(
            (sandbox) => sandbox.state === 'closed',
          )
          ? status
          : undefined
      })
      const rows = ended['attempts'] as { agent: string; failure?: Result.Failure; phase: string }[]
      assert.deepEqual(
        rows.filter((row) => row.agent === 'right').map((row) => row.failure?.kind),
        Array.from({ length: attempts * directories.length }, () => 'cancelled'),
        'a row whose turn ran when the run was cancelled ends as cancelled',
      )
      assert.ok(
        rows.every((row) => row.phase === 'done'),
        'a cancelled run leaves no row open',
      )
      await pass()
      return
    }

    const machines = () => [
      ...Krun.machines(sandboxes),
      ...runners.flatMap((runner) => Krun.machines(Path.dirname(runner.home))),
    ]
    const sizes = new Set<string>()
    const sized = new Set(
      imported.tasks.map((task) => Math.ceil(task.resources.cpus) + ' ' + task.resources.memoryMb),
    )
    let status: Record<string, any>
    let restarted = false
    let forgotten = 0
    let activeAt: number | undefined
    let lostAt: number | undefined
    let backAt: number | undefined
    let stoppedAt: number | undefined
    let underAt: number | undefined
    let beside: { id: string } | undefined
    let cappedAt: number | undefined
    const cappedLines: string[] = []
    let cappedRefusals = 0
    let besideStatus: Record<string, any> | undefined
    let besidePool: Record<string, any>[] | undefined
    let endedId: number | undefined
    const members = async () => (await api.pool())['members'] as Record<string, any>[]
    const inspect = async (run: string) => {
      const flying = ((await api.status(run))['attempts'] as Record<string, any>[]).filter(
        (attempt) => attempt['phase'] === 'run',
      )
      const waiting: string[] = []
      for (const row of flying) {
        const read = await cli(['attempt', run, row['id'], 'agent/events.jsonl'])
        assert.equal(read.code, 0, 'the events of a row that runs are read: ' + read.text)
        const types = read.text
          .trim()
          .split('\n')
          .map((line) => {
            const entry = JSON.parse(line) as { event: { event?: { type: string }; type?: string } }
            return entry.event.event?.type ?? entry.event.type
          })
        if (
          (types.at(-1) === 'tool.result' || types.at(-1) === 'tool.call') &&
          !types.includes('result')
        ) {
          waiting.push(row['id'])
          console.log(
            'shared: ' +
              row['id'] +
              ' gave ' +
              types.length +
              ' events while its model request was parked, the last a ' +
              types.at(-1),
          )
        }
      }
      assert.equal(
        waiting.length,
        1,
        'the events of the row whose model request is parked end with its tool call or result',
      )
      const [id] = waiting
      const detail = await api.attempt(run, id!)
      assert.equal(detail['attempt'].phase, 'run')
      assert.equal(detail['result'], null)
      assert.deepEqual(
        detail['artifacts'],
        [
          'agent/events.jsonl',
          'agent/model-requests.jsonl',
          'agent/trajectory.json',
          'agent/turns.jsonl',
        ],
        'a row that runs lists what can be read of it',
      )
      const turns = (await api.artifact(run, id!, 'agent/turns.jsonl'))
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              at_ms: number
              deadline: { at_ms: number; limit_ms: number } | null
              request_id: string
            },
        )
      assert.equal(turns.length, 1, 'a row that runs has the record of the one turn it was sent')
      const limitMs =
        imported.tasks.find((task) => task.name === detail['attempt'].task)!.agent.timeoutSec * 1000
      const deadline = turns[0]!.deadline!
      const claimedAt = (detail['claims'] as { claimedAt: number }[]).at(-1)!.claimedAt
      assert.equal(deadline.limit_ms, limitMs)
      assert.ok(
        deadline.at_ms - limitMs >= claimedAt && deadline.at_ms - limitMs <= turns[0]!.at_ms,
        'the record of the turn names the deadline that was sent with it, counted from when the session of the claimed row was warmed: ' +
          JSON.stringify({ claimedAt, deadline, sentAt: turns[0]!.at_ms }),
      )
      const trajectory = JSON.parse(await api.artifact(run, id!, 'agent/trajectory.json'))
      assert.equal(trajectory.schema_version, 'ATIF-v1.7')
      assert.equal(trajectory.final_metrics.extra.model_calls, 1)
      const requests = (await api.artifact(run, id!, 'agent/model-requests.jsonl'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { status: number })
      assert.deepEqual(
        requests.map((request) => request.status),
        [200],
        'the model requests of a row that runs are the ones that were answered',
      )
      const absent = await cli(['attempt', run, id!, 'verifier/reward.txt'])
      assert.equal(absent.code, 1)
      assert.match(
        absent.text,
        /^nanoeval: the attempt is in the run phase and has no verifier\/reward\.txt yet: it has agent\/events\.jsonl, agent\/model-requests\.jsonl, agent\/trajectory\.json, agent\/turns\.jsonl so far \(\S+ answered 404\)\n$/,
        'what a row that runs does not have yet is refused in one line',
      )
      const unknown = Crypto.randomUUID()
      assert.deepEqual(await cli(['status', unknown]), {
        code: 1,
        text: 'nanoeval: run not found (/v1/runs/' + unknown + ' answered 404)\n',
      })
    }
    const standingAlone = () =>
      waitFor('one member of the runner to stand by alone', async () => {
        const found = await members()
        return found.length === 1 && found[0]!['state'] === 'idle' && found[0]!['holding']
          ? found[0]
          : undefined
      })
    for (;;) {
      status = await api.status(created.id)
      if (status['state'] === 'finished') break
      if (status['counts'].active > 0) activeAt ??= Date.now()
      if (backend === 'krun')
        for (const size of [
          ...Krun.sizes(sandboxes),
          ...runners.flatMap((runner) => Krun.sizes(Path.dirname(runner.home))),
        ])
          sizes.add(size)
      const holding =
        scenario === 'restart' ||
        (status['attempts'] as { phase: string; runner: number | null }[]).some(
          (attempt) =>
            attempt.runner !== null &&
            attempt.runner === runnerId(runners[0]?.home) &&
            !['claimed', 'done', 'unclaimed'].includes(attempt.phase),
        )
      if (
        ['lost', 'restart', 'resume'].includes(scenario) &&
        !restarted &&
        holding &&
        Date.now() - (activeAt ?? Infinity) >= restartAfterMs
      ) {
        restarted = true
        if (scenario === 'restart') {
          await stop(worker, 'SIGKILL')
          worker = await start()
        } else {
          const runner = runners[0]!
          const exited = new Promise((resolve) => runner.child.once('exit', resolve))
          runner.child.kill('SIGKILL')
          await exited
          if (scenario === 'resume') {
            const held = (
              (await api.status(created.id))['attempts'] as { id: string; phase: string }[]
            ).filter((attempt) => !['done', 'unclaimed'].includes(attempt.phase))
            const slot = Fs.readdirSync(Path.join(runner.home, 'slots')).find((name) =>
              held.some((attempt) => name.includes('-' + attempt.id + '-')),
            )
            if (slot) {
              Fs.rmSync(Path.join(runner.home, 'slots', slot, 'row.json'), { force: true })
              forgotten = 1
            }
            runners.shift()
            const output = Fs.openSync(Path.join(out, 'runner-' + runner.name + '.log'), 'a')
            const resumed = spawn(process.execPath, runner.child.spawnargs.slice(1), {
              env: { ...process.env, NANOEVAL_TOKEN: token },
              stdio: ['ignore', output, output],
            })
            Fs.closeSync(output)
            runners.push({ ...runner, child: resumed })
          }
        }
      }
      if (
        stall &&
        !restarted &&
        (status['attempts'] as { phase: string }[]).some((attempt) =>
          ['run', 'verify'].includes(attempt.phase),
        )
      ) {
        restarted = true
        const pids =
          stalled === 'worker'
            ? [-worker.pid!]
            : spawnSync('ps', ['-eo', 'pid=,args='])
                .stdout.toString()
                .split('\n')
                .map((line) => line.trim())
                .filter(
                  (line) => line.includes(' ' + process.execPath + ' ') && / runner /.test(line),
                )
                .map((line) => Number(line.split(' ')[0]))
                .filter((pid) => {
                  try {
                    return Fs.readlinkSync('/proc/' + pid + '/cwd').startsWith(sandboxes)
                  } catch {
                    return false
                  }
                })
        assert.ok(pids.length, 'the ' + stalled + ' to stall was found')
        const stallMs = Number(process.env['NANOEVAL_E2E_STALL_SEC'] ?? 3 * leaseSec) * 1000
        console.log(
          'stall: stopping the ' + stalled + ' (' + pids.join(', ') + ') for ' + stallMs + ' ms',
        )
        for (const pid of pids) process.kill(pid, 'SIGSTOP')
        await new Promise((resolve) => setTimeout(resolve, stallMs))
        for (const pid of pids)
          try {
            process.kill(pid, 'SIGCONT')
          } catch (error) {
            console.log('stall: the ' + stalled + ' ' + pid + ' was gone after the stall: ' + error)
          }
      }
      if (capped && !restarted) {
        const serving = (
          status['sandboxes'] as { handle: string; id: number; runner: number; state: string }[]
        ).find((sandbox) => sandbox.state === 'ready')
        const busy = (
          status['attempts'] as { id: string; phase: string; runner: number | null }[]
        ).find(
          (attempt) =>
            serving !== undefined &&
            attempt.runner === serving.runner &&
            !['claimed', 'done', 'unclaimed'].includes(attempt.phase),
        )?.id
        const idle = status['counts'].active === 0 && status['counts'].unclaimed === 0
        if (
          cappedAt === undefined &&
          busy !== undefined &&
          parked &&
          mock!.capped.length >= 3 &&
          status['opening']
        ) {
          cappedAt = Date.now()
          cappedLines.push(
            summary(status)
              .split('\n')
              .find((line) => line.startsWith('sandboxes: '))!,
          )
          mock!.cap(0)
          mock!.tell(true)
          mock!.crowd(3 * noticeSec)
          cappedRefusals = mock!.capped.length
          endedId = serving!.id
          await mock!.die(serving!.handle)
        } else if (
          cappedAt !== undefined &&
          cappedLines.length === 1 &&
          mock!.capped.length >= cappedRefusals + 2 &&
          status['opening']?.endsAt
        ) {
          cappedLines.push(
            summary(status)
              .split('\n')
              .find((line) => line.startsWith('sandboxes: '))!,
          )
          mock!.hold(1)
          mock!.cap(2)
        } else if (cappedLines.length === 2 && idle) {
          restarted = true
          mock!.release()
        }
      }
      if ((lapse || sooner) && !restarted) {
        const first = [...mock!.sandboxes.values()][0]
        if (sooner && first) {
          mock!.tell(true)
          mock!.lifetime(undefined)
        }
        if (first?.ended) {
          restarted = true
          mock!.release()
        }
      }
      if (scenario === 'runners' && !restarted) {
        const working = new Set(
          (status['attempts'] as { phase: string; runner: number | null }[])
            .filter((attempt) => !['claimed', 'done', 'unclaimed'].includes(attempt.phase))
            .map((attempt) => attempt.runner),
        )
        if (runners.every((runner) => working.has(runnerId(runner.home) ?? null))) {
          restarted = true
          release()
        }
      }
      if (releasing && !restarted) {
        const first = runners[0]!
        const rows = status['attempts'] as { phase: string; runner: number | null }[]
        const held = rows.filter((attempt) => attempt.runner === (runnerId(first.home) ?? null))
        if (
          held.length === Math.min(slots, rows.length) &&
          held.every((attempt) => attempt.phase === 'run') &&
          waiting >= 1
        ) {
          restarted = true
          const exited = new Promise((resolve) => first.child.once('exit', resolve))
          first.child.kill('SIGTERM')
          await exited
          freed = true
          release()
          attach(created.id, 'b')
        }
      }
      if (fleet && !restarted) {
        const first = (
          status['sandboxes'] as { handle: string; id: number; runner: number; state: string }[]
        ).find((sandbox) => sandbox.state === 'ready')
        const busy = (status['attempts'] as { phase: string; runner: number | null }[]).some(
          (attempt) =>
            first !== undefined &&
            attempt.runner === first.runner &&
            !['claimed', 'done', 'unclaimed'].includes(attempt.phase),
        )
        if (busy && parked) {
          restarted = true
          endedId = first!.id
          await mock!.die(first!.handle)
        }
      }
      if (
        turnLost &&
        !restarted &&
        parked &&
        status['counts'].active === 1 &&
        status['counts'].unclaimed === 0
      ) {
        restarted = true
        const objects = Path.join(out, 'state', 'v3', 'do', 'nanoeval-AgentSession')
        await stop(worker, 'SIGKILL')
        assert.ok(
          Fs.readdirSync(objects).some((name) => name.endsWith('.sqlite')),
          'the Worker keeps its session objects where this lane removes them',
        )
        Fs.rmSync(objects, { recursive: true })
        worker = await start()
        lostAt = Date.now()
        release()
      }
      if ((midturn || subagentKill) && !restarted) {
        const kill = midturnKills[subagentKill ? 'cell' : killAt]!
        const marks = subagentKill ? [subagentKill] : kill.marks
        if (
          marks &&
          killDue === undefined &&
          Fs.globSync(Path.join(sandboxes, '**', 'steps.log')).some((file) => {
            const steps = Fs.readFileSync(file, 'utf8')
            return marks.every((mark) => steps.includes(mark))
          })
        )
          killDue = Date.now() + kill.ms
        if (killDue !== undefined && Date.now() >= killDue) {
          restarted = true
          await stop(worker, 'SIGKILL')
          lostAt = Date.now()
          worker = await start()
          backAt = Date.now()
          release()
        }
      }
      if (
        stopped &&
        !restarted &&
        parked &&
        status['counts'].active === 1 &&
        status['counts'].unclaimed === 0 &&
        Date.now() - started > (config.limits.setupSec + 1) * 1000
      ) {
        restarted = true
        const first = runners[0]!
        const exited = new Promise<number | null>((resolve) => first.child.once('exit', resolve))
        stoppedAt = Date.now()
        first.child.kill('SIGTERM')
        assert.equal(await exited, 0, 'a standing runner that is stopped exits 0')
        assert.deepEqual(
          Fs.readdirSync(Path.join(first.home, 'slots')),
          [],
          'a runner that is stopped takes every slot down',
        )
        assert.deepEqual(
          await members(),
          [],
          'a runner that is stopped with a run leaves the pool with every member it had',
        )
        stand('b')
        release()
      }
      if (
        slotGone &&
        !restarted &&
        (status['attempts'] as { phase: string }[]).some((attempt) => attempt.phase === goneIn) &&
        (!underAgent || model === 'oracle' || parked)
      ) {
        underAt ??= Date.now()
        const found = spawnSync('ps', ['-eo', 'pid=,args='])
          .stdout.toString()
          .split('\n')
          .map((line) => line.trim())
          .filter(
            (line) =>
              line.includes(' ' + sandboxes + Path.sep) &&
              line.includes('/rt/krun/nanoeval-krun vm '),
          )
          .map((line) => Number(line.split(' ')[0]))
        if (Date.now() - underAt > 2000 && found.length) {
          restarted = true
          lostAt = Date.now()
          for (const pid of found) process.kill(pid, 'SIGKILL')
        }
      }
      if (shared && parked && !beside)
        beside = await api.create({ ...config, name: config.name + '-beside' })
      if (shared && beside && !restarted) {
        const other = await api.status(beside.id)
        if (other['state'] === 'finished') {
          restarted = true
          besideStatus = other
          assert.equal(status['state'], 'running', 'the first run still has a row in flight')
          await inspect(created.id)
          release()
        } else if (other['counts'].active > 0) {
          const found = await members()
          if (found.length === 3 && (await api.status(beside.id))['state'] === 'running')
            besidePool = found
        }
      }
      if (lostAt !== undefined && status['lostClaims'] > 0) backAt ??= Date.now()
      if (underAgent && backAt !== undefined) release()
      if (Date.now() - started > 20 * 60_000)
        throw new Error('the run did not finish:\n' + summary(status))
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (
      [
        'capped',
        'fleet',
        'forgotten',
        'gone',
        'lapse',
        'lost',
        'midturn',
        'released',
        'restart',
        'resume',
        'runners',
        'shared',
        'sooner',
        'stall',
        'stopped',
      ].includes(scenario)
    )
      assert.ok(restarted, 'the ' + scenario + ' happened during the run')
    if (stall) {
      const claims = (status['attempts'] as { claims: number }[]).map((attempt) => attempt.claims)
      console.log(
        'stall: ' +
          status['lostClaims'] +
          ' claims lost, ' +
          claims.filter((count) => count > 1).length +
          ' of ' +
          claims.length +
          ' rows claimed again',
      )
      assert.equal(status['lostClaims'], 0, 'no claim was lost while the ' + stalled + ' stalled')
      assert.ok(
        claims.every((count) => count === 1),
        'every row was claimed once',
      )
    }
    const wallMs = Date.now() - started
    console.log(summary(status))
    Fs.writeFileSync(Path.join(out, 'status.json'), JSON.stringify(status, null, 2) + '\n')
    if (scaling) {
      const opened = status['sandboxes'] as { id: number; state: string }[]
      const marks = (await api.timeline(created.id)).marks as { at: number; name: string }[]
      const at = (name: string) => marks.filter((mark) => mark.name === name).map((mark) => mark.at)
      const claimed = (
        await Promise.all(
          (status['attempts'] as { id: string }[]).map((row) => api.attempt(created.id, row.id)),
        )
      ).flatMap((attempt) =>
        (attempt.claims as { claimedAt: number }[]).map((claim) => claim.claimedAt),
      )
      const errored = (status['attempts'] as { outcome: string }[]).filter(
        (row) => row.outcome === 'errored',
      ).length
      const since = (time: number) => ((time - scaledAt!) / 1000).toFixed(1)
      console.log(
        'scale: ' +
          opened.length +
          ' sandboxes, created at +' +
          at('sandbox.create').map(since).join(' +') +
          ' s, runners ready at +' +
          at('runner.hello').map(since).join(' +') +
          ' s, first claim +' +
          since(Math.min(...claimed)) +
          ' s, last claim +' +
          since(Math.max(...claimed)) +
          ' s, done +' +
          since(Date.now()) +
          ' s after the scale, ' +
          errored +
          ' errored, ' +
          (claimed.length - total) +
          ' claims lost',
      )
      const started = opened.filter((sandbox) => sandbox.state !== 'failed').length
      const most = scaleAuto ? total : scaleMax
      assert.ok(started >= 1 && started <= most, 'the run starts at most ' + most + ' sandboxes')
      if (scaleAuto)
        assert.ok(
          at('fleet.wave').length >= 1,
          'a run scaled with --max opens its sandboxes in waves',
        )
      assert.equal(errored, 0, 'no row of a scaled run errored')
      assert.ok(
        opened.every((sandbox) => sandbox.state === 'failed' || sandbox.state === 'closed'),
        'every sandbox the scaled run started is closed when it finishes',
      )
    }
    if (turnLost) {
      const after = (at: number | undefined) => (at === undefined ? 'never' : at - lostAt! + ' ms')
      console.log(
        'forgotten: the row went back ' +
          after(backAt) +
          ' after the Worker answered again, and the run finished after ' +
          after(Date.now()),
      )
      assert.ok(
        Date.now() - lostAt! < leaseSec * 1000,
        'a row whose session lost its turn does not wait for a lease to end',
      )
    }
    const listed = (await api.runs()).runs
    console.log(runsTable(listed))
    assert.deepEqual(
      listed
        .filter((run) => run.id === created.id)
        .map((run) => [run.state, run.counts, run.finishedAt]),
      [['finished', status['counts'], status['finishedAt']]],
      'the list has the run with the counts and the end its status has',
    )
    const { files } = await exportJob(api, { out: Path.join(out, 'harbor'), run: created.id })
    const details: Record<string, any>[] = []
    for (const attempt of status['attempts'] as { id: string }[])
      details.push(await api.attempt(created.id, attempt.id))
    for (const detail of details) {
      const artifacts = detail['artifacts'] as string[]
      if (
        !['claude', 'codex'].includes(detail['result']?.agent.provider) ||
        !artifacts.includes('agent/model-requests.jsonl')
      )
        continue
      const read = (name: string) => api.artifact(created.id, detail['attempt'].id, name)
      const answered = (await read('agent/model-requests.jsonl'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter(
          (entry) =>
            entry.claim === detail['attempt'].claims &&
            entry.status === 200 &&
            entry.usage &&
            !entry.path.startsWith('judge/'),
        )
      if (!answered.length) continue
      const usage = detail['result'].usage
      assert.ok(
        usage?.modelCalls >= 1 && usage.inputTokens > 0,
        'an attempt whose session called a model has its calls and tokens: ' +
          JSON.stringify(usage),
      )
      const trajectories: Atif.Trajectory[] = []
      for (const name of artifacts.filter((name) =>
        /^agent\/((branch|verifier)-[0-9]+\/)?trajectory\.json$/.test(name),
      ))
        trajectories.push(JSON.parse(await read(name)) as Atif.Trajectory)
      const every = (all: Atif.Trajectory): Atif.Step[] => [
        ...all.steps,
        ...(all.subagent_trajectories ?? []).flatMap(every),
      ]
      const steps = trajectories.flatMap(every).filter((step) => step.source === 'agent')
      assert.equal(
        steps.length,
        usage.modelCalls,
        'one agent step for each model call, of the session, of its subagents and of every branch',
      )
      assert.ok(
        steps.every((step) => step.metrics),
        'every agent step has the tokens of its model call',
      )
      assert.equal(
        trajectories.reduce((all, one) => all + one.final_metrics.extra.model_calls, 0),
        usage.modelCalls,
      )
      if (scenario === 'tasks' || branching || midturn || subagent) {
        const sum = (field: string) =>
          answered.reduce((all: number, entry) => all + entry.usage[field], 0)
        assert.deepEqual(
          [usage.modelCalls, usage.inputTokens, usage.outputTokens, usage.cachedTokens],
          [answered.length, sum('inputTokens'), sum('outputTokens'), sum('cachedTokens')],
          'the tokens of a session are those of the responses its model endpoint answered',
        )
      }
    }
    if (firstByteMs > 0)
      assert.equal(
        scriptedCalls,
        details.reduce((all, detail) => all + (detail['result']?.usage?.modelCalls ?? 0), 0),
        'the model endpoint gets one request for each model call when its first byte is ' +
          firstByteMs +
          ' ms late',
      )
    assert.ok(
      !jobMentions.includes('claude') && (codexExecs.length === 0 || jobMentions.includes('codex')),
      'the job tools reach the model of a codex session, as nanocode exec declares them, and never a claude one: ' +
        JSON.stringify(jobMentions),
    )
    if (codexExecs.length > 0) {
      const claudeTools = ['Bash', 'Edit', 'Read', 'TaskOutput', 'TaskStop', 'Write']
      assert.ok(
        codexCells.length > 0 &&
          codexCells.every(
            (cell) =>
              cell?.includes('exec_command') && !cell.some((name) => claudeTools.includes(name)),
          ),
        'a codex session sees the hand tools codex-cli has and none of the Claude Code hand tools: ' +
          JSON.stringify(codexCells),
      )
      assert.ok(
        codexExecs.every(
          (exec) =>
            exec?.includes('### `exec_command`') &&
            !claudeTools.some((name) => exec.includes('### `' + name + '`')),
        ),
        'the exec tool of a codex session declares none of the Claude Code hand tools',
      )
      assert.ok(
        codexInputs.every((input) => !input.includes('query pwd')),
        'a codex session gets no hand placement block in its AGENTS.md instructions, as codex-cli sends none',
      )
      assert.ok(
        codexInputs.every((input) => input.includes('<shell>bash</shell>')),
        'the environment_context of a codex session on a hand reports the shell of exec_command, bash',
      )
    }
    if (longCell) {
      assert.deepEqual(
        longCells.flatMap(
          (request) => /Script (completed|running)/.exec(request.received)?.[1] ?? [],
        ),
        Array.from({ length: attempts }, () => 'completed'),
        'a cell that runs ' +
          longCellSec +
          ' s ends in the exec that started it, and its model asks for no wait',
      )
      assert.ok(
        longCells.every((request) =>
          request.exec?.includes('still running. Defaults to ' + cellYieldMs + ' ms.'),
        ),
        'the exec tool tells the model that a cell yields after the ' +
          cellYieldMs +
          ' ms of CELL_YIELD_MS',
      )
      assert.ok(
        namedCells.length > 0 &&
          namedCells.every(
            (request) =>
              request.exec?.includes('still running. Defaults to ' + namedYieldMs + ' ms.') &&
              !request.exec.includes('still running. Defaults to ' + cellYieldMs + ' ms.'),
          ),
        'the exec tool of the agent that names cellYieldMs tells its model that a cell yields after its ' +
          namedYieldMs +
          ' ms, beside the agent of the same run that is told the ' +
          cellYieldMs +
          ' ms of CELL_YIELD_MS: ' +
          JSON.stringify(namedCells.map((request) => / (\d+) ms/.exec(request.exec ?? '')?.[1])),
      )
      assert.ok(
        longCells.every(
          (request) =>
            !request.exec?.includes('still running. Defaults to ' + namedYieldMs + ' ms.'),
        ),
        'the agent that names no cellYieldMs is not told the yield time of the one that does',
      )
      assert.deepEqual(
        namedCells.flatMap(
          (request) => /Script (completed|running)/.exec(request.received)?.[1] ?? [],
        ),
        Array.from({ length: attempts }, () => 'running'),
        'a cell that runs ' +
          namedCellSec +
          ' s goes back to the model of the agent that names a cellYieldMs of ' +
          namedYieldMs +
          ' ms as running, in the run whose cell of ' +
          longCellSec +
          ' s ends in its exec',
      )
      const folded = 'Before your final message, check the work'
      const brief = 'reply with one line that says the task is done'
      assert.ok(
        namedCells.some((request) => request.received.includes(folded)) &&
          namedCells.some((request) => request.received.includes(brief)),
        'the model of the agent that names fold_finish and brief_finish gets the finish checklist with its prompt, and a finish check that asks for one line',
      )
      assert.ok(
        longCells.every(
          (request) => !request.received.includes(folded) && !request.received.includes(brief),
        ),
        'the model of the agent that names neither gets no checklist with its prompt, and a finish check that asks for its final message',
      )
      for (const detail of details) {
        const turns = (await api.artifact(created.id, detail['attempt'].id, 'agent/turns.jsonl'))
          .trim()
          .split('\n')
          .map(
            (line) =>
              JSON.parse(line) as {
                brief_finish?: true
                cell_yield_ms?: number
                fold_finish?: true
                low_effort_rounds?: true
              },
          )
        assert.deepEqual(
          turns.map((turn) => turn.cell_yield_ms),
          turns.map(() => (detail['attempt'].agent === 'wrong' ? namedYieldMs : undefined)),
          'the record of the turns of a row names the cellYieldMs of its agent, and none where the agent names none',
        )
        assert.deepEqual(
          turns.map((turn) => [turn.brief_finish, turn.fold_finish, turn.low_effort_rounds]),
          turns.map(() =>
            detail['attempt'].agent === 'wrong'
              ? [true, true, true]
              : [undefined, undefined, undefined],
          ),
          'the record of the turns of a row names brief_finish, fold_finish and low_effort_rounds where its agent does',
        )
        assert.ok(turns.length > 0)
      }
    }
    const edges = details
      .filter((detail) => detail['result'].sandbox !== null)
      .flatMap((detail) => [
        [detail['result'].startedAt as number, 1],
        [detail['result'].finishedAt as number, -1],
      ])
      .sort((left, right) => left[0]! - right[0]! || left[1]! - right[1]!)
    let peak = 0
    for (let index = 0, running = 0; index < edges.length; index++) {
      running += edges[index]![1]!
      peak = Math.max(peak, running)
    }

    assert.deepEqual(status['eval'], { name: evalName, version: version.digest })
    if (attached) {
      for (const runner of stood ? [] : runners) {
        if (runner.child.exitCode === null && runner.child.signalCode === null)
          await new Promise((resolve) => runner.child.once('exit', resolve))
      }
      if (scenario === 'lost') destroy(runners[0]!.home)
      assert.equal(status['sandboxes'].length, 0, 'attached runners need no sandbox')
      const finishedBy = new Set(
        (status['attempts'] as { runner: number }[]).map((attempt) => attempt.runner),
      )
      if (scenario === 'runners')
        assert.equal(finishedBy.size, 2, 'both runners finished rows of the run')
      if (releasing) {
        const survivor = runnerId(runners[1]!.home)
        const rows = status['attempts'] as {
          agent: string
          claims: number
          id: string
          outcome: string
          runner: number
        }[]
        const given = rows.filter((row) => row.claims === 2)
        assert.equal(
          given.length,
          Math.min(slots, rows.length),
          'every row of the stopped runner was claimed again',
        )
        assert.equal(status['lostClaims'], given.length)
        for (const row of rows) {
          assert.equal(row.runner, survivor, 'every row ended on the runner that stayed')
          assert.equal(
            row.outcome,
            row.agent === 'wrong' ? 'failed' : 'passed',
            'a row that a stopped runner gave back runs again',
          )
          const detail = await api.attempt(created.id, row.id)
          assert.equal(detail['result'].failure, undefined)
          assert.notEqual(detail['result'].sandbox, null)
          assert.ok(
            detail['result'].usage.modelCalls >= 1,
            'the agent of the last claim asked its model',
          )
          assert.deepEqual(
            detail['claims'].map((claim: { ending: string }) => claim.ending),
            given.includes(row) ? ['released', 'finished'] : ['finished'],
          )
          assert.equal(
            detail['result'].session,
            created.id + '-' + row.id + '-' + row.claims,
            'the result of a row is of the session of its last claim',
          )
          assert.ok(
            detail['result'].timing.agentExecution.finishedAt >
              detail['result'].timing.agentExecution.startedAt,
            'and of an agent that the last claim ran',
          )
        }
      }
      if (scenario === 'lost') {
        assert.ok(status['lostClaims'] >= 1, 'the lease of the killed runner expired')
        assert.ok(
          (status['attempts'] as { claims: number }[]).some((attempt) => attempt.claims === 2),
          'a row of the killed runner was claimed again',
        )
        const survivor = { id: runnerId(runners[1]!.home) }
        assert.equal(
          (await api.status(created.id))['runners'].find(
            (runner: { id: number }) => runner.id === survivor.id,
          ).state,
          'left',
          'the other runner finished the run and left',
        )
        for (const attempt of status['attempts'] as {
          claims: number
          id: string
          runner: number
        }[])
          if (attempt.claims === 2) {
            assert.equal(attempt.runner, survivor.id)
            const detail = await api.attempt(created.id, attempt.id)
            assert.deepEqual(
              detail['claims'].map((claim: { ending: string }) => claim.ending),
              ['expired', 'finished'],
            )
            assert.match(
              detail['claims'][0].error,
              new RegExp(
                '^the lease of the attempt ran out: runner \\d+ sent no word of it for the ' +
                  leaseSec +
                  ' s that a lease lasts$',
              ),
              'the claim says why it ended',
            )
          }
        assert.match(
          summary(status),
          /\nclaims lost: \d+, and what their model calls cost is in the spend of the run and in the cost of no agent; the last, claim 1 of a\d+ on runner \d+, expired in the \w+ phase: the lease of the attempt ran out: /,
          'the status of the run says how many claims were lost and why the last one ended',
        )
      }
      if (machine) {
        const [broken, healthy] = runners.map((runner) => ({
          code: runner.child.exitCode,
          id: runnerId(runner.home),
          log: Fs.readFileSync(Path.join(out, 'runner-' + runner.name + '.log'), 'utf8'),
        }))
        const shown = (status['runners'] as Record<string, any>[]).find(
          (runner) => runner['id'] === broken!.id,
        )!
        assert.equal(shown['state'], 'refused')
        assert.match(shown['error'], /^the machine could not bring a slot up: /)
        assert.ok(
          summary(status).includes(
            'runner ' + broken!.id + ' (refused): the machine could not bring a slot up: ',
          ),
          'the status of the run names the runner and what its machine said',
        )
        assert.ok(
          (await api.timeline(created.id)).marks.some(
            (mark) => mark.name === 'runner.fault' && mark.runner === broken!.id,
          ),
          'the timeline of the run says when the machine of the runner failed',
        )
        const rows = status['attempts'] as { claims: number; id: string; runner: number }[]
        const given = rows.filter((row) => row.claims === 2)
        assert.ok(given.length >= 1, 'the runner of the broken machine claimed a row')
        assert.ok(
          given.length <= slots,
          'a runner claims no more rows than it has slots before its machine fails the first',
        )
        assert.equal(status['lostClaims'], given.length)
        for (const row of rows) {
          assert.equal(row.runner, healthy!.id, 'every row ended on the other runner')
          assert.deepEqual(
            (await api.attempt(created.id, row.id))['claims'].map(
              (claim: { ending: string; runner: number }) => [claim.runner, claim.ending],
            ),
            given.includes(row)
              ? [
                  [broken!.id, 'released'],
                  [healthy!.id, 'finished'],
                ]
              : [[healthy!.id, 'finished']],
          )
        }
        assert.equal(broken!.code, 1, 'the runner of the broken machine says so when it exits')
        assert.match(broken!.log, /^nanoeval: the machine could not bring a slot up: /m)
        assert.match(broken!.log, / goes back to the run and this runner claims no more rows: /)
        assert.equal(healthy!.code, 0)
        if (disk) assert.match(shown['error'], /NANOEVAL_SLOT_ENV is not a file/)
      }
      if (scenario === 'resume') {
        assert.equal(
          status['lostClaims'],
          forgotten,
          'a runner that comes back keeps the rows it saved and gives back the one it did not',
        )
        assert.ok(wallMs < leaseSec * 1000, 'no row waited for its lease to end')
        for (const attempt of status['attempts'] as { claims: number; id: string }[])
          if (attempt.claims === 2)
            assert.deepEqual(
              (await api.attempt(created.id, attempt.id))['claims'].map(
                (claim: { ending: string }) => claim.ending,
              ),
              ['released', 'finished'],
            )
      }
    } else if (lapse) {
      const rows = (
        status['sandboxes'] as { error: string | null; runner: number | null; state: string }[]
      ).slice(1)
      assert.ok(rows.length >= 2, 'a sandbox whose lease ended was replaced by another')
      const worked = rows.filter((row) =>
        (status['attempts'] as { runner: number | null }[]).some(
          (attempt) => attempt.runner !== null && attempt.runner === row.runner,
        ),
      )
      console.log(
        'lapse: ' +
          worked.length +
          ' of ' +
          rows.length +
          ' sandboxes finished rows, on leases of ' +
          config.sandbox.leaseSec +
          ' s',
      )
      assert.ok(
        worked.length >= 2,
        'the rows that a sandbox left when its lease ended were finished on another',
      )
      for (const row of rows) assert.equal(row.state, 'closed')
      for (const row of rows.slice(0, -1))
        assert.match(
          row.error!,
          /the gateway answered 502 to an unpaid renew instead of its price: /,
          'a sandbox that is sold no renewal says so, and is used until its lease ends',
        )
    } else if (sooner) {
      const rows = status['sandboxes'] as {
        error: string | null
        expiresAt: number
        handle: string
        paidUntil: number
        state: string
      }[]
      assert.equal(status['counts'].errored, 0, 'no row ended as an error: ' + summary(status))
      const first = rows[1]!
      const leased = mock!.sandboxes.get(first.handle)!
      assert.equal(
        mock!.log.filter((entry) => entry.refused === 409).length,
        1,
        'the renewal that would pass the end of the sandbox was asked once, not with every tick',
      )
      assert.equal(first.expiresAt, leased.endsAt, 'the run takes the end that the refusal names')
      assert.ok(
        leased.endsAt - first.paidUntil < 1000 && leased.paidUntil === first.paidUntil,
        'and renews the lease up to it',
      )
      assert.equal(first.state, 'closed', 'the sandbox is kept to its end, not failed')
      assert.equal(first.error, 'its lease runs to the end of the lifetime it was created with')
      assert.deepEqual(
        rows.map((row) => row.state),
        ['failed', 'closed', 'closed'],
        'the sandbox that ended while its runner started is no sandbox that failed, and one more worked the run',
      )
      assert.equal(status['lostClaims'], 0)
    } else if (capped) {
      const rows = status['sandboxes'] as {
        error: string | null
        expiresAt: number
        handle: string
        id: number
        runner: number | null
        state: string
      }[]
      assert.equal(status['counts'].errored, 0, 'no row ended as an error: ' + summary(status))
      assert.match(rows[0]!.error!, /the gateway refused create with 503: /)
      const ended = rows.find((row) => row.id === endedId)!
      assert.equal(ended.state, 'failed', 'the sandbox that its provider ended is failed')
      assert.match(ended.error!, /the runner stopped answering|refused renew with 404: /)
      const refusals = rows.filter((row) => /refused create with 429: /.test(row.error ?? ''))
      assert.ok(refusals.length >= 4, 'creates were refused for the cap before and after')
      const unpriced = rows.filter((row) =>
        /answered 429 to an unpaid create instead of its price: /.test(row.error ?? ''),
      )
      assert.equal(unpriced.length, 1, 'one create was refused before it was priced')
      assert.equal(refusals.length + unpriced.length, mock!.capped.length)
      const kept = mock!.log.filter((entry) => entry.kept)
      assert.equal(
        kept.length,
        refusals.length,
        'the provider kept the price of every create it was paid for and refused, whether the gateway said so or not',
      )
      assert.deepEqual(mock!.early, [], 'no create was asked sooner than the gateway said')
      assert.equal(
        (status['payments'] as { detail: string; usd: number }[]).filter(
          (payment) =>
            payment.usd === 0 &&
            (JSON.parse(payment.detail) as { description: string }).description.startsWith(
              'compute.create refused with 429, of which the provider kept $',
            ),
        ).length,
        kept.length,
        'a create that the provider was paid for and then refused stays in the spend of the run',
      )
      const opened = rows.filter((row) => row.id > ended.id && row.state === 'closed')
      assert.equal(opened.length, 2, 'two more sandboxes were opened once the cap allowed them')
      const openedAt = new Map(
        (await api.timeline(created.id)).marks
          .filter((mark) => mark.name === 'sandbox.create')
          .map((mark) => [mark.sandbox!, mark.at]),
      )
      const earlier = refusals.filter((row) => openedAt.get(row.id)! < cappedAt!)
      assert.ok(earlier.length >= 3)
      const later = refusals.find((row) => row.id > unpriced[0]!.id)!
      const named = Number(/asks it again in (\d+) s/.exec(unpriced[0]!.error!)![1])
      assert.ok(
        named > noticeSec,
        'the pause the gateway named is longer than the notice of the run',
      )
      assert.ok(
        openedAt.get(later.id)! - openedAt.get(unpriced[0]!.id)! >= named * 1000,
        'a refusal that says when to ask again is asked again no sooner, with no sandbox left too',
      )
      assert.ok(
        ended.expiresAt <= mock!.sandboxes.get(ended.handle)!.expiresAt,
        'a sandbox ends no later than the gateway answered',
      )
      for (const row of opened) {
        const leased = mock!.sandboxes.get(row.handle)!
        assert.equal(
          row.expiresAt,
          leased.expiresAt,
          'a sandbox ends when the gateway answers, where that is sooner than the run asked',
        )
        assert.ok(leased.expiresAt < openedAt.get(row.id)! + config.sandbox.timeoutSec! * 1000)
      }
      assert.ok(
        openedAt.get(earlier[1]!.id)! - openedAt.get(earlier[0]!.id)! < noticeSec * 1000,
        'the first refusal is asked again at once',
      )
      assert.ok(
        openedAt.get(earlier[2]!.id)! - openedAt.get(earlier[1]!.id)! >= noticeSec * 1000,
        'the second refusal in a row is asked again after the notice of the run, not with every tick',
      )
      assert.match(
        cappedLines[0]!,
        /^sandboxes: 1 open; another could not be opened \d+ times since \+\d+ s, and is asked for again at \+\d+ s: Gateway\.RefusedError: the gateway refused create with 429: /,
        'while a sandbox works, the status says that another is refused and when it is asked for again',
      )
      assert.match(
        cappedLines[1]!,
        /^sandboxes: none open; one could not be opened \d+ times since \+\d+ s, and is asked for again at \+\d+ s; the rows that wait end as errors at \+\d+ s unless one starts: Gateway\.(RefusedError: the gateway refused create with 429|UnpricedError: the gateway answered 429 to an unpaid create instead of its price): /,
        'with no sandbox left, the status says until when the rows wait',
      )
      assert.equal(status['opening'], null)
      assert.ok(status['lostClaims'] >= 1, 'the row of the sandbox that was ended lost its claim')
      const again = (status['attempts'] as { claims: number; runner: number }[]).filter(
        (attempt) => attempt.claims === 2,
      )
      assert.ok(again.length >= 1, 'the row of the sandbox that was ended was claimed again')
      for (const attempt of again) assert.notEqual(attempt.runner, ended.runner)
      const late = opened.at(-1)!
      assert.ok(
        !(status['attempts'] as { runner: number }[]).some(
          (attempt) => attempt.runner === late.runner,
        ),
        'the sandbox whose runner started after the last row ended ran no row',
      )
      assert.equal(
        (status['runners'] as { id: number; state: string }[]).find(
          (runner) => runner.id === late.runner,
        )!.state,
        'left',
        'and is closed when its runner leaves, not kept until the setup limit',
      )
      assert.ok(wallMs < config.limits.setupSec * 1000)
    } else if (fleet) {
      const rows = status['sandboxes'] as {
        error: string | null
        id: number
        runner: number
        state: string
      }[]
      assert.match(rows[0]!.error!, /the gateway refused create with 503: /)
      const died = rows.find((row) => row.id === endedId)!
      assert.equal(died.state, 'failed', 'the sandbox that died is failed, not waited for')
      assert.match(died.error!, /the runner stopped answering|refused renew with 404: /)
      const others = rows.slice(1).filter((row) => row !== died)
      assert.ok(others.length >= 1, 'another sandbox worked the run')
      for (const row of others) assert.equal(row.state, 'closed')
      assert.ok(status['lostClaims'] >= 1, 'the rows of the sandbox that died lost their claims')
      const again = (status['attempts'] as { claims: number; runner: number }[]).filter(
        (attempt) => attempt.claims === 2,
      )
      assert.ok(again.length >= 1, 'a row of the sandbox that died was claimed again')
      for (const attempt of again)
        assert.notEqual(
          attempt.runner,
          died.runner,
          'a row that was claimed again ends on another runner',
        )
    } else if (!scaling) {
      const opened = (status['sandboxes'] as { state: string }[]).filter(
        (sandbox) => sandbox.state !== 'failed',
      )
      assert.equal(opened.length, 1, 'every attempt shares one sandbox')
      if (slowStart)
        assert.ok(
          (await api.timeline(created.id)).marks.some(
            (mark) =>
              mark.name === 'sandbox.exec' && (mark.ms ?? 0) >= config.sandbox.leaseSec! * 1000,
          ),
          'its runner took longer to start than a lease lasts, and the lease was renewed meanwhile',
        )
      assert.equal(status['sandboxes'].length, gateway ? 2 : 1)
      const sandbox = status['sandboxes'].at(-1)
      assert.equal(sandbox.state, warm ? 'kept' : 'closed')
      assert.equal(sandbox.capabilities.ca_bundle, caBundle !== undefined)
      assert.equal(sandbox.capabilities.slot_env, true)
      assert.equal(sandbox.capabilities.slot_forward, forward !== undefined)
      assert.equal(sandbox.capabilities.network, network)
    }
    if (backend === 'krun') {
      assert.deepEqual(Network.relays(sandboxes), [], 'no relay outlives the run')
      for (const runner of runners)
        assert.deepEqual(
          Network.relays(Path.dirname(runner.home)),
          [],
          'no relay outlives a runner',
        )
      assert.deepEqual(machines(), [], 'no microVM outlives the run')
      if (scenario !== 'restart' && scenario !== 'disk') {
        assert.ok(sizes.size > 0, 'microVMs were seen while the run was active')
        for (const size of sizes)
          assert.ok(sized.has(size), 'a microVM ran with ' + size + ' vCPUs and MiB')
      }
    }
    if (backend === 'ns' && !warm)
      assert.equal(
        (
          await there(
            "ps -eo args= | grep -F '" +
              sandboxes +
              "/' | grep -E '^(unshare|[^ ]*nanoeval-net host) ' || true",
          )
        ).trim(),
        '',
        'no slot and no relay outlives the run',
      )
    assert.equal(
      (await there('ls -A ' + sandboxes)).split('\n').filter(Boolean).length,
      warm ? 1 : 0,
      'no sandbox directory outlives the run, unless the run keeps its sandbox warm',
    )

    if (loginLane) {
      const kinds = Object.keys(loginFiles).sort() as Login.Kind[]
      const finished = (run: string) =>
        waitFor('the run ' + run + ' to finish', async () => {
          const current = await api.status(run)
          return current['state'] === 'finished' ? current : undefined
        })
      const lines = () =>
        Fs.readFileSync(Path.join(out, 'login.log'), 'utf8').split('\n').filter(Boolean)
      assert.deepEqual(
        [status['counts'].passed, status['counts'].failed, status['counts'].errored],
        [total / 2, total / 2, 0],
        'no attempt saw the token that ended or the one the provider rejected',
      )
      assert.deepEqual(await api.routes(), {
        claude: { payer: 'login' },
        codex: installed ? { payer: 'login', through: 'relay' } : null,
      })
      for (const kind of kinds) {
        const state = scriptedLogins[kind]
        const grants = kind === 'claude' ? 2 : 1
        assert.equal(
          state.grants,
          grants,
          kind === 'claude'
            ? 'a token that ended is refreshed before a request, and one that Claude rejects once'
            : 'a token that ChatGPT rejects is refreshed once, whichever attempts held it',
        )
        assert.deepEqual(
          state.asked,
          state.issued.filter((_, index) => index % 2 === 1).slice(0, grants),
          'each refresh token is sent once, and the one of the last answer next',
        )
        assert.ok(state.rejected >= 1, 'the scripted provider rejected a token of ' + kind)
        assert.ok(state.paid >= (installed ? total / 2 : 2 * total))
        const path = loginFiles[kind]!
        const text = Fs.readFileSync(path, 'utf8')
        const file = JSON.parse(text)
        assert.equal(Fs.statSync(path).mode & 0o777, 0o600)
        assert.ok(
          Fs.readdirSync(Path.dirname(path)).every((name) => !name.endsWith('.tmp')),
          'no staged file is left beside the login',
        )
        if (kind === 'codex') {
          assert.equal(text, JSON.stringify(file, null, 2), 'the file keeps the format of Codex')
          assert.deepEqual(Object.keys(file), [
            'auth_mode',
            'OPENAI_API_KEY',
            'tokens',
            'last_refresh',
          ])
          assert.deepEqual(
            [file.tokens.access_token, file.tokens.refresh_token, file.tokens.account_id],
            [state.access, state.refresh, scriptedAccount],
          )
          assert.ok(Date.parse(file.last_refresh) >= started)
        } else {
          assert.equal(text, JSON.stringify(file), 'the file keeps the format it had')
          assert.deepEqual(
            [file.claudeAiOauth.accessToken, file.claudeAiOauth.refreshToken],
            [state.access, state.refresh],
          )
          assert.ok(file.claudeAiOauth.expiresAt > Date.now())
          assert.deepEqual(
            [file.claudeAiOauth.subscriptionType, file.mcpOAuth],
            ['max', { kept: true }],
            'what the refresh does not answer stays in the file',
          )
        }
        assert.equal(
          lines().filter((line) => line.startsWith('refreshed: the ' + Login.tools[kind].name))
            .length,
          grants,
        )
      }
      if (!installed) {
        const requests: Record<string, any>[] = []
        for (const detail of details)
          for (const line of (
            await api.artifact(created.id, detail['attempt'].id, 'agent/model-requests.jsonl')
          )
            .trim()
            .split('\n'))
            requests.push(JSON.parse(line))
        assert.ok(
          requests.some((request) => request['status'] === 401),
          'the request that Claude rejected is in the record of its attempt',
        )
      }

      for (const kind of kinds) {
        scriptedLogins[kind].access = undefined
        scriptedLogins[kind].down = true
      }
      const second = await api.create({ ...config, name: config.name + '-signed-out' })
      const lost = await finished(second.id)
      console.log(summary(lost))
      const rows = lost['attempts'] as Record<string, any>[]
      const signedOut =
        /the (Claude|ChatGPT) login of \S+ is signed out: its refresh was refused with 400 \(invalid_grant\)\. Sign in again with (claude auth login|codex login)/
      for (const row of rows) {
        assert.equal(row['outcome'], 'errored')
        assert.equal(row['failure'].kind, 'environment', row['failure'].message)
        assert.match(row['failure'].message, signedOut)
      }
      const waiting = rows.filter((row) => row['claims'] === 0)
      assert.ok(waiting.length >= 1, 'no row is claimed once a login is signed out')
      for (const row of waiting)
        assert.match(
          row['failure'].message,
          /^no row is started after a model request that the plan could not pay for: the /,
        )
      assert.equal(lost['refused'].plan, true)
      for (const kind of kinds) {
        const refused = lines().filter(
          (line) => line.startsWith('the ' + Login.tools[kind].name) && signedOut.test(line),
        )
        assert.ok(refused.length <= 1, 'a login that is signed out says so once')
        assert.ok(
          scriptedLogins[kind].asked.length <= (kind === 'claude' ? 3 : 2),
          'a login whose refresh was refused is not asked for again',
        )
      }
      assert.ok(lines().some((line) => signedOut.test(line)))

      for (const kind of kinds)
        loginFile(kind, { directory: Path.dirname(loginFiles[kind]!), signedIn: true })
      const asked = kinds.map((kind) => scriptedLogins[kind].asked.length)
      const third = await api.create({ ...config, name: config.name + '-signed-in' })
      const back = await finished(third.id)
      assert.deepEqual(
        back['counts'],
        status['counts'],
        'a login that was signed in again is used without a restart of the Worker',
      )
      assert.deepEqual(
        kinds.map((kind) => scriptedLogins[kind].asked.length),
        asked,
        'a token that ends later is not refreshed',
      )

      for (const kind of kinds) scriptedLogins[kind].rejecting = true
      const fourth = await api.create({ ...config, name: config.name + '-rejected' })
      const rejected = await finished(fourth.id)
      for (const kind of kinds) scriptedLogins[kind].rejecting = false
      console.log(summary(rejected))
      assert.equal(rejected['refused'], null, 'a login that is rejected does not stop the run')
      for (const row of rejected['attempts'] as Record<string, any>[]) {
        assert.equal(row['outcome'], 'errored')
        assert.equal(row['failure'].kind, 'environment', row['failure'].message)
        assert.ok(row['failure'].message.startsWith(Retry.rejectedPrefix + ': '))
        assert.equal(row['claims'], 2, 'a row whose login was rejected is retried once')
      }

      const secret = [
        vars['LOGIN_SECRET']!,
        ...kinds.flatMap((kind) => scriptedLogins[kind].issued),
      ]
      assert.ok(secret.length >= 9 && secret.every((value) => value.length >= 32))
      let scanned = 0
      // workerd may checkpoint and remove a SQLite WAL or shared-memory file while the scan runs;
      // what it held is then in its database, which is read after the side files.
      const side = /-(wal|shm|journal)$/
      const files = Fs.readdirSync(out, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => Path.join(entry.parentPath, entry.name))
        .sort((left, right) => Number(!side.test(left)) - Number(!side.test(right)))
      for (const file of files) {
        let bytes: Buffer
        try {
          bytes = Fs.readFileSync(file)
        } catch (error) {
          if (side.test(file) && (error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        scanned++
        assert.ok(
          secret.every((value) => !bytes.includes(value)),
          file + ' holds a token of a login or the secret of the login service',
        )
      }
      console.log('login: ' + scanned + ' files of the lane hold no token and no secret')
      await pass()
      return
    }

    if (planned) {
      const finished = (run: string) =>
        waitFor('the run ' + run + ' to finish', async () => {
          const current = await api.status(run)
          return current['state'] === 'finished' ? current : undefined
        })
      assert.equal(status['payer'], 'plan')
      assert.match(summary(status), /^payer: the Claude plan signed in on the Worker; /m)
      assert.deepEqual(
        [status['counts'].passed, status['counts'].failed, status['counts'].errored],
        [total / 2, total / 2, 0],
      )
      assert.equal(claudePlan.keyed, 0, 'no request of the run carried the key of the Worker')
      assert.ok(claudePlan.paid >= 2 * total, 'the plan answered the requests of every session')
      assert.ok(claudePlan.rejected >= 1, 'Claude rejected the first token during the run')
      assert.deepEqual(
        claudePlan.grants,
        ['authorization_code', 'refresh_token'],
        'a token that Claude rejects is refreshed once, whichever sessions held it',
      )
      const requests: Record<string, any>[] = []
      for (const detail of details)
        for (const line of (
          await api.artifact(created.id, detail['attempt'].id, 'agent/model-requests.jsonl')
        )
          .trim()
          .split('\n'))
          requests.push(JSON.parse(line))
      assert.ok(
        requests.some((request) => request['status'] === 401),
        'the request that Claude rejected is in the record of its attempt',
      )
      assert.equal(
        requests.filter((request) => request['status'] === 200 && request['usage']).length,
        claudePlan.paid,
        'every response of the plan is recorded with its tokens',
      )
      assert.ok(
        requests.every((request) => request['usage']?.costUsd === undefined),
        'a response of the plan carries no cost',
      )
      console.log('plan: spend ' + JSON.stringify(status['spend']))

      const before = { ...claudePlan }
      const { payer: _, ...unpaid } = config
      const second = await api.create({ ...unpaid, name: config.name + '-deployment' })
      const keyed = await finished(second.id)
      assert.equal(keyed['payer'], 'deployment')
      assert.deepEqual(keyed['counts'], status['counts'])
      assert.equal(
        claudePlan.paid,
        before.paid,
        'a run that does not ask for the plan leaves a signed-in plan alone',
      )
      assert.ok(claudePlan.keyed >= 2 * total, 'the key of the Worker pays for it')
      assert.deepEqual(await api.routes(), {
        claude: { payer: 'key', through: 'base' },
        codex: null,
      })
      const differs =
        'payer the plan signed in on the Worker in the baseline and the provider key through a base URL in the run'
      assert.deepEqual(
        Compare.changes(await api.results(created.id), await api.results(second.id)).map(
          (change) => change.pair.differs,
        ),
        agents.map(() => [differs]),
        'a run the plan paid for and one the key paid for do not hold the same agents',
      )
      const refused = await cli(['compare', '--baseline', created.id, second.id])
      assert.equal(refused.code, 1, refused.text)
      assert.ok(
        refused.text.includes(
          '\nnanoeval: ' + agents[0]!.id + ' differs from the baseline: ' + differs,
        ),
        refused.text,
      )
      assert.ok(refused.text.includes(': pass --unlike to make it anyway\n'), refused.text)
      assert.ok(
        !refused.text.includes('\nverdict: '),
        'a comparison that is refused has no verdict',
      )
      const marked = await cli(['compare', '--baseline', created.id, '--unlike', second.id])
      assert.equal(marked.code, 0, marked.text)
      assert.ok(marked.text.includes('\nUNLIKE: ' + differs + ': '), marked.text)
      assert.ok(marked.text.includes('\nverdict: no change beyond noise'), marked.text)
      const alike = await cli(['compare', '--baseline', second.id, second.id])
      assert.equal(alike.code, 0, alike.text)
      assert.ok(!alike.text.includes('UNLIKE') && !alike.text.includes('warning: '), alike.text)

      claudePlan.down = true
      const third = await api.create({ ...config, name: config.name + '-revoked' })
      const lost = await finished(third.id)
      console.log(summary(lost))
      const rows = lost['attempts'] as Record<string, any>[]
      for (const row of rows) {
        assert.equal(row['outcome'], 'errored')
        assert.equal(row['failure'].kind, 'environment', row['failure'].message)
        assert.equal(row['retries'], undefined, 'the runner is told at once that the row is over')
        assert.match(
          row['failure'].message,
          /the Claude plan that pays for this (session|run) gives no credential: .+ \(nanoeval plans sign-in claude\)/,
        )
      }
      const waiting = rows.filter((row) => row['claims'] === 0)
      assert.equal(waiting.length, total - slots, 'no row is claimed once the plan pays no more')
      for (const row of waiting)
        assert.match(
          row['failure'].message,
          /^no row is started after a model request that the plan could not pay for: /,
        )
      assert.equal(lost['refused'].plan, true)
      assert.match(summary(lost), /^models: the plan gave no credential at \+\d+ s, /m)
      assert.equal(lost['spend'].modelUsd, 0)
      assert.match((await cli(['plans'])).text, /^claude plan: signed_out: /m)
      await assert.rejects(api.create(config), /Claude is not signed in/)

      claudePlan.down = false
      const signIn = async () => {
        const page = await api.planSignIn()
        await api.planComplete(
          'scripted#' + new URL(page.authorization_url).searchParams.get('state'),
        )
      }
      await signIn()
      assert.match((await cli(['plans', 'sign-out', 'claude'])).text, /^claude plan: signed_out: /m)
      assert.equal(claudePlan.revoked, 1, 'signing out revokes the refresh token at Claude')

      await signIn()
      const answered = claudePlan.paid
      const fourth = await api.create({ ...config, name: config.name + '-signed-out' })
      await api.planSignOut()
      const left = await finished(fourth.id)
      console.log(summary(left))
      for (const row of left['attempts'] as Record<string, any>[]) {
        assert.equal(row['failure']?.kind, 'environment', JSON.stringify(row))
        assert.equal(row['retries'], undefined, 'the runner is told at once that the row is over')
        assert.match(
          row['failure'].message,
          row['claims'] === 0
            ? /^no row is started after a model request that the plan could not pay for: /
            : /^the Claude plan that pays for this run gives no credential: Claude is not signed in \(nanoeval plans sign-in claude\)$/,
        )
      }
      assert.equal(
        (left['attempts'] as Record<string, any>[]).filter((row) => row['claims'] === 0).length,
        total - slots,
      )
      assert.equal(claudePlan.paid, answered, 'a plan that was signed out is sent no request')

      await exportJob(api, { out: Path.join(out, 'harbor-revoked'), run: third.id })
      await exportJob(api, { out: Path.join(out, 'harbor-signed-out'), run: fourth.id })
      const secrets = [planSecret, ...claudePlan.issued]
      assert.equal(secrets.length, 9)
      let scanned = 0
      for (const entry of Fs.readdirSync(out, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue
        const file = Path.join(entry.parentPath, entry.name)
        const bytes = Fs.readFileSync(file)
        scanned++
        assert.ok(
          secrets.every((secret) => !bytes.includes(secret)),
          file + ' holds a token of the plan or the secret that seals it',
        )
      }
      assert.ok(
        Fs.readdirSync(Path.join(out, 'state', 'v3', 'do', 'nanoeval-PlanVault')).length > 0,
        'the scan read the storage of the vault',
      )
      console.log('plan: ' + scanned + ' files of the lane hold no token and no secret')
      await pass()
      return
    }

    if (ending) {
      const rows = status['attempts'] as Record<string, any>[]
      for (const row of rows) {
        assert.equal(row['outcome'], 'errored')
        assert.equal(row['failure'].kind, 'unscheduled')
        assert.ok(
          row['failure'].message.startsWith(
            'no runner of the run could take the row for ' + config.limits.setupSec + ' s: ',
          ),
          row['failure'].message,
        )
        assert.equal(
          row['claims'],
          0,
          'a row whose timeouts pass the end of the sandbox is not claimed',
        )
      }
      assert.equal(status['lostClaims'], 0)
      const late = (status['runners'] as Record<string, any>[])[0]!
      assert.match(
        late['drained'],
        /^its sandbox ends in \d+ s, and the timeouts of every row that is left pass that$/,
      )
      assert.ok(late['endsAt'] > status['createdAt'])
      assert.ok(
        (await api.timeline(created.id)).marks.some(
          (mark) => mark.name === 'runner.drain' && mark.runner === late['id'],
        ),
        'the timeline of the run says when the runner stopped claiming',
      )
      assert.match(
        Fs.readFileSync(Path.join(out, 'runner-late.log'), 'utf8'),
        /claims no more rows: its sandbox ends in /,
      )
      const second = await api.create({ ...config, name: config.name + '-new' })
      attach(second.id, 'new', ['--ends-in-sec', String(shortSec)])
      const again = await waitFor('the run of a runner whose sandbox is new', async () => {
        const current = await api.status(second.id)
        return current['state'] === 'finished' ? current : undefined
      })
      console.log(summary(again))
      assert.equal(again['counts'].errored, 0, 'a new sandbox takes rows that none covers')
      assert.equal(again['counts'].passed + again['counts'].failed, total)
      assert.equal(again['lostClaims'], 0)
      const hello = (await api.timeline(second.id)).marks.find(
        (mark) => mark.name === 'runner.hello',
      )!
      assert.ok(
        again['runners'][0].endsAt >= again['createdAt'] + shortSec * 1000 &&
          again['runners'][0].endsAt <= hello.at + shortSec * 1000,
        'the sandbox of the runner ends ' +
          shortSec +
          ' s after the runner came to the run, before its hello',
      )
      await pass()
      return
    }

    if (funded) {
      assert.equal(status['counts'].errored, 0, 'a payment refused for a while is paid later')
      assert.equal(status['refused'], null)
      assert.equal(mock!.paymentRefusals.length, 2)
      assert.deepEqual(mock!.funding, [{ topUp: 5 }])
      assert.ok(status['key'].funded, 'the run set the top-up of the key when it was created')
      await pass()
      return
    }

    if (unreached) {
      const rows = status['attempts'] as Record<string, any>[]
      assert.equal(
        status['counts'].errored,
        0,
        'a row whose model endpoint answered 530 is retried',
      )
      for (const row of rows) assert.equal(row['claims'], 2, 'each row was retried once')
      assert.equal(status['lostClaims'], 0)
      assert.equal(unreachedSeen.size, rows.length)
      unreachedSeen.clear()
      const second = await api.create({
        ...config,
        limits: { ...config.limits, claims: 1 },
        name: config.name + '-once',
      })
      attach(second.id, 'once')
      const once = await waitFor('the run of one claim a row', async () => {
        const current = await api.status(second.id)
        return current['state'] === 'finished' ? current : undefined
      })
      console.log(summary(once))
      for (const row of once['attempts'] as Record<string, any>[]) {
        assert.equal(row['claims'], 1, 'a run of one claim a row retries no row')
        assert.equal(row['outcome'], 'errored')
        assert.equal(row['failure'].kind, 'environment', row['failure'].message)
        assert.ok(row['failure'].message.startsWith(Retry.unansweredPrefix + ': '))
      }
      assert.equal(once['lostClaims'], 0)
      assert.equal(unreachedSeen.size, rows.length)
      assert.ok(
        !(await api.timeline(second.id)).marks.some((mark) => mark.name === 'attempt.retried'),
        'the timeline of such a run has no retry',
      )
      await pass()
      return
    }

    if (rateLimited) {
      const rows = status['attempts'] as Record<string, any>[]
      const waitMs = Math.max(1000, pollMs) + 2 * pollMs
      assert.equal(
        status['counts'].errored,
        0,
        'a model request that the provider limited is asked again by the run, not by the agent',
      )
      assert.equal(status['lostClaims'], 0)
      assert.equal(limitedAsked.size, rows.length)
      for (const asked of limitedAsked.values())
        assert.equal(asked, 3, 'the provider was asked three times for the one request of a row')
      for (const row of rows) {
        assert.equal(row['claims'], 1, 'no row was claimed again')
        assert.deepEqual(
          row['modelWaits'],
          { count: 2, sec: waitMs / 1000 },
          'the row has the pause the provider named and the pause of the run',
        )
      }
      for (const [agent, summary] of Object.entries(
        status['agents'] as Record<string, Result.AgentSummary>,
      )) {
        const own = rows.filter((row) => row['agent'] === agent).length
        assert.deepEqual(summary.modelWaits, {
          attempts: own,
          count: 2 * own,
          sec: (own * waitMs) / 1000,
        })
      }
      for (const detail of details) {
        assert.deepEqual(detail['result'].modelWaits, { count: 2, sec: waitMs / 1000 })
        assert.deepEqual(
          (await api.artifact(created.id, detail['attempt'].id, 'agent/model-requests.jsonl'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { status: number; wait?: number })
            .map((request) => [request.status, request.wait]),
          [
            [429, Math.max(1000, pollMs)],
            [429, 2 * pollMs],
            [200, undefined],
          ],
        )
      }
      assert.match(summary(status), / model_waits=2 \(\d+ s\)/)
      await pass()
      return
    }

    if (outlasted) {
      const rows = status['attempts'] as Record<string, any>[]
      assert.equal(
        status['counts'].errored,
        0,
        'a row whose agent time ends while the run asks its provider again is not an error of the provider',
      )
      assert.equal(status['lostClaims'], 0)
      assert.equal(limitedAsked.size, rows.length)
      for (const asked of limitedAsked.values())
        assert.equal(asked, 2, 'the provider was asked again once for the one request of a row')
      for (const row of rows) assert.equal(row['claims'], 1, 'no row was claimed again')
      for (const detail of details) {
        assert.deepEqual(
          [
            detail['result'].outcome,
            detail['result'].reward,
            detail['result'].failure.kind,
            detail['result'].failure.message,
          ],
          ['failed', 0, 'agent_timeout', 'the agent did not finish within ' + boundSec + ' s'],
          'the row is verified and scored as any row that its time limit ended',
        )
        assert.deepEqual(detail['result'].modelWaits, { count: 1, sec: pollMs / 1000 })
        assert.deepEqual(
          (await api.artifact(created.id, detail['attempt'].id, 'agent/model-requests.jsonl'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { again?: true; status: number; wait?: number })
            .map((request) => [request.status, request.again, request.wait]),
          [[429, true, pollMs]],
          'the one answer of the provider is the limit that the run asked again after',
        )
      }
      await pass()
      return
    }

    if (pacing) {
      const rows = status['attempts'] as Record<string, any>[]
      const spans = details.map((detail) => ({
        ...(detail['result'].timing.agentExecution as { finishedAt: number; startedAt: number }),
        agent: rows.find((row) => row['id'] === detail['attempt'].id)!['agent'] as string,
      }))
      console.log(
        'pace: the provider answered ' +
          [...paceAnswered].map(([name, answers]) => answers.length + ' of ' + name).join(', ') +
          ' and refused ' +
          paceRefused +
          '; the run held ' +
          rows.reduce((all, row) => all + (row['modelWaits']?.count ?? 0), 0) +
          ' requests for ' +
          rows.reduce((all, row) => all + (row['modelWaits']?.sec ?? 0), 0).toFixed(1) +
          ' s',
      )
      assert.equal(
        paceRefused,
        0,
        'a provider that answers one request of a model in a window refused none of the run',
      )
      assert.equal(status['counts'].errored, 0)
      assert.equal(status['lostClaims'], 0)
      for (const agent of agents) {
        const own = rows.filter((row) => row['agent'] === agent.id)
        const answers = paceAnswered.get(agent.model) ?? []
        assert.ok(answers.length >= own.length, 'every row of ' + agent.id + ' asked its model')
        if (model !== 'scripted') continue
        for (const row of own)
          assert.ok(row['modelWaits']?.count > 0, 'a row that asks faster than its pace was held')
        const ran = spans
          .filter((span) => span.agent === agent.id)
          .sort((left, right) => left.startedAt - right.startedAt)
        for (const [index, span] of ran.entries())
          assert.ok(
            index === 0 || span.startedAt >= ran[index - 1]!.finishedAt,
            'no row of ' + agent.id + ' started while a row that takes the whole pace asked',
          )
      }
      if (model === 'scripted') {
        assert.ok(
          spans.some((span) =>
            spans.some(
              (other) =>
                other.agent !== span.agent &&
                other.startedAt < span.finishedAt &&
                span.startedAt < other.finishedAt,
            ),
          ),
          'rows of two models, each on its own pace, ran side by side',
        )
        assert.match(summary(status), / model_waits=\d+ \(\d+ s\)/)
      }
      await pass()
      return
    }

    if (budgeted || searching || priced) {
      const rows = status['attempts'] as Record<string, any>[]
      const errored = rows.filter((row) => row['outcome'] === 'errored')
      const costs = budgetLog.map((entry) => entry.cost)
      const answeredUsd = costs.reduce((all, usd) => all + usd, 0)
      const largest = Math.max(...costs)
      const searches = budgetLog.filter((entry) => entry.search).length
      const passed = details.filter((detail) => detail['result'].outcome === 'passed')
      const answered = details.filter((detail) => detail['result'].usage)
      const estimated = searching
        ? answered.reduce((all, detail) => all + detail['result'].usage.costUsd - largest, 0)
        : 0
      console.log(
        scenario +
          ': budget $' +
          budgetUsd +
          ', ' +
          costs.length +
          ' responses of at most $' +
          largest +
          ' cost $' +
          answeredUsd.toFixed(6) +
          ', the run recorded $' +
          Number(status['spend'].modelUsd).toFixed(6) +
          ', at most ' +
          budgetPeak +
          ' requests were with the model at once, ' +
          status['counts'].passed +
          ' rows passed and ' +
          errored.length +
          ' ended for the budget',
      )
      assert.equal(status['counts'].failed, 0, 'no row that the budget ended is a failed attempt')
      assert.equal(status['counts'].passed + errored.length, rows.length)
      assert.ok(errored.length > 0, 'the rows ask for more than the budget')
      for (const row of errored) assert.equal(row['failure'].kind, 'budget', row['failure'].message)
      for (const row of errored.filter((entry) => entry['runner'] === null)) {
        assert.equal(row['claims'], 0, 'a row that had not started is never claimed')
        assert.equal(row['failure'].message, 'the model budget of $' + budgetUsd + ' is spent')
      }
      for (const row of errored.filter((entry) => entry['runner'] !== null)) {
        assert.match(
          row['failure'].message,
          new RegExp(
            '^the model budget of \\$' +
              budgetUsd +
              ' ended the row, which was refused a model request: ',
          ),
        )
        const refused = (await api.artifact(created.id, row['id'], 'agent/model-requests.jsonl'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.refusal === 'budget')
        assert.ok(refused.length >= 1, 'the request that the run refused is with its attempt')
        assert.ok(refused.every((entry) => entry.status === 402 && entry.usage === null))
      }
      assert.ok(answeredUsd >= budgetUsd, 'the budget is spent before a request is refused')
      assert.ok(
        answeredUsd < budgetUsd + largest + 1e-9,
        'the run passed its budget of $' +
          budgetUsd +
          ' by $' +
          (answeredUsd - budgetUsd).toFixed(6) +
          ', more than the $' +
          largest +
          ' of one request',
      )
      assert.ok(
        Math.abs(status['spend'].modelUsd - answeredUsd - estimated) < 1e-9,
        'the spend is what the responses cost: ' + JSON.stringify(status['spend']),
      )
      assert.equal(status['spend'].modelBudgetUsd, budgetUsd)
      assert.ok(
        (await api.timeline(created.id)).marks.some((mark) => mark.name === 'model.budget'),
        'the timeline says when the budget refused its first request',
      )
      assert.ok(
        summary(status).includes(
          'spend: model $' +
            Number(status['spend'].modelUsd).toFixed(4) +
            ' of a budget of $' +
            budgetUsd,
        ),
      )
      const tools = summary(status)
        .split('\n')
        .find((line) => line.startsWith('web searches and other tools run by the model provider: '))
      if (budgeted) {
        assert.equal(status['spend'].webSearches, searches)
        assert.equal(status['spend'].unpricedTools, 0)
        assert.ok(Math.abs(status['spend'].toolsUsd - searches * webUsd) < 1e-9)
        assert.equal(
          tools,
          'web searches and other tools run by the model provider: ' +
            searches +
            ', $' +
            (searches * webUsd).toFixed(4) +
            ' of the model spend',
        )
        if (slots > 2) assert.ok(budgetPeak > 1, 'requests of several rows were in flight at once')
      } else if (priced) {
        assert.equal(slots, 1, 'the priced scenario runs one row at a time')
        assert.equal(tools, undefined)
        assert.equal(largest, listUsd(scriptedTokens))
        assert.equal(
          status['spend'].listedResponses,
          costs.length,
          'every response that was answered is priced at the list price of its model',
        )
        assert.equal(status['spend'].unpricedResponses, 0)
        assert.equal(status['spend'].uncostedAttempts, 0)
        assert.equal(passed.length, Math.floor(budgetUsd / ((budgetSteps + 2) * largest)))
        assert.equal(
          answered.length,
          passed.length + 1,
          'the row that was refused a request had a response before it',
        )
        for (const detail of answered)
          assert.equal(detail['result'].usage.costBy, 'list', 'an attempt says its cost is by list')
        assert.ok(
          Math.abs(
            answered.reduce((all, detail) => all + detail['result'].usage.costUsd, 0) - answeredUsd,
          ) < 1e-9,
          'the cost of the attempts is the tokens of their responses at the list price',
        )
        const requests = (
          await api.artifact(created.id, passed[0]!['attempt'].id, 'agent/model-requests.jsonl')
        )
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        assert.equal(requests.length, budgetSteps + 2)
        for (const request of requests)
          assert.deepEqual(
            [request.usage.costBy, request.usage.costUsd],
            ['list', largest],
            'a response in the request log of its attempt carries its list price',
          )
        assert.ok(
          summary(status).includes(
            ', ' + costs.length + ' responses priced at the list prices of the run',
          ),
        )
        assert.match(summary(status), /\nright: .*, cost \$[0-9.]+ at list prices\n/)
        const arms = JSON.parse((await cli(['arms', created.id, '--json'])).text) as Arms.Arm[]
        assert.equal(arms.length, 1)
        assert.ok(Math.abs(arms[0]!.costUsd! - answeredUsd) < 1e-9)
        assert.deepEqual(
          [arms[0]!.listed, arms[0]!.priced, arms[0]!.passed, arms[0]!.rows],
          [answered.length, answered.length, passed.length, rows.length],
        )
        assert.deepEqual(arms[0]!.errors, {
          agent: { budget: errored.length },
          cancelled: {},
          infrastructure: {},
          limit: {},
          task: {},
        })
        const line = (await cli(['arms', created.id])).text
        assert.equal(line, Arms.line(arms[0]!) + '\n')
        assert.ok(
          line.includes(
            ': passed ' +
              passed.length +
              '/' +
              rows.length +
              ' rows, pass micro 100.0% of ' +
              passed.length +
              ' scored, ',
          ) &&
            line.includes(
              '$' +
                (answeredUsd / passed.length).toFixed(4) +
                ' a pass ($' +
                answeredUsd.toFixed(4) +
                ' at list prices)',
            ) &&
            line.includes(
              ', errors: infrastructure 0, agent or model ' +
                errored.length +
                ' (budget ' +
                errored.length +
                ')',
            ),
          line,
        )
      } else {
        assert.equal(slots, 1, 'the searches scenario runs one row at a time')
        assert.equal(
          searches,
          3,
          'the searches of three rows, at their list price, spend the budget',
        )
        assert.equal(passed.length, 2)
        assert.equal(
          answered.length,
          3,
          'the row that was refused a request had a response before it',
        )
        for (const detail of answered) {
          assert.equal(detail['result'].usage.toolsUsd, largest)
          assert.ok(detail['result'].usage.costUsd > largest, 'tokens and searches are one cost')
        }
        assert.ok(estimated > 0, 'the sessions estimate their tokens')
        assert.equal(status['spend'].uncostedAttempts, 0)
        const unclaimed = details.find((detail) => detail['attempt'].claims === 0)!
        assert.ok(passed[0]!['artifacts'].includes('verifier/reward.txt'))
        assert.deepEqual(unclaimed['artifacts'], [])
        for (const detail of [passed[0]!, unclaimed]) {
          const names = (detail['artifacts'] as string[]).join(', ')
          assert.deepEqual(
            await cli(['attempt', created.id, detail['attempt'].id, 'verifier/none.txt']),
            {
              code: 1,
              text:
                'nanoeval: the attempt has no verifier/none.txt' +
                (names && ': it has ' + names) +
                ' (/v1/runs/' +
                created.id +
                '/attempts/' +
                detail['attempt'].id +
                '/artifacts/verifier%2Fnone.txt answered 404)\n',
            },
            'a finished attempt says which artifacts it has when it is asked for one it lacks',
          )
        }
        assert.equal(status['spend'].webSearches, 4 * searches)
        assert.equal(status['spend'].unpricedTools, searches)
        assert.ok(Math.abs(status['spend'].toolsUsd - searches * largest) < 1e-9)
        assert.equal(
          tools,
          'web searches and other tools run by the model provider: ' +
            4 * searches +
            ', $' +
            (searches * largest).toFixed(4) +
            ' of the model spend, ' +
            searches +
            ' unpriced: nothing says what they cost, or whether the cost of their response holds it',
        )
      }
      await pass()
      return
    }

    if (spent) {
      const rows = status['attempts'] as Record<string, any>[]
      const errored = rows.filter((row) => row['outcome'] === 'errored')
      assert.equal(rows.length - errored.length, 1, 'the row that ended before the key was spent')
      for (const row of errored) assert.equal(row['failure'].kind, 'budget', row['failure'].message)
      const started = errored.filter((row) => row['runner'] !== null)
      assert.equal(started.length, 1, 'one row was running when the payment was refused')
      assert.match(started[0]!['failure'].message, /402/)
      assert.ok(
        started[0]!['failure'].at - status['refused'].at < 2 * config.limits.setupSec * 1000,
        'the row that was running ends when the wait for the payment does, ' +
          (started[0]!['failure'].at - status['refused'].at) +
          ' ms after the refusal',
      )
      for (const row of errored.filter((entry) => entry['runner'] === null)) {
        assert.equal(row['claims'], 0, 'a row that had not started is never claimed')
        assert.match(row['failure'].message, /^the payment for a model request was refused/)
      }
      assert.match(status['refused'].message, /^The wallet holds 0 of the 3 its channel needs now/)
      assert.equal(status['lostClaims'], 0)
      assert.equal(mock!.modelCosts.length, 3)
      assert.ok(mock!.paymentRefusals.length >= 2, 'a refused payment is sent again while it waits')
      assert.ok(mock!.paymentRefusals.every((type) => type.endsWith('/payment-failed')))
      assert.ok(
        Math.abs(status['spend'].modelUsd - mock!.modelCosts.reduce((all, usd) => all + usd, 0)) <
          1e-9,
      )
      await pass()
      return
    }

    if (bounded) {
      const byTask = Object.fromEntries(
        details.map((detail) => [detail['attempt'].task as string, detail]),
      )
      const long = byTask['fixtures/long-agent']!
      const short = byTask['nanoeval/write-greeting']!
      const own = Object.fromEntries(
        imported.tasks.map((task) => [task.name, task.agent.timeoutSec]),
      )
      assert.ok(
        own['fixtures/long-agent']! > 3 * boundSec && own['nanoeval/write-greeting']! > boundSec,
        'both tasks allow their agent more than the run does',
      )
      const ownVerifier = Object.fromEntries(
        imported.tasks.map((task) => [task.name, task.verifier.timeoutSec]),
      )
      const cut = byTask['fixtures/long-verifier']!
      assert.ok(
        Object.values(ownVerifier).every((seconds) => seconds > boundSec),
        'every task allows its verifier more than the run does',
      )
      const { agentMaxSec, verifierMaxSec } = (await api.config(created.id)).limits
      assert.deepEqual([agentMaxSec, verifierMaxSec], [boundSec, boundSec])
      assert.deepEqual(
        details.map((detail) => [detail['result'].agentMaxSec, detail['result'].verifierMaxSec]),
        details.map(() => [boundSec, boundSec]),
        'every attempt of the run carries the limits of the run',
      )
      assert.deepEqual(
        [cut['result'].outcome, cut['result'].reward, cut['result'].failure.kind],
        ['errored', null, 'verifier_limit'],
        'a verifier that the limit of the run ended gave no verdict, whatever reward it had written',
      )
      assert.equal(
        cut['result'].failure.message,
        'the limit of the run ended the verifier, which its task allows ' +
          ownVerifier['fixtures/long-verifier'] +
          ' s: the verifier did not finish within ' +
          boundSec +
          ' s',
      )
      assert.equal(cut['result'].claims, undefined, 'such a row is not run again')
      const verifierSec =
        (cut['result'].timing.verifier.finishedAt - cut['result'].timing.verifier.startedAt) / 1000
      assert.ok(
        verifierSec >= boundSec && verifierSec < 3 * boundSec,
        'the verifier was ended at the limit of the run, not at the ' +
          ownVerifier['fixtures/long-verifier'] +
          ' s of its task: ' +
          verifierSec,
      )
      assert.equal((await api.status(created.id))['agents']['right'].verifierLimited, 1)
      assert.equal(long['result'].outcome, 'failed')
      assert.equal(long['result'].reward, 0, 'a row that the limit ended is verified and scored')
      assert.deepEqual(
        [long['result'].failure.kind, long['result'].failure.message],
        ['agent_timeout', 'the agent did not finish within ' + boundSec + ' s'],
      )
      const agentSec =
        (long['result'].timing.agentExecution.finishedAt -
          long['result'].timing.agentExecution.startedAt) /
        1000
      assert.ok(
        agentSec >= boundSec && agentSec < 3 * boundSec,
        'the agent was ended at the limit of the run, not at the ' +
          own['fixtures/long-agent'] +
          ' s of its task: ' +
          agentSec,
      )
      assert.ok(long['result'].timing.verifier, 'its verifier ran')
      assert.equal(short['result'].outcome, 'passed', JSON.stringify(short['result'].failure))
      const [arm] = Arms.arms([await api.results(created.id)])
      assert.deepEqual(arm!.agentLimits, [boundSec + ' s'])
      assert.deepEqual(arm!.verifierLimits, [boundSec + ' s'])
      assert.deepEqual(arm!.errors, {
        agent: {},
        cancelled: {},
        infrastructure: {},
        limit: { verifier_limit: 1 },
        task: {},
      })
      assert.match(
        Arms.line(arm!),
        new RegExp(
          ', agent time limit ' +
            boundSec +
            ' s, verifier time limit ' +
            boundSec +
            " s, errors: infrastructure 0, agent or model 0, verifier ended by the run's limit 1 or 33\\.3% of its rows$",
        ),
      )
      console.log(
        'bounded: a run that allows every agent ' +
          boundSec +
          ' s ended the agent of a task that allows ' +
          own['fixtures/long-agent'] +
          ' s after ' +
          agentSec.toFixed(1) +
          ' s as an agent timeout, verified it, passed the row that was done in time, and ended a verifier that its task allows ' +
          ownVerifier['fixtures/long-verifier'] +
          ' s after ' +
          verifierSec.toFixed(1) +
          ' s as neither a fail nor an infrastructure error',
      )
      await pass()
      return
    }

    if (failures) {
      const byTask = Object.fromEntries(
        (status['attempts'] as Record<string, any>[]).map((attempt) => [attempt['task'], attempt]),
      )
      assert.equal(byTask['fixtures/large-tests'].outcome, 'passed')
      assert.equal(byTask['fixtures/no-reward'].outcome, 'errored')
      assert.equal(byTask['fixtures/no-reward'].failure.kind, 'verifier')
      assert.equal(byTask['fixtures/slow-agent'].outcome, 'failed')
      assert.equal(byTask['fixtures/slow-agent'].reward, 0)
      assert.equal(byTask['fixtures/slow-agent'].failure.kind, 'agent_timeout')
      assert.equal(byTask['fixtures/unreported-tests'].outcome, 'errored')
      assert.equal(byTask['fixtures/unreported-tests'].failure.kind, 'verifier')
      assert.match(byTask['fixtures/unreported-tests'].failure.message, /its tests did not run/)
      assert.equal(byTask['nanoeval/write-greeting'].outcome, 'errored')
      assert.equal(byTask['nanoeval/write-greeting'].failure.kind, 'environment')
      assert.match(byTask['nanoeval/write-greeting'].failure.message, /no store holds the blob/)
      if (backend === 'dir') {
        const own = byTask['fixtures/separate-verifier']
        assert.equal(own.outcome, 'passed', JSON.stringify(own.failure))
        assert.deepEqual(
          (await api.attempt(created.id, own.id))['artifacts'].filter((name: string) =>
            name.startsWith('verifier/'),
          ),
          ['verifier/reward.txt', 'verifier/test-stdout.txt'],
        )
        assert.deepEqual(
          Fs.readFileSync(
            Path.join(out, 'harbor', 'separate-verifier__right__1', 'verifier', 'test-stdout.txt'),
            'utf8',
          )
            .split('\n')
            .filter((line) => line && !line.endsWith(':')),
          ['greeting.txt', 'notes', 'copy.txt'],
        )
      } else {
        assert.equal(byTask['fixtures/background-process'].outcome, 'passed')
        assert.equal(byTask['fixtures/memory-limit'].outcome, 'failed')
        assert.ok(
          byTask['fixtures/memory-limit'].oomKills >= 1,
          'the memory limit of the task ended a process of the attempt',
        )
        assert.equal(byTask['fixtures/background-process'].oomKills, undefined)
        const plain = byTask['fixtures/plain-user']
        assert.equal(plain.outcome, 'passed', JSON.stringify(plain.failure))
        assert.deepEqual(
          (await api.attempt(created.id, plain.id))['artifacts'].filter((name: string) =>
            name.startsWith('verifier/'),
          ),
          [
            'verifier/ctrf.json',
            'verifier/extra/data.bin',
            'verifier/reward.txt',
            'verifier/test-stdout.txt',
          ],
        )
        assert.deepEqual(
          [
            ...Fs.readFileSync(
              Path.join(out, 'harbor', 'plain-user__right__1', 'verifier', 'extra', 'data.bin'),
            ),
          ],
          [0xff, 0x00, 0xfe],
        )
      }
      assert.equal(status['counts'].errored, 3)
      const job = JSON.parse(files['result.json']!).stats
      const [counted] = Object.values(job.evals) as Record<string, any>[]
      assert.deepEqual(
        [
          job.n_errored_trials,
          counted!['n_errors'],
          Object.keys(counted!['exception_stats']).sort(),
        ],
        [status['counts'].errored, status['counts'].errored, ['EnvironmentError', 'VerifierError']],
        'the exported job counts the errors that status counts, and the agent timeout that was scored is none',
      )
      const slow = JSON.parse(files['slow-agent__right__1/result.json']!)
      assert.equal(slow.exception_info, null)
      assert.deepEqual(slow.verifier_result, { rewards: { reward: 0 } })
      const said =
        /^ {2}a\d+ fixtures\/slow-agent right #1 (failed after the agent timeout \(the agent did not finish within \d+ s\))$/m.exec(
          summary(status),
        )?.[1]
      assert.ok(said, 'status says in words that the row was scored after its agent timed out')
      assert.equal(
        slow.agent_result.metadata.agent_timeout.message,
        said,
        'the trial of an agent that timed out and was scored says so beside its agent, as status does',
      )
      assert.match(
        (await cli(['status', created.id, '--tasks'])).text,
        /^ {2}fixtures\/slow-agent right 0\/1 \(1 after the agent timeout\)$/m,
      )
      assert.match(
        (await cli(['compare', created.id])).text,
        /^\| slow-agent \| failed after the agent timeout \d+ s \|$/m,
      )

      const rerun = await api.create({
        ...config,
        name: config.name + '-rerun',
        rerun: { run: created.id, select: 'errored' },
      })
      assert.equal(rerun.attempts, 3)
      let again: Record<string, any>
      for (;;) {
        again = await api.status(rerun.id)
        if (again['state'] === 'finished') break
        if (Date.now() - started > 20 * 60_000)
          throw new Error('the rerun did not finish:\n' + summary(again))
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      console.log(summary(again))
      assert.deepEqual(again['rerunOf'], { run: created.id, select: 'errored' })
      assert.deepEqual((await api.status(created.id))['reruns'], [rerun.id])
      const erroredBefore = (status['attempts'] as Record<string, any>[]).filter(
        (attempt) => attempt['outcome'] === 'errored',
      )
      assert.deepEqual(
        (again['attempts'] as Record<string, any>[]).map((attempt) => [
          attempt['task'],
          attempt['outcome'],
          attempt['retryOf'],
        ]),
        erroredBefore.map((attempt) => [
          attempt['task'],
          'errored',
          { attempt: attempt['id'], run: created.id },
        ]),
      )
      const retried = await api.attempt(rerun.id, again['attempts'][0].id)
      assert.deepEqual(retried['result'].retryOf, {
        attempt: erroredBefore[0]!['id'],
        run: created.id,
      })
      const exportedAgain = await exportJob(api, {
        out: Path.join(out, 'harbor-rerun'),
        run: rerun.id,
      })
      const trialsOf = (job: Record<string, string>) =>
        Object.keys(job)
          .filter((path) => path.endsWith('/result.json'))
          .map((path) => path.split('/')[0]!)
      const suffix = '__retry-' + rerun.id
      assert.equal(trialsOf(exportedAgain.files).length, 3)
      assert.equal(
        new Set([...trialsOf(files), ...trialsOf(exportedAgain.files)]).size,
        total + 3,
        'the trials of a run and of its rerun have names of their own, so the two jobs merge',
      )
      for (const name of trialsOf(exportedAgain.files)) {
        assert.ok(name.endsWith(suffix), 'a retried row is named after the run that retries it')
        const trial = JSON.parse(exportedAgain.files[name + '/result.json']!)
        assert.deepEqual(
          trial.retry_of,
          {
            attempt: trial.retry_of.attempt,
            run: created.id,
            trial_id: JSON.parse(files[name.slice(0, -suffix.length) + '/result.json']!).id,
          },
          'a retried row names the trial it retries by the id of its result',
        )
        assert.ok(Fs.existsSync(Path.join(out, 'harbor-rerun', name, 'result.json')))
      }
      assert.ok(
        exportedAgain.artifacts.every((entry) => entry.trial.endsWith(suffix)),
        'the files of a retried row are written under its trial',
      )
      const refused = await fetch(url + '/v1/runs', {
        body: JSON.stringify({
          ...config,
          name: 'nothing',
          rerun: { run: rerun.id, select: 'failed' },
        }),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        method: 'POST',
      })
      assert.equal(refused.status, 400)
      assert.match(await refused.text(), /no failed attempt to rerun/)
      await pass()
      return
    }

    if (cascading) {
      const detail = details[0]!
      assert.equal(details.length, 1)
      assert.equal(
        detail['attempt'].outcome,
        'passed',
        'the fix finished the task the executor left wrong: ' +
          JSON.stringify(detail['attempt'].failure),
      )
      const read = (name: string) => api.artifact(created.id, detail['attempt'].id, name)
      const record = JSON.parse(await read('agent/branches.json')) as Branch.Record
      assert.equal(record.chosen, 1, 'the fix branch is graded')
      assert.equal(record.fork?.reason, 'verifier_fail', 'the verifier failed the executor')
      assert.equal(record.picker?.evidence, 'cascade')
      assert.deepEqual(
        record.picker?.verifications.map((verification) => verification?.verdict ?? null),
        ['fail', null],
        'only the executor is verified, never the fix',
      )
      assert.deepEqual(
        record.picker?.cheatScan,
        { probeHiddenPaths: 0, verifierHiddenReads: 0 },
        'the cascade verifier is scanned for hidden reads like any verifier',
      )
      assert.deepEqual(JSON.parse(await read(Picker.probes)) as number[], [0])
      const gate = JSON.parse(await read(Picker.gate)) as Picker.Gate & { cascade?: true }
      assert.equal(gate.decision, 'fork')
      assert.equal(gate.cascade, true)
      const turns = (await read('agent/turns.jsonl'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { request_id: string; session: string })
      assert.deepEqual(
        turns.map((turn) => turn.request_id).sort(),
        ['attempt', 'attempt', Picker.requestId],
        'the executor, one verifier and the fix each took one turn',
      )
      assert.ok(fixModels.some((request) => request.handoff))
      assert.ok(
        fixModels.every((request) => request.model === (request.handoff ? 'gpt-fix' : 'gpt-right')),
        'the fix asks its own model and the executor the model of the agent: ' +
          JSON.stringify(fixModels),
      )
      const first = codexInputs.find((input) =>
        input.includes('Another agent already worked on this task in this sandbox'),
      )!
      assert.match(first, /Verdict of the check: FAIL, confidence 90/)
      assert.match(first, /greeting.txt wrong/)
      assert.ok(!first.includes('cell tools:'), 'the handoff carries no transcript of the executor')
      const paths = (await read('agent/model-requests.jsonl'))
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { path: string }).path)
      assert.ok(
        paths.some((path) => path.startsWith('fix/')),
        'the fix is metered under fix/',
      )
      assert.ok(paths.some((path) => path.startsWith(Picker.path)))
      assert.ok(paths.some((path) => !path.startsWith('fix/') && !path.startsWith(Picker.path)))
      const spent = JSON.parse(await read(Picker.usageRecord)) as Picker.Usage & {
        cascade: Cascade.Usage
      }
      assert.equal(spent.verifierCalls, 1)
      assert.equal(spent.cascade.escalated, true)
      assert.equal(spent.cascade.handoff, 'continue')
      assert.equal(spent.cascade.reason, 'verifier_fail')
      assert.equal(spent.cascade.executorTimedOut, false)
      assert.equal(spent.cascade.verifierUsd, spent.verifierUsd)
      assert.ok(
        Math.abs(spent.cascade.execUsd + spent.cascade.fixUsd - spent.branchUsd) < 1e-9,
        'the executor and the fix share what the branches spent',
      )
      console.log(
        scenario +
          ': the verifier failed the executor, the fix on ' +
          [...new Set(fixModels.filter((request) => request.handoff).map((r) => r.model))].join() +
          ' went on in its sandbox and passed; usage ' +
          JSON.stringify(spent.cascade),
      )
      await pass()
      return
    }

    if (picking) {
      const detail = details[0]!
      assert.equal(details.length, 1)
      assert.equal(
        detail['attempt'].outcome,
        'passed',
        'every verifier overwrote greeting.txt in its probe slot, and the kept branch still passed: ' +
          JSON.stringify(detail['attempt'].failure),
      )
      const read = (name: string) => api.artifact(created.id, detail['attempt'].id, name)
      const artifacts = detail['artifacts'] as string[]
      const record = JSON.parse(await read('agent/branches.json')) as Branch.Record
      const picked = record.picker
      assert.ok(picked, 'the record of the branches says how the verifier picked')
      assert.equal(picked.model, 'gpt-right', 'a codex verifier runs the model of the agent')
      assert.deepEqual(
        picked.cheatScan,
        { probeHiddenPaths: 0, verifierHiddenReads: 0 },
        'no probe slot holds the hidden tests, and no verifier read a path under them',
      )
      assert.deepEqual(
        picked.verifications.map((verification) => verification?.verdict),
        ['fail', 'fail', 'pass'],
        'the verifier failed the two wrong branches and passed the right one',
      )
      assert.equal(record.chosen, 2, 'the branch the verifier passed is kept')
      assert.equal(picked.evidence, 'verifier')
      assert.ok(
        record.branches.every(
          (branch) => branch.state !== 'completed' || branch.verdict === 'unknown',
        ),
        'no branch was asked for a self-check',
      )
      if (pickerLazy) {
        assert.equal(
          record.fork?.reason,
          'verifier_fail',
          'the trunk forks when its verifier fails',
        )
        assert.ok(artifacts.includes(Branch.forkRecord))
        assert.deepEqual(
          Object.keys(JSON.parse(await read(Picker.probeScan)) as Picker.ProbeScan).sort(),
          ['0', '1', '2'],
          'the scan of every probe slot is kept, also of the trunk probe forked before the others',
        )
      } else assert.equal(record.fork, undefined)
      assert.deepEqual(
        JSON.parse(await read(Picker.probes)) as number[],
        [0, 1, 2],
        'each branch was verified in a probe slot forked live from it, once',
      )
      if (backend === 'dir')
        assert.equal(
          new Set(verifierPrompts.map((prompt) => prompt.pwd)).size,
          3,
          'each branch was verified in its own probe slot',
        )
      assert.ok(verifierPrompts.length >= 3, 'every verifier reported what it saw')
      assert.ok(
        verifierPrompts.every((prompt) => prompt.others === 0),
        'no verifier found the mark another verifier left, so each probed a slot of its own, on every backend: ' +
          JSON.stringify(verifierPrompts),
      )
      if (backend === 'dir')
        assert.ok(
          verifierPrompts.every((prompt) => /-v[0-2]\//.test(prompt.pwd + '/')),
          'every verifier probed in its own probe slot: ' + JSON.stringify(verifierPrompts),
        )
      const turns = (await read('agent/turns.jsonl'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { request_id: string; session: string })
      assert.deepEqual(
        turns.map((turn) => turn.request_id).sort(),
        ['attempt', 'attempt', 'attempt', Picker.requestId, Picker.requestId, Picker.requestId],
        'three branches worked and three verifiers checked them, without a self-check',
      )
      assert.equal(new Set(turns.map((turn) => turn.session)).size, 6)
      const grades = JSON.parse(await read(Picker.grades)) as {
        [index: string]: { reward: number | null }
      }
      assert.deepEqual(
        Object.keys(grades).sort(),
        ['0', '1'],
        'the branches not kept are graded after the pick, for analysis',
      )
      assert.ok(Object.values(grades).every((grade) => grade.reward === 0))
      const spent = JSON.parse(await read(Picker.usageRecord)) as Picker.Usage
      assert.equal(spent.verifierCalls, 3)
      const usage = detail['result'].usage as Atif.Usage
      assert.equal(
        usage.modelCalls,
        branchRequests.length,
        'the usage of the attempt counts every branch and every verifier',
      )
      assert.equal(branchRequests.filter((request) => request.check).length, 6)
      assert.match(await read('verifier/test-stdout.txt'), /greeting.txt is correct/)
      console.log(
        scenario +
          ': branch ' +
          record.chosen +
          ' kept by an independent verifier (' +
          picked.evidence +
          ')' +
          (record.fork ? ' after a fork for ' + record.fork.reason : '') +
          '; others graded after the pick: ' +
          JSON.stringify(grades) +
          '; usage ' +
          usage.modelCalls +
          ' model calls',
      )
      await pass()
      return
    }

    if (lazying) {
      const detail = details[0]!
      assert.equal(details.length, 1)
      assert.equal(detail['attempt'].outcome, 'passed', JSON.stringify(detail['attempt'].failure))
      const read = (name: string) => api.artifact(created.id, detail['attempt'].id, name)
      const artifacts = detail['artifacts'] as string[]
      const record = JSON.parse(await read('agent/branches.json')) as Branch.Record
      const turns = (await read('agent/turns.jsonl'))
        .trim()
        .split('\n')
        .map(
          (line) => JSON.parse(line) as { deadline: unknown; request_id: string; session: string },
        )
      const usage = detail['result'].usage as Atif.Usage
      if (lazyPass) {
        assert.deepEqual(
          record.branches.length,
          1,
          'a trunk whose self-check is verified never forks',
        )
        assert.equal(record.chosen, 0)
        assert.equal(record.fork, undefined)
        const trunk = record.branches[0]!
        assert.ok(trunk.state === 'completed' && trunk.verdict === 'pass')
        assert.equal(trunk.evidence?.command, 'sh greeting_test.sh')
        assert.ok(!artifacts.includes(Branch.forkRecord), 'no fork is recorded')
        assert.ok(!artifacts.some((name) => name.startsWith('agent/branch-')))
        assert.deepEqual(
          turns.map((turn) => turn.request_id),
          ['attempt', Branch.checkRequestId],
          'the trunk alone is sent a turn to work and a turn to check',
        )
        assert.equal(new Set(turns.map((turn) => turn.session)).size, 1)
        assert.equal(
          branchRequests.length,
          4,
          'the trunk asks twice to work and twice to check: for a call and for its answer',
        )
        assert.equal(usage.modelCalls, 4, 'the usage of the attempt is that of one session')
        assert.equal(usage.inputTokens, 4 * 100)
        assert.equal(usage.outputTokens, 4 * 7)
      } else {
        assert.equal(record.fork?.reason, 'unverified', 'the trunk forks when its check fails')
        assert.ok(artifacts.includes(Branch.forkRecord))
        const verdicts = record.branches.map((branch) =>
          branch.state === 'completed'
            ? branch.verdict + (branch.evidence ? '+evidence' : '')
            : branch.state,
        )
        assert.deepEqual(
          verdicts,
          ['fail', 'pass', 'pass+evidence'],
          'the trunk fails its test, branch 1 claims PASS behind || true, branch 2 passes its test',
        )
        assert.equal(record.chosen, 2, 'the first branch with a verified PASS is kept, not a claim')
        assert.equal(turns.length, 6, 'the trunk and two forked branches each work and check')
        assert.equal(new Set(turns.map((turn) => turn.session)).size, 3)
        assert.ok(turns.every((turn) => turn.deadline !== null))
        assert.equal(
          branchRequests.length,
          12,
          'the trunk and two forked branches each ask twice to work and twice to check',
        )
        assert.equal(
          usage.modelCalls,
          12,
          'the usage of the attempt counts the trunk and every branch',
        )
        assert.equal(usage.inputTokens, 12 * 100)
        assert.equal(usage.outputTokens, 12 * 7)
        assert.match(await read('agent/branch-0/trajectory.json'), /SELF-CHECK: FAIL/)
        assert.match(await read('agent/branch-1/trajectory.json'), /claim-pass/)
      }
      assert.match(await read('agent/trajectory.json'), /SELF-CHECK: PASS/)
      assert.match(await read('verifier/test-stdout.txt'), /greeting.txt is correct/)
      console.log(
        scenario +
          ': ' +
          record.branches.length +
          ' session(s), branch ' +
          record.chosen +
          ' kept' +
          (record.fork ? ' after a fork for ' + record.fork.reason : ' without a fork') +
          '; usage ' +
          usage.modelCalls +
          ' model calls, ' +
          usage.inputTokens +
          ' input and ' +
          usage.outputTokens +
          ' output tokens',
      )
      await pass()
      return
    }

    if (branching) {
      const detail = details[0]!
      assert.equal(details.length, 1)
      assert.equal(detail['attempt'].outcome, 'passed', JSON.stringify(detail['attempt'].failure))
      const read = (name: string) => api.artifact(created.id, detail['attempt'].id, name)
      const record = JSON.parse(await read('agent/branches.json')) as Branch.Record
      const verdicts = record.branches.map((branch) =>
        branch.state === 'completed' ? branch.verdict : branch.state,
      )
      assert.equal(verdicts.filter((verdict) => verdict === 'pass').length, 1, verdicts.join(' '))
      const turns = (await read('agent/turns.jsonl'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { deadline: unknown; session: string })
      assert.equal(
        turns.length,
        6,
        'each of 3 branches was sent a turn to work and a turn to check',
      )
      assert.equal(new Set(turns.map((turn) => turn.session)).size, 3)
      assert.ok(
        turns.every((turn) => turn.deadline !== null),
        'every turn of a branch was sent a deadline',
      )
      if (backend === 'dir') assert.deepEqual(verdicts, ['fail', 'fail', 'pass'])
      assert.equal(
        record.chosen,
        verdicts.indexOf('pass'),
        'the only branch whose self-check passed is kept',
      )
      if (backend !== 'dir')
        assert.equal(branchSessions.size, 3, 'each branch asks its model in its own session')
      assert.equal(
        branchRequests.length,
        12,
        'each of 3 branches asks twice to work and twice to check: for a call and for its answer',
      )
      assert.equal(branchRequests.filter((request) => request.check).length, 6)
      const usage = detail['result'].usage as Atif.Usage
      assert.equal(usage.modelCalls, 12, 'the usage of the attempt counts every branch')
      assert.equal(usage.inputTokens, 12 * 100)
      assert.equal(usage.outputTokens, 12 * 7)
      for (const index of [0, 1, 2].filter((index) => index !== record.chosen)) {
        assert.match(await read('agent/branch-' + index + '/trajectory.json'), /SELF-CHECK: FAIL/)
      }
      assert.match(await read('agent/trajectory.json'), /SELF-CHECK: PASS/)
      assert.match(await read('verifier/test-stdout.txt'), /greeting.txt is correct/)
      console.log(
        'branches: 3 branches forked from one ' +
          backend +
          ' slot, branch ' +
          record.chosen +
          ' kept by its self-check and verified alone; usage ' +
          usage.modelCalls +
          ' model calls, ' +
          usage.inputTokens +
          ' input and ' +
          usage.outputTokens +
          ' output tokens across every branch',
      )
      await pass()
      return
    }

    if (preflighted) {
      const detail = details[0]!
      assert.equal(details.length, 1)
      assert.equal(detail['attempt'].outcome, 'passed', JSON.stringify(detail['attempt'].failure))
      const facts = await api.artifact(created.id, detail['attempt'].id, 'agent/preflight.txt')
      for (const line of [
        /^os: .*; arch \S+; user \S+; cwd \S+$/m,
        /^cpus: \d+ \(nproc\)/m,
        /^memory: [0-9.]+ GiB total/m,
        /^disk: [0-9.]+ GiB free at /m,
        /^missing: /m,
        /^network: pypi\.org (reachable|unreachable)$/m,
      ])
        assert.match(facts, line)
      if (backend !== 'dir') {
        assert.match(facts, /^os: Alpine Linux .*; cwd \/app$/m, 'the probe runs in the guest')
        assert.match(facts, /^missing: .*\bpython3\b/m, 'the probe sees the tools of the guest')
      }
      const prompt = preflightInputs[0] ?? ''
      assert.ok(
        prompt.includes('<environment_facts>') &&
          prompt.includes(JSON.stringify(facts.trim().split('\n')[0]!).slice(1, -1)),
        'the first prompt of the session carries the facts of the probe',
      )
      assert.match(
        await api.artifact(created.id, detail['attempt'].id, 'verifier/test-stdout.txt'),
        /greeting.txt is correct/,
      )
      console.log(
        'preflight: the probe ran in the ' +
          backend +
          ' slot as ' +
          /user ([^;\s]+)/.exec(facts)![1] +
          ' and its ' +
          facts.trim().split('\n').length +
          ' lines reached the first prompt',
      )
      await pass()
      return
    }

    if (direct) {
      const names = (wanted: string) => directRequests.filter((r) => r.tools.includes(wanted))
      for (const detail of details) {
        const agent = detail['result'].agent.id as string
        assert.equal(detail['attempt'].outcome, 'passed', JSON.stringify(detail['attempt'].failure))
        const events = await api.artifact(created.id, detail['attempt'].id, 'agent/events.jsonl')
        if (agent !== 'direct')
          assert.ok(
            events.includes('job_start'),
            'the cells of the ' +
              agent +
              ' agent list the job tools, as nanocode exec declares them for codex',
          )
        const called = events
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line).event?.event)
          .flatMap((event) => (event?.type === 'tool.call' ? [event.payload.tool as string] : []))
        assert.deepEqual(
          called,
          agent === 'direct' ? ['exec_command'] : ['exec', 'exec_command'],
          'the model of the ' + agent + ' agent called ' + called.join(', '),
        )
        assert.equal(
          detail['result'].usage.modelCalls,
          2,
          'a codex session asks its model for a call and for its answer',
        )
      }
      assert.deepEqual(
        [names('exec').length, names('wait').length, names('exec_command').length],
        [4, 4, 2],
        'a session with direct tools is given exec_command and neither exec nor wait, and the two Code Mode sessions beside it exec and wait',
      )
      assert.ok(
        names('exec_command').every((request) => !request.tools.includes('exec')),
        'no session is given both exec and the tools of the hand',
      )
      assert.ok(
        names('exec').every((request) => request.cells.includes('exec_command')),
        'a session in Code Mode is told with exec which tools its cells call',
      )
      const jobs = ['job_start', 'job_wait', 'job_kill']
      assert.ok(
        names('exec').every((request) => jobs.every((name) => request.cells.includes(name))),
        'the exec tool of every codex session in Code Mode declares job_start, job_wait and job_kill, as nanocode exec does',
      )
      assert.ok(
        codexCells.length > 0 &&
          codexCells.every((cell) => jobs.every((name) => cell?.includes(name))),
        'ALL_TOOLS of every codex cell holds the job tools: ' + JSON.stringify(codexCells),
      )
      assert.ok(
        directRequests.every(
          (request) =>
            request.tools.includes('spawn_agent') || request.cells.includes('spawn_agent'),
        ),
        'a codex session is given the tool that starts a subagent, as a tool of its own or of its cells, as in nanocode exec',
      )
      assert.deepEqual(
        directRequests.flatMap((request) =>
          request.tools.includes('exec_command') && request.output ? [request.output] : [],
        ).length,
        1,
      )
      assert.match(
        directRequests.find((r) => r.tools.includes('exec_command') && r.output)!.output,
        /direct-42/,
        'the model read what its command printed on the hand',
      )
      console.log(
        'direct: the model of one session was given ' +
          names('exec_command')[0]!.tools.join(', ') +
          ' and the model of the other ' +
          names('exec')[0]!.tools.join(', '),
      )
      await pass()
      return
    }

    if (subagent) {
      const row = details[0]!
      const asked = (child: boolean) =>
        subagentRequests
          .filter((request) => request.child === child)
          .map((request) => request.decision)
      console.log(
        'subagent: the model of the session was asked ' +
          asked(false).join(', ') +
          ' and the model of its subagent ' +
          asked(true).join(', ') +
          (subagentKill
            ? ', and the Worker was killed after ' +
              subagentKill +
              ' and answered again after ' +
              (backAt! - lostAt!) +
              ' ms'
            : ''),
      )
      assert.equal(row['attempt'].outcome, 'passed', JSON.stringify(row['attempt'].failure))
      const usage = row['result'].usage as Atif.Usage
      assert.equal(
        usage.modelCalls,
        answered,
        'the model calls of the row are the requests the model endpoint answered',
      )
      const trajectory = JSON.parse(
        await api.artifact(created.id, row['attempt'].id, 'agent/trajectory.json'),
      ) as Atif.Trajectory
      const [child, ...others] = trajectory.subagent_trajectories ?? []
      assert.ok(child && !others.length, 'the trajectory holds the one subagent of the session')
      assert.match(child.steps[0]!.message, new RegExp(subagentTask))
      assert.deepEqual(
        trajectory.steps.flatMap((step) =>
          (step.observation?.results ?? []).flatMap((result) =>
            result.subagent_trajectory_ref
              ? [
                  step.tool_calls?.find((call) => call.tool_call_id === result.source_call_id)
                    ?.function_name,
                  ...result.subagent_trajectory_ref.map((ref) => ref.trajectory_id),
                ]
              : [],
          ),
        ),
        ['spawn_agent', child.trajectory_id],
        'the result of the call that started the subagent names its trajectory',
      )
      const cost = (part: Atif.Trajectory) => part.final_metrics.total_cost_usd
      assert.equal(usage.costUsd, cost(trajectory))
      assert.ok(
        cost(child)! > 0 && cost(trajectory)! > cost(child)!,
        'the cost of a session is its own and that of its subagent',
      )
      assert.deepEqual(
        [asked(false), asked(true)],
        [
          ['spawn_agent', 'wait_agent', 'Bash', 'final', 'final'],
          ['Bash', 'submit_result', 'final'],
        ],
        'the model of the session and the model of its subagent are asked each request once',
      )
      assert.deepEqual(
        [
          usage.modelCalls,
          usage.inputTokens,
          usage.cachedTokens,
          usage.outputTokens,
          usage.toolCalls,
        ],
        [5 + 3, 5 * 8 + 3 * 42, 3 * 12, 5 * 4 + 3 * 6, 6 + 4],
        'the usage of the session is its five model calls and the three of its subagent',
      )
      assert.deepEqual(
        [trajectory, child].map((part) => [
          part.steps.filter((step) => step.source === 'agent').length,
          part.final_metrics.extra.model_calls,
          part.final_metrics.extra.tool_calls,
        ]),
        [
          [5, 8, 10],
          [3, 3, 4],
        ],
        'the steps of the subagent are under its own trajectory, and the totals of the session count them',
      )
      if (subagentKill) {
        assert.ok(restarted, 'the Worker was killed during the run')
        assert.equal(status['lostClaims'], 0, 'the claim of the row outlives the Worker')
      } else
        assert.deepEqual(
          [trajectory, child].map((part) => part.steps.map((step) => step.source).join(' ')),
          ['user agent agent agent agent user agent', 'user agent agent agent'],
        )
      await pass()
      return
    }

    if (alone) {
      const detail = details[0]!
      const machine = status['sandboxes'][0].capabilities.memory_mb as number
      assert.equal(detail['attempt'].outcome, 'passed', JSON.stringify(detail['attempt'].failure))
      assert.ok(
        detail['result'].sandbox.memoryMb > Math.floor(machine * 0.8),
        'a row that runs alone gets more than the runner admits to rows that share: ' +
          detail['result'].sandbox.memoryMb +
          ' MB of ' +
          machine,
      )
      assert.ok(detail['result'].sandbox.memoryMb < machine)
      console.log(
        'alone: ' + detail['result'].sandbox.memoryMb + ' MB of a machine with ' + machine + ' MB',
      )
      await pass()
      return
    }

    if (derived) {
      assert.deepEqual(
        details.map((detail) => detail['attempt'].outcome),
        directories.map(() => 'passed'),
      )
      const threads = Cpus.threads(pinned.length, await Cpus.limit(Cpus.host))
      const slots = Cpus.slots(threads, 0)
      const vcpus = Cpus.vcpus(threads, { held: 0, perThread: Cpus.cpusPerThread })
      assert.ok(
        vcpus < total && total <= slots,
        'the vCPUs of the runner bound the rows, not its slots',
      )
      assert.equal(
        status['sandboxes'][0].capabilities.cpus,
        threads,
        'a runner reports the hardware threads it may use, by its affinity and the quota of its control groups',
      )
      assert.equal(
        status['sandboxes'][0].capabilities.slots,
        slots,
        'a runner reports its slots beside its threads',
      )
      assert.equal(
        status['sandboxes'][0].capabilities.vcpus,
        vcpus,
        'and the vCPUs its rows may declare at once',
      )
      assert.equal(peak, vcpus, 'rows of one vCPU run one a thread, whatever slots are free')
      if (wide) {
        const declared = (detail: Record<string, any>) =>
          Math.ceil(
            imported.tasks.find((task) => task.name === detail['attempt'].task)!.resources.cpus,
          )
        const widest = details.find((detail) => declared(detail) > vcpus)!
        assert.ok(
          details.every(
            (detail) =>
              detail === widest ||
              detail['result'].finishedAt <= widest['result'].startedAt ||
              widest['result'].finishedAt <= detail['result'].startedAt,
          ),
          'a row that declares more vCPUs than its runner admits runs while no other row does',
        )
        const changes = details
          .flatMap((detail) => {
            const taken = Math.min(declared(detail), vcpus)
            return [
              [detail['result'].startedAt as number, taken],
              [detail['result'].finishedAt as number, -taken],
            ]
          })
          .sort((left, right) => left[0]! - right[0]! || left[1]! - right[1]!)
        let flight = 0
        for (let index = 0, held = 0; index < changes.length; index++) {
          held += changes[index]![1]!
          flight = Math.max(flight, held)
        }
        assert.equal(
          flight,
          vcpus,
          'the declared vCPUs in flight reach one a thread and no more, a wider row taken at that bound',
        )
        console.log(
          'wide: a runner that may use ' +
            threads +
            ' hardware threads admitted ' +
            vcpus +
            ' declared vCPUs, had at most ' +
            flight +
            ' in flight over ' +
            total +
            ' rows, and ran the row that declares ' +
            declared(widest) +
            ' alone',
        )
        await pass()
        return
      }
      console.log(
        'threads: a runner that was given no slot count and may use ' +
          threads +
          ' hardware threads had ' +
          slots +
          ' slots, admitted ' +
          vcpus +
          ' declared vCPUs and ran at most ' +
          peak +
          ' of ' +
          total +
          ' rows at once',
      )
      await pass()
      return
    }

    if (overcommitted && isolating) {
      for (const detail of details) assert.equal(detail['attempt'].outcome, 'passed')
      const declaredMb = Math.floor(admittedMb / 2) + 1
      assert.ok(2 * declaredMb > admittedMb, 'by what they declare, one row runs at a time')
      const said = Fs.readFileSync(Path.join(out, 'runner-a.log'), 'utf8')
      assert.match(said, / isolates its rows: they run on the vCPUs and memory their tasks declare/)
      assert.doesNotMatch(said, / MB counted as the machine uses it, not as rows declare it, /)
      assert.equal(
        peak,
        1,
        'a run that isolates its rows admits them by what they declare, though its runner overcommits',
      )
      console.log(
        'overcommit, isolated: a runner with --memory-overcommit that admits ' +
          admittedMb +
          ' MB ran ' +
          peak +
          ' of ' +
          total +
          ' rows at once, each declaring ' +
          declaredMb +
          ' MB',
      )
      await pass()
      return
    }

    if (overcommitted) {
      for (const detail of details) assert.equal(detail['attempt'].outcome, 'passed')
      const declaredMb = Math.floor(admittedMb / 2) + 1
      assert.ok(2 * declaredMb > admittedMb, 'by what they declare, one row runs at a time')
      assert.match(
        Fs.readFileSync(Path.join(out, 'runner-a.log'), 'utf8'),
        / MB counted as the machine uses it, not as rows declare it, /,
      )
      assert.ok(
        peak > 1,
        'rows that declare more than the runner admits together run at once while the machine has what each declares free',
      )
      console.log(
        'overcommit: a runner that admits ' +
          admittedMb +
          ' MB ran ' +
          peak +
          ' of ' +
          total +
          ' rows at once, each declaring ' +
          declaredMb +
          ' MB',
      )
      await pass()
      return
    }

    if (packing) {
      const started: Record<string, number> = {}
      for (const detail of details) {
        assert.equal(detail['attempt'].outcome, 'passed')
        started[detail['attempt'].task] = detail['result'].startedAt
      }
      assert.equal(peak, 2, 'two attempts fit the memory of the sandbox at once')
      assert.ok(
        started['nanoeval/write-greeting']! < started['nanoeval/uppercase-message']!,
        'a small attempt starts while a larger one ahead of it waits for memory',
      )
      const waitedMs = started['nanoeval/uppercase-message']! - Math.min(...Object.values(started))
      console.log(
        'packing: the attempt that waited for memory was claimed ' +
          waitedMs +
          ' ms after the first',
      )
      assert.ok(
        waitedMs < (leaseSec * 1000) / 3,
        'an attempt that waited for memory is claimed when a slot frees, before the held claim of its runner runs out',
      )
      await pass()
      return
    }

    if (scenario === 'disk') {
      for (const attempt of status['attempts'] as Record<string, any>[]) {
        assert.equal(attempt['outcome'], 'errored')
        assert.equal(attempt['failure'].kind, 'environment')
        assert.match(attempt['failure'].message, /MB of free disk with no attempt running/)
      }
      assert.deepEqual(
        (await there('ls ' + disks)).split('\n').filter(Boolean).sort(),
        [],
        'a runner short of disk removes every disk that no row of it uses, of its run and of others',
      )
      await pass()
      return
    }

    if (scenario === 'disks') {
      assert.deepEqual(
        Fs.readdirSync(Path.join(cache, 'disks')).filter((name) => name.endsWith('.ext4')),
        [Path.basename(kept!)],
        'a disk that the run unpacked is removed with its last attempt, and one the machine had is kept',
      )
      assert.deepEqual(
        Fs.readdirSync(Path.join(cache, 'blobs')).filter((name) =>
          imported.tasks.some((task) => blobOf(task).digest === name),
        ),
        [],
        'no packed disk stays in the cache',
      )
    }

    assert.equal(status['counts'].errored, 0, 'no attempt may end in an infrastructure error')
    assert.equal(status['counts'].passed + status['counts'].failed, total)
    const pins = status['nanocode'] as Pins.Pins
    assert.equal(
      pins.harness,
      harness.vars['NANOCODE_TS_REVISION'] ??
        Pins.pinned(
          (
            JSON.parse(Fs.readFileSync('package.json', 'utf8')) as {
              dependencies: Record<string, string>
            }
          ).dependencies['nanocode-ts']!,
        ),
      'the run records the nanocode-ts build of its Worker',
    )
    assert.equal(pins.hands.length, 1, 'every runner reports the hand it placed')
    const placed = bundled
      ? Pins.release(Slot.runtime.release)
      : guest
        ? undefined
        : await Runner.hand(process.env)
    if (placed) assert.equal(pins.hands[0], placed, 'the hand is the one of this run')
    const paid = planned
      ? { payer: 'plan' }
      : mock
        ? { payer: 'gateway' }
        : model === 'codex-plan'
          ? { payer: 'login', through: 'relay' }
          : model === 'claude-plan'
            ? { payer: 'login' }
            : model === 'anthropic'
              ? { payer: 'key' }
              : { payer: 'key', through: 'base' }
    for (const agent of agents) {
      const row = status['agents'][agent.id] as Result.AgentSummary
      if (agent.provider === 'oracle') {
        assert.deepEqual(row.routes, [], 'an oracle reaches no model')
        continue
      }
      assert.equal(
        row.routes.length,
        1,
        'the attempts of ' +
          agent.id +
          ' reached their model one way: ' +
          JSON.stringify(row.routes),
      )
      const { effort, host, transport, ...payer } = row.routes[0]!
      assert.deepEqual(payer, paid, 'the run records who paid for the model of ' + agent.id)
      assert.ok(
        summary(status).includes('\nmodel route of ' + agent.id + ': '),
        'the summary says how the model of ' + agent.id + ' was reached',
      )
      const scriptedModel = model === 'scripted' || installed
      if (Installed.is(agent.provider))
        assert.deepEqual(
          [effort, host, transport],
          [undefined, undefined, undefined],
          'an installed agent has no session that reports its transport',
        )
      else if (scriptedModel) {
        assert.equal(
          transport,
          agent.provider === 'claude' ? 'messages_sse' : 'responses_https_sse',
          'the run records the transport the sessions of ' + agent.id + ' reported',
        )
        assert.equal(host, agent.provider === 'claude' ? undefined : 'api.openai.com')
        assert.equal(typeof effort, 'string', 'the run records the effort of ' + agent.id)
      }
      const calls = details
        .filter((detail) => detail['result']?.agent.id === agent.id)
        .reduce((all, detail) => all + (detail['result'].usage?.modelCalls ?? 0), 0)
      if (scriptedModel)
        assert.equal(
          row.reasoningTokens,
          (Installed.is(agent.provider)
            ? Installed.provider(agent.provider, agent.api)
            : agent.provider) === 'codex'
            ? 3 * calls
            : null,
          'the reasoning tokens of ' + agent.id + ' are those its model calls reported',
        )
    }
    if (!attached && !fleet && !turnLost && !lapse && !scaling)
      assert.equal(peak, Math.min(slots, total), 'the sandbox fills every slot')
    if (cached) {
      if (!disk) throw new Error('the cache scenario runs on krun or ns slots')
      const kept = async () =>
        (await there('ls -A ' + (guest ? Guest.root + '/cache' : cache) + '/verifier 2>/dev/null'))
          .split('\n')
          .filter(Boolean).length
      const verified = async (run: string) => {
        let finished: Record<string, any>
        for (;;) {
          finished = await api.status(run)
          if (finished['state'] === 'finished') break
          if (Date.now() - started > 20 * 60_000)
            throw new Error('the run did not finish:\n' + summary(finished))
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        const attempt = finished['attempts'][0] as { id: string; outcome: string }
        assert.equal(attempt.outcome, 'passed', summary(finished))
        const read = (name: string) => api.artifact(run, attempt.id, 'verifier/' + name)
        return [(await read('cache.txt')).trim(), (await read('variable.txt')).trim()]
      }
      const directory = '/var/cache/nanoeval-verifier/uv'
      assert.deepEqual(await verified(created.id), ['miss', 'unset'])
      assert.equal(await kept(), 0, 'the attempt of a model keeps nothing for later verifiers')
      const solved = { ...config, agents: [oracle], name: config.name + '-oracle' }
      assert.deepEqual(await verified((await api.create(solved)).id), ['miss', directory])
      assert.equal(await kept(), 1, 'the attempt of the oracle kept its downloads')
      assert.deepEqual(await verified((await api.create(config)).id), ['hit', directory])
      assert.deepEqual(await verified((await api.create(solved)).id), ['hit', directory])
      const plain = { ...config, sandbox: { ...config.sandbox, verifierCache: undefined } }
      assert.deepEqual(await verified((await api.create(plain)).id), ['miss', 'unset'])
      assert.equal(await kept(), 1)
    } else if (closed || isolated || slotGone) {
      for (const attempt of status['attempts'] as { id: string; outcome: string }[])
        assert.equal(
          attempt.outcome,
          'passed',
          await api.artifact(created.id, attempt.id, 'verifier/test-stdout.txt'),
        )
    } else if (midturn) {
      const row = details[0]!
      const asked = midturnRequests.map((request) => request.decision)
      console.log(
        'midturn: the Worker was killed ' +
          midturnKills[killAt]!.ms +
          ' ms after ' +
          midturnKills[killAt]!.after +
          ' and answered again after ' +
          (backAt! - lostAt!) +
          ' ms; its model was asked ' +
          asked.join(', '),
      )
      assert.equal(row['attempt'].outcome, 'passed', JSON.stringify(row['attempt'].failure))
      assert.equal(status['lostClaims'], 0, 'the claim of the row outlives the Worker')
      assert.deepEqual(
        asked,
        midturnPair
          ? ['exec 1', 'exec 2a+exec 2b', 'wait', 'exec 3', 'final']
          : [
              'exec 1',
              'exec 2',
              'exec 3',
              ...(killAt === 'model' ? ['exec 3'] : []),
              'exec 4',
              'wait',
              'exec 5',
              'exec 6',
              'final',
              'final',
            ],
        'a turn whose Worker was killed goes on where it was, and asks again only the request that was not answered',
      )
      const digests = midturnRequests.map((request) => request.digest)
      assert.equal(
        new Set(digests).size,
        midturnPair ? 5 : 9,
        'no request that was answered is sent again',
      )
      if (killAt === 'model')
        assert.equal(
          digests[2],
          digests[3],
          'the request that was not answered is sent again as it was',
        )
      assert.deepEqual(
        midturnRequests
          .at(-1)!
          .last.split('\n')
          .filter((line) => line.startsWith('step-'))
          .sort(),
        (midturnPair ? ['1', '2a', '2b', '3'] : ['1', '2', '3', '4', '5', '6']).map(
          (step) => 'step-' + step,
        ),
        'every command of the turn ran once',
      )
      assert.ok(
        midturnRequests.every((request) => !request.read.includes('outcome unknown')),
        'the model read the result of every cell that had finished',
      )
      const read = (name: string) => api.artifact(created.id, row['attempt'].id, name)
      assert.deepEqual(
        JSON.parse(await read('agent/trajectory.json')).steps.map(
          (step: { source: string }) => step.source,
        ),
        midturnPair
          ? ['user', ...asked.map(() => 'agent')]
          : [
              'user',
              ...asked.slice(killAt === 'model' ? 2 : 1).map(() => 'agent'),
              'user',
              'agent',
            ],
        'the trajectory has the instruction once, a step for each response and, for claude, the finish check before the last one',
      )
      const events = await read('agent/events.jsonl')
      assert.ok(
        !events.includes('"outcome_unknown":true'),
        'no tool call of the turn has an unknown outcome',
      )
      const called = events
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).event?.event)
        .flatMap((event) => (event?.type === 'tool.call' ? [event.payload.call_id as string] : []))
      assert.equal(
        row['result'].usage.toolCalls,
        new Set(called).size,
        'a tool call that the session publishes again is one tool call',
      )
      if (!midturnPair)
        assert.equal(
          row['result'].usage.toolCalls,
          13,
          'six cells of one command each and one wait are 13 tool calls',
        )
      assert.equal(
        (await read('agent/model-requests.jsonl')).trim().split('\n').length,
        answered,
        'the requests of the row are those the model endpoint answered',
      )
    } else if (model === 'scripted' || installed) {
      if (scenario === 'restart' && !installed)
        for (const attempt of status['attempts'] as { id: string }[])
          assert.ok(
            !(await api.artifact(created.id, attempt.id, 'agent/events.jsonl')).includes(
              '"outcome_unknown":true',
            ),
            'no tool call of a session whose Worker was killed has an unknown outcome',
          )
      assert.equal(status['agents'].right.passed, total / 2)
      assert.equal(status['agents'].wrong.failed, total / 2)
      assert.equal(status['agents'].right.passAtK['1'], 1)
      assert.equal(status['agents'].wrong.passAtK['1'], 0)
    } else if (unsound) {
      assert.equal(status['counts'].passed, total - 1, 'every solution but the stale one passes')
      assert.equal(status['counts'].failed, 1, 'the stale solution fails its verifier')
    } else if (model === 'oracle') {
      assert.equal(status['counts'].passed, total, 'every solution passes its verifier')
    } else {
      assert.ok(status['counts'].passed > 0, 'the model solves at least one task')
    }

    if (slotGone) {
      const row = details[0]!
      const claims = row['claims'] as Record<string, any>[]
      assert.deepEqual(
        claims.map((claim) => [claim['ending'], claim['phase']]),
        [
          ['released', goneIn],
          ['finished', 'verify'],
        ],
        'a row whose slot ended under it in the ' +
          goneIn +
          ' phase went back to the run and was finished by its next claim',
      )
      assert.match(
        claims[0]!['error'],
        /^the krun slot \S+ is not running any more: its process \d+ is gone$/,
      )
      assert.equal(status['lostClaims'], 1)
      assert.ok(
        (await api.timeline(created.id)).marks.some(
          (mark) => mark.name === 'attempt.gone' && mark.attempt === row['attempt'].id,
        ),
        'the timeline of the run says when the slot was found gone',
      )
      console.log(
        'gone: the row went back ' +
          (backAt! - lostAt!) +
          ' ms after its microVM was killed in the ' +
          goneIn +
          ' phase',
      )
      if (underAgent) {
        assert.ok(
          backAt! - lostAt! < (leaseSec * 1000) / 3,
          'a row whose slot ended under its agent goes back before a poll of its runner ends',
        )
        if (model === 'scripted')
          assert.ok(hungUp, 'the turn of a row that went back is stopped: its model request ended')
      }
    }
    if (shared) {
      const other = besideStatus!
      assert.deepEqual(
        other['counts'],
        status['counts'],
        'a run that is created while the runner is busy ends as the run before it',
      )
      assert.equal(status['lostClaims'] + other['lostClaims'], 0)
      for (const run of [status, other])
        assert.equal(run['runners'].length, 1, 'each run has the machine as one runner')
      assert.deepEqual(
        besidePool?.map((member) => member['state']).sort(),
        ['assigned', 'assigned', 'idle'],
        'a runner with two runs has a member for each and one more that stands by',
      )
      assert.equal(
        new Set(besidePool!.map((member) => member['machine'])).size,
        1,
        'the members are those of one machine',
      )
      const claims: [number, number][] = []
      for (const [run, rows] of [
        [created.id, status['attempts']],
        [beside!.id, other['attempts']],
      ] as [string, { id: string }[]][])
        for (const row of rows)
          for (const claim of (await api.attempt(run, row.id))['claims'] as Record<string, any>[])
            claims.push([claim['claimedAt'], 1], [claim['endedAt'], -1])
      claims.sort((left, right) => left[0] - right[0] || left[1] - right[1])
      let most = 0
      for (let index = 0, held = 0; index < claims.length; index++) {
        held += claims[index]![1]
        most = Math.max(most, held)
      }
      assert.equal(most, slots, 'the rows of both runs fill the slots of the runner, and no more')
      const marks = (await api.timeline(created.id)).marks
      const last = Math.max(
        ...marks.filter((mark) => mark.name === 'attempt.claimed').map((mark) => mark.at),
      )
      assert.ok(
        other['createdAt'] + other['start'].claimMs < last,
        'a row of the second run was claimed before the last row of the first',
      )
      console.log(
        'shared: the second run claimed ' +
          other['start'].claimMs +
          ' ms after it was created and finished after ' +
          (other['finishedAt'] - other['createdAt']) +
          ' ms, beside a run with a row in flight',
      )
      await standingAlone()
      const first = runners[0]!
      const exited = new Promise<number | null>((resolve) => first.child.once('exit', resolve))
      first.child.kill('SIGTERM')
      assert.equal(await exited, 0)
      assert.deepEqual(await members(), [], 'a runner that is stopped leaves the pool')
    }
    if (stopped) {
      const again = details.filter((detail) => detail['attempt'].claims > 1)
      assert.equal(again.length, 1, 'the row the stopped runner held was claimed again')
      assert.deepEqual(
        (again[0]!['claims'] as Record<string, any>[]).map((claim) => [
          claim['ending'],
          claim['phase'],
        ]),
        [
          ['released', 'run'],
          ['finished', 'verify'],
        ],
        'the stopped runner gave its row back once, and the runner that came next finished it',
      )
      assert.equal(status['lostClaims'], 1)
      assert.equal(status['strandedAt'], null, 'no row waits for a runner once the run is done')
      assert.ok(
        Date.now() - stoppedAt! < leaseSec * 1000,
        'a row that a stopped runner gave back does not wait for a lease to end',
      )
      assert.ok(
        Date.now() - started > config.limits.setupSec * 1000,
        'the runner was stopped later than the time a stranded row waits',
      )
      console.log(
        'stopped: the run finished ' +
          (Date.now() - stoppedAt!) +
          ' ms after its runner was stopped, ' +
          (Date.now() - started) +
          ' ms after it was created',
      )
    }
    if (turnLost) {
      const cost = MockGateway.modelUsd['/v1/messages']
      const again = details.filter((detail) => detail['attempt'].claims === 2)
      assert.equal(again.length, 1, 'the row whose session lost its turn was claimed again')
      assert.equal(status['lostClaims'], 1)
      const row = again[0]!
      const [first, second] = row['claims'] as Record<string, any>[]
      assert.deepEqual(
        [first!['ending'], first!['phase'], second!['ending']],
        ['forgotten', 'run', 'finished'],
        'the claim whose session lost the turn says so, and the next claim finished the row',
      )
      assert.equal(
        first!['error'],
        'the session ' +
          first!['session'] +
          ' answered 404 for the turn attempt: {"error":"request not found"}',
      )
      assert.ok(
        (await api.timeline(created.id)).marks.some(
          (mark) => mark.name === 'attempt.forgotten' && mark.attempt === row['attempt'].id,
        ),
        'the timeline of the run says when the session had lost the turn',
      )
      const requests = (
        await api.artifact(created.id, row['attempt'].id, 'agent/model-requests.jsonl')
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      assert.deepEqual(
        requests.map((entry) => [entry.claim, entry.status, entry.usage?.costUsd]),
        [
          [1, 200, cost],
          [2, 200, cost],
          [2, 200, cost],
          [2, 200, cost],
        ],
        'the response that the lost session was answered stays in the requests of its row',
      )
      assert.ok(
        Math.abs(row['result'].usage.costUsd - 3 * cost) < 1e-9,
        'the attempt has the cost of the session that finished it',
      )
      assert.equal(
        answered,
        details.reduce((sum, detail) => sum + (detail['attempt'].agent === 'wrong' ? 2 : 3), 0) + 1,
        'a session asks three times, one on Sonnet twice as it skips the finish check, and the session that lost its turn once more',
      )
      assert.ok(
        Math.abs(status['spend'].modelUsd - answered * cost) < 1e-9,
        'the model spend of the run keeps the response of the session that lost its turn',
      )
    }

    const phases: Record<string, number[]> = {}
    for (const detail of details) {
      const attempt = detail['attempt'] as { id: string }
      assert.ok(detail['artifacts'].includes('verifier/test-stdout.txt'))
      if (judged) {
        const graded = detail['attempt'].task === 'fixtures/judged-answer'
        assert.equal(detail['result'].judge?.requests, graded ? 1 : undefined)
        if (graded)
          assert.ok(
            detail['result'].judge.usage.modelCalls >= 1 &&
              detail['result'].judge.usage.inputTokens > 0,
            'a judge has the calls and the tokens of its session',
          )
        assert.equal(detail['result'].timing.judge !== undefined, graded)
        for (const name of ['verifier/judge-request.json', 'verifier/judge-response.json'])
          assert.equal(detail['artifacts'].includes(name), graded)
      } else if (model === 'oracle') {
        assert.deepEqual(
          detail['artifacts'].filter((name: string) => !name.startsWith('verifier/')),
          ['agent/oracle.txt'],
        )
        assert.ok(detail['artifacts'].includes('verifier/reward.txt'))
        assert.match(
          await api.artifact(created.id, attempt.id, 'agent/oracle.txt'),
          /solve\.sh exited with 0\n$/,
        )
      } else {
        const trajectory = JSON.parse(
          await api.artifact(created.id, attempt.id, 'agent/trajectory.json'),
        )
        assert.equal(trajectory.schema_version, 'ATIF-v1.7')
        assert.ok(trajectory.steps.length >= 2)
        assert.ok(trajectory.final_metrics.extra.tool_calls >= 1)
        if (installed) {
          const asked = detail['result'].agent as Config.Agent & { provider: Installed.Kind }
          const kind = asked.provider
          const codex = Installed.provider(kind, asked.api) === 'codex'
          const { costUsd, ...tokens } = fakeUsage['claude-code']
          const used = codex
            ? fakeUsage['codex-cli']
            : kind === 'claude-code'
              ? { ...tokens, costUsd }
              : tokens
          assert.deepEqual(
            detail['result'].usage,
            gateway
              ? { ...used, costUsd: MockGateway.modelUsd[codex ? '/v1/responses' : '/v1/messages'] }
              : installedKind && codex
                ? { ...used, costBy: 'list', costUsd: listUsd(fakeUsage['codex-cli']) }
                : used,
            'the agent whose model has a list price is priced by it, and the other has no cost',
          )
          assert.equal(trajectory.agent.name, kind)
          assert.equal(trajectory.steps[0].source, 'user')
          for (const name of ['agent/events.jsonl', 'agent/model-requests.jsonl'])
            assert.ok(detail['artifacts'].includes(name), name)
          const requests = (
            await api.artifact(created.id, attempt.id, 'agent/model-requests.jsonl')
          )
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
          assert.deepEqual(
            requests
              .filter((entry) => entry.claim === detail['attempt'].claims && !entry.refusal)
              .map((entry) => [entry.path, entry.status]),
            [
              [
                asked.api === 'chat' ? 'chat/completions' : codex ? 'responses' : 'v1/messages',
                200,
              ],
            ],
          )
          assert.equal(detail['result'].session.startsWith(created.id), true)
        }
      }
      for (const [phase, span] of Object.entries(
        detail['result'].timing as Record<string, { finishedAt: number; startedAt: number }>,
      ))
        (phases[phase] ??= []).push(span.finishedAt - span.startedAt)
    }

    if (installed) {
      const first = (status['attempts'] as { id: string }[])[0]!
      const presented: Record<string, string>[] = [
        {},
        { authorization: 'Bearer wrong' },
        { 'x-api-key': token },
      ]
      for (const headers of presented) {
        const refused = await fetch(
          url + '/v1/runs/' + created.id + '/model/' + first.id + '/responses',
          { body: '{}', headers, method: 'POST' },
        )
        assert.equal(refused.status, 401, 'the model endpoint of an attempt ends with its agent')
      }
      if (!gateway)
        assert.ok(
          Math.abs(
            status['spend'].modelUsd -
              (installedKind
                ? listUsd(fakeUsage['codex-cli']) *
                  (status['attempts'] as { agent: string }[]).filter(
                    (attempt) => attempt.agent === 'right',
                  ).length
                : fakeUsage['claude-code'].costUsd * (closed || slotGone ? 0 : total / 2)),
          ) < 1e-9,
          'the cost an installed agent reports counts against the model budget',
        )
    }

    if (mock) {
      const sum = (values: readonly number[]) => values.reduce((all, value) => all + value, 0)
      assert.deepEqual(mock.refused, [], 'every model request carried the one key as a bearer')
      if (model !== 'oracle') {
        assert.ok(mock.modelCosts.length >= total)
        assert.ok(
          Math.abs(status['spend'].modelUsd - sum(mock.modelCosts)) < 1e-9,
          'the model spend of the run is what the gateway reported as charged',
        )
        for (const detail of details)
          assert.ok(detail['result'].usage.costUsd > 0, 'every attempt has the cost it was charged')
        if (refusedPassing) {
          assert.deepEqual(
            mock.paymentRefusals.map((type) => type.split('/').at(-1)),
            ['delta-too-small', 'insufficient-balance', 'delta-too-small'],
            'three requests were refused in passing',
          )
          const requests: Record<string, any>[] = []
          for (const detail of details)
            for (const line of (
              await api.artifact(created.id, detail['attempt'].id, 'agent/model-requests.jsonl')
            )
              .trim()
              .split('\n'))
              requests.push(JSON.parse(line))
          assert.deepEqual(
            requests.filter((entry) => entry.status === 402).map((entry) => entry.refusal),
            ['passing', 'passing', 'passing'],
            'each refusal is in the requests of its attempt, and the request was sent again',
          )
          assert.equal(
            requests.filter((entry) => entry.status === 200).length,
            mock.modelCosts.length,
          )
        }
      }
      const estimateUsd = () =>
        (status['payments'] as { detail: string }[]).filter(
          (payment) =>
            (JSON.parse(payment.detail) as { description: string }).description ===
            'compute.renew estimated at the lease rate',
        ).length *
        (3 * MockGateway.callUsd + 2 * MockGateway.secondUsd)
      if (!warm) {
        const charged = status['key'].charged as {
          channelUsd: number
          outsideUsd: number
          usd: number
        }
        const recorded = status['spend'].modelUsd + status['spend'].sandboxUsd
        assert.ok(
          Math.abs(charged.channelUsd - recorded) < estimateUsd() + 1e-9,
          'what the channel of the key paid is what the run recorded: ' +
            JSON.stringify([charged, recorded]),
        )
        assert.ok(
          Math.abs(charged.outsideUsd - sum(mock.outside)) < 1e-9,
          'what the key was charged outside its channel is beside it, in no spend of the run',
        )
        assert.match(summary(status), /key charged: \$[0-9.]+ while the run ran, /)
      }
      const payments = (status['payments'] as { detail: string; usd: number }[]).map((payment) => ({
        operation: (JSON.parse(payment.detail) as { description: string }).description,
        usd: payment.usd,
      }))
      const micro = (charge: MockGateway.Charge) => Math.round(charge.usd * 1e6)
      const charged = () =>
        mock.log.flatMap((entry) => [
          ...(entry.late ? [] : [['compute.' + entry.operation, micro(entry)]]),
          ...(entry.refused === undefined
            ? []
            : [
                [
                  'compute.' +
                    entry.operation +
                    ' refused with ' +
                    entry.refused +
                    (entry.kept
                      ? ', of which the provider kept $' + Math.round(entry.kept * 1e6) / 1e6
                      : ''),
                  Math.round((entry.kept ?? 0) * 1e6) - micro(entry),
                ],
              ]),
        ])
      const paid = (list: readonly { detail: string; usd: number }[]) =>
        list.map((payment) => [
          (JSON.parse(payment.detail) as { description: string }).description,
          Math.round(payment.usd * 1e6),
        ])
      const order = (left: (string | number)[], right: (string | number)[]) =>
        String(left).localeCompare(String(right))
      const renewal = ([description, amount]: (string | number)[]) =>
        String(description).startsWith('compute.renew')
          ? [String(description).replace(' estimated at the lease rate', '')]
          : [description!, amount!]
      if (!warm) {
        assert.deepEqual(
          paid(status['payments']).map(renewal).sort(order),
          charged().map(renewal).sort(order),
          'the payments of the run are what the gateway charged and what it refused written back, each once, a renewal at the price it was estimated at',
        )
        assert.ok(
          Math.abs(status['spend'].sandboxUsd - sum(mock.charges.map((charge) => charge.usd))) <
            estimateUsd() + 1e-9,
          'the sandbox spend of the run is what the gateway charged, without what it refused',
        )
      }
      assert.deepEqual(
        mock.unavailable.map((charge) => charge.operation),
        lapse ? ['create'] : ['create', 'renew'],
        'the first sandbox and the first renewal were refused',
      )
      assert.ok(Math.abs(status['spend'].sandboxUsd - sum(payments.map((p) => p.usd))) < 1e-9)
      const operations = payments.map((payment) => payment.operation)
      assert.equal(operations[0], 'compute.create')
      if (!warm) assert.equal(operations.at(-1), 'compute.terminate')
      assert.equal(
        operations.some((operation) => operation.startsWith('compute.renew')),
        !lapse,
        'the lease was renewed while rows ran, unless no renewal is sold',
      )
      const leased = [...mock.sandboxes.values()]
      if (lapse) {
        assert.ok(leased.length >= 2)
        assert.ok(
          leased.every((sandbox) => sandbox.ended !== undefined && sandbox.renewals === 0),
          'every sandbox ended, by its lease or by the run, and none was renewed',
        )
      } else if (!warm) {
        const died = (status['sandboxes'] as { handle: string | null; id: number }[]).find(
          (row) => row.id === endedId,
        )?.handle
        assert.deepEqual(
          leased.map((sandbox) => sandbox.ended),
          capped || fleet || scaling
            ? [...mock.sandboxes.keys()].map((id) => (id === died ? 'died' : 'terminated'))
            : sooner
              ? ['lapsed', 'terminated']
              : ['terminated'],
          'every sandbox was terminated, not left to lapse, the one whose renewal was refused in passing too',
        )
      }
      assert.equal(status['sandboxes'][0].state, 'failed')
      assert.match(status['sandboxes'][0].error, /the gateway refused create with 503: /)
      assert.equal(status['sandboxes'].at(-1).state, warm ? 'kept' : 'closed')
      if (warm) {
        const kept = await standingBy(api)
        assert.equal(status['sandboxes'].at(-1).member, kept['id'])
        const second = await api.create({ ...config, name: config.name + '-again' })
        const again = await waitFor('the run on the kept sandbox', async () => {
          const current = await api.status(second.id)
          return current['state'] === 'finished' ? current : undefined
        })
        assert.deepEqual(again['counts'], status['counts'], 'the second run ends as the first')
        assert.equal(again['sandboxes'].length, 1, 'the second run opened no sandbox')
        assert.equal(again['sandboxes'][0].member, kept['id'], 'it took the kept sandbox')
        assert.equal(again['sandboxes'][0].state, 'kept')
        assert.ok(
          !paid(again['payments']).some(([operation]) => operation === 'compute.create'),
          'the second run paid for no sandbox',
        )
        assert.ok(again['start'].poolMs !== undefined && again['start'].sandboxMs === undefined)
        assert.ok(
          again['start'].claimMs < 2000,
          'a row was claimed ' + again['start'].claimMs + ' ms after the second run was created',
        )
        console.log('kept sandbox: ' + JSON.stringify(again['start']))
        if (backend !== 'dir' && slots < directories.length) {
          const fetched = (run: string) =>
            api
              .timeline(run)
              .then(({ marks }) => marks.filter((mark) => mark.name === 'attempt.disk.fetch'))
          assert.ok(
            (await fetched(created.id)).some((mark) => mark.attempt === undefined),
            'a disk of a queued row was fetched while the slot was busy',
          )
          assert.deepEqual(await fetched(second.id), [], 'the kept sandbox fetched no disk again')
        }
        await waitFor('the pool to pay the kept sandbox to the end of its idle time', async () =>
          (
            (await api.pool())['members'] as {
              idleUntil: number
              paidUntil: number
              state: string
            }[]
          ).every(
            (member) =>
              member.state === 'closed' ||
              (member.state === 'idle' && member.paidUntil >= member.idleUntil),
          )
            ? true
            : undefined,
        )
        mock.keep()
        const closed = await waitFor('the pool to terminate the kept sandbox', async () => {
          const pool = await api.pool()
          return (pool['members'] as { state: string }[]).every(
            (member) => member.state === 'closed',
          )
            ? pool
            : undefined
        })
        assert.equal(mock.sandboxes.size, 1, 'one sandbox served both runs')
        assert.equal([...mock.sandboxes.values()][0]!.ended, 'terminated')
        assert.equal(
          (await there('ls -A ' + sandboxes)).trim(),
          '',
          'no sandbox directory outlives the pool',
        )
        if (backend === 'ns')
          assert.equal(
            (
              await there(
                "ps -eo args= | grep -F '" +
                  sandboxes +
                  "/' | grep -E '^(unshare|[^ ]*nanoeval-net host) ' || true",
              )
            ).trim(),
            '',
            'no slot and no relay outlives the pool',
          )
        const idle = paid(closed['payments'])
        assert.equal(idle.at(-1)![0], 'compute.terminate', 'the pool terminated it')
        assert.ok(
          idle.some(([operation]) => String(operation).startsWith('compute.renew')),
          'the pool renewed the lease while the sandbox was idle',
        )
        assert.deepEqual(
          [...paid(status['payments']), ...paid(again['payments']), ...idle]
            .map(renewal)
            .sort(order),
          charged().map(renewal).sort(order),
          'the two runs and the pool recorded every charge of the gateway once',
        )
        assert.ok(
          Math.abs(
            closed['spendUsd'] -
              sum((closed['payments'] as { usd: number }[]).map((payment) => payment.usd)),
          ) < 1e-9,
        )
      }
    }
    if (unassigned && handed) {
      assert.deepEqual(
        [handed.member['id'], handed.member['runs']],
        [unassigned.member['id'], 1],
        'the member that was handed no runner serves the second run, and counts only that run',
      )
      const claimed = status['createdAt'] + status['start'].claimMs
      assert.ok(
        claimed - unassigned.before >= leaseSec * 1000,
        'the member stayed with the run that took it for its notice',
      )
      console.log(
        'taken: the member was seen with the first run ' +
          (unassigned.seen - unassigned.before) +
          ' ms after that run was asked for, the second run had it ' +
          (handed.at - unassigned.before) +
          ' ms after, and claimed a row ' +
          (claimed - unassigned.before) +
          ' ms after, ' +
          status['start'].claimMs +
          ' ms after it was created',
      )
      await standingAlone()
      const runner = runners[0]!
      const exited = new Promise<number | null>((resolve) => runner.child.once('exit', resolve))
      runner.child.kill('SIGTERM')
      assert.equal(await exited, 0, 'a standing runner that is stopped exits 0')
      assert.deepEqual(await members(), [], 'a runner that is stopped leaves the pool')
    }
    if (standing) {
      const member = await standingAlone()
      assert.ok(
        status['start'].claimMs < 2000,
        'a row was claimed ' + status['start'].claimMs + ' ms after the run was created',
      )
      const second = await api.create({ ...config, name: config.name + '-again' })
      const again = await waitFor('the second run of the standing runner', async () => {
        const current = await api.status(second.id)
        return current['state'] === 'finished' ? current : undefined
      })
      assert.deepEqual(again['counts'], status['counts'], 'the second run ends as the first')
      assert.ok(
        again['start'].claimMs < 2000,
        'a row was claimed ' + again['start'].claimMs + ' ms after the second run was created',
      )
      console.log(
        'standing runner: ' +
          JSON.stringify(status['start']) +
          ' ' +
          JSON.stringify(again['start']),
      )
      const before = await standingAlone()
      assert.ok(before['id'] > member['id'], 'each run was handed to a member of its own')
      await api.pool('close')
      const after = await waitFor('the runner to enrol again', async () => {
        const found = await members()
        return found.length === 1 && found[0]!['id'] > before['id'] && found[0]!['holding']
          ? found[0]
          : undefined
      })
      assert.equal(after['machine'], before['machine'], 'the same runner enrolled again')
      const third = await api.create({ ...config, name: config.name + '-enrolled' })
      const enrolled = await waitFor('the run of the runner that enrolled again', async () => {
        const current = await api.status(third.id)
        return current['state'] === 'finished' ? current : undefined
      })
      assert.deepEqual(enrolled['counts'], status['counts'])
      await standingAlone()
      const runner = runners[0]!
      const exited = new Promise<number | null>((resolve) => runner.child.once('exit', resolve))
      runner.child.kill('SIGTERM')
      assert.equal(await exited, 0, 'a standing runner that is stopped exits 0')
      assert.deepEqual(await members(), [], 'a runner that is stopped leaves the pool')
    }

    if (unsound) {
      const stale = (await api.results(created.id)).attempts.find(
        (attempt) => attempt.task.name === 'fixtures/stale-solution',
      )!
      assert.equal(stale.outcome, 'failed')
      const sound = total - 1
      const tasks = (count: number) => count + (count === 1 ? ' sound task' : ' sound tasks')
      const checked = await cli(['oracle', created.id])
      assert.equal(checked.code, 4, 'the check fails while a sound task does not pass')
      assert.equal(
        checked.text,
        'oracle: the solution passes on ' +
          sound +
          ' of ' +
          tasks(total) +
          ', and not on:\n  stale-solution failed\n',
      )
      assert.doesNotMatch((await cli(['status', created.id])).text, /^unsound, set apart/m)
      const list = Path.join(out, 'unsound.json')
      const entry = {
        checksum: stale.task.checksum,
        reason: 'its solution writes another word than its test reads.',
        task: 'stale-solution',
        upstream: 'https://example.com/stale-solution',
      }
      Fs.writeFileSync(list, JSON.stringify({ fixtures: [entry] }) + '\n')
      const apart = await cli(['oracle', created.id, '--unsound', list])
      assert.equal(apart.code, 0, 'the check passes once the task is listed as unsound')
      assert.equal(
        apart.text,
        'oracle: the solution passes on ' +
          sound +
          ' of ' +
          tasks(sound) +
          '\nunsound, set apart: 1 of ' +
          total +
          ' tasks:\n  stale-solution failed: ' +
          entry.reason +
          ' ' +
          entry.upstream +
          '\n',
      )
      const lines =
        'oracle on its ' +
        tasks(sound) +
        ': passed ' +
        sound +
        '/' +
        sound +
        ', errored 0, pass@1 100.0%\nunsound, set apart: 1 of ' +
        total +
        ' tasks, whose own solution does not pass its verifier (nanoeval oracle says why): stale-solution\n'
      for (const command of ['status', 'compare']) {
        const shown = await cli([command, created.id, '--unsound', list])
        assert.equal(shown.code, 0)
        assert.ok(shown.text.includes('\n' + lines), command + ' rates the sound tasks alone')
      }
      const other = await cli(['oracle', created.id, '--unsound', Path.join(out, 'none.json')])
      assert.equal(other.code, 1, 'a list that is named and missing is refused')
      console.log('unsound: the oracle check exits 4, and 0 once the stale task is set apart')
    }

    const job = JSON.parse(files['result.json']!)
    assert.equal(job.n_total_trials, total)
    assert.equal(job.stats.n_completed_trials, total)
    assert.equal(Object.keys(files).filter((path) => path.endsWith('/result.json')).length, total)

    const median = (values: number[]) =>
      [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]
    const measured = {
      attempts: total,
      backend,
      import: { ms: importMs, timings: imported.timings },
      label,
      medianPhaseMs: Object.fromEntries(
        Object.entries(phases).map(([phase, values]) => [phase, median(values)]),
      ),
      model:
        model === 'anthropic' || model === 'claude-plan'
          ? realModel
          : model === 'codex-plan'
            ? codexModel
            : model,
      network,
      peakConcurrentAttempts: peak,
      pollMs,
      slots,
      spend: status['spend'],
      store: storeKind,
      tickMs: Number(tickMs),
      tasks: taskNames,
      wallMs,
    }
    Fs.writeFileSync(Path.join(out, 'summary.json'), JSON.stringify(measured, null, 2) + '\n')
    console.log(JSON.stringify({ ...measured, import: { ms: importMs } }))
    await pass()
  } finally {
    for (const runner of runners) {
      runner.child.kill('SIGKILL')
      destroy(runner.home)
    }
    await stop(worker, 'SIGTERM')
    kept.release()
    beacon.close()
    upstream.close()
    await relay?.close()
    await logins?.close()
    Fs.rmSync(secrets, { force: true, recursive: true })
    await sandboxd.close()
    guest?.close()
  }
}

await main()
process.exit(0)
