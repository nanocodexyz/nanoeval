import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { pathToFileURL } from 'node:url'

const tests = process.argv[2]
const logs = process.env.NANOEVAL_VERIFIER_LOGS || '/logs/verifier'
const inputs = Path.join(tests, '.nanoeval')
Fs.mkdirSync(logs, { recursive: true })

const optional = (path) => (Fs.existsSync(path) ? Fs.readFileSync(path, 'utf8') : undefined)
const prompt = Fs.readFileSync(Path.join(tests, 'prompt.md'), 'utf8')
const rubric = optional(Path.join(tests, 'rubric.md'))
const reply = optional(Path.join(inputs, 'final_message.txt')) ?? ''
const answered = optional(Path.join(inputs, 'judge-response.json'))

const checks = []
const read = new Map()
const slug = (prefix, text) => (prefix + text.replace(/[^A-Za-z0-9._-]/g, '-')).slice(0, 64)
const file = (path) => {
  if (typeof path !== 'string' || !path || Path.isAbsolute(path) || path.split('/').includes('..'))
    throw new Error('a checked file is a path inside the workspace, not ' + JSON.stringify(path))
  if (!read.has(path)) read.set(path, optional(path))
  return read.get(path)
}
const check = ({ advisory = false, id, passed, summary = '' }) => {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(id))
    throw new Error('a check id is 1 to 64 letters, digits, _ . or -, not ' + JSON.stringify(id))
  if (checks.some((entry) => entry.id === id)) throw new Error('two checks are named ' + id)
  if (typeof passed !== 'boolean')
    throw new Error('the check ' + id + ' passed neither true nor false')
  if (typeof summary !== 'string')
    throw new Error('the summary of the check ' + id + ' is not text')
  checks.push({ advisory: advisory === true, id, passed, summary })
  return passed
}
const run = {
  check,
  exists: (path) => file(path) !== undefined,
  expect: {
    file: (path, options = {}) =>
      check({
        id: options.id ?? slug('file-', path),
        passed: file(path) !== undefined,
        summary: path + ' exists',
      }),
    fileEquals: (path, text, options = {}) =>
      check({
        id: options.id ?? slug('equals-', path),
        passed: file(path) === text,
        summary: path + ' holds exactly ' + JSON.stringify(text),
      }),
    replyIncludes: (text, options = {}) =>
      check({
        id: options.id ?? 'reply-includes-' + (checks.length + 1),
        passed: reply.includes(text),
        summary: 'the final message includes ' + JSON.stringify(text),
      }),
    replyMatches: (pattern, options = {}) =>
      check({
        id: options.id ?? 'reply-matches-' + (checks.length + 1),
        passed: pattern.test(reply),
        summary: 'the final message matches ' + String(pattern),
      }),
  },
  file,
  json: (path) => {
    const text = file(path)
    if (text === undefined) return undefined
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  },
  prompt,
  reply,
}

const source = Path.join(tests, 'checks.mjs')
if (Fs.existsSync(source)) {
  const define = (await import(pathToFileURL(source).href)).default
  if (typeof define !== 'function') throw new Error('checks.mjs exports no default function')
  await define(run)
}

const required = checks.filter((entry) => !entry.advisory)
const coded = required.every((entry) => entry.passed)
const finish = (reward, judge) => {
  for (const entry of checks)
    console.log(
      (entry.passed ? 'pass ' : 'fail ') +
        entry.id +
        (entry.advisory ? ' (advisory)' : '') +
        (entry.summary ? ': ' + entry.summary : ''),
    )
  if (judge)
    console.log(
      'judge ' +
        (judge.skipped ? 'skipped' : judge.passed ? 'pass' : 'fail') +
        (judge.explanation ? ': ' + judge.explanation : ''),
    )
  Fs.writeFileSync(
    Path.join(logs, 'checks.json'),
    JSON.stringify({ checks, ...(judge ? { judge } : {}), reward }, null, 2) + '\n',
  )
  Fs.writeFileSync(Path.join(logs, 'reward.txt'), reward + '\n')
}

if (rubric === undefined) {
  if (!required.length)
    throw new Error('checks.mjs made no required check and the task has no rubric.md')
  finish(coded ? 1 : 0)
  process.exit(0)
}
if (!coded) {
  finish(0, { skipped: true })
  process.exit(0)
}

const files = [...read].filter(([, text]) => text !== undefined)
const request = [
  "You are grading an AI agent's work on a task against a rubric.",
  '# Task\n' + prompt.trim(),
  "# The agent's final message\n" + (reply.trim() || '(none)'),
  ...(files.length
    ? [
        '# Files the checks read\n' +
          files.map(([path, text]) => '## ' + path + '\n' + text).join('\n\n'),
      ]
    : []),
  '# Rubric\n' + rubric.trim(),
  'Return only a JSON object with exactly two fields: "passed", a boolean that is true only when the work meets every requirement of the rubric, and "explanation", a string saying why. No markdown fences or other text.',
].join('\n\n')

if (answered === undefined) {
  Fs.writeFileSync(
    Path.join(logs, 'judge-request.json'),
    JSON.stringify({ requests: [{ id: 'rubric', prompt: request }] }) + '\n',
  )
  process.exit(0)
}

const text = JSON.parse(answered).responses.find((response) => response.id === 'rubric')?.text
if (typeof text !== 'string') throw new Error('the judge answered no rubric request')
const verdict = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
if (
  Object.keys(verdict).sort().join() !== 'explanation,passed' ||
  typeof verdict.passed !== 'boolean' ||
  typeof verdict.explanation !== 'string'
)
  throw new Error('the judge answered something other than {"passed", "explanation"}: ' + text)
finish(verdict.passed ? 1 : 0, { explanation: verdict.explanation, passed: verdict.passed, text })
