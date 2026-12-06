import { spawnSync } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'
import * as HarnessBisect from '../src/HarnessBisect.ts'
import * as Task from '../src/Task.ts'

const root = Path.resolve(import.meta.dirname, '..')
const suiteTasksDir = Path.join(root, 'suites', 'harness-bisect', 'tasks')

const { values } = parseArgs({
  options: {
    json: { default: false, type: 'boolean' },
    url: { default: 'https://nanoeval.example.workers.dev', type: 'string' },
  },
})

async function loadFolderTask(dir: string): Promise<Task.Task> {
  const files: Record<string, Uint8Array> = {}
  const executable: string[] = []
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await Fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = Path.join(current, entry.name)
      const rel = prefix ? prefix + '/' + entry.name : entry.name
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else {
        files[rel] = new Uint8Array(await Fs.readFile(full))
        const stat = await Fs.stat(full)
        if ((stat.mode & 0o111) !== 0) executable.push(rel)
      }
    }
  }
  await walk(dir, '')
  return Task.load({ executable, files }, { solution: true })
}

async function runOracleTask(
  dir: string,
): Promise<{ name: string; passed: boolean; reward: string }> {
  const loaded = await loadFolderTask(dir)
  const temp = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'harness-bisect-'))
  try {
    const work = Path.join(temp, 'work')
    const logs = Path.join(temp, 'logs')
    await Fs.mkdir(work, { recursive: true })
    await Fs.mkdir(logs, { recursive: true })
    const envDir = Path.join(dir, 'environment')
    for (const entry of await Fs.readdir(envDir)) {
      if (entry === 'Dockerfile') continue
      await Fs.copyFile(Path.join(envDir, entry), Path.join(work, entry))
    }
    const solve = spawnSync('sh', [Path.join(dir, 'solution', 'solve.sh')], {
      cwd: work,
      encoding: 'utf8',
    })
    if (solve.status !== 0) {
      return { name: loaded.name, passed: false, reward: 'solve-failed:' + solve.stderr.trim() }
    }
    const verify = spawnSync('sh', [Path.join(dir, 'tests', 'test.sh')], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, NANOEVAL_VERIFIER_LOGS: logs },
    })
    const reward = (await Fs.readFile(Path.join(logs, 'reward.txt'), 'utf8').catch(() => '')).trim()
    return { name: loaded.name, passed: verify.status === 0 && reward === '1', reward }
  } finally {
    await Fs.rm(temp, { force: true, recursive: true })
  }
}

const taskDirs = (await Fs.readdir(suiteTasksDir)).sort()
const syntheticResults = await Promise.all(
  taskDirs.map((name) => runOracleTask(Path.join(suiteTasksDir, name))),
)

const earlyStopSonnet = HarnessBisect.detectEarlyStop({
  editedFiles: 0,
  modelCalls: 5,
  reward: 0,
  task: 'ks-solver-cpp',
  toolCalls: 5,
  verifiedRun: false,
})
const normalRun = HarnessBisect.detectEarlyStop({
  editedFiles: 2,
  modelCalls: 18,
  reward: 1,
  task: 'ks-solver-cpp',
  toolCalls: 24,
  verifiedRun: true,
})

const oomStress = HarnessBisect.classifyPythonVerifierOom({
  exitCode: 137,
  peakBytes: 148 * 1024 * 1024,
  stderr: 'MemoryError: Worker exceeded memory limit (128 MiB)',
})
const boundedOk = HarnessBisect.classifyPythonVerifierOom({
  exitCode: 0,
  peakBytes: 42 * 1024 * 1024,
  stderr: '',
})

const claudeAgents = HarnessBisect.discriminatorHarnesses
  .filter((harness) => harness.family === 'claude')
  .map((harness) => '--agent ' + harness.agentSpec)
  .join(' ')

const solAgents = HarnessBisect.discriminatorHarnesses
  .filter((harness) => harness.family === 'codex')
  .map((harness) => '--agent ' + harness.agentSpec)
  .join(' ')

const commands = {
  claudeDiscriminator:
    'node cli/nanoeval.ts run --url ' +
    values.url +
    ' --eval terminal-bench-4.1 --subset harness-bisect-claude --attempts 2 ' +
    claudeAgents,
  sandboxlessSolDiscriminator:
    'node cli/nanoeval.ts run --url ' +
    values.url +
    ' --eval terminal-bench-4.1-workspace --subset harness-bisect-sol --attempts 2 ' +
    solAgents,
}

const passed =
  syntheticResults.every((entry) => entry.passed) &&
  earlyStopSonnet.earlyStop &&
  !normalRun.earlyStop &&
  oomStress.classifiedAsInfraOom &&
  !boundedOk.classifiedAsInfraOom

const payload = {
  boundedOk,
  claudeTasks: HarnessBisect.claudeDiscriminatorTasks,
  commands,
  earlyStopCheck: { normalRun, sonnetKsSolver: earlyStopSonnet },
  harnesses: HarnessBisect.discriminatorHarnesses,
  oomStress,
  passed,
  sandboxlessSolTasks: HarnessBisect.sandboxlessSolTasks,
  syntheticResults,
}

if (values.json) {
  console.log(JSON.stringify(payload, null, 2))
} else {
  console.log(
    '[bisect-discriminator] syntheticTasks=' +
      String(syntheticResults.filter((item) => item.passed).length) +
      '/' +
      String(syntheticResults.length) +
      ' earlyStopDetected=' +
      String(earlyStopSonnet.earlyStop) +
      ' oom128MiBClassified=' +
      String(oomStress.classifiedAsInfraOom) +
      ' status=' +
      (passed ? 'PASS' : 'FAIL'),
  )
  for (const item of syntheticResults) {
    console.log('  task=' + item.name + ' passed=' + String(item.passed) + ' reward=' + item.reward)
  }
  console.log('  claude-cmd: ' + commands.claudeDiscriminator)
  console.log('  sol-cmd: ' + commands.sandboxlessSolDiscriminator)
}

if (!passed) process.exitCode = 1
