import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Admission from '../src/Admission.ts'
import * as Arms from '../src/Arms.ts'
import * as Atif from '../src/Atif.ts'
import * as Budget from '../src/Budget.ts'
import * as Harbor from '../src/Harbor.ts'
import * as Result from '../src/Result.ts'

const agentEvent = (
  seq: number,
  type: string,
  payload: Record<string, unknown>,
): Atif.SessionEvent => ({
  created_at: 1_794_282_209_000 + seq,
  event: { event: { payload, type }, source: 'agent' },
  request_id: 'attempt',
  seq,
})

const events: Atif.SessionEvent[] = [
  { created_at: 1, event: { type: 'queued' }, request_id: 'attempt', seq: 1 },
  agentEvent(2, 'input.accepted', { input: 'Create todos.txt', session_id: 'session-1' }),
  agentEvent(3, 'run.started', {
    model: 'claude-haiku-4-5',
    orchestration: 'claude',
    transport: 'messages_sse',
  }),
  agentEvent(4, 'model.call.completed', {
    attempt: 1,
    call_index: 1,
    duration_ns: 1_920_000_000,
    model: 'claude-haiku-4-5-20251001',
    status: 'tool_use',
    usage: {
      input_tokens: 5119,
      input_tokens_details: { cache_write_tokens: 5116, cached_tokens: 0 },
      output_tokens: 82,
    },
  }),
  agentEvent(5, 'tool.call', {
    arguments: { code: 'await tools.Bash({ command: "true" })' },
    call_id: 'toolu_1',
    tool: 'exec',
  }),
  agentEvent(6, 'tool.call', {
    arguments: { command: 'true' },
    call_id: 'toolu_1/code-1',
    parent_call_id: 'toolu_1',
    tool: 'Bash',
  }),
  agentEvent(7, 'tool.result', {
    call_id: 'toolu_1/code-1',
    duration_ns: 21_000_000,
    result: { text: '{"exit_code":0}' },
    status: 'completed',
  }),
  agentEvent(8, 'tool.result', {
    call_id: 'toolu_1',
    duration_ns: 31_000_000,
    result: {
      content_blocks: [
        { text: 'Script completed\n', type: 'text' },
        { text: 'ok', type: 'text' },
      ],
    },
    status: 'completed',
  }),
  agentEvent(9, 'model.call.completed', {
    attempt: 1,
    call_index: 2,
    duration_ns: 776_000_000,
    model: 'claude-haiku-4-5-20251001',
    status: 'end_turn',
    usage: {
      input_tokens: 5631,
      input_tokens_details: { cache_write_tokens: 131, cached_tokens: 5494 },
      output_tokens: 31,
    },
  }),
  agentEvent(10, 'assistant.message', { text: 'Done.' }),
  agentEvent(11, 'run.completed', { cost_usd: 0.0102, status: 'completed' }),
]

const attempt = (overrides: Partial<Result.Attempt>): Result.Attempt => ({
  agent: { id: 'haiku', model: 'claude-haiku-4-5', provider: 'claude' },
  finishedAt: 2000,
  id: 'a00001',
  index: 1,
  outcome: 'passed',
  reward: 1,
  sandbox: { backend: 'dir', id: 1, provider: 'e2b', slot: 'run-a00001' },
  session: 'run-a00001',
  startedAt: 1000,
  task: { checksum: 'sha256:00', name: 'suite/one' },
  timing: { agentExecution: { finishedAt: 1900, startedAt: 1200 } },
  usage: Atif.usage(events),
  ...overrides,
})

test('session events project to an ATIF-v1.7 trajectory', () => {
  const trajectory = Atif.fromEvents(events, {
    model: 'claude-haiku-4-5',
    name: 'nanocode',
    session: 'fallback',
    version: '1',
  })
  assert.equal(trajectory.schema_version, 'ATIF-v1.7')
  assert.equal(trajectory.session_id, 'session-1')
  assert.deepEqual(
    trajectory.steps.map((step) => step.source),
    ['user', 'agent', 'agent'],
  )
  assert.equal(trajectory.steps[0]!.message, 'Create todos.txt')
  assert.deepEqual(
    trajectory.steps[1]!.tool_calls!.map((call) => call.function_name),
    ['exec', 'Bash'],
  )
  assert.equal(trajectory.steps[1]!.observation!.results.length, 2)
  assert.equal(trajectory.steps[1]!.observation!.results[1]!.content, 'Script completed\nok')
  assert.equal(trajectory.steps[1]!.metrics!.cached_tokens, 0)
  assert.equal(trajectory.steps[2]!.message, 'Done.')
  assert.deepEqual(trajectory.final_metrics, {
    total_prompt_tokens: 10750,
    total_completion_tokens: 113,
    total_cached_tokens: 5494,
    total_cost_usd: 0.0102,
    total_steps: 3,
    extra: { cache_write_input_tokens: 5247, model_calls: 2, tool_calls: 2 },
  })
})

test('a note nanocode adds to the conversation is a step of its role, after the step of the model call it follows', () => {
  const call = (seq: number, index: number, status: string) =>
    agentEvent(seq, 'model.call.completed', {
      call_index: index,
      status,
      usage: { input_tokens: 10, output_tokens: 1 },
    })
  const notice = (seq: number, payload: Record<string, unknown>) =>
    agentEvent(seq, 'context.notice', { ...payload, turn_id: 'attempt' })
  const reminder =
    "Time limit: 7 min 30 s of this task's 15 min remain. When the time is up the task stops, and only what is on disk then counts. Keep working until then."
  const check =
    '<system-reminder>\nThis session is non-interactive and nobody will reply. Before you finish, check the work.\n</system-reminder>'
  const plain = [
    agentEvent(1, 'input.accepted', { input: 'Build it.', session_id: 'session-1' }),
    agentEvent(2, 'run.started', { model: 'claude-haiku-4-5' }),
    call(3, 1, 'tool_use'),
    agentEvent(4, 'tool.call', {
      arguments: { command: 'make' },
      call_id: 'toolu_1',
      tool: 'Bash',
    }),
    agentEvent(5, 'tool.result', { call_id: 'toolu_1', result: 'ok', status: 'completed' }),
    call(7, 2, 'end_turn'),
    agentEvent(8, 'assistant.message', { model_call_index: 2, text: 'Done.' }),
    call(10, 3, 'end_turn'),
    agentEvent(11, 'assistant.message', { model_call_index: 3, text: 'Checked.' }),
    agentEvent(12, 'run.completed', { cost_usd: 0.01, status: 'completed' }),
  ]
  const noted = [
    ...plain,
    notice(6, { after_model_call_index: 1, role: 'system', text: reminder }),
    notice(9, { after_model_call_index: 2, role: 'user', text: check }),
  ].sort((one, other) => one.seq - other.seq)
  const options = { model: 'claude-haiku-4-5', name: 'nanocode', session: 's', version: '1' }
  const trajectory = Atif.fromEvents(noted, options)
  assert.deepEqual(
    trajectory.steps.map((step) => [step.step_id, step.source, step.message]),
    [
      [1, 'user', 'Build it.'],
      [2, 'agent', ''],
      [3, 'system', reminder],
      [4, 'agent', 'Done.'],
      [5, 'user', check],
      [6, 'agent', 'Checked.'],
    ],
  )
  assert.equal(trajectory.steps[2]!.timestamp, new Date(noted[5]!.created_at).toISOString())
  assert.equal(trajectory.steps[1]!.observation!.results[0]!.content, 'ok')
  assert.equal(trajectory.final_metrics.total_steps, 6)
  assert.equal(trajectory.final_metrics.extra.model_calls, 3)
  assert.deepEqual(Atif.usage(noted), Atif.usage(plain), 'a note is no model call and has no cost')

  const late = Atif.fromEvents(
    [
      ...noted,
      notice(13, { after_model_call_index: 1, role: 'system', text: 'late' }),
      notice(14, { after_model_call_index: 9, role: 'system', text: 'of no step' }),
    ],
    options,
  )
  assert.deepEqual(
    late.steps.map((step) => [step.step_id, step.source, step.message]),
    [
      [1, 'user', 'Build it.'],
      [2, 'agent', ''],
      [3, 'system', reminder],
      [4, 'system', 'late'],
      [5, 'agent', 'Done.'],
      [6, 'user', check],
      [7, 'agent', 'Checked.'],
      [8, 'system', 'of no step'],
    ],
    'a note that comes late is still after the step of its model call, and one of no step is last',
  )

  assert.deepEqual(
    Atif.fromEvents(
      [
        ...noted,
        notice(13, { after_model_call_index: 1, role: 'assistant', text: 'not a note' }),
        notice(14, { after_model_call_index: 1, role: 'system' }),
        agentEvent(15, 'context.compaction.started', { after_model_call_index: 3 }),
      ],
      options,
    ),
    trajectory,
    'a note of another role or with no text, and an event of a kind the projection does not know, add nothing',
  )
})

test('a tool call whose input is plain text is an object in the trajectory, as Harbor wants', () => {
  const trajectory = Atif.fromEvents(
    [
      agentEvent(1, 'user.input', { text: 'Do it.' }),
      agentEvent(2, 'tool.call', {
        arguments: 'await tools.exec_command({ cmd: "true" })',
        call_id: 'call_1',
        tool: 'exec',
      }),
      agentEvent(3, 'tool.call', { call_id: 'call_2', tool: 'noop' }),
    ],
    { model: 'gpt-6-luna', name: 'nanocode', session: 'session', version: 'test' },
  )
  assert.deepEqual(
    trajectory.steps.flatMap((step) => step.tool_calls ?? []).map((call) => call.arguments),
    [{ input: 'await tools.exec_command({ cmd: "true" })' }, {}],
  )
})

test('a turn that is run again counts the cost of its request once', () => {
  const call = (seq: number, index: number) =>
    agentEvent(seq, 'model.call.completed', {
      call_index: index,
      usage: { input_tokens: 10, output_tokens: 1 },
    })
  const prompt = (seq: number, request: string) =>
    agentEvent(seq, 'input.accepted', { input: 'Go.', kind: 'prompt', request_id: request })
  const again = [
    prompt(1, 'attempt'),
    agentEvent(2, 'run.started', { model: 'gpt-6-luna' }),
    call(3, 1),
    call(4, 2),
    agentEvent(5, 'run.failed', { cost_usd: 0.02, model_calls: 2 }),
    prompt(6, 'attempt'),
    agentEvent(7, 'run.started', { model: 'gpt-6-luna' }),
    call(8, 3),
    agentEvent(9, 'run.failed', { cost_usd: 0.03, model_calls: 3 }),
    prompt(10, 'attempt'),
    agentEvent(11, 'run.started', { model: 'gpt-6-luna' }),
    agentEvent(12, 'run.failed', { cost_usd: 0.03, model_calls: 3 }),
  ]
  const usage = Atif.usage(again)
  assert.equal(usage.modelCalls, 3)
  assert.equal(usage.costUsd, 0.03, 'a run end reports the cost of its request so far')
  const next = [
    ...again,
    prompt(13, 'another'),
    agentEvent(14, 'run.started', { model: 'gpt-6-luna' }),
    call(15, 1),
    agentEvent(16, 'run.completed', { cost_usd: 0.01, model_calls: 1 }),
  ]
  assert.equal(Atif.usage(next).costUsd, 0.03 + 0.01, 'a second request adds its own cost')
})

test('usage is absent cost, not zero cost, when no run reports one', () => {
  assert.equal(Atif.usage(events.slice(0, 5)).costUsd, undefined)
})

test('outcomes follow the verifier reward, and infrastructure failures are errors', () => {
  assert.equal(Result.outcome(1, undefined), 'passed')
  assert.equal(Result.outcome(0, undefined), 'failed')
  assert.equal(Result.outcome(0.5, undefined), 'failed')
  assert.equal(Result.outcome(null, { at: 1, kind: 'environment', message: 'lost' }), 'errored')
  assert.equal(Result.outcome(1, { at: 1, kind: 'agent_timeout', message: 'late' }), 'passed')
  assert.equal(Result.outcome(1, { at: 1, kind: 'verifier_timeout', message: 'late' }), 'errored')
})

test('pass@k is the chance that k scored attempts of a task include a pass, from all of them', () => {
  const outcomes = (task: string, text: string) =>
    [...text].map((letter, n) =>
      attempt({
        id: task + n,
        index: n + 1,
        outcome: letter === 'P' ? 'passed' : 'failed',
        reward: letter === 'P' ? 1 : 0,
        task: { checksum: 'sha256:' + task, name: 'suite/' + task },
      }),
    )
  const three = Result.summarize([
    ...outcomes('one', 'PPP'),
    ...outcomes('two', 'FPP'),
    ...outcomes('three', 'FFP'),
    ...outcomes('four', 'FFF'),
  ])['haiku']!
  assert.deepEqual(
    Object.entries(three.passAtK).map(([k, value]) => [k, value.toFixed(9)]),
    [
      ['1', (6 / 12).toFixed(9)],
      ['2', ((1 + 1 + 2 / 3) / 4).toFixed(9)],
      ['3', (3 / 4).toFixed(9)],
    ],
  )
  const order = (text: string) => Result.summarize(outcomes('one', text))['haiku']!.passAtK
  assert.deepEqual(order('PFF'), order('FFP'))
  assert.deepEqual(order('PPPP'), { '1': 1, '2': 1, '3': 1, '4': 1 })
  assert.deepEqual(order('FFFF'), { '1': 0, '2': 0, '3': 0, '4': 0 })
  const uneven = Result.summarize([...outcomes('one', 'FP'), ...outcomes('two', 'FFFP')])['haiku']!
  assert.deepEqual(uneven.passAtK, {
    '1': (1 / 2 + 1 / 4) / 2,
    '2': (1 + 1 / 2) / 2,
    '3': 3 / 4,
    '4': 1,
  })
  assert.deepEqual(uneven.rated, { '1': 2, '2': 2, '3': 1, '4': 1 })
})

test('the summary of an agent counts outcomes, tasks, reward and cost', () => {
  const attempts = [
    attempt({ id: 'a1', index: 1, outcome: 'failed', reward: 0 }),
    attempt({ id: 'a2', index: 2 }),
    attempt({ id: 'a3', index: 1, task: { checksum: 'sha256:01', name: 'suite/two' } }),
    attempt({
      id: 'a4',
      index: 2,
      outcome: 'errored',
      reward: null,
      task: { checksum: 'sha256:01', name: 'suite/two' },
      usage: null,
    }),
  ]
  const summary = Result.summarize(attempts)['haiku']!
  assert.deepEqual(summary.passAtK, { '1': 0.75, '2': 1 })
  assert.deepEqual(summary.rated, { '1': 2, '2': 1 })
  assert.equal(summary.passed, 2)
  assert.equal(summary.failed, 1)
  assert.equal(summary.errored, 1)
  assert.equal(summary.tasks, 2)
  assert.ok(Math.abs(summary.meanReward! - 2 / 3) < 1e-9)
  assert.ok(Math.abs(summary.costUsd! - 0.0306) < 1e-9)
  assert.equal(summary.scored, 3)
  assert.deepEqual(summary.judge, {
    attempts: 0,
    cachedTokens: 0,
    costUsd: null,
    inputTokens: 0,
    outputTokens: 0,
  })
})

test('the tokens and cost of a judge are summed beside those of its agent, and exported as their own total', () => {
  const judge = (costUsd: number | undefined) => ({
    model: 'claude-haiku-4-5',
    provider: 'claude' as const,
    requests: 1,
    usage: {
      cacheWriteTokens: 0,
      cachedTokens: 4,
      costUsd,
      inputTokens: 10,
      modelCalls: 1,
      outputTokens: 2,
      toolCalls: 0,
    },
  })
  const attempts = [
    attempt({ id: 'a1', index: 1, judge: judge(0.0028) }),
    attempt({ id: 'a2', index: 2, judge: judge(0.0028) }),
    attempt({ id: 'a3', index: 3, judge: { ...judge(undefined), usage: null } }),
    attempt({ id: 'a4', index: 4 }),
  ]
  const summary = Result.summarize(attempts)['haiku']!
  assert.equal(summary.judge.attempts, 3)
  assert.deepEqual(
    [summary.judge.inputTokens, summary.judge.cachedTokens, summary.judge.outputTokens],
    [20, 8, 4],
  )
  assert.ok(Math.abs(summary.judge.costUsd! - 0.0056) < 1e-12)
  const own = Result.summarize([attempts[3]!])['haiku']!
  assert.ok(Math.abs(summary.costUsd! - 4 * own.costUsd!) < 1e-12)
  const stats = (rows: readonly Result.Attempt[]) =>
    (
      Harbor.job(rows, {
        job: { finishedAt: 2000, id: 'job', name: 'job', startedAt: 1000 },
        running: 0,
        source: 'suite@1',
        total: rows.length,
      }) as { stats: Record<string, any> }
    ).stats
  const exported = stats(attempts)
  assert.deepEqual(
    [
      exported['judge'].n_trials,
      exported['judge'].n_input_tokens,
      exported['judge'].n_cache_tokens,
    ],
    [3, 20, 8],
  )
  assert.ok(Math.abs(exported['judge'].cost_usd - 0.0056) < 1e-12)
  assert.ok(Math.abs(exported['cost_usd'] - summary.costUsd!) < 1e-12)
  assert.equal(stats([attempts[3]!])['judge'], undefined)
})

test('an attempt that errored is no trial of pass@k, and each pass@k says how many tasks it rates', () => {
  const row = (task: string, index: number, outcome: Result.Attempt['outcome']) =>
    attempt({
      ...(outcome === 'errored'
        ? { failure: { at: 1, kind: 'cancelled' as const, message: 'the run was cancelled' } }
        : {}),
      id: task + index,
      index,
      outcome,
      reward: outcome === 'errored' ? null : outcome === 'passed' ? 1 : 0,
      task: { checksum: 'sha256:' + task, name: 'suite/' + task },
    })
  const cut = Result.summarize([
    row('one', 1, 'passed'),
    row('one', 2, 'passed'),
    row('one', 3, 'errored'),
    row('two', 1, 'failed'),
    row('two', 2, 'errored'),
    row('two', 3, 'errored'),
    row('three', 1, 'errored'),
    row('three', 2, 'errored'),
    row('three', 3, 'errored'),
  ])['haiku']!
  assert.equal(cut.tasks, 3)
  assert.deepEqual(cut.passAtK, { '1': 0.5, '2': 1 })
  assert.deepEqual(cut.rated, { '1': 2, '2': 1 })

  const retried = Result.summarize([row('one', 1, 'errored'), row('one', 2, 'passed')])['haiku']!
  assert.deepEqual(retried.passAtK, { '1': 1 })

  const none = Result.summarize([row('one', 1, 'errored')])['haiku']!
  assert.deepEqual(none.passAtK, {})
  assert.deepEqual(none.rated, {})
})

test('a run exports as a Harbor job directory', () => {
  const failed = attempt({
    failure: { at: 1500, kind: 'environment', message: 'the hand exited with 1' },
    id: 'a2',
    index: 2,
    outcome: 'errored',
    reward: null,
    usage: null,
  })
  const files = Harbor.files({
    artifacts: { a00001: { 'agent/trajectory.json': '{}' } },
    attempts: [attempt({}), failed],
    job: {
      finishedAt: 3000,
      id: '0b1f5a3e-6c1d-4f0a-9d2e-7a8b9c0d1e2f',
      name: 'example',
      startedAt: 500,
    },
    running: 0,
    source: 'example',
    total: 2,
    version: '0.1.0',
  })
  assert.deepEqual(Object.keys(files).sort(), [
    'config.json',
    'one__haiku__1/agent/trajectory.json',
    'one__haiku__1/config.json',
    'one__haiku__1/result.json',
    'one__haiku__2/config.json',
    'one__haiku__2/result.json',
    'result.json',
  ])

  const trial = JSON.parse(files['one__haiku__1/result.json']!)
  assert.equal(trial.task_name, 'suite/one')
  assert.deepEqual(trial.verifier_result, { rewards: { reward: 1 } })
  assert.equal(trial.agent_result.n_input_tokens, 10750)
  assert.equal(trial.agent_result.n_cache_tokens, 5494)
  assert.equal(trial.agent_info.model_info.provider, 'anthropic')
  assert.equal(trial.exception_info, null)
  assert.equal(trial.agent_execution.started_at, '1970-01-01T00:00:01.200Z')

  const errored = JSON.parse(files['one__haiku__2/result.json']!)
  assert.equal(errored.verifier_result, null)
  assert.equal(errored.exception_info.exception_type, 'EnvironmentError')

  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
  const ids = new Set<string>()
  for (const name of ['one__haiku__1', 'one__haiku__2']) {
    const result = JSON.parse(files[name + '/result.json']!)
    assert.match(result.id, uuid)
    ids.add(result.id)
    assert.match(result.config.job_id, uuid)
    assert.deepEqual(result.config, JSON.parse(files[name + '/config.json']!))
    assert.deepEqual(Object.keys(result.config.task).sort(), ['path', 'source'])
    assert.deepEqual(result.task_id, { path: result.config.task.path })
    assert.equal(result.config.trial_name, name)
    assert.equal(result.trial_name, name)
    assert.equal(typeof result.config.agent.kwargs, 'object')
    assert.equal(result.config.environment.type, 'e2b')
    assert.equal(typeof result.agent_info.name, 'string')
    assert.equal(typeof result.agent_info.version, 'string')
    assert.equal(typeof result.task_checksum, 'string')
    for (const key of ['started_at', 'finished_at']) assert.match(result[key], stamp)
    for (const key of ['environment_setup', 'agent_setup', 'agent_execution', 'verifier'])
      if (result[key] !== null)
        for (const edge of ['started_at', 'finished_at']) assert.match(result[key][edge], stamp)
    if (result.exception_info !== null) {
      assert.match(result.exception_info.occurred_at, stamp)
      for (const key of ['exception_type', 'exception_message', 'exception_traceback'])
        assert.equal(typeof result.exception_info[key], 'string')
    }
    if (result.verifier_result !== null)
      for (const value of Object.values(result.verifier_result.rewards))
        assert.equal(typeof value, 'number')
  }
  assert.equal(ids.size, 2)
  const microvm = Harbor.trialConfig(
    attempt({ sandbox: { backend: 'krun', id: 1, provider: 'local', slot: 'run-a00001' } }),
    {
      job: { finishedAt: null, id: trial.config.job_id, name: 'example', startedAt: 500 },
      source: 'example',
    },
  )
  assert.deepEqual(microvm['environment'], {
    kwargs: { backend: 'krun', id: 1, provider: 'local', slot: 'run-a00001' },
  })

  const config = JSON.parse(files['config.json']!)
  assert.equal(config.job_name, 'example')
  assert.equal(config.n_attempts, 2)
  assert.deepEqual(config.tasks, [{ path: 'suite/one', source: 'example' }])
  assert.equal(config.agents.length, 1)

  const job = JSON.parse(files['result.json']!)
  assert.match(job.id, uuid)
  assert.match(job.started_at, stamp)
  assert.equal(job.n_total_trials, 2)
  assert.equal(job.stats.n_errored_trials, 1)
  assert.deepEqual(job.stats.evals['haiku__example'].pass_at_k, { '1': 1 })
  assert.deepEqual(job.stats.evals['haiku__example'].exception_stats, {
    EnvironmentError: ['one__haiku__2'],
  })
})

test('an agent timeout that kept its reward is exported as a scored trial, with the timeout beside its agent', () => {
  const late: Result.Failure = {
    at: 1900,
    kind: 'agent_timeout',
    message: 'the agent did not finish within 1800 s',
  }
  const attempts = [
    attempt({ failure: late, id: 'a1', index: 1 }),
    attempt({ failure: late, id: 'a2', index: 2, outcome: 'failed', reward: 0, usage: null }),
    attempt({
      failure: { at: 1950, kind: 'verifier', message: 'no reward' },
      id: 'a3',
      index: 3,
      outcome: 'errored',
      reward: null,
    }),
    attempt({ failure: late, id: 'a4', index: 4, outcome: 'errored', reward: null }),
    attempt({ id: 'a5', index: 5 }),
  ]
  assert.deepEqual(attempts.map(Result.timeout), [late, late, undefined, undefined, undefined])
  assert.equal(Result.timeout({ failure: late }), late, 'a row that has not ended keeps it too')
  assert.equal(
    Result.timeout({ failure: { at: 1, kind: 'environment', message: 'the turn never started' } }),
    undefined,
  )
  assert.equal(
    Result.late('passed', late),
    'passed ' + Result.afterTimeout + ' (the agent did not finish within 1800 s)',
  )
  assert.deepEqual(attempts.map(Result.error), [
    undefined,
    undefined,
    attempts[2]!.failure,
    late,
    undefined,
  ])

  const files = Harbor.files({
    artifacts: {},
    attempts,
    job: {
      finishedAt: 3000,
      id: '0b1f5a3e-6c1d-4f0a-9d2e-7a8b9c0d1e2f',
      name: 'example',
      startedAt: 500,
    },
    running: 0,
    source: 'example',
    total: 5,
    version: '0.1.0',
  })
  const summary = Result.summarize(attempts)['haiku']!
  const job = JSON.parse(files['result.json']!)
  const stats = job.stats.evals['haiku__example']
  assert.deepEqual(
    [job.stats.n_errored_trials, stats.n_errors, stats.n_trials],
    [summary.errored, summary.errored, summary.passed + summary.failed],
    'the job counts what status counts',
  )
  assert.deepEqual([summary.passed, summary.failed, summary.errored], [2, 1, 2])
  assert.deepEqual(stats.exception_stats, {
    AgentTimeoutError: ['one__haiku__4'],
    VerifierError: ['one__haiku__3'],
  })
  assert.deepEqual(stats.reward_stats, {
    reward: { '0': ['one__haiku__2'], '1': ['one__haiku__1', 'one__haiku__5'] },
  })

  const trial = (n: number) => JSON.parse(files['one__haiku__' + n + '/result.json']!)
  const kept = (outcome: string) => ({
    message: outcome + ' after the agent timeout (the agent did not finish within 1800 s)',
    occurred_at: '1970-01-01T00:00:01.900Z',
  })
  assert.equal(trial(1).exception_info, null)
  assert.deepEqual(trial(1).verifier_result, { rewards: { reward: 1 } })
  assert.deepEqual(trial(1).agent_result.metadata.agent_timeout, kept('passed'))
  assert.equal(trial(1).agent_result.n_input_tokens, 10750)
  assert.equal(trial(2).exception_info, null)
  assert.deepEqual(
    trial(2).agent_result,
    {
      n_input_tokens: null,
      n_cache_tokens: null,
      n_output_tokens: null,
      cost_usd: null,
      rollout_details: null,
      metadata: { agent_timeout: kept('failed') },
    },
    'an attempt without usage still says that its agent timed out',
  )
  assert.equal(trial(3).exception_info.exception_type, 'VerifierError')
  assert.equal(trial(4).exception_info.exception_type, 'AgentTimeoutError')
  assert.equal(trial(4).verifier_result, null)
  for (const n of [3, 4, 5]) assert.ok(!('agent_timeout' in trial(n).agent_result.metadata))
})

test('the summary and the exported job carry the route and the reasoning tokens of an agent', () => {
  const route = {
    effort: 'medium',
    host: 'api.openai.com',
    payer: 'gateway' as const,
    transport: 'responses_https_sse',
  }
  const reasoned = (id: string, reasoningTokens: number) => {
    const base = attempt({ id, index: Number(id.slice(1)), route })
    return { ...base, usage: { ...base.usage!, reasoningTokens } }
  }
  const attempts = [
    reasoned('a1', 40),
    reasoned('a2', 2),
    attempt({ id: 'a3', index: 3, outcome: 'errored', reward: null, usage: null }),
  ]
  const summary = Result.summarize(attempts)['haiku']!
  assert.equal(summary.reasoningTokens, 42)
  assert.deepEqual(summary.routes, [route])
  const plain = Result.summarize([attempt({ id: 'a1' })])['haiku']!
  assert.equal(plain.reasoningTokens, null)
  assert.deepEqual(plain.routes, [])
  const mixed = Result.summarize([
    reasoned('a1', 1),
    attempt({ id: 'a2', route: { payer: 'login', transport: 'responses_websocket_v2' } }),
  ])['haiku']!
  assert.deepEqual(mixed.routes, [route, { payer: 'login', transport: 'responses_websocket_v2' }])

  const files = Harbor.files({
    artifacts: {},
    attempts,
    job: {
      finishedAt: 3000,
      id: '0b1f5a3e-6c1d-4f0a-9d2e-7a8b9c0d1e2f',
      name: 'example',
      startedAt: 500,
    },
    running: 0,
    source: 'example',
    total: 3,
    version: '0.1.0',
  })
  const trial = JSON.parse(files['one__haiku__2/result.json']!)
  assert.equal(trial.agent_result.metadata.reasoning_tokens, 2)
  assert.deepEqual(trial.agent_result.metadata.route, route)
  const job = JSON.parse(files['result.json']!)
  assert.equal(job.stats.evals['haiku__example'].reasoning_tokens, 42)
  assert.deepEqual(job.stats.evals['haiku__example'].routes, [route])
})

test('admission needs a free slot and memory at once, and clamps oversized tasks', () => {
  const capacity = { memoryMb: 1024, slots: 2 }
  assert.ok(Admission.admits({ memoryMb: 0, running: 0 }, capacity, 512))
  assert.ok(!Admission.admits({ memoryMb: 768, running: 1 }, capacity, 512))
  assert.ok(!Admission.admits({ memoryMb: 256, running: 2 }, capacity, 128))
  assert.ok(Admission.admits({ memoryMb: 0, running: 0 }, capacity, 4096))
  assert.ok(!Admission.admits({ memoryMb: 256, running: 1 }, capacity, 4096))

  const sandboxes = [
    { capacity, id: 1, load: { memoryMb: 1024, running: 1 } },
    { capacity, id: 2, load: { memoryMb: 0, running: 0 } },
  ]
  assert.equal(Admission.place(sandboxes, 256)!.id, 2)
  assert.equal(Admission.place(sandboxes.slice(0, 1), 256), undefined)
})

test('admission with a free disk floor waits for disk and for the environment being prepared', () => {
  const capacity = { freeDiskMb: 4096, memoryMb: 1024, slots: 4 }
  const idle = { memoryMb: 0, running: 0, starting: 0 }
  assert.ok(Admission.admits({ ...idle, freeDiskMb: 4096 }, capacity, 256))
  assert.ok(!Admission.admits({ ...idle, freeDiskMb: 4095 }, capacity, 256))
  assert.ok(!Admission.admits(idle, capacity, 256))
  assert.ok(
    !Admission.admits({ freeDiskMb: 8192, memoryMb: 256, running: 1, starting: 1 }, capacity, 256),
  )
  assert.ok(
    Admission.admits({ freeDiskMb: 8192, memoryMb: 256, running: 1, starting: 0 }, capacity, 256),
  )
})

test('a budget refuses the charge that would pass its limit', () => {
  const budget = Budget.create({ limitUsd: 0.02, spentUsd: 0.008721 })
  budget.charge(0.008721, 'Create sandbox')
  assert.equal(budget.spentUsd, 0.017442)
  assert.throws(() => budget.charge(0.008721, 'Create sandbox'), Budget.ExceededError)
  assert.equal(budget.spentUsd, 0.017442)
  assert.equal(budget.remaining(), 0.002558)
  budget.charge(0.0001, 'Kill sandbox')
  budget.refund(0.008721, 'Create sandbox')
  assert.equal(budget.spentUsd, 0.008821, 'a charge that was refused leaves the budget')
  assert.throws(() => budget.refund(0.008822, 'Create sandbox'), /was not charged/)
  assert.throws(() => budget.refund(-1, 'Create sandbox'), /was not charged/)
  assert.equal(budget.spentUsd, 0.008821)
  assert.throws(() => Budget.create({ limitUsd: -1 }))
})

test('a summary counts the rows whose verifier the limit of the run ended, which are errors without a reward', () => {
  const ended = { at: 1, kind: 'verifier_limit' as const, message: 'ended' }
  assert.equal(Result.outcome(null, ended), 'errored')
  assert.equal(Result.outcome(1, ended), 'errored', 'the limit never leaves a pass')
  const row = (id: string, failure?: Result.Failure) =>
    attempt({
      ...(failure ? { failure } : {}),
      id,
      outcome: failure ? 'errored' : 'passed',
      reward: failure ? null : 1,
    })
  const summary = Result.summarize([
    row('a1'),
    row('a2', ended),
    row('a3', { ...ended, kind: 'verifier_timeout' }),
  ])['haiku']!
  assert.deepEqual(
    [summary.passed, summary.failed, summary.errored, summary.verifierLimited, summary.scored],
    [1, 0, 2, 1, 1],
  )
  assert.deepEqual(Result.verifierLimits([{ verifierMaxSec: 240 }, {}, { verifierMaxSec: 240 }]), [
    '240 s',
    "the task's own",
  ])
})

test('a row that no runner took is unscheduled, under its kind and under the kind before it', () => {
  const message =
    'no runner of the run could take the row for 600 s: the run has no runner, and opens no sandbox itself'
  const row = (failure: Result.Failure | undefined, outcome: Result.Attempt['outcome']) => ({
    ...(failure ? { failure } : {}),
    outcome,
  })

  assert.equal(Result.outcome(null, { at: 1, kind: 'unscheduled', message }), 'errored')
  assert.equal(Result.unscheduled(row({ at: 1, kind: 'unscheduled', message }, 'errored')), true)
  assert.equal(Result.unscheduled(row({ at: 1, kind: 'environment', message }, 'errored')), true)
  assert.equal(
    Result.unscheduled(
      row({ at: 1, kind: 'environment', message: 'the slot ran out of disk' }, 'errored'),
    ),
    false,
  )
  assert.equal(
    Result.unscheduled(
      row({ at: 1, kind: 'cancelled', message: 'the run was cancelled' }, 'errored'),
    ),
    false,
  )
  assert.equal(
    Result.unscheduled(row({ at: 1, kind: 'agent', message: 'the model failed' }, 'errored')),
    false,
  )
  assert.equal(Result.unscheduled(row(undefined, 'failed')), false)
  assert.equal(Arms.classes.unscheduled, 'infrastructure')
})

test('outcome scores an agent_refusal with reward 0 as failed rather than errored', () => {
  const refusal: Result.Failure = {
    at: 1,
    kind: 'agent_refusal',
    message: 'Claude Messages: provider refused the request (stop_reason=refusal); turn stopped',
  }
  assert.equal(Result.outcome(0, refusal), 'failed')
  assert.equal(Result.outcome(null, refusal), 'errored')
})
