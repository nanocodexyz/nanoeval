import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Atif from '../src/Atif.ts'

function event(
  type: string,
  payload: Record<string, unknown>,
  requestId = 'attempt',
): Atif.SessionEvent {
  return {
    created_at: Date.now(),
    event: { event: { payload, type }, source: 'agent' },
    request_id: requestId,
    seq: 0,
  }
}

test('fromEvents builds a trajectory from gate-log event pages', () => {
  const events: Atif.SessionEvent[] = [
    event('input.accepted', { kind: 'prompt', request_id: 'attempt' }),
    event('run.started', { request_id: 'attempt', model: 'claude-haiku-5-5' }),
    event('model.call.completed', {
      call_index: 0,
      model: 'claude-haiku-5-5',
      usage: { input_tokens: 100, output_tokens: 50 },
    }),
    event('assistant.message', { text: 'Hello from the agent' }),
    event('run.completed', { request_id: 'attempt', status: 'completed' }),
  ]
  const trajectory = Atif.fromEvents(events, {
    model: 'claude-haiku-5-5',
    name: 'test-agent',
    session: 'sess-1',
    version: '1.0',
  })
  assert.equal(trajectory.schema_version, 'ATIF-v1.7')
  assert.equal(trajectory.agent.model_name, 'claude-haiku-5-5')
  assert.equal(trajectory.agent.name, 'test-agent')
  assert.ok(trajectory.steps.length > 0, 'trajectory has no steps')
  const message = trajectory.steps.find((s) => s.message.includes('Hello'))
  assert.ok(message, 'no step with assistant message')
})

test('usage sums input and output tokens from gate-log model.call.completed events', () => {
  const events: Atif.SessionEvent[] = [
    event('input.accepted', { kind: 'prompt', request_id: 'attempt' }),
    event('model.call.completed', {
      call_index: 0,
      model: 'claude-haiku-5-5',
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        input_tokens_details: { cache_write_tokens: 10, cached_tokens: 20 },
      },
    }),
    event('model.call.completed', {
      call_index: 1,
      model: 'claude-haiku-5-5',
      usage: {
        input_tokens: 200,
        output_tokens: 80,
        input_tokens_details: { cache_write_tokens: 5 },
      },
    }),
    event('run.completed', { request_id: 'attempt', status: 'completed' }),
  ]
  const totals = Atif.usage(events)
  assert.equal(totals.inputTokens, 300)
  assert.equal(totals.outputTokens, 130)
  assert.equal(totals.modelCalls, 2)
  assert.equal(totals.cacheWriteTokens, 15)
  assert.equal(totals.cachedTokens, 20)
})

test('usage reads cost_usd from run.completed when present', () => {
  const events: Atif.SessionEvent[] = [
    event('input.accepted', { kind: 'prompt', request_id: 'attempt' }),
    event('model.call.completed', {
      call_index: 0,
      usage: { input_tokens: 50, output_tokens: 25 },
    }),
    event('run.completed', { request_id: 'attempt', status: 'completed', cost_usd: 0.0042 }),
  ]
  const totals = Atif.usage(events)
  assert.equal(totals.inputTokens, 50)
  assert.equal(totals.outputTokens, 25)
})

test('tool.call and tool.result events produce tool_calls on a step', () => {
  const events: Atif.SessionEvent[] = [
    event('input.accepted', { kind: 'prompt', request_id: 'attempt' }),
    event('model.call.completed', {
      call_index: 0,
      usage: { input_tokens: 50, output_tokens: 25 },
    }),
    event('tool.call', { tool: 'bash', arguments: '{"command":"ls"}', call_id: 'c1' }),
    event('tool.result', { call_id: 'c1', result: 'file.txt' }),
    event('run.completed', { request_id: 'attempt', status: 'completed' }),
  ]
  const trajectory = Atif.fromEvents(events, {
    model: 'claude-haiku-5-5',
    name: 'test-agent',
    session: 'sess-1',
    version: '1.0',
  })
  const toolStep = trajectory.steps.find((s) => s.tool_calls?.length)
  assert.ok(toolStep, 'no step with tool calls')
  assert.equal(toolStep!.tool_calls![0]!.function_name, 'bash')
  const u = Atif.usage(events)
  assert.equal(u.toolCalls, 1)
})

test('context.notice events appear as system or user steps in the trajectory', () => {
  const events: Atif.SessionEvent[] = [
    event('input.accepted', { kind: 'prompt', request_id: 'attempt' }),
    event('model.call.completed', {
      call_index: 0,
      usage: { input_tokens: 50, output_tokens: 25 },
    }),
    event('assistant.message', { text: 'thinking' }),
    event('context.notice', {
      role: 'system',
      text: 'You have new instructions',
      after_model_call_index: 0,
    }),
    event('model.call.completed', {
      call_index: 1,
      usage: { input_tokens: 60, output_tokens: 30 },
    }),
    event('assistant.message', { text: 'done' }),
    event('run.completed', { request_id: 'attempt', status: 'completed' }),
  ]
  const trajectory = Atif.fromEvents(events, {
    model: 'claude-haiku-5-5',
    name: 'test-agent',
    session: 'sess-1',
    version: '1.0',
  })
  const notice = trajectory.steps.find((s) => s.source === 'system')
  assert.ok(notice, 'no system step from context.notice')
  assert.equal(notice!.message, 'You have new instructions')
})

test('fromEvents falls back to options.model when run.started omits model', () => {
  const trajectory = Atif.fromEvents(
    [
      event('input.accepted', { kind: 'prompt', request_id: 'attempt' }),
      event('run.started', { request_id: 'attempt' }),
      event('model.call.completed', {
        call_index: 0,
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 12469,
          input_tokens_details: { cached_tokens: 11487, cache_write_tokens: 978 },
          output_tokens: 151,
        },
      }),
      event('assistant.message', { text: 'done' }),
      event('run.completed', { request_id: 'attempt', status: 'completed' }),
    ],
    {
      model: 'claude-opus-5-5',
      name: 'nanocode',
      session: 'sess-undef-model',
      version: '1.0',
    },
  )
  assert.equal(trajectory.agent.model_name, 'claude-opus-5-5')
  const agentStep = trajectory.steps.find((s) => s.source === 'agent')
  assert.equal(agentStep?.model_name, 'claude-opus-5-5')
  assert.equal(agentStep?.metrics?.prompt_tokens, 12469)
  assert.equal(agentStep?.metrics?.cached_tokens, 11487)
  assert.equal(agentStep?.metrics?.completion_tokens, 151)
  assert.equal(agentStep?.metrics?.extra?.['cache_write_input_tokens'], 978)
})
