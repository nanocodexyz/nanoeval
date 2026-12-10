import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Payment from '../src/Payment.ts'
import * as Result from '../src/Result.ts'
import * as Retry from '../src/Retry.ts'
import * as Verdict from '../src/Verdict.ts'

test('a failure of the machine or of the way to the model is retried, a verdict or a budget never', () => {
  const disk =
    'claude-code exited with 1: nanoeval-krun: output was not written: No space left on device (os error 28)'
  assert.equal(
    Retry.infrastructure({ failure: { kind: 'agent', message: disk }, statuses: [] }),
    'the slot ran out of disk',
  )
  assert.equal(
    Retry.infrastructure({
      failure: {
        kind: 'environment',
        message: 'Converter.ConvertError: the converter failed at unpack: No space left on device',
      },
      statuses: [],
    }),
    'the slot ran out of disk',
  )
  const relay =
    'codex-cli exited with 1: unexpected status 530 <unknown status code>: error code: 530, url: https://worker.example/v1/runs/r/model/a00001'
  assert.equal(
    Retry.infrastructure({ failure: { kind: 'agent', message: relay }, statuses: [] }),
    'the model endpoint was not reached',
  )
  assert.equal(
    Retry.infrastructure({
      failure: { kind: 'agent', message: 'the turn failed' },
      statuses: [200, 530],
    }),
    'the model endpoint was not reached',
  )
  assert.equal(
    Retry.infrastructure({
      failure: { kind: 'agent', message: 'the turn failed' },
      statuses: [200, 500],
    }),
    undefined,
  )
  assert.equal(
    Retry.infrastructure({
      failure: { kind: 'verifier', message: 'exited with 1' },
      statuses: [530],
    }),
    undefined,
  )
  for (const kind of ['budget', 'agent_timeout', 'cancelled'] as const)
    assert.equal(
      Retry.infrastructure({ failure: { kind, message: disk }, statuses: [530] }),
      undefined,
    )
})

test('a refused payment waits longer each time, within the notice of a lease and the wait of the run', () => {
  const input = {
    leaseSec: 60,
    now: 1_000_000,
    pollMs: 250,
    refusedAt: 1_000_000,
    stepRetries: 3,
    waitSec: 600,
  }
  assert.equal(Payment.pause({ ...input, kind: 'passing', tries: 0 }), 250)
  assert.equal(Payment.pause({ ...input, kind: 'passing', tries: 2 }), 1000)
  assert.equal(Payment.pause({ ...input, kind: 'passing', tries: 3 }), undefined)
  assert.equal(Payment.pause({ ...input, kind: 'spent', tries: 0 }), 250)
  assert.equal(Payment.pause({ ...input, kind: 'spent', tries: 4 }), 4000)
  assert.equal(Payment.pause({ ...input, kind: 'spent', tries: 20 }), 60_000)
  assert.equal(Payment.pause({ ...input, kind: 'spent', now: 1_590_000, tries: 20 }), 10_000)
  assert.equal(Payment.pause({ ...input, kind: 'spent', now: 1_600_000, tries: 0 }), undefined)
})

test('an agent that never started counts as an error of its slot and is retried', () => {
  const timeout = {
    at: 5,
    kind: 'agent_timeout' as const,
    message: 'the agent did not finish within 1800 s',
  }
  const stall = Retry.stalled({ failure: timeout, oomKills: 2, statuses: [] })
  assert.deepEqual(stall, {
    at: 5,
    kind: 'environment',
    message:
      'the agent never reached its model and its slot had 2 OOM kills: the agent did not finish within 1800 s',
  })
  assert.equal(Retry.infrastructure({ failure: stall!, statuses: [] }), 'the agent never started')
  assert.equal(Retry.stalled({ failure: timeout, oomKills: 2, statuses: [200] }), undefined)
  assert.equal(Retry.stalled({ failure: timeout, statuses: [] }), undefined)
  assert.equal(
    Retry.stalled({ failure: { ...timeout, kind: 'agent' }, oomKills: 2, statuses: [] }),
    undefined,
  )
  assert.equal(
    Retry.infrastructure({
      failure: {
        kind: 'environment',
        message: Retry.queued + ': it was still queued after 1800 s, with no hand attached',
      },
      statuses: [],
    }),
    'the agent never started',
  )
})

test('a turn its session still has queued past the time a slot has to come up never started, a turn that started is never judged so', () => {
  const session = 'run-a00008-2'
  const queued = { error: 'the run answered 503', kind: 'runtime', status: 'queued' }
  const at = (ms: number, report: Parameters<typeof Retry.unstarted>[0]['report']) =>
    Retry.unstarted({ now: 1_000 + ms, report, session, setupSec: 1800, submittedAt: 1_000 })
  assert.equal(at(0, queued), undefined)
  assert.equal(at(60_001, queued), undefined)
  assert.equal(at(1_800_000, queued), undefined)
  assert.equal(
    at(1_800_001, queued),
    'the turn never started: the session run-a00008-2 still had it queued 1800001 ms after the run submitted it, past the 1800 s a slot has to come up, runtime: the run answered 503',
  )
  assert.equal(
    at(2_700_000, { error: 'hand slot is not attached', kind: 'detached', status: 'queued' }),
    'the turn never started: the session run-a00008-2 still had it queued 2700000 ms after the run submitted it, past the 1800 s a slot has to come up, detached: hand slot is not attached',
  )
  for (const status of ['running', 'completed', 'failed', 'cancelled'])
    assert.equal(at(2_700_000, { status }), undefined, status)
})

test('an attempt whose every model request the relay failed is an error of the way to the model and is retried', () => {
  const timeout = {
    at: 5,
    kind: 'agent_timeout' as const,
    message: 'the agent did not finish within 900 s',
  }
  const relay = Retry.unanswered({ at: 9, failure: timeout, statuses: [530, 530, 502] })
  assert.deepEqual(relay, {
    at: 5,
    kind: 'environment',
    message:
      'the model endpoint never answered the agent: its 3 model requests were answered 530, 502: the agent did not finish within 900 s',
  })
  assert.equal(
    Retry.infrastructure({ failure: relay!, statuses: [530, 530, 502] }),
    'the model endpoint was not reached',
  )
  assert.deepEqual(Retry.unanswered({ at: 9, statuses: [530] }), {
    at: 9,
    kind: 'environment',
    message: 'the model endpoint never answered the agent: its 1 model requests were answered 530',
  })
  assert.equal(Retry.unanswered({ at: 9, failure: timeout, statuses: [530, 200] }), undefined)
  assert.equal(Retry.unanswered({ at: 9, failure: timeout, statuses: [530, 500] }), undefined)
  assert.equal(Retry.unanswered({ at: 9, failure: timeout, statuses: [] }), undefined)
  for (const kind of ['budget', 'cancelled'] as const)
    assert.equal(
      Retry.unanswered({ at: 9, failure: { ...timeout, kind }, statuses: [530] }),
      undefined,
    )
  assert.equal(
    Retry.infrastructure({
      failure: {
        kind: 'agent',
        message: 'codex-cli exited with 1: unexpected status 530: error code: 1016',
      },
      statuses: [],
    }),
    'the model endpoint was not reached',
  )
})

test('a session that is answered nothing but refusals is ended when the wait of the run is over', () => {
  const spent = { at: 1_000, message: 'The wallet holds 0 of the 3 its channel needs now.' }
  const held = [
    { at: 1_000, refusal: 'spent' as const, status: 402 },
    { at: 9_000, refusal: 'spent' as const, status: 402 },
  ]
  assert.equal(Retry.refused({ now: 15_999, requests: held, spent, waitSec: 15 }), undefined)
  assert.deepEqual(Retry.refused({ now: 16_000, requests: held, spent, waitSec: 15 }), {
    at: 16_000,
    kind: 'budget',
    message:
      'the run ended the turn: its model request was answered 402 after the payment was refused for 15 s: The wallet holds 0 of the 3 its channel needs now.',
  })
  assert.ok(
    Retry.refused({ now: 16_000, requests: held, spent, waitSec: 15 })!.message.startsWith(
      Retry.refusedPrefix,
    ),
  )
  const late = [
    { at: 500, status: 200 },
    { at: 15_500, refusal: 'spent' as const, status: 402 },
  ]
  assert.equal(
    Retry.refused({ now: 16_000, requests: late, spent, waitSec: 15 })?.kind,
    'budget',
    'a row first refused late in the wait of the run ends with it',
  )
  assert.equal(
    Retry.refused({ now: 16_000, requests: held, waitSec: 15 }),
    undefined,
    'a refusal that a paid request of another row ended is not final',
  )
  assert.equal(
    Retry.refused({
      now: 16_000,
      requests: [...held, { at: 15_900, status: 200 }],
      spent,
      waitSec: 15,
    }),
    undefined,
  )
  assert.equal(Retry.refused({ now: 16_000, requests: [], spent, waitSec: 15 }), undefined)

  const passing = (at: number) => ({ at, refusal: 'passing' as const, status: 402 })
  assert.equal(
    Retry.refused({ now: 99_000, requests: [passing(1_000), passing(15_999)], waitSec: 15 }),
    undefined,
  )
  assert.deepEqual(
    Retry.refused({
      now: 99_000,
      requests: [{ at: 0, status: 200 }, passing(1_000), passing(8_000), passing(16_000)],
      waitSec: 15,
    }),
    {
      at: 99_000,
      kind: 'agent',
      message:
        'the run ended the turn: its last 3 model requests were answered 402 and nothing else for 15 s',
    },
  )
  assert.equal(
    Retry.refused({
      now: 99_000,
      requests: [
        { at: 1_000, status: 401 },
        { at: 9_000, status: 403 },
        { at: 30_000, status: 404 },
      ],
      waitSec: 15,
    })?.message,
    'the run ended the turn: its last 3 model requests were answered 401, 403, 404 and nothing else for 29 s',
  )
  assert.equal(
    Retry.refused({ now: 9_999_000, requests: [{ at: 1_000, status: 404 }], waitSec: 15 }),
    undefined,
    'one refusal says nothing of a turn that asks nothing more, however long it goes on',
  )
  for (const status of [400, 408, 409, 413, 422, 429, 500, 502, 529, 530])
    assert.equal(
      Retry.refused({
        now: 99_000,
        requests: [
          { at: 1_000, status },
          { at: 30_000, status },
        ],
        waitSec: 15,
      }),
      undefined,
      'a ' + status + ' is about one request or passes, and the session decides',
    )
  assert.equal(
    Retry.refused({
      now: 99_000,
      requests: [
        { at: 1_000, status: 401 },
        { at: 2_000, status: 500 },
        { at: 30_000, status: 401 },
      ],
      waitSec: 15,
    }),
    undefined,
  )
})

test('a verifier that leaves reward.txt without a reward is retried as an environment error, one that writes none is not', () => {
  const base = { ctrf: false, log: 'tests ran', now: 5, timeoutSec: 60 }
  const empty = Verdict.verifier({
    ...base,
    facts: { code: 0, files: ['reward.txt'], reward: null },
  })
  assert.deepEqual(empty, {
    failure: {
      at: 5,
      kind: 'environment',
      message: 'the verifier left reward.txt without a reward after it exited with 0: tests ran',
    },
    reward: null,
  })
  assert.equal(
    Retry.infrastructure({ failure: empty.failure!, statuses: [] }),
    'the verifier left an empty reward',
  )
  const none = Verdict.verifier({ ...base, facts: { code: 3, files: [], reward: null } })
  assert.equal(none.failure?.kind, 'verifier')
  assert.equal(Retry.infrastructure({ failure: none.failure!, statuses: [] }), undefined)
  assert.equal(
    Verdict.verifier({
      ...base,
      facts: { code: 124, files: ['reward.txt'], reward: null },
    }).failure?.kind,
    'verifier_timeout',
  )
})

test('a limited answer waits twice as long for each of the step retries of the run, at least as long as its provider names, and never past the deadline of the attempt', () => {
  const input = { deadlineAt: 2_000_000, now: 1_000_000, pollMs: 250, stepRetries: 3 }
  assert.equal(Retry.pause({ ...input, tries: 0 }), 250)
  assert.equal(Retry.pause({ ...input, tries: 2 }), 1000)
  assert.equal(Retry.pause({ ...input, tries: 3 }), 2000)
  assert.equal(Retry.pause({ ...input, tries: 20 }), 2000)
  assert.equal(Retry.pause({ ...input, stepRetries: 0, tries: 20 }), 250)
  assert.equal(Retry.pause({ ...input, retryAfterMs: 7000, tries: 0 }), 7000)
  assert.equal(Retry.pause({ ...input, retryAfterMs: 1000, tries: 6 }), 2000)
  assert.equal(Retry.pause({ ...input, retryAfterMs: 90_000, tries: 20 }), 90_000)
  assert.equal(Retry.pause({ ...input, now: 1_997_999, tries: 20 }), 2000)
  assert.equal(Retry.pause({ ...input, now: 1_998_000, tries: 20 }), undefined)
  assert.equal(Retry.pause({ ...input, now: 1_999_000, tries: 0 }), 250)
  assert.equal(Retry.pause({ ...input, now: 1_999_000, retryAfterMs: 1000, tries: 0 }), undefined)
  assert.equal(Retry.pause({ ...input, now: 2_000_001, tries: 0 }), undefined)
  assert.equal(Retry.pause({ ...input, paceMs: 3000, tries: 0 }), 3000)
  assert.equal(Retry.pause({ ...input, paceMs: 3000, tries: 20 }), 3000)
  assert.equal(Retry.pause({ ...input, paceMs: 3000, retryAfterMs: 7000, tries: 1 }), 7000)
  assert.equal(Retry.pause({ ...input, now: 1_997_000, paceMs: 3000, tries: 0 }), undefined)
  assert.equal(Retry.after('3', 0), 3000)
  assert.equal(Retry.after('0.5', 0), 500)
  assert.equal(Retry.after('Sun, 15 Nov 2026 00:00:30 GMT', Date.UTC(2026, 10, 15)), 30_000)
  for (const header of [null, '', ' ', '0', '-1', 'soon', 'Sun, 15 Nov 2026 00:00:00 GMT'])
    assert.equal(Retry.after(header, Date.UTC(2026, 10, 15, 0, 1)), undefined, String(header))
})

test('an attempt that ends on limited answers is an error of the model provider and is retried', () => {
  const gaveUp = { at: 5, kind: 'agent' as const, message: 'pi exited with 0: 429 rate reached' }
  const requests = [
    { status: 200 },
    { again: true, status: 429, waitMs: 1000 },
    { again: true, status: 503, waitMs: 500 },
    { status: 429 },
  ]
  const limited = Retry.throttled({ failure: gaveUp, requests })
  assert.deepEqual(limited, {
    at: 5,
    kind: 'environment',
    message:
      'the model provider limited the agent: its last 3 model requests were answered 429, 503, and the run waited 2 s before it asked again: pi exited with 0: 429 rate reached',
  })
  assert.equal(
    Retry.infrastructure({ failure: limited!, statuses: [200, 429, 503, 429] }),
    'the model provider limited its requests',
  )
  assert.equal(
    Retry.throttled({ failure: { ...gaveUp, kind: 'agent_timeout' }, requests })?.kind,
    'environment',
  )
  assert.equal(
    Retry.throttled({ failure: gaveUp, requests: [...requests, { status: 200 }] }),
    undefined,
  )
  const askedAgain = requests.slice(0, 3)
  assert.equal(
    Retry.throttled({ failure: { ...gaveUp, kind: 'agent_timeout' }, requests: askedAgain }),
    undefined,
    'an agent whose time ended while the run asked its provider again was not told of a limit',
  )
  assert.equal(Retry.throttled({ failure: gaveUp, requests: askedAgain })?.kind, 'environment')
  assert.equal(Retry.throttled({ failure: gaveUp, requests: [{ status: 500 }] }), undefined)
  assert.equal(Retry.throttled({ failure: gaveUp, requests: [] }), undefined)
  assert.equal(Retry.throttled({ requests }), undefined)
  for (const kind of ['budget', 'cancelled', 'environment', 'verifier'] as const)
    assert.equal(Retry.throttled({ failure: { ...gaveUp, kind }, requests }), undefined)
})

test('safetyRefusal detects stop_reason=refusal and infrastructure never retries agent_refusal', () => {
  assert.equal(
    Retry.safetyRefusal(
      'invalid task request: Claude Messages: provider refused the request (stop_reason=refusal); turn stopped',
    ),
    true,
  )
  assert.equal(Retry.safetyRefusal('the agent timed out'), false)
  assert.equal(
    Retry.infrastructure({
      failure: {
        kind: 'agent_refusal',
        message:
          'Claude Messages: provider refused the request (stop_reason=refusal); turn stopped',
      },
      statuses: [200],
    }),
    undefined,
  )
})
test('disconnected hand tool errors classify as environment errors, trigger retry, and never score as failed', () => {
  for (const msg of [
    'hand `slot` selected for this session is not connected; nothing was dispatched',
    "hand 'slot' selected for this session is not connected; nothing was dispatched",
    "this session's hands are gone; nothing was dispatched",
    'hand `slot` is not attached (none); nothing was dispatched',
    "no hand is selected to run this session's scripts (none); nothing was dispatched",
    'the hand is not connected to its brain',
  ]) {
    assert.equal(Retry.isDisconnectedHandMessage(msg), true, msg)
  }
  assert.equal(Retry.isDisconnectedHandMessage('all tests failed on slot 2'), false)

  const disconnectedEvents = [
    {
      created_at: 1000,
      event: {
        event: {
          payload: {
            call_id: 'call_1',
            result:
              'hand `slot` selected for this session is not connected; nothing was dispatched',
            status: 'error',
            tool: 'exec',
          },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'eval',
      seq: 1,
    },
  ]
  const classified = Retry.disconnectedHand({ at: 2000, events: disconnectedEvents })
  assert.ok(classified)
  assert.equal(classified.kind, 'environment')
  assert.ok(classified.message.startsWith(Retry.disconnectedHandPrefix))
  assert.equal(Result.outcome(null, classified), 'errored')
  assert.equal(
    Retry.infrastructure({ failure: classified, statuses: [200] }),
    'the hand of the slot disconnected',
  )

  const recoveredEvents = [
    ...disconnectedEvents,
    {
      created_at: 1500,
      event: {
        event: {
          payload: { call_id: 'call_2', result: 'ok', status: 'ok', tool: 'exec' },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'eval',
      seq: 2,
    },
  ]
  assert.equal(Retry.disconnectedHand({ at: 2000, events: recoveredEvents }), undefined)
  assert.equal(
    Retry.disconnectedHand({
      at: 2000,
      events: disconnectedEvents,
      failure: { at: 1900, kind: 'budget', message: 'budget reached' },
    }),
    undefined,
  )
  const directFailure = Retry.disconnectedHand({
    at: 2000,
    failure: {
      at: 1900,
      kind: 'agent',
      message: "hand 'slot' selected for this session is not connected; nothing was dispatched",
    },
  })
  assert.equal(directFailure?.kind, 'environment')
  assert.equal(
    Retry.infrastructure({ failure: directFailure!, statuses: [200] }),
    'the hand of the slot disconnected',
  )
})

test('Retry.safetyRefusal detects OpenAI policy and content_filter refusals', () => {
  assert.equal(Retry.safetyRefusal('error code: misalignment_policy_violation'), true)
  assert.equal(Retry.safetyRefusal('incomplete_details.reason=content_filter'), true)
  assert.equal(Retry.safetyRefusal('cyber_policy violation'), true)
  assert.equal(Retry.safetyRefusal('bio_policy violation'), true)
  assert.equal(Retry.safetyRefusal('transient 502 bad gateway'), false)
})

test('Retry.disconnectedHand classifies bare hand-not-connected Code Mode Script failed results as environment', () => {
  assert.equal(
    Retry.isDisconnectedHandMessage(
      'Script failed\nOutput:\nhand is not connected; the operation was not executed',
    ),
    true,
  )
  assert.equal(Retry.isDisconnectedHandMessage('hand is not connected'), true)

  // Exact prod shape: Code Mode exec returns content_blocks with status: completed + Script failed
  const codeModeEvents = [
    {
      created_at: 1000,
      event: {
        event: {
          payload: {
            call_id: 'call_1',
            result: {
              content_blocks: [
                { text: 'Script failed\nWall time 0.0 seconds\nOutput:\n', type: 'text' },
                { text: 'hand is not connected; the operation was not executed', type: 'text' },
              ],
            },
            status: 'completed',
            tool: 'exec',
          },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'attempt',
      seq: 1,
    },
  ]
  const classified = Retry.disconnectedHand({ at: 2000, events: codeModeEvents })
  assert.ok(classified)
  assert.equal(classified.kind, 'environment')
  assert.equal(Result.outcome(null, classified), 'errored')
  assert.equal(
    Retry.infrastructure({ failure: classified, statuses: [200] }),
    'the hand of the slot disconnected',
  )

  // Plain string Script failed result paired with agent_timeout also classifies as environment
  const timedOutEvents = [
    {
      created_at: 1000,
      event: {
        event: {
          payload: {
            call_id: 'call_2',
            result: 'Script failed\nOutput:\nhand is not connected; the operation was not executed',
            status: 'completed',
            tool: 'exec',
          },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'attempt',
      seq: 2,
    },
  ]
  const classifiedTimeout = Retry.disconnectedHand({
    at: 5400_000,
    events: timedOutEvents,
    failure: { at: 5400_000, kind: 'agent_timeout', message: 'the agent timed out after 5400 s' },
  })
  assert.ok(classifiedTimeout)
  assert.equal(classifiedTimeout.kind, 'environment')

  // A genuinely succeeding Script completed that happens to print the phrase is NOT misclassified
  const benignEvents = [
    {
      created_at: 1000,
      event: {
        event: {
          payload: {
            call_id: 'call_3',
            result: {
              content_blocks: [
                { text: 'Script completed\nWall time 0.1 seconds\nOutput:\n', type: 'text' },
                { text: 'App.ts:1058: hand is not connected', type: 'text' },
              ],
            },
            status: 'completed',
            tool: 'exec',
          },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'attempt',
      seq: 3,
    },
  ]
  assert.equal(Retry.disconnectedHand({ at: 2000, events: benignEvents }), undefined)
})

test('Retry.disconnectedHand classifies exact prod not-dispatched shape, empty sibling output, payload.error, and trailing local-only tools', () => {
  assert.equal(
    Retry.isDisconnectedHandMessage(
      'Script failed\nOutput:\nhand is not connected; the operation was not dispatched',
    ),
    true,
  )

  // Empty sibling output string must not shadow content_blocks holding the disconnect error,
  // and trailing brain-only subagent tools must not count as hand recovery.
  const eventsWithEmptySiblingAndLocalTool = [
    {
      created_at: 1000,
      event: {
        event: {
          payload: {
            call_id: 'call_1',
            result: {
              content_blocks: [
                {
                  text: 'Script failed\nOutput:\nhand is not connected; the operation was not dispatched',
                  type: 'text',
                },
              ],
              output: '',
            },
            status: 'completed',
            tool: 'exec',
          },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'attempt',
      seq: 1,
    },
    {
      created_at: 1100,
      event: {
        event: {
          payload: {
            call_id: 'call_2',
            result: { agents: [] },
            status: 'completed',
            tool: 'wait_agent',
          },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'attempt',
      seq: 2,
    },
  ]
  const classified = Retry.disconnectedHand({
    at: 2000,
    events: eventsWithEmptySiblingAndLocalTool,
  })
  assert.ok(classified)
  assert.equal(classified.kind, 'environment')
  assert.equal(Result.outcome(null, classified), 'errored')

  // Disconnect error carried on payload.error with undefined result
  const payloadErrorEvents = [
    {
      created_at: 1000,
      event: {
        event: {
          payload: {
            call_id: 'call_3',
            error: 'hand is not connected; the operation was not dispatched',
            is_error: true,
            tool: 'exec',
          },
          type: 'tool.result',
        },
        source: 'agent',
      },
      request_id: 'attempt',
      seq: 1,
    },
  ]
  const fromPayloadError = Retry.disconnectedHand({ at: 2000, events: payloadErrorEvents })
  assert.ok(fromPayloadError)
  assert.equal(fromPayloadError.kind, 'environment')

  // Turn-level preflight rejection when a pinned hand is disconnected or exposes zero callable tools
  for (const error of [
    'hand `sandbox` selected for this session is not connected; nothing was dispatched',
    'hand selected for this session exposes no callable tools; nothing was dispatched',
  ]) {
    const classifiedTurn = Retry.disconnectedHand({
      at: 2000,
      events: [],
      failure: { at: 2000, kind: 'agent', message: error },
    })
    assert.ok(classifiedTurn, error)
    assert.equal(classifiedTurn.kind, 'environment')
    assert.equal(Result.outcome(null, classifiedTurn), 'errored')
  }
})

test('Retry.streamStalled triggers on consecutive stalled or incomplete streams and resets on a clean stream', () => {
  const stalled = {
    at: 1_000,
    error: Retry.streamStalledPrefix + ': no stream progress for 300 s',
    status: 200,
  }
  const incomplete = { at: 2_000, error: Retry.streamIncompletePrefix, status: 200 }
  const ok = { at: 3_000, status: 200 }

  assert.equal(
    Retry.streamStalled({ maxConsecutive: 3, now: 5_000, requests: [stalled, incomplete] }),
    undefined,
  )
  assert.equal(
    Retry.streamStalled({
      maxConsecutive: 3,
      now: 5_000,
      requests: [stalled, incomplete, ok, stalled, incomplete],
    }),
    undefined,
  )
  const hit = Retry.streamStalled({
    maxConsecutive: 3,
    now: 5_000,
    requests: [ok, stalled, incomplete, stalled],
  })
  assert.ok(hit)
  assert.equal(hit.kind, 'environment')
  assert.ok(hit.message.startsWith(Retry.streamStalledPrefix))
  assert.equal(Result.outcome(null, hit), 'errored')
  assert.equal(
    Retry.infrastructure({ failure: hit, statuses: [200, 200, 200] }),
    'the model stream stalled repeatedly',
  )
})

test('Retry.sessionMemoryLimit exhausts only after both stepRetries polls and leaseSec elapsed', () => {
  assert.equal(
    Retry.sessionMemoryLimit({
      count: 5,
      error: 'Worker exceeded memory limit.',
      leaseSec: 60,
      now: 59_000,
      since: 0,
      stepRetries: 5,
    }),
    undefined,
  )
  assert.equal(
    Retry.sessionMemoryLimit({
      count: 4,
      error: 'Worker exceeded memory limit.',
      leaseSec: 60,
      now: 120_000,
      since: 0,
      stepRetries: 5,
    }),
    undefined,
  )
  const hit = Retry.sessionMemoryLimit({
    count: 5,
    error: 'Worker exceeded memory limit.',
    leaseSec: 60,
    now: 65_000,
    since: 0,
    stepRetries: 5,
  })
  assert.ok(hit)
  assert.equal(hit.kind, 'environment')
  assert.ok(hit.message.startsWith(Retry.memoryLimitPrefix))
  assert.equal(Result.outcome(null, hit), 'errored')
  assert.equal(
    Retry.infrastructure({ failure: hit, statuses: [200] }),
    'the session exceeded the Worker memory limit',
  )
})
