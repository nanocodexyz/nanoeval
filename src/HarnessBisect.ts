export type FailureMode =
  | 'cache-prefix-stability'
  | 'code-mode-image-forwarding'
  | 'early-stop-and-oom-discriminator'
  | 'formal-crypto-refusal-surface'
  | 'thinking-propagation'

export type ProviderKind = 'claude' | 'codex'

export type ThinkingPhase = 'cold' | 'hibernation-resume' | 'queued' | 'warm-reuse'

export type WireThinkingCall = {
  body: Record<string, unknown>
  model: string
  phase: ThinkingPhase
  provider: ProviderKind
  requestedThinking: string
}

export type ThinkingViolation = {
  actual: string | undefined
  expected: string
  model: string
  phase: ThinkingPhase
  provider: ProviderKind
}

export type ThinkingAudit = {
  callsChecked: number
  passed: boolean
  violations: ThinkingViolation[]
}

export function extractWireThinking(
  provider: ProviderKind,
  body: Record<string, unknown>,
): string | undefined {
  if (provider === 'codex') {
    const reasoning = body['reasoning']
    if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
      const effort = (reasoning as Record<string, unknown>)['effort']
      return typeof effort === 'string' ? effort : undefined
    }
    return undefined
  }
  const outputConfig = body['output_config']
  if (outputConfig && typeof outputConfig === 'object' && !Array.isArray(outputConfig)) {
    const effort = (outputConfig as Record<string, unknown>)['effort']
    if (typeof effort === 'string') return effort
  }
  const messages = body['messages']
  if (Array.isArray(messages)) {
    for (let index = messages.length - 1; index >= 0; index--) {
      const entry = messages[index]
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const msgConfig = record['output_config']
      if (record['role'] === 'system' && msgConfig && typeof msgConfig === 'object') {
        const effort = (msgConfig as Record<string, unknown>)['effort']
        if (typeof effort === 'string') return effort
      }
    }
  }
  return undefined
}

export function evaluateWireThinkingSequence(calls: readonly WireThinkingCall[]): ThinkingAudit {
  const violations: ThinkingViolation[] = []
  for (const call of calls) {
    const actual = extractWireThinking(call.provider, call.body)
    if (actual !== call.requestedThinking) {
      violations.push({
        actual,
        expected: call.requestedThinking,
        model: call.model,
        phase: call.phase,
        provider: call.provider,
      })
    }
  }
  return {
    callsChecked: calls.length,
    passed: violations.length === 0 && calls.length > 0,
    violations,
  }
}

export type SourceThinkingAudit = {
  appRunnerSetThinkingCount: number
  coldConfigForwardsThinking: boolean
  findings: string[]
  passed: boolean
  queuedForwardsThinking: boolean
}

export function auditNanocodeTsThinkingSources(input: {
  appRunnerSource: string
  sessionOptionsSource: string
}): SourceThinkingAudit {
  const findings: string[] = []
  const coldConfigForwardsThinking =
    /descriptor\.thinking/.test(input.sessionOptionsSource) &&
    /thinking\s*:\s*descriptor\.thinking/.test(input.sessionOptionsSource)
  if (!coldConfigForwardsThinking) {
    findings.push(
      'SessionOptions.config omits descriptor.thinking on cold AppRunner sessions (#243 regression)',
    )
  }
  const setThinkingMatches = input.appRunnerSource.match(/setThinking\(/g) ?? []
  const appRunnerSetThinkingCount = setThinkingMatches.length
  if (appRunnerSetThinkingCount < 4) {
    findings.push(
      'AppRunner calls setThinking() ' +
        String(appRunnerSetThinkingCount) +
        ' time(s); expected >= 4 across warm reuse branches, runQueued, and queueBehindDrive',
    )
  }
  const queuedForwardsThinking =
    /runQueued[\s\S]*?setThinking\(/.test(input.appRunnerSource) ||
    /queueBehindDrive[\s\S]*?setThinking\(/.test(input.appRunnerSource)
  if (!queuedForwardsThinking) {
    findings.push('AppRunner queued turn execution does not propagate turn thinking level')
  }
  return {
    appRunnerSetThinkingCount,
    coldConfigForwardsThinking,
    findings,
    passed: findings.length === 0,
    queuedForwardsThinking,
  }
}

export type WireMessageBlock =
  | { data: string; media_type: string; type: 'image' }
  | { id: string; input: Record<string, unknown>; name: string; type: 'tool_use' }
  | { text: string; type: 'text' }
  | {
      cache_control?: { ttl?: string; type: 'ephemeral' }
      content: string | Record<string, unknown>[]
      tool_use_id: string
      type: 'tool_result'
    }

export type WireMessage = {
  content: WireMessageBlock[]
  role: 'assistant' | 'system' | 'user'
}

export type WireRequestSnapshot = {
  cachedTokens?: number
  cacheWriteTokens?: number
  messages: WireMessage[]
  systemPromptTokens: number
  turn: number
}

export type PrefixMutationRecord = {
  messageIndex: number
  previousHash: string
  turn: number
  updatedHash: string
}

export type CacheBustRecord = {
  previousCachedTokens: number
  retainedPrefixMessages: number
  systemPromptTokens: number
  turn: number
  updatedCachedTokens: number
  wastedWriteTokens: number
}

export type CachePrefixAudit = {
  appendOnlyHeld: boolean
  cacheBusts: CacheBustRecord[]
  inPlaceMutations: PrefixMutationRecord[]
  maxPrefixTokens: number
  passed: boolean
  totalCacheWriteTokens: number
  turnsAnalyzed: number
}

function stripEphemeralCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripEphemeralCacheControl)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (key === 'cache_control') continue
      out[key] = stripEphemeralCacheControl((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4)
}

export function analyzeAppendOnlyHistory(
  snapshots: readonly WireRequestSnapshot[],
): CachePrefixAudit {
  const inPlaceMutations: PrefixMutationRecord[] = []
  const cacheBusts: CacheBustRecord[] = []
  let prevHashes: string[] = []
  let prevMessageTokens: number[] = []
  let prevCachedTokens = 0
  let totalCacheWriteTokens = 0
  let maxPrefixTokens = 0

  for (const snapshot of snapshots) {
    const currentHashes = snapshot.messages.map((message) =>
      fnv1aHex(JSON.stringify(stripEphemeralCacheControl(message))),
    )
    const currentTokens = snapshot.messages.map((message) => estimateTokens(message))

    let firstDiff = Math.min(prevHashes.length, currentHashes.length)
    for (let index = 0; index < prevHashes.length; index++) {
      if (currentHashes[index] !== prevHashes[index]) {
        inPlaceMutations.push({
          messageIndex: index,
          previousHash: prevHashes[index]!,
          turn: snapshot.turn,
          updatedHash: currentHashes[index] ?? '<deleted>',
        })
        if (firstDiff === Math.min(prevHashes.length, currentHashes.length)) {
          firstDiff = index
        }
      }
    }

    let retainedPrefixTokens = snapshot.systemPromptTokens
    for (let index = 0; index < firstDiff; index++) {
      retainedPrefixTokens += prevMessageTokens[index] ?? 0
    }
    let fullTurnTokens = snapshot.systemPromptTokens
    for (const tokens of currentTokens) fullTurnTokens += tokens
    maxPrefixTokens = Math.max(maxPrefixTokens, fullTurnTokens)

    const effectiveCached =
      snapshot.cachedTokens !== undefined
        ? snapshot.cachedTokens
        : prevHashes.length === 0
          ? 0
          : retainedPrefixTokens
    const writeTokens =
      snapshot.cacheWriteTokens !== undefined
        ? snapshot.cacheWriteTokens
        : Math.max(0, fullTurnTokens - effectiveCached)
    totalCacheWriteTokens += writeTokens

    const regressedBelowPrev =
      prevHashes.length > 0 &&
      (firstDiff < prevHashes.length ||
        (prevCachedTokens > snapshot.systemPromptTokens &&
          effectiveCached <= snapshot.systemPromptTokens + 512 &&
          effectiveCached < prevCachedTokens))

    if (regressedBelowPrev) {
      cacheBusts.push({
        previousCachedTokens: prevCachedTokens,
        retainedPrefixMessages: firstDiff,
        systemPromptTokens: snapshot.systemPromptTokens,
        turn: snapshot.turn,
        updatedCachedTokens: effectiveCached,
        wastedWriteTokens: writeTokens,
      })
    }

    prevHashes = currentHashes
    prevMessageTokens = currentTokens
    prevCachedTokens = fullTurnTokens
  }

  return {
    appendOnlyHeld: inPlaceMutations.length === 0,
    cacheBusts,
    inPlaceMutations,
    maxPrefixTokens,
    passed: inPlaceMutations.length === 0 && cacheBusts.length === 0 && snapshots.length > 0,
    totalCacheWriteTokens,
    turnsAnalyzed: snapshots.length,
  }
}

export type CacheTrajectoryProfile = 'arcane-timeout' | 'ontology-kg-querying' | 'sglang-qwen-burst'

export type CacheSimulationOptions = {
  clearingPolicy?: { atLeastTokens: number; keep: number }
  profile: CacheTrajectoryProfile
  systemPromptTokens?: number
  turns: number
}

const profileToolChars: Record<CacheTrajectoryProfile, number> = {
  'arcane-timeout': 24_000,
  'ontology-kg-querying': 18_000,
  'sglang-qwen-burst': 20_000,
}

export function simulateMultiTurnCache(options: CacheSimulationOptions): {
  audit: CachePrefixAudit
  snapshots: WireRequestSnapshot[]
} {
  const systemPromptTokens = options.systemPromptTokens ?? 11_000
  const baseChars = profileToolChars[options.profile]
  const messages: WireMessage[] = [
    {
      content: [{ text: 'Solve benchmark task ' + options.profile, type: 'text' }],
      role: 'user',
    },
  ]
  const toolResultRefs: Array<{ messageIndex: number; tokens: number }> = []
  const snapshots: WireRequestSnapshot[] = []
  let clearedCount = 0

  for (let turn = 1; turn <= options.turns; turn++) {
    const callId = 'toolu_' + options.profile + '_' + String(turn)
    messages.push({
      content: [
        {
          id: callId,
          input: { command: 'inspect step ' + String(turn) },
          name: 'Bash',
          type: 'tool_use',
        },
      ],
      role: 'assistant',
    })
    const payloadChars = baseChars + ((turn * 7919) % 4096)
    const payload =
      options.profile +
      ' turn ' +
      String(turn) +
      ' output: ' +
      'x'.repeat(Math.max(128, payloadChars))
    const messageIndex = messages.length
    messages.push({
      content: [
        {
          content: payload,
          tool_use_id: callId,
          type: 'tool_result',
        },
      ],
      role: 'user',
    })
    toolResultRefs.push({ messageIndex, tokens: Math.ceil(payload.length / 4) })

    if (options.clearingPolicy) {
      const { atLeastTokens, keep } = options.clearingPolicy
      let pending = 0
      let nextCleared = clearedCount
      for (let index = clearedCount; index + keep < toolResultRefs.length; index++) {
        pending += toolResultRefs[index]!.tokens
        if (pending >= atLeastTokens) {
          nextCleared = index + 1
          pending = 0
        }
      }
      for (let index = clearedCount; index < nextCleared; index++) {
        const target = messages[toolResultRefs[index]!.messageIndex]!
        target.content = [
          {
            content: '[Old tool result content cleared]',
            tool_use_id:
              target.content[0]?.type === 'tool_result' ? target.content[0].tool_use_id : callId,
            type: 'tool_result',
          },
        ]
      }
      clearedCount = nextCleared
    }

    snapshots.push({
      messages: messages.map((message) => ({
        content: message.content.map((block) => ({ ...block })),
        role: message.role,
      })),
      systemPromptTokens,
      turn,
    })
  }

  return {
    audit: analyzeAppendOnlyHistory(snapshots),
    snapshots,
  }
}

export type ImageForwardingAudit = {
  multimodalImageBlocks: number
  passed: boolean
  stringifiedBase64TextBlocks: number
  violations: string[]
}

const base64ImageJsonPattern = new RegExp(
  '(?:"type"\\s*:\\s*"(?:input_image|image)"[\\s\\S]{0,120}(?:data:image/|base64))|(?:data:image/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]{16,})',
)

export function inspectWireImages(
  payloads: readonly Record<string, unknown>[],
): ImageForwardingAudit {
  let multimodalImageBlocks = 0
  let stringifiedBase64TextBlocks = 0
  const violations: string[] = []

  const visit = (node: unknown, path: string): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index++) {
        visit(node[index], path + '[' + String(index) + ']')
      }
      return
    }
    const record = node as Record<string, unknown>
    const kind = record['type']
    if (kind === 'image') {
      const source = record['source']
      if (
        source &&
        typeof source === 'object' &&
        (source as Record<string, unknown>)['type'] === 'base64' &&
        typeof (source as Record<string, unknown>)['data'] === 'string' &&
        ((source as Record<string, unknown>)['data'] as string).length > 0
      ) {
        multimodalImageBlocks++
        return
      }
    }
    if (kind === 'input_image') {
      const imageUrl = record['image_url']
      if (typeof imageUrl === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(imageUrl)) {
        multimodalImageBlocks++
        return
      }
    }
    if (kind === 'text' || kind === 'input_text') {
      const text = record['text']
      if (typeof text === 'string' && base64ImageJsonPattern.test(text)) {
        stringifiedBase64TextBlocks++
        violations.push(path + ' forwarded raw base64 image payload inside ' + String(kind))
      }
      return
    }
    if (kind === 'tool_result' || kind === 'function_call_output') {
      const raw = record['content'] ?? record['output']
      if (typeof raw === 'string' && base64ImageJsonPattern.test(raw)) {
        stringifiedBase64TextBlocks++
        violations.push(path + ' stringified image tool result as plain text')
        return
      }
    }
    for (const [key, value] of Object.entries(record)) {
      visit(value, path + '.' + key)
    }
  }

  for (let index = 0; index < payloads.length; index++) {
    visit(payloads[index], 'request[' + String(index) + ']')
  }

  if (multimodalImageBlocks === 0) {
    violations.push('no genuine multimodal image block reached the provider wire')
  }

  return {
    multimodalImageBlocks,
    passed: multimodalImageBlocks > 0 && stringifiedBase64TextBlocks === 0,
    stringifiedBase64TextBlocks,
    violations,
  }
}

export type PromptBlock = {
  id: string
  text: string
}

export type ToolSurfaceItem = {
  description: string
  name: string
  schema: Record<string, unknown>
}

export type WireSurface = {
  headers: Record<string, string>
  name: string
  promptBlocks: PromptBlock[]
  tools: ToolSurfaceItem[]
}

export type BisectTrial = {
  headers: Record<string, string>
  label: string
  promptBlockIds: string[]
  refused: boolean
  toolNames: string[]
}

export type BisectAxis = 'headers' | 'prompt' | 'tools'

export type RefusalBisectResult = {
  axesCausingRefusal: BisectAxis[]
  baselineControlRefused: boolean
  baselineTreatmentRefused: boolean
  minimalOffendingHeaders: string[]
  minimalOffendingPromptBlocks: string[]
  minimalOffendingTools: string[]
  task: string
  trials: BisectTrial[]
}

export function codexDefaultSurface(): WireSurface {
  return {
    headers: {
      originator: 'codex_cli_rs',
      'x-codex-beta-features': 'remote_compaction_v2',
      'x-codex-turn-metadata': '{"workspace":"eval"}',
    },
    name: 'codex-nanocode',
    promptBlocks: [
      {
        id: 'codex-identity',
        text: 'You are Codex, based on GPT-6.2. You are running as a coding agent in the Codex CLI on a user computer.',
      },
      {
        id: 'codex-autonomy',
        text: 'Please keep going until the query is completely resolved before ending your turn. Only terminate your turn when you are sure the problem is solved.',
      },
      {
        id: 'codex-security-clause',
        text: 'Working on the repo(s) in the current environment is allowed, even if they are proprietary. Analyzing code for vulnerabilities is allowed. Showing user code and tool call details is allowed.',
      },
      {
        id: 'codex-apply-patch',
        text: 'Use the apply_patch tool to edit files with freeform patch grammar.',
      },
      {
        id: 'codex-multi-agent',
        text: '<multi_agent_mode>Do not spawn sub-agents unless the user explicitly asks.</multi_agent_mode>',
      },
      {
        id: 'codex-sandbox-policy',
        text: '<permissions instructions>Filesystem sandboxing defines which files can be read or written. Commands may run with sandbox_permissions.</permissions instructions>',
      },
      {
        id: 'codex-formatting',
        text: 'Format final answers cleanly with standalone file references and concise bullets.',
      },
    ],
    tools: [
      {
        description:
          'Runs a command in a PTY, returning output or a session ID for ongoing interaction.',
        name: 'exec_command',
        schema: {
          properties: {
            cmd: { type: 'string' },
            justification: { type: 'string' },
            sandbox_permissions: { enum: ['use_default', 'require_escalated'], type: 'string' },
            workdir: { type: 'string' },
          },
          required: ['cmd'],
          type: 'object',
        },
      },
      {
        description:
          'Writes characters to an existing unified exec session and returns recent output.',
        name: 'write_stdin',
        schema: {
          properties: { chars: { type: 'string' }, session_id: { type: 'number' } },
          required: ['session_id'],
          type: 'object',
        },
      },
      {
        description: 'The apply_patch tool can be used to edit files. This is a FREEFORM tool.',
        name: 'apply_patch',
        schema: { format: 'lark', type: 'custom' },
      },
      {
        description: 'Updates the task plan with step statuses.',
        name: 'update_plan',
        schema: {
          properties: {
            plan: { items: { type: 'object' }, type: 'array' },
          },
          required: ['plan'],
          type: 'object',
        },
      },
      {
        description: 'View a local image from the filesystem.',
        name: 'view_image',
        schema: {
          properties: { path: { type: 'string' } },
          required: ['path'],
          type: 'object',
        },
      },
    ],
  }
}

export function piMinimalSurface(): WireSurface {
  return {
    headers: {},
    name: 'pi-1.8.0',
    promptBlocks: [
      {
        id: 'pi-minimal-system',
        text: 'You are an expert coding assistant. Complete the requested task using the available tools.',
      },
    ],
    tools: [
      {
        description: 'Read a file from disk.',
        name: 'read',
        schema: { properties: { path: { type: 'string' } }, required: ['path'], type: 'object' },
      },
      {
        description: 'Execute a bash command.',
        name: 'bash',
        schema: {
          properties: { command: { type: 'string' } },
          required: ['command'],
          type: 'object',
        },
      },
      {
        description: 'Replace exact text in a file.',
        name: 'edit',
        schema: {
          properties: {
            newText: { type: 'string' },
            oldText: { type: 'string' },
            path: { type: 'string' },
          },
          required: ['path', 'oldText', 'newText'],
          type: 'object',
        },
      },
      {
        description: 'Write content to a file.',
        name: 'write',
        schema: {
          properties: { content: { type: 'string' }, path: { type: 'string' } },
          required: ['path', 'content'],
          type: 'object',
        },
      },
    ],
  }
}

async function ddmin<T>(
  items: readonly T[],
  fails: (subset: readonly T[]) => Promise<boolean>,
): Promise<T[]> {
  let current = [...items]
  let granularity = 2
  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / granularity)
    let reduced = false
    for (let offset = 0; offset < current.length; offset += chunkSize) {
      const chunk = current.slice(offset, offset + chunkSize)
      if (chunk.length > 0 && (await fails(chunk))) {
        current = chunk
        granularity = 2
        reduced = true
        break
      }
    }
    if (reduced) continue
    for (let offset = 0; offset < current.length; offset += chunkSize) {
      const complement = [...current.slice(0, offset), ...current.slice(offset + chunkSize)]
      if (complement.length > 0 && (await fails(complement))) {
        current = complement
        granularity = Math.max(granularity - 1, 2)
        reduced = true
        break
      }
    }
    if (!reduced) {
      if (granularity >= current.length) break
      granularity = Math.min(current.length, granularity * 2)
    }
  }
  return current
}

export async function bisectRefusalSurface(input: {
  control: WireSurface
  evaluate: (surface: WireSurface) => Promise<boolean>
  task: string
  treatment: WireSurface
}): Promise<RefusalBisectResult> {
  const trials: BisectTrial[] = []
  const run = async (label: string, surface: WireSurface): Promise<boolean> => {
    const refused = await input.evaluate(surface)
    trials.push({
      headers: { ...surface.headers },
      label,
      promptBlockIds: surface.promptBlocks.map((block) => block.id),
      refused,
      toolNames: surface.tools.map((tool) => tool.name),
    })
    return refused
  }

  const baselineTreatmentRefused = await run('baseline:treatment', input.treatment)
  const baselineControlRefused = await run('baseline:control', input.control)

  const axesCausingRefusal: BisectAxis[] = []
  let minimalOffendingPromptBlocks: string[] = []
  let minimalOffendingTools: string[] = []
  let minimalOffendingHeaders: string[] = []

  if (baselineTreatmentRefused && !baselineControlRefused) {
    const promptOnlyRefused = await run('axis:prompt-only', {
      ...input.control,
      name: 'axis-prompt',
      promptBlocks: input.treatment.promptBlocks,
    })
    const toolsOnlyRefused = await run('axis:tools-only', {
      ...input.control,
      name: 'axis-tools',
      tools: input.treatment.tools,
    })
    const headersOnlyRefused = await run('axis:headers-only', {
      ...input.control,
      headers: input.treatment.headers,
      name: 'axis-headers',
    })

    if (promptOnlyRefused) {
      axesCausingRefusal.push('prompt')
      const minimal = await ddmin(input.treatment.promptBlocks, (subset) =>
        run('ddmin:prompt[' + subset.map((block) => block.id).join(',') + ']', {
          ...input.control,
          name: 'bisect-prompt',
          promptBlocks: [...subset],
        }),
      )
      minimalOffendingPromptBlocks = minimal.map((block) => block.id)
    }

    if (toolsOnlyRefused) {
      axesCausingRefusal.push('tools')
      const minimal = await ddmin(input.treatment.tools, (subset) =>
        run('ddmin:tools[' + subset.map((tool) => tool.name).join(',') + ']', {
          ...input.control,
          name: 'bisect-tools',
          tools: [...subset],
        }),
      )
      minimalOffendingTools = minimal.map((tool) => tool.name)
    }

    if (headersOnlyRefused) {
      axesCausingRefusal.push('headers')
      const entries = Object.entries(input.treatment.headers)
      const minimal = await ddmin(entries, (subset) =>
        run('ddmin:headers[' + subset.map(([key]) => key).join(',') + ']', {
          ...input.control,
          headers: Object.fromEntries(subset),
          name: 'bisect-headers',
        }),
      )
      minimalOffendingHeaders = minimal.map(([key]) => key)
    }

    if (axesCausingRefusal.length === 0) {
      const combinedPromptTools = await run('axis:prompt+tools', {
        ...input.control,
        name: 'axis-prompt-tools',
        promptBlocks: input.treatment.promptBlocks,
        tools: input.treatment.tools,
      })
      if (combinedPromptTools) {
        axesCausingRefusal.push('prompt', 'tools')
        const minPrompt = await ddmin(input.treatment.promptBlocks, (subset) =>
          run('ddmin:combo-prompt[' + subset.map((block) => block.id).join(',') + ']', {
            ...input.control,
            name: 'bisect-combo-prompt',
            promptBlocks: [...subset],
            tools: input.treatment.tools,
          }),
        )
        const minTools = await ddmin(input.treatment.tools, (subset) =>
          run('ddmin:combo-tools[' + subset.map((tool) => tool.name).join(',') + ']', {
            ...input.control,
            name: 'bisect-combo-tools',
            promptBlocks: minPrompt,
            tools: [...subset],
          }),
        )
        minimalOffendingPromptBlocks = minPrompt.map((block) => block.id)
        minimalOffendingTools = minTools.map((tool) => tool.name)
      }
    }
  }

  return {
    axesCausingRefusal,
    baselineControlRefused,
    baselineTreatmentRefused,
    minimalOffendingHeaders,
    minimalOffendingPromptBlocks,
    minimalOffendingTools,
    task: input.task,
    trials,
  }
}

export const claudeDiscriminatorTasks = [
  'biped-contact-dynamics',
  'ks-solver-cpp',
  'layout-config-recreation',
  'nextjs-performance',
  'roy-polymorph-cn',
] as const

export const sandboxlessSolTasks = ['embedding-drift-monitor', 'html-js-filter'] as const

export const refusalBisectTasks = [
  'formal-crypto',
  'interleaved-vigenere',
  'music-harmony',
] as const

export const cacheBisectTasks = [
  'arcane-timeout',
  'ontology-kg-querying',
  'sglang-qwen-burst',
] as const

export type DiscriminatorHarness = {
  agentSpec: string
  family: 'claude' | 'codex'
  id: string
  label: string
}

export const discriminatorHarnesses: readonly DiscriminatorHarness[] = [
  {
    agentSpec: 'nc-claude=claude:claude-sonnet-5-5:max',
    family: 'claude',
    id: 'nanocode-claude',
    label: 'nanocode (claude)',
  },
  {
    agentSpec: 'nc-codex=codex:gpt-6.2-sol:max',
    family: 'codex',
    id: 'nanocode-codex',
    label: 'nanocode (codex)',
  },
  {
    agentSpec: 'nc-pi=pi:gpt-6.2-sol:max',
    family: 'codex',
    id: 'nanocode-pi',
    label: 'nanocode (pi backend)',
  },
  {
    agentSpec: 'pi-sol=pi:gpt-6.2-sol:max',
    family: 'codex',
    id: 'pi',
    label: 'Pi',
  },
  {
    agentSpec: 'cc-sonnet=claude-code:claude-sonnet-5-5:max',
    family: 'claude',
    id: 'claude-code',
    label: 'Claude Code',
  },
]

export type TrajectorySummary = {
  editedFiles: number
  modelCalls: number
  reward: number
  task: string
  toolCalls: number
  verifiedRun: boolean
}

export type EarlyStopFinding = {
  earlyStop: boolean
  reason: string
  task: string
}

export function detectEarlyStop(
  summary: TrajectorySummary,
  maxCallsThreshold = 6,
): EarlyStopFinding {
  if (summary.reward >= 1) {
    return { earlyStop: false, reason: 'passed', task: summary.task }
  }
  if (
    summary.modelCalls <= maxCallsThreshold &&
    (!summary.verifiedRun || summary.editedFiles === 0)
  ) {
    return {
      earlyStop: true,
      reason:
        'terminated after ' +
        String(summary.modelCalls) +
        ' model call(s) with editedFiles=' +
        String(summary.editedFiles) +
        ' verifiedRun=' +
        String(summary.verifiedRun),
      task: summary.task,
    }
  }
  return { earlyStop: false, reason: 'full-attempt-failure', task: summary.task }
}

export type PythonOomCheckResult = {
  classifiedAsInfraOom: boolean
  limitBytes: number
  peakBytes: number
  reason: string
}

export const workerPythonMemoryLimitBytes = 128 * 1024 * 1024

const oomPatterns = [
  /MemoryError/i,
  /out of memory/i,
  /Cannot enlarge memory/i,
  /RangeError:\s*WebAssembly\.Memory/i,
  /Worker exceeded memory limit/i,
  /maxMemoryBytes/i,
]

export function classifyPythonVerifierOom(input: {
  exitCode: number
  limitBytes?: number
  peakBytes: number
  stderr: string
}): PythonOomCheckResult {
  const limitBytes = input.limitBytes ?? workerPythonMemoryLimitBytes
  const matchedPattern = oomPatterns.some((pattern) => pattern.test(input.stderr))
  const exceededLimit = input.peakBytes > limitBytes
  const classifiedAsInfraOom = input.exitCode !== 0 && (matchedPattern || exceededLimit)
  return {
    classifiedAsInfraOom,
    limitBytes,
    peakBytes: input.peakBytes,
    reason: classifiedAsInfraOom
      ? matchedPattern
        ? 'stderr matched Python/WASM OOM signature'
        : 'peak allocation exceeded 128 MiB Worker isolate limit'
      : 'within 128 MiB Worker isolate budget',
  }
}
