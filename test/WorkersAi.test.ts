import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Proxy from '../src/Proxy.ts'
import * as WorkersAi from '../worker/WorkersAi.ts'

const chat = 'https://api.cloudflare.com/client/v4/accounts/abc/ai/v1/chat/completions'

test('a Workers AI request keeps its address, or goes through the AI Gateway that is named', () => {
  assert.equal(Proxy.workersAi(chat), chat)
  assert.equal(
    Proxy.workersAi(chat, 'https://gateway.ai.cloudflare.com/v1/abc/nanoeval/workers-ai/'),
    'https://gateway.ai.cloudflare.com/v1/abc/nanoeval/workers-ai/v1/chat/completions',
  )
  assert.equal(Proxy.workersAi('https://api.openai.com/v1/chat/completions'), undefined)
  assert.equal(
    Proxy.workersAi('https://api.cloudflare.com/client/v4/accounts/abc/ai/run/x'),
    undefined,
  )
})

test('the meter of a Workers AI request leaves out the cost it reports', () => {
  const line =
    'data: ' +
    JSON.stringify({
      choices: [],
      usage: {
        completion_tokens: 7,
        cost: 0.5,
        prompt_tokens: 100,
        prompt_tokens_details: { cached_tokens: 80 },
      },
    }) +
    '\n'
  const reported = Proxy.meter('codex')
  reported.push(line)
  assert.equal(reported.usage()?.costUsd, 0.5)
  const priced = Proxy.meter('codex', { cost: false })
  priced.push(line)
  assert.deepEqual(priced.usage(), {
    cacheWriteTokens: 0,
    cachedTokens: 80,
    inputTokens: 100,
    outputTokens: 7,
  })
})

function streamFrom(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

test('WorkersAi usage: last preserves stripped usage when no separate empty-choices trailer arrives', async () => {
  const model = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
  const body = new TextEncoder().encode(JSON.stringify({ model, stream: true }))
    .buffer as ArrayBuffer

  const withDone = WorkersAi.fetcher(
    {
      run: async () =>
        streamFrom([
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: 'hi' } }],
              usage: { completion_tokens: 1, prompt_tokens: 10 },
            }) +
            '\n\n',
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: '!' } }],
              usage: { completion_tokens: 4, prompt_tokens: 10 },
            }) +
            '\n\n',
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: '' }, finish_reason: 'stop' }],
              usage: null,
            }) +
            '\n\n',
          'data: [DONE]\n\n',
        ]),
    },
    { usage: 'last' },
  )
  const doneText = await (await withDone(chat, { body, method: 'POST' })).text()
  const meter = Proxy.meter('codex', { cost: false })
  meter.push(doneText)
  assert.deepEqual(meter.usage(), {
    cacheWriteTokens: 0,
    cachedTokens: 0,
    inputTokens: 10,
    model,
    outputTokens: 4,
  })
  assert.equal(doneText.match(/"usage"/g)?.length, 1, doneText)
  assert.ok(doneText.indexOf('"usage"') < doneText.indexOf('[DONE]'), doneText)

  const withoutDone = WorkersAi.fetcher(
    {
      run: async () =>
        streamFrom([
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: 'only' } }],
              usage: { completion_tokens: 9, prompt_tokens: 20 },
            }) +
            '\n\n',
        ]),
    },
    { usage: 'last' },
  )
  const noDoneText = await (await withoutDone(chat, { body, method: 'POST' })).text()
  const noDoneMeter = Proxy.meter('codex', { cost: false })
  noDoneMeter.push(noDoneText)
  assert.deepEqual(noDoneMeter.usage(), {
    cacheWriteTokens: 0,
    cachedTokens: 0,
    inputTokens: 20,
    model,
    outputTokens: 9,
  })
  assert.equal(noDoneText.match(/"usage"/g)?.length, 1, noDoneText)

  const withTrailer = WorkersAi.fetcher(
    {
      run: async () =>
        streamFrom([
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: 'hi' } }],
              usage: { completion_tokens: 1, prompt_tokens: 10 },
            }) +
            '\n\n',
          'data: ' +
            JSON.stringify({
              choices: [],
              usage: { completion_tokens: 12, prompt_tokens: 10 },
            }) +
            '\n\n',
          'data: [DONE]\n\n',
        ]),
    },
    { usage: 'last' },
  )
  const trailerText = await (await withTrailer(chat, { body, method: 'POST' })).text()
  const trailerMeter = Proxy.meter('codex', { cost: false })
  trailerMeter.push(trailerText)
  assert.deepEqual(trailerMeter.usage(), {
    cacheWriteTokens: 0,
    cachedTokens: 0,
    inputTokens: 10,
    outputTokens: 12,
  })
  assert.equal(trailerText.match(/"usage"/g)?.length, 1, trailerText)
})
