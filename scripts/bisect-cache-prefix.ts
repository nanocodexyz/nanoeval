import * as Fs from 'node:fs/promises'
import { parseArgs } from 'node:util'
import * as HarnessBisect from '../src/HarnessBisect.ts'

const { values } = parseArgs({
  options: {
    'at-least-tokens': { default: '20000', type: 'string' },
    'in-place-clearing': { default: false, type: 'boolean' },
    json: { default: false, type: 'boolean' },
    keep: { default: '12', type: 'string' },
    profile: { default: 'all', type: 'string' },
    trace: { type: 'string' },
    turns: { default: '45', type: 'string' },
  },
})

const turns = Number(values.turns)
const keep = Number(values.keep)
const atLeastTokens = Number(values['at-least-tokens'])

if (!Number.isInteger(turns) || turns < 1) {
  throw new Error('--turns must be a positive integer')
}

if (values.trace) {
  const raw = await Fs.readFile(values.trace, 'utf8')
  const snapshots = JSON.parse(raw) as HarnessBisect.WireRequestSnapshot[]
  const audit = HarnessBisect.analyzeAppendOnlyHistory(snapshots)
  if (values.json) {
    console.log(JSON.stringify({ audit, trace: values.trace }, null, 2))
  } else {
    console.log(
      '[bisect-cache-prefix] trace=' +
        values.trace +
        ' turns=' +
        String(audit.turnsAnalyzed) +
        ' inPlaceMutations=' +
        String(audit.inPlaceMutations.length) +
        ' cacheBusts=' +
        String(audit.cacheBusts.length) +
        ' totalCacheWriteTokens=' +
        String(audit.totalCacheWriteTokens) +
        ' status=' +
        (audit.passed ? 'PASS' : 'FAIL'),
    )
  }
  if (!audit.passed) process.exitCode = 1
} else {
  const allProfiles: readonly HarnessBisect.CacheTrajectoryProfile[] = [
    'arcane-timeout',
    'ontology-kg-querying',
    'sglang-qwen-burst',
  ]
  const selected =
    values.profile === 'all' ? allProfiles : allProfiles.filter((item) => item === values.profile)
  if (!selected.length) {
    throw new Error('unknown profile: ' + values.profile)
  }

  const results = selected.map((profile) => {
    const appendOnly = HarnessBisect.simulateMultiTurnCache({ profile, turns }).audit
    const withClearing = HarnessBisect.simulateMultiTurnCache({
      clearingPolicy: { atLeastTokens, keep },
      profile,
      turns,
    }).audit
    return { appendOnly, profile, withClearing }
  })

  const failed = results.some((entry) =>
    values['in-place-clearing'] ? !entry.withClearing.passed : !entry.appendOnly.passed,
  )

  if (values.json) {
    console.log(
      JSON.stringify(
        {
          mode: values['in-place-clearing'] ? 'in-place-clearing' : 'append-only',
          results,
          turns,
        },
        null,
        2,
      ),
    )
  } else {
    for (const entry of results) {
      const active = values['in-place-clearing'] ? entry.withClearing : entry.appendOnly
      console.log(
        '[bisect-cache-prefix] profile=' +
          entry.profile +
          ' turns=' +
          String(turns) +
          ' appendOnlyBusts=' +
          String(entry.appendOnly.cacheBusts.length) +
          ' appendOnlyWrites=' +
          String(entry.appendOnly.totalCacheWriteTokens) +
          ' inPlaceClearingMutations=' +
          String(entry.withClearing.inPlaceMutations.length) +
          ' inPlaceClearingBusts=' +
          String(entry.withClearing.cacheBusts.length) +
          ' inPlaceClearingWrites=' +
          String(entry.withClearing.totalCacheWriteTokens) +
          ' active=' +
          (active.passed ? 'PASS' : 'FAIL'),
      )
    }
  }

  if (failed) process.exitCode = 1
}
