import { DurableObject } from 'cloudflare:workers'
import * as Admission from '../src/Admission.ts'
import * as Branch from '../src/Branch.ts'
import * as Cascade from '../src/Cascade.ts'
import * as Atif from '../src/Atif.ts'
import * as Blocklist from '../src/Blocklist.ts'
import * as Bootstrap from '../src/Bootstrap.ts'
import * as Budget from '../src/Budget.ts'
import * as Claim from '../src/Claim.ts'
import * as Config from '../src/Config.ts'
import * as E2b from '../src/E2b.ts'
import * as Eval from '../src/Eval.ts'
import * as Fleet from '../src/Fleet.ts'
import * as Fallback from '../src/Fallback.ts'
import * as Gateway from '../src/Gateway.ts'
import * as Harbor from '../src/Harbor.ts'
import * as Hold from '../src/Hold.ts'
import * as Installed from '../src/Installed.ts'
import * as Judge from '../src/Judge.ts'
import * as Ledger from '../src/Ledger.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Local from '../src/Local.ts'
import * as Logins from '../src/Logins.ts'
import * as Opening from '../src/Opening.ts'
import * as Pace from '../src/Pace.ts'
import * as Payment from '../src/Payment.ts'
import * as Pins from '../src/Pins.ts'
import * as Members from '../src/Pool.ts'
import * as Picker from '../src/Picker.ts'
import * as Plans from '../src/Plans.ts'
import * as Preflight from '../src/Preflight.ts'
import * as Price from '../src/Price.ts'
import * as Protocol from '../src/Protocol.ts'
import * as Proxy from '../src/Proxy.ts'
import * as Result from '../src/Result.ts'
import * as Retry from '../src/Retry.ts'
import * as Route from '../src/Route.ts'
import type * as Runs from '../src/Runs.ts'
import * as Sandbox from '../src/Sandbox.ts'
import * as Spend from '../src/Spend.ts'
import * as SqlSetup from '../src/Sql.ts'
import { Tally } from '../src/Tally.ts'
import * as Tar from '../src/Tar.ts'
import * as Task from '../src/Task.ts'
import * as Timeline from '../src/Timeline.ts'
import * as Turn from '../src/Turn.ts'
import * as Verdict from '../src/Verdict.ts'
import * as Workspace from '../src/Workspace.ts'
import * as Blobs from './Blobs.ts'
import type { Env } from './Env.ts'
import * as Evals from './Evals.ts'
import * as Harness from './Harness.ts'
import type * as Meter from './Meter.ts'
import * as Model from './Model.ts'
import * as PoolObject from './Pool.ts'
import * as Sessions from './Sessions.ts'
import * as Storage from './Storage.ts'
import * as Vault from './Vault.ts'

type SandboxRow = {
  capabilities: string | null
  created_at: number
  error: string | null
  expires_at: number | null
  handle: string | null
  id: number
  member: number | null
  paid_until: number | null
  runner: number | null
  state: 'closed' | 'creating' | 'ending' | 'failed' | 'kept' | 'ready' | 'starting' | 'unknown'
  template: string | null
}

type RunnerRow = {
  backend: 'krun' | 'ns' | null
  capabilities: string | null
  drained: string | null
  ends_at: number | null
  error: string | null
  id: number
  registered_at: number
  report: string | null
  sandbox: number | null
  seen_at: number
  runtime: string | null
  state: 'left' | 'lost' | 'ready' | 'refused' | 'starting'
  url: string | null
}

type KeyRead = Gateway.KeyUsage & { at: number }

type Meta = {
  cancelled: boolean
  createdAt: number
  draining?: boolean
  budgetCapped?: { at: number; limitUsd: number; message: string }
  eval: { name: string; version: string }
  finishedAt: number | null
  harness?: string
  id: string
  key?: {
    end?: KeyRead
    error?: string
    funded?: { at: number }
    funding?: Gateway.Funding & { at: number }
    fundingError?: string
    start?: KeyRead
  }
  location?: string
  opening?: Opening.Failed
  paused?: boolean
  publicUrl: string
  refused?: { at: number; message: string; plan?: true }
  reruns: string[]
  restranded?: true
  runnerToken: string
  starvedAt?: number
  strandedAt?: number
  strandedPausedAt?: number
  unplanned?: { at: number; message: string }
  unrenewed?: { at: number; message: string }
  wallet?: { at: number; error?: string; remainingUsd?: number }
}

type Lineage = {
  attempts: Ledger.retries.Parent[]
  eval: { name: string; version: string }
  id: string
}

const agentEvents = 'agent/events.jsonl'
const agentTrajectory = 'agent/trajectory.json'
const judgeRequest = 'verifier/' + Judge.requestFile
const judgeResponse = 'verifier/' + Judge.responseFile
const judgePath = 'judge/'
const asking: readonly Ledger.Phase[] = ['attach', 'claimed', 'run']
const judgeRequestId = 'judge'
const modelRequests = 'agent/model-requests.jsonl'
const partCharacters = 524_288
const requestId = 'attempt'
const verifierLog = 'verifier/test-stdout.txt'
const version = '0.2.0'

const tables = [
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS tasks (name TEXT PRIMARY KEY, body TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS sandboxes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    state TEXT NOT NULL,
    handle TEXT,
    capabilities TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    error TEXT,
    runner INTEGER,
    paid_until INTEGER,
    member INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS runners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sandbox INTEGER,
    state TEXT NOT NULL,
    capabilities TEXT,
    registered_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    report TEXT,
    error TEXT,
    ends_at INTEGER,
    drained TEXT
  )`,
  'CREATE TABLE IF NOT EXISTS disk_sizes (digest TEXT PRIMARY KEY, bytes INTEGER NOT NULL, unpacked_mb INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS task_writes (task TEXT PRIMARY KEY, mb INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS task_usage (task TEXT PRIMARY KEY, cpus REAL NOT NULL, memory_mb INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    usd REAL NOT NULL,
    detail TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS artifacts (
    attempt TEXT NOT NULL,
    name TEXT NOT NULL,
    part INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (attempt, name, part)
  )`,
  'CREATE TABLE IF NOT EXISTS binary_artifacts (attempt TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (attempt, name))',
  `CREATE TABLE IF NOT EXISTS model_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt TEXT NOT NULL,
    claim INTEGER NOT NULL,
    at INTEGER NOT NULL,
    path TEXT NOT NULL,
    ms INTEGER,
    status INTEGER,
    usage TEXT,
    cost REAL,
    refusal TEXT,
    searches INTEGER,
    tools_usd REAL,
    unpriced INTEGER,
    wait INTEGER,
    listed INTEGER,
    again INTEGER,
    route TEXT,
    first_byte INTEGER,
    first_delta INTEGER,
    error TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS model_requests_attempt ON model_requests (attempt, claim)',
  `CREATE TABLE IF NOT EXISTS model_flights (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt TEXT NOT NULL,
    claim INTEGER NOT NULL,
    at INTEGER NOT NULL,
    instance TEXT NOT NULL
  )`,
  'CREATE TABLE IF NOT EXISTS model_pace (model TEXT PRIMARY KEY, next_at REAL NOT NULL)',
  'CREATE TABLE IF NOT EXISTS model_paced (attempt TEXT NOT NULL, claim INTEGER NOT NULL, requests INTEGER NOT NULL, held REAL NOT NULL, PRIMARY KEY (attempt, claim))',
  'CREATE TABLE IF NOT EXISTS ask_deadlines (session TEXT NOT NULL, request_id TEXT NOT NULL, deadline TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (session, request_id))',
  ...Ledger.tables,
  ...Payment.tables,
  ...Timeline.tables,
]

const json = Storage.json
const message = Storage.message

type Settled = Proxy.Session & {
  admit?: { waitedMs: number }
  outcome?: Meter.Outcome
  pace?: true
  path?: string
  provider?: Proxy.Provider
  refused?: Meter.Refused
  released?: number
}

function detail(text: string): string {
  let found: unknown
  try {
    found = (JSON.parse(text) as { detail?: unknown } | null)?.detail
  } catch {
    found = undefined
  }
  return (typeof found === 'string' && found ? found : text).slice(0, 500)
}

function over(row: Pick<SandboxRow, 'expires_at' | 'paid_until'>): boolean {
  return Math.min(row.paid_until ?? Infinity, row.expires_at ?? Infinity) <= Date.now()
}

function secret(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

async function same(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', Bytes.fromText(left) as Uint8Array<ArrayBuffer>),
    crypto.subtle.digest('SHA-256', Bytes.fromText(right) as Uint8Array<ArrayBuffer>),
  ])
  return crypto.subtle.timingSafeEqual(a, b)
}

class Refusal extends Error {
  override name = 'Run.Refusal'
  readonly status: number
  constructor(status: number, text: string) {
    super(text)
    this.status = status
  }
}

function room(runner: RunnerRow): boolean {
  const report = runner.report ? (JSON.parse(runner.report) as Protocol.Report) : undefined
  return !report?.offer || (report.offer.slots > 0 && !report.unfit)
}

const maxDrivesPerTick = 20
/**
 * Caps consecutive retryable Harness errors on non-run phases (setup/verify/judge) so a
 * persistently failing workspace settles as outcome=errored instead of looping indefinitely.
 */
const maxNonRunDriveRetries = 12

export class Run extends DurableObject<Env> {
  private alarmAt: number | undefined
  private attended = false
  private readonly blobCache = new Map<string, Uint8Array>()
  private blobCacheBytes = 0
  private budget: Budget.Budget | undefined
  private readonly creating = new Set<number>()
  private readonly cursors = new Map<string, number>()
  private readonly driving = new Map<string, Promise<void>>()
  private readonly pollNextAt = new Map<string, number>()
  private readonly driveRetries = new Map<string, Workspace.DriveRetryState>()
  private readonly agentMemoryErrors = new Map<
    string,
    { claim: number; count: number; since: number }
  >()
  private readonly seeded = new Set<string>()
  private readonly evidenced = new Map<string, Branch.Evidence | null>()
  private readonly renewalRetries = new Map<number, Opening.RenewalRetry>()
  private readonly askDeadlines = new Map<string, Turn.Turn['deadline']>()
  private readonly warmed = new Map<
    string,
    { at: number; deadline: NonNullable<Turn.Turn['deadline']> }
  >()
  private readonly holds = Hold.create()
  private readonly instance = secret()
  private soon = false
  private readonly specs = new Map<string, Eval.Task>()
  private readonly sql: SqlSetup.Sql
  private readonly tally: Tally
  private ticking: Promise<void> | undefined
  private readonly wallet: Payment.Wallet
  private workspaceEnv: Env | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = Storage.sql(ctx)
    SqlSetup.setup(this.sql, tables)
    this.tally = new Tally(this.sql)
    this.wallet = Payment.wallet(Payment.stored(this.sql))
    const columns = this.sql.all('PRAGMA table_info(sandboxes)')
    if (!columns.some((column) => column['name'] === 'paid_until'))
      this.sql.run('ALTER TABLE sandboxes ADD COLUMN paid_until INTEGER')
    if (!columns.some((column) => column['name'] === 'member'))
      this.sql.run('ALTER TABLE sandboxes ADD COLUMN member INTEGER')
    const added: [table: string, column: string, type: string][] = [
      ['claims', 'error', 'TEXT'],
      ['model_requests', 'again', 'INTEGER'],
      ['model_requests', 'cost', 'REAL'],
      ['model_requests', 'first_byte', 'INTEGER'],
      ['model_requests', 'first_delta', 'INTEGER'],
      ['model_requests', 'listed', 'INTEGER'],
      ['model_requests', 'refusal', 'TEXT'],
      ['model_requests', 'route', 'TEXT'],
      ['model_requests', 'searches', 'INTEGER'],
      ['model_requests', 'tools_usd', 'REAL'],
      ['model_requests', 'unpriced', 'INTEGER'],
      ['model_requests', 'wait', 'INTEGER'],
      ['model_requests', 'error', 'TEXT'],
      ['runners', 'drained', 'TEXT'],
      ['runners', 'ends_at', 'INTEGER'],
      ['runners', 'backend', 'TEXT'],
      ['runners', 'runtime', 'TEXT'],
      ['runners', 'url', 'TEXT'],
      ['payments', 'sandbox', 'INTEGER'],
      ['sandboxes', 'template', 'TEXT'],
    ]
    for (const [table, column, type] of added)
      if (!this.sql.all('PRAGMA table_info(' + table + ')').some((row) => row['name'] === column))
        this.sql.run('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + type)
  }

  override async fetch(request: Request): Promise<Response> {
    const response = await this.answer(request)
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream())
    return response
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parts = url.pathname.split('/').filter(Boolean)
    try {
      if (request.method === 'POST' && parts[0] === 'create')
        return await this.create(request, url.searchParams)
      const meta = this.meta()
      if (!meta) return json({ error: 'run not found' }, 404)
      if (
        meta.finishedAt === null &&
        !this.ticking &&
        (this.alarmAt === undefined || this.alarmAt <= Date.now())
      )
        this.ctx.waitUntil(this.ensureAlarm().catch(() => {}))
      if (parts[0] === 'model') return await this.model(request, parts.slice(1), url.search)
      if (request.method === 'POST' && parts[0] === 'metered')
        return json(this.settled((await request.json()) as Settled))
      if (parts[0] === 'runner') {
        const header = request.headers.get('authorization') ?? ''
        if (!(await same(header, 'Bearer ' + meta.runnerToken)))
          return json({ error: 'unauthorized' }, 401)
        return await this.runner(request, parts.slice(1))
      }
      if (request.method === 'GET' && parts[0] === 'status') return json(this.status())
      if (request.method === 'GET' && parts[0] === 'harbor') return json(this.harbor())
      if (request.method === 'GET' && parts[0] === 'config') return json(this.config())
      if (request.method === 'GET' && parts[0] === 'counts')
        return json({ counts: this.counts(), finishedAt: meta.finishedAt })
      if (request.method === 'GET' && parts[0] === 'timeline')
        return json({ createdAt: meta.createdAt, id: meta.id, marks: Timeline.all(this.sql) })
      if (request.method === 'GET' && parts[0] === 'results')
        return json({
          attempts: this.results(),
          eval: meta.eval,
          id: meta.id,
          name: this.config().name,
          nanocode: this.pins(),
          state: meta.finishedAt === null ? 'running' : 'finished',
        })
      if (request.method === 'GET' && parts[0] === 'lineage')
        return json({
          attempts: Ledger.all(this.sql).map((row) => ({
            agent: row.agent,
            id: row.id,
            n: row.n,
            ...(row.result ? { outcome: (JSON.parse(row.result) as Result.Attempt).outcome } : {}),
            task: row.task,
          })),
          eval: meta.eval,
          id: meta.id,
        } satisfies Lineage)
      if (request.method === 'POST' && parts[0] === 'reruns') {
        const { id } = (await request.json()) as { id: string }
        this.setMeta({ ...meta, reruns: [...meta.reruns, id] })
        return json({ ok: true })
      }
      if (request.method === 'POST' && parts[0] === 'scale') {
        const scaled = await this.scale((await request.json().catch(() => ({}))) as Protocol.Scale)
        await this.scheduleTick(0)
        return json(scaled)
      }
      if (request.method === 'POST' && parts[0] === 'runners')
        return json(this.attach((await request.json().catch(() => ({}))) as Protocol.Attach), 201)
      if (request.method === 'POST' && parts[0] === 'cancel') {
        this.setMeta({ ...meta, cancelled: true })
        this.wake()
        await this.scheduleTick(0)
        return json({ cancelled: true })
      }
      if (request.method === 'POST' && parts[0] === 'drain') {
        const now = Date.now()
        this.setMeta({
          ...meta,
          draining: true,
          ...(meta.strandedAt !== undefined && meta.strandedPausedAt === undefined
            ? { strandedPausedAt: now }
            : {}),
        })
        for (const runner of this.runners()) {
          if (
            (runner.state === 'ready' || runner.state === 'starting') &&
            runner.drained === null
          ) {
            this.update('runners', runner.id, { drained: 'drained by operator' })
            Timeline.add(this.sql, { at: now, name: 'runner.drain', runner: runner.id })
          }
        }
        this.holds.release((key) => key.startsWith('claim:'))
        return json({ drained: true })
      }
      if (request.method === 'POST' && parts[0] === 'pause') {
        const now = Date.now()
        this.setMeta({
          ...meta,
          paused: true,
          ...(meta.strandedAt !== undefined && meta.strandedPausedAt === undefined
            ? { strandedPausedAt: now }
            : {}),
        })
        this.holds.release((key) => key.startsWith('claim:'))
        return json({ paused: true })
      }
      if (request.method === 'POST' && parts[0] === 'resume') {
        const now = Date.now()
        const { draining: _draining, paused: _paused, strandedPausedAt, ...rest } = meta
        const shifted =
          rest.strandedAt !== undefined && strandedPausedAt !== undefined
            ? rest.strandedAt + Math.max(0, now - strandedPausedAt)
            : rest.strandedAt
        this.setMeta({
          ...rest,
          ...(shifted === undefined ? {} : { strandedAt: shifted }),
        })
        for (const runner of this.runners()) {
          if (runner.drained === 'drained by operator')
            this.update('runners', runner.id, { drained: null })
        }
        this.wake()
        await this.scheduleTick(0)
        return json({ paused: false })
      }
      if (request.method === 'GET' && parts[0] === 'attempts' && parts[1]) {
        const row = Ledger.get(this.sql, decodeURIComponent(parts[1]))
        if (!row)
          return json(
            {
              error:
                'the run has no attempt ' +
                decodeURIComponent(parts[1]) +
                ': its attempts are named as status lists them, a00001 and on',
            },
            404,
          )
        if (parts[2] === 'agent') {
          const webBlocklist = this.config().webBlocklist
          return json({ ...this.agentOf(row), ...(webBlocklist ? { webBlocklist } : {}) })
        }
        if (parts[2] === 'network')
          return json({ allowInternet: this.task(row.task).network.allowInternet })
        if (parts[2] === 'artifacts' && parts[3]) {
          const name = decodeURIComponent(parts[3])
          const body = this.artifact(row.id, name) ?? (await this.live(row, name))
          return body === undefined
            ? json({ error: this.absent(row, name) }, 404)
            : new Response(body as string | Uint8Array<ArrayBuffer>, {
                headers: {
                  'content-type':
                    typeof body === 'string'
                      ? 'text/plain; charset=utf-8'
                      : 'application/octet-stream',
                },
              })
        }
        return json({
          artifacts: [...new Set([...this.artifactNames(row.id), ...this.liveNames(row)])].sort(),
          attempt: this.view(row),
          claims: Ledger.claims(this.sql, row.id).map((claim) => ({
            claimedAt: claim.claimed_at,
            endedAt: claim.ended_at,
            ending: claim.ending,
            ...(claim.error === null ? {} : { error: claim.error }),
            n: claim.n,
            phase: claim.phase,
            runner: claim.runner,
            session: claim.session,
          })),
          result: row.result ? JSON.parse(row.result) : null,
        })
      }
      return json({ error: 'route not found' }, 404)
    } catch (error) {
      if (error instanceof Refusal) return json({ error: error.message }, error.status)
      if (error instanceof Harness.RequestError)
        return json(
          { error: error.message },
          error.status !== undefined && error.status >= 400 && error.status < 600
            ? error.status
            : 502,
        )
      if (
        error instanceof Config.InvalidError ||
        error instanceof Config.UnsupportedError ||
        error instanceof Eval.InvalidError ||
        error instanceof Eval.NotFoundError
      )
        return json({ error: error.message }, 400)
      throw error
    }
  }

  override async alarm(): Promise<void> {
    this.alarmAt = undefined
    await this.tick()
  }

  private async create(request: Request, params: URLSearchParams): Promise<Response> {
    if (this.meta()) return json({ error: 'the run exists' }, 409)
    const receivedAt = Date.now()
    const id = params.get('id')!
    const config = Config.parse(await request.json().catch(() => null))
    if (config.sandbox.max > 0) {
      if (
        config.sandbox.provider === 'local' &&
        !(this.env.LOCAL_SANDBOX_URL && this.env.LOCAL_SANDBOX_TOKEN)
      )
        return json(
          { error: 'the local provider needs LOCAL_SANDBOX_URL and LOCAL_SANDBOX_TOKEN' },
          400,
        )
      if (config.sandbox.provider === 'e2b') {
        const refused = Payment.refusal(this.env)
        if (refused) return json({ error: refused }, 400)
        const payer = Payment.signer(this.env)
        if (payer?.kind === 'access') {
          const left = await Payment.remainingUsd(payer.key).catch(() => undefined)
          if (left !== undefined && config.budget.sandboxUsd > left)
            return json(
              { error: Payment.overLimit({ askedUsd: config.budget.sandboxUsd, leftUsd: left }) },
              400,
            )
        }
      }
      if (config.sandbox.provider === 'gateway' && !this.env.TEMPO_KEY)
        return json({ error: 'the gateway provider needs TEMPO_KEY' }, 400)
    }
    if (config.payer === 'plan') {
      const reason = await Vault.unusable(this.env)
      if (reason !== undefined)
        return json(
          {
            error:
              'payer plan needs a Claude plan signed in on the Worker: ' +
              reason +
              ' (' +
              Config.planSignIn +
              ')',
          },
          400,
        )
    }

    const query = new URLSearchParams({ tasks: '1' })
    if (config.eval.version) query.set('digest', config.eval.version)
    for (const only of config.only ?? []) query.append('only', only)
    if (config.limit !== undefined) query.set('limit', String(config.limit))
    const found = await Evals.object(this.env, config.eval.name).fetch(
      'https://eval.internal/version?' + query.toString(),
    )
    if (!found.ok)
      return json(
        {
          error:
            'the eval ' +
            config.eval.name +
            ' cannot be read: ' +
            ((await found.json()) as { error: string }).error +
            '. nanoeval evals lists the evals of this Worker, and nanoeval import makes one',
        },
        400,
      )
    const snapshot = (await found.json()) as { tasks: Eval.Task[]; version: Eval.Version }
    const solved = Config.oracle(config) !== undefined
    let tasks = snapshot.tasks.map((task) => (solved ? task : Eval.withoutSolution(task)))

    let seeds: Ledger.Seed[] = []
    if (config.rerun) {
      const parent = await this.env.RUNS.get(this.env.RUNS.idFromName(config.rerun.run)).fetch(
        'https://run.internal/lineage',
      )
      if (!parent.ok) return json({ error: 'the run ' + config.rerun.run + ' is not found' }, 400)
      const lineage = (await parent.json()) as Lineage
      if (
        lineage.eval.name !== config.eval.name ||
        lineage.eval.version !== snapshot.version.digest
      )
        return json(
          {
            error:
              'a rerun uses the eval version of its run, ' +
              lineage.eval.name +
              '@' +
              lineage.eval.version,
          },
          400,
        )
      const names = new Set(tasks.map((task) => task.name))
      const agents = new Set(config.agents.map((agent) => agent.id))
      seeds = Ledger.retries(
        { attempts: lineage.attempts, run: lineage.id },
        config.rerun.select,
      ).filter((seed) => names.has(seed.task) && agents.has(seed.agent))
      if (!seeds.length)
        return json({ error: 'the run has no ' + config.rerun.select + ' attempt to rerun' }, 400)
      const wanted = new Set(seeds.map((seed) => seed.task))
      tasks = tasks.filter((task) => wanted.has(task.name))
    }
    Config.check(config, tasks)
    if (!config.rerun)
      for (let n = 1; n <= config.attempts; n++)
        for (const task of tasks)
          for (const agent of config.agents) seeds.push({ agent: agent.id, n, task: task.name })

    const byName = new Map(tasks.map((task) => [task.name, Config.bounded(config.limits, task)]))
    const longest =
      config.sandbox.provider === 'e2b'
        ? E2b.maxLifetimeSec
        : config.sandbox.provider === 'gateway'
          ? Gateway.maxLifetimeSec
          : undefined
    if (
      config.sandbox.max > 0 &&
      longest !== undefined &&
      config.sandbox.timeoutSec !== undefined &&
      config.sandbox.timeoutSec > longest
    )
      return json(
        {
          error:
            'the ' +
            config.sandbox.provider +
            ' provider keeps a sandbox for at most ' +
            longest +
            ' s, and the run asks for ' +
            config.sandbox.timeoutSec +
            ': name ' +
            longest +
            ' s or less, and the run opens another sandbox for the rows that one cannot finish',
        },
        400,
      )
    const timeoutSec =
      config.sandbox.timeoutSec ??
      Math.min(
        config.sandbox.warm && config.sandbox.provider === 'gateway'
          ? Gateway.maxTimeoutSec
          : Config.lifetimeSec(
              config,
              seeds.map((seed) => byName.get(seed.task)!),
            ) + (config.sandbox.warm?.idleSec ?? 0),
        longest ?? Infinity,
      )

    this.ctx.storage.transactionSync(() => {
      this.sql.run(
        'INSERT INTO meta (key, value) VALUES (?, ?)',
        'config',
        JSON.stringify({
          ...config,
          eval: { name: config.eval.name, version: snapshot.version.digest },
          sandbox: {
            ...config.sandbox,
            ...(config.sandbox.provider === 'e2b' && config.sandbox.leaseSec === undefined
              ? {
                  leaseSec: Config.leaseFor({
                    lifetimeSec: timeoutSec,
                    maxSec: E2b.maxTimeoutSec,
                    noticeSec: config.limits.leaseSec,
                  }),
                }
              : {}),
            timeoutSec,
          },
        }),
      )
      for (const task of tasks)
        this.sql.run(
          'INSERT INTO tasks (name, body) VALUES (?, ?)',
          task.name,
          JSON.stringify(task),
        )
      Ledger.create(this.sql, seeds)
      Timeline.add(this.sql, { at: receivedAt, ms: Date.now() - receivedAt, name: 'run.created' })
      this.setMeta({
        cancelled: false,
        createdAt: receivedAt,
        eval: { name: config.eval.name, version: snapshot.version.digest },
        finishedAt: null,
        harness: Sessions.revision,
        id,
        ...(params.get('location') ? { location: params.get('location')! } : {}),
        publicUrl: params.get('url')!,
        reruns: [],
        runnerToken: secret(),
      })
    })
    if (config.rerun)
      await this.env.RUNS.get(this.env.RUNS.idFromName(config.rerun.run)).fetch(
        'https://run.internal/reruns',
        { body: JSON.stringify({ id }), method: 'POST' },
      )
    await this.list('runs', {
      attempts: seeds.length,
      createdAt: receivedAt,
      eval: { name: config.eval.name, version: snapshot.version.digest },
      id,
      name: config.name,
    } satisfies Runs.Entry)
    this.ctx.waitUntil(this.fundKey().then(() => this.readKey('start')))
    await this.scheduleTick(0)
    return json(
      {
        attempts: seeds.length,
        eval: { name: config.eval.name, version: snapshot.version.digest },
        id,
      },
      201,
    )
  }

  private async list(path: 'runs' | 'runs/ended', body: Runs.Ended | Runs.Entry): Promise<void> {
    await Evals.object(this.env, Evals.indexName)
      .fetch('https://eval.internal/' + path, { body: JSON.stringify(body), method: 'POST' })
      .then(
        async (response) => {
          if (!response.ok)
            console.error('nanoeval run list answered', response.status, await response.text())
        },
        (error) => console.error('nanoeval run list failed', message(error)),
      )
  }

  private counts(): Runs.Counts {
    const rows = this.rows()
    const results = this.results()
    const count = (outcome: Result.Attempt['outcome']) =>
      results.filter((result) => result.outcome === outcome).length
    return {
      active: rows.filter(Ledger.active).length,
      errored: count('errored'),
      failed: count('failed'),
      passed: count('passed'),
      total: rows.length,
      unclaimed: rows.filter((row) => row.phase === 'unclaimed').length,
    }
  }

  private meta(): Meta | undefined {
    const row = this.sql.all('SELECT value FROM meta WHERE key = ?', 'run')[0]
    return row ? (JSON.parse(row['value'] as string) as Meta) : undefined
  }

  private setMeta(meta: Meta): void {
    this.sql.run(
      'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)',
      'run',
      JSON.stringify(meta),
    )
  }

  private config(): Config.Config & { eval: { name: string; version: string } } {
    const row = this.sql.all('SELECT value FROM meta WHERE key = ?', 'config')[0]!
    return JSON.parse(row['value'] as string)
  }

  private task(name: string): Eval.Task {
    let spec = this.specs.get(name)
    if (!spec) {
      spec = Config.bounded(this.config().limits, this.imported(name))
      this.specs.set(name, spec)
    }
    return spec
  }

  private webSearch(
    row: Ledger.Attempt,
    provider: 'claude' | 'codex' = Config.wireProvider(this.agentOf(row)),
  ): Pick<Turn.Turn, 'webSearch'> {
    return Eval.offline(this.task(row.task)).includes('agent') ||
      (Boolean(this.config().webBlocklist) && provider === 'codex')
      ? { webSearch: false }
      : {}
  }

  private initialPrompt(
    row: Ledger.Attempt,
    input: { facts?: string; instruction: string },
  ): string {
    const task = this.task(row.task)
    const agent = this.agentOf(row)
    return Turn.initialPrompt({
      ...(input.facts === undefined ? {} : { facts: input.facts }),
      instruction: input.instruction,
      ...(task.mcpServers?.length ? { mcpServers: task.mcpServers } : {}),
      ...(agent.preflight ? { preflight: true } : {}),
      ...(this.isWorkspace(row) && task.environment.kind === 'workspace'
        ? { workspaceWorkdir: task.environment.workdir }
        : {}),
    })
  }

  private imported(name: string): Eval.Task {
    const row = this.sql.all('SELECT body FROM tasks WHERE name = ?', name)[0]!
    return JSON.parse(row['body'] as string) as Eval.Task
  }

  private tasks(): Eval.Task[] {
    return this.sql
      .all('SELECT name FROM tasks ORDER BY name')
      .map((row) => this.task(row['name'] as string))
  }

  private rows(): Ledger.Attempt[] {
    return Ledger.all(this.sql)
  }

  private sandboxes(): SandboxRow[] {
    return this.sql.all('SELECT * FROM sandboxes ORDER BY id') as unknown as SandboxRow[]
  }

  private runners(): RunnerRow[] {
    return this.sql.all('SELECT * FROM runners ORDER BY id') as unknown as RunnerRow[]
  }

  private update(
    table: 'runners' | 'sandboxes',
    id: number,
    fields: Record<string, SqlSetup.Value>,
  ): void {
    const names = Object.keys(fields)
    this.sql.run(
      'UPDATE ' + table + ' SET ' + names.map((name) => name + ' = ?').join(', ') + ' WHERE id = ?',
      ...names.map((name) => fields[name]!),
      id,
    )
  }

  private spent(): number {
    return (
      (this.sql.all('SELECT COALESCE(SUM(usd), 0) AS usd FROM payments')[0]!['usd'] as number) ?? 0
    )
  }

  private modelSpent(): number {
    const tally = this.tally.read()
    let total = tally.usd
    for (const row of this.sql.all(
      "SELECT id, json_extract(result, '$.usage.costUsd') AS cost, json_extract(result, '$.usage.toolsUsd') AS tools, json_extract(result, '$.judge.usage.costUsd') AS judge FROM attempts WHERE result IS NOT NULL",
    ))
      if (!tally.priced(row['id'] as string))
        total +=
          ((row['cost'] as number | null) ?? 0) -
          ((row['tools'] as number | null) ?? 0) +
          ((row['judge'] as number | null) ?? 0)
    for (const lost of Ledger.lostUsage(this.sql))
      if (!tally.priced(lost.attempt)) total += (JSON.parse(lost.usage) as Atif.Usage).costUsd ?? 0
    return total
  }

  private flights(): number {
    const flights = this.sql.all('SELECT id, attempt, claim, instance FROM model_flights')
    let held = 0
    for (const flight of flights) {
      const row = Ledger.get(this.sql, flight['attempt'] as string)
      const flying = Budget.flying(
        { claim: flight['claim'] as number, instance: flight['instance'] as string },
        { claim: row && Ledger.active(row) ? row.claims : undefined, instance: this.instance },
      )
      if (flying) held++
      else this.sql.run('DELETE FROM model_flights WHERE id = ?', flight['id'] as number)
    }
    return held
  }

  private largest(): number | undefined {
    return this.tally.read().largestUsd
  }

  private held(): boolean {
    const limitUsd = this.config().budget.modelUsd
    return (
      limitUsd !== undefined &&
      Budget.held({
        flights: this.flights(),
        largestUsd: this.largest(),
        limitUsd,
        spentUsd: this.modelSpent(),
      })
    )
  }

  private admit(input: { attempt: string; claim: number; waitedMs: number }): Meter.Admission {
    const config = this.config()
    const limitUsd = config.budget.modelUsd
    if (limitUsd === undefined) return {}
    const flights = this.flights()
    const largestUsd = this.largest()
    const spentUsd = this.modelSpent()
    const admission = Budget.admit({
      flights,
      largestUsd,
      limitUsd,
      spentUsd,
      waitMs: config.limits.leaseSec * 1000,
      waitedMs: input.waitedMs,
    })
    if (admission.state === 'waiting') return { pauseMs: config.sandbox.pollMs }
    if (admission.state === 'refused') {
      if (!this.sql.all("SELECT id FROM timeline WHERE name = 'model.budget' LIMIT 1").length)
        Timeline.add(this.sql, { at: Date.now(), name: 'model.budget' })
      return {
        refused:
          'the model budget of $' +
          limitUsd +
          (admission.reason === 'spent'
            ? ' is spent: the run recorded $' + spentUsd.toFixed(6)
            : ' has $' +
              (limitUsd - spentUsd).toFixed(6) +
              ' left, and the ' +
              flights +
              (flights === 1 ? ' request' : ' requests') +
              ' in flight may spend it: the largest response of the run cost $' +
              largestUsd!.toFixed(6)),
      }
    }
    this.sql.run(
      'INSERT INTO model_flights (attempt, claim, at, instance) VALUES (?, ?, ?, ?)',
      input.attempt,
      input.claim,
      Date.now(),
      this.instance,
    )
    return {
      flight: this.sql.all('SELECT MAX(id) AS id FROM model_flights')[0]!['id'] as number,
    }
  }

  private async payer(provider: 'claude' | 'codex'): Promise<Config.Payer | undefined> {
    if (this.config().payer === 'plan') return 'plan'
    if (provider === 'claude' && (await Plans.preferredClaudePlan(this.env))) return 'plan'
    return Logins.held(this.env, provider) ? undefined : 'deployment'
  }

  private keyed(): boolean {
    const config = this.config()
    if (!this.env.TEMPO_KEY) return false
    if (config.sandbox.provider === 'gateway' && config.sandbox.max > 0) return true
    if (config.payer === 'plan') return false
    const users: readonly Pick<Config.Agent, 'api' | 'model' | 'provider'>[] = [
      ...config.agents,
      ...config.agents.flatMap((agent) => [
        ...(agent.fixProvider
          ? [{ model: agent.fixModel ?? '', provider: agent.fixProvider }]
          : []),
        ...(agent.verifierProvider
          ? [{ model: Picker.model(agent), provider: agent.verifierProvider }]
          : []),
      ]),
      ...(config.judge ? [config.judge] : []),
    ]
    return users.some((agent) => {
      if (agent.provider === 'oracle') return false
      const held = Model.credential(this.env, Config.wireProvider(agent))
      return held?.kind === 'key' && held.key === this.env.TEMPO_KEY
    })
  }

  private async fundKey(): Promise<void> {
    const funding = this.config().key
    if (!funding) return
    const meta = this.meta()!
    if (!this.keyed()) {
      this.setMeta({
        ...meta,
        key: { ...meta.key, fundingError: 'the run pays nothing with the key of the Worker' },
      })
      return
    }
    this.setMeta({ ...meta, key: { ...meta.key, funding: { ...funding, at: Date.now() } } })
    let read: NonNullable<Meta['key']>
    try {
      await Gateway.fund(
        {
          key: this.env.TEMPO_KEY!,
          ...(this.env.TEMPO_GATEWAY_URL ? { url: this.env.TEMPO_GATEWAY_URL } : {}),
        },
        funding,
      )
      read = { funded: { at: Date.now() } }
    } catch (error) {
      read = { fundingError: message(error) }
    }
    const after = this.meta()!
    this.setMeta({ ...after, key: { ...after.key, ...read } })
  }

  private async readKey(edge: 'end' | 'start'): Promise<void> {
    if (!this.keyed()) return
    let read: NonNullable<Meta['key']>
    try {
      const used = await Gateway.usage({
        key: this.env.TEMPO_KEY!,
        ...(this.env.TEMPO_GATEWAY_URL ? { url: this.env.TEMPO_GATEWAY_URL } : {}),
      })
      read = { [edge]: { ...used, at: Date.now() } }
    } catch (error) {
      read = { error: message(error) }
    }
    const meta = this.meta()!
    this.setMeta({ ...meta, key: { ...meta.key, ...read } })
  }

  private record(input: {
    attempt: string
    claim: number
    listed: boolean
    outcome: Meter.Outcome
    path: string
    provider: Proxy.Provider
  }): void {
    const { outcome } = input
    const reported = outcome.usage
    const tools = reported
      ? Proxy.tools(input.provider, reported, { listed: input.listed })
      : undefined
    const price =
      reported && reported.costUsd === undefined
        ? this.price({ ...input, reported: reported.model })
        : undefined
    const usage: Proxy.Usage | undefined =
      reported && price
        ? { ...reported, costBy: 'list', costUsd: Price.usd(price, reported) + (tools?.usd ?? 0) }
        : reported
    if (outcome.flight !== undefined)
      this.sql.run('DELETE FROM model_flights WHERE id = ?', outcome.flight)
    this.sql.run(
      'INSERT INTO model_requests (attempt, claim, at, path, ms, status, usage, cost, refusal, searches, tools_usd, unpriced, wait, listed, again, route, first_byte, first_delta, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      input.attempt,
      input.claim,
      outcome.at,
      input.path,
      outcome.ms,
      outcome.status,
      usage ? JSON.stringify(usage) : null,
      usage?.costUsd ?? null,
      outcome.refusal ?? null,
      tools ? tools.calls : null,
      tools?.usd ?? null,
      tools ? tools.unpriced : null,
      outcome.waitMs ?? null,
      price ? 1 : null,
      outcome.again ? 1 : null,
      outcome.route ?? null,
      outcome.firstByteMs ?? null,
      outcome.firstDeltaMs ?? null,
      outcome.error ?? null,
    )
    if (Retry.isStreamStallError(outcome.error)) this.wake(input.attempt)
    const { refused, ...rest } = this.meta()!
    if (refused && outcome.status < 400) {
      this.setMeta(rest)
      Timeline.add(this.sql, { at: outcome.at, name: 'model.paid' })
    }
  }

  private served(input: { attempt: string; path: string }): string | undefined {
    const row = Ledger.get(this.sql, input.attempt)
    if (input.path.startsWith(judgePath)) return this.config().judge?.model
    if (row && input.path.startsWith(Picker.path)) return Picker.model(this.agentOf(row))
    if (row && input.path.startsWith(Cascade.path)) return this.agentOf(row).fixModel
    return row && this.agentOf(row).model
  }

  private price(input: {
    attempt: string
    path: string
    provider: Proxy.Provider
    reported?: string | undefined
  }): Price.Price | undefined {
    const configured = this.served(input)
    if (configured === undefined) return undefined
    const model = Fallback.billed({
      model: configured,
      provider: input.provider,
      reported: input.reported,
    })
    return Price.of(model, this.config().prices)
  }

  private nextAt(model: string): number | undefined {
    return this.sql.all('SELECT next_at FROM model_pace WHERE model = ?', model)[0]?.['next_at'] as
      | number
      | undefined
  }

  private pace(input: { attempt: string; claim: number; path: string }): number | undefined {
    const model = this.served(input)
    const perMin = model === undefined ? undefined : this.config().paces?.[model]
    if (model === undefined || perMin === undefined) return undefined
    const reserved = Pace.reserve({ nextAt: this.nextAt(model), now: Date.now(), perMin })
    this.sql.run(
      'INSERT OR REPLACE INTO model_pace (model, next_at) VALUES (?, ?)',
      model,
      reserved.nextAt,
    )
    if (!input.path.startsWith(judgePath))
      this.paced({ attempt: input.attempt, claim: input.claim, held: reserved.waitMs, requests: 1 })
    return reserved.waitMs > 0 ? reserved.waitMs : undefined
  }

  private paced(input: { attempt: string; claim: number; held: number; requests: number }): void {
    this.sql.run(
      'INSERT INTO model_paced (attempt, claim, requests, held) VALUES (?, ?, ?, ?) ON CONFLICT (attempt, claim) DO UPDATE SET requests = requests + excluded.requests, held = held + excluded.held',
      input.attempt,
      input.claim,
      input.requests,
      input.held,
    )
  }

  private room(input: { model: string; now: number; perMin: number }): number {
    const { model, now, perMin } = input
    if (Pace.waiting({ nextAt: this.nextAt(model), now, perMin })) return 0
    const asked = new Map(
      this.sql
        .all('SELECT attempt, claim, requests, held FROM model_paced')
        .map((paced) => [paced['attempt'] + ' ' + paced['claim'], paced]),
    )
    const rows = this.rows().filter((row) => this.agentOf(row).model === model)
    return Pace.room({
      demand: Pace.demand(
        rows.flatMap((row) => {
          const span = (JSON.parse(row.timing) as Result.Attempt['timing']).agentExecution
          const seen = asked.get(row.id + ' ' + row.claims)
          const until = row.phase === 'run' ? now : span?.finishedAt
          return span && seen && until !== undefined && until > span.startedAt
            ? [
                {
                  busyMs: until - span.startedAt - (seen['held'] as number),
                  requests: seen['requests'] as number,
                },
              ]
            : []
        }),
      ),
      perMin,
      rows: rows.filter((row) => asking.includes(row.phase)).length,
    })
  }

  private feeding(now: number): { declined(): boolean; feeds(row: Ledger.Attempt): boolean } {
    const paces = this.config().paces ?? {}
    const left = new Map<string, number>()
    let declined = false
    return {
      declined: () => declined,
      feeds: (row) => {
        const model = this.agentOf(row).model
        const perMin = paces[model]
        if (perMin === undefined) return true
        const room = left.get(model) ?? this.room({ model, now, perMin })
        left.set(model, room - 1)
        if (room <= 0) declined = true
        return room > 0
      },
    }
  }

  private refuse(refused: Meter.Refused): number | undefined {
    const config = this.config()
    const now = Date.now()
    const meta = this.meta()!
    if (refused.kind !== 'passing' && !meta.refused) {
      this.setMeta({
        ...meta,
        refused: {
          at: now,
          message: detail(refused.text),
          ...(refused.kind === 'plan' ? { plan: true as const } : {}),
        },
      })
      Timeline.add(this.sql, { at: now, name: 'model.refused' })
      this.ctx.waitUntil(this.scheduleTick(0))
    }
    if (refused.kind === 'plan') return undefined
    return Payment.pause({
      kind: refused.kind,
      leaseSec: config.limits.leaseSec,
      now,
      pollMs: config.sandbox.pollMs,
      refusedAt: this.meta()!.refused?.at ?? now,
      stepRetries: config.limits.stepRetries,
      tries: refused.tries,
      waitSec: config.limits.setupSec,
    })
  }

  private limited(input: {
    attempt: string
    claim: number
    limited: Meter.Limited
  }): number | undefined {
    const row = Ledger.get(this.sql, input.attempt)
    if (!row || row.claims !== input.claim || row.phase !== 'run') return undefined
    const config = this.config()
    const { retryAfterMs, tries } = input.limited
    const perMin = config.paces?.[this.agentOf(row).model]
    const pauseMs = Retry.pause({
      deadlineAt: row.deadline_at ?? 0,
      now: Date.now(),
      ...(perMin === undefined ? {} : { paceMs: Pace.interval(perMin) }),
      pollMs: config.sandbox.pollMs,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      stepRetries: config.limits.stepRetries,
      tries,
    })
    if (perMin !== undefined && pauseMs !== undefined)
      this.paced({ attempt: row.id, claim: row.claims, held: pauseMs, requests: 0 })
    return pauseMs
  }

  private streamStalledOut(row: Ledger.Attempt, now: number): Result.Failure | undefined {
    return Retry.streamStalled({
      maxConsecutive: Math.max(this.config().limits.stepRetries, 1),
      now,
      requests: this.sql
        .all(
          "SELECT at, error, status FROM model_requests WHERE attempt = ? AND claim = ? AND status IS NOT NULL AND path NOT LIKE 'judge/%' ORDER BY id",
          row.id,
          row.claims,
        )
        .map((request) => ({
          at: request['at'] as number,
          ...(request['error'] === null ? {} : { error: request['error'] as string }),
          status: request['status'] as number,
        })),
    })
  }

  private refusedOut(row: Ledger.Attempt, now: number): Result.Failure | undefined {
    const refused = this.meta()!.refused
    return Retry.refused({
      now,
      requests: this.sql
        .all(
          "SELECT at, refusal, status FROM model_requests WHERE attempt = ? AND claim = ? AND status IS NOT NULL AND path NOT LIKE 'judge/%' ORDER BY id",
          row.id,
          row.claims,
        )
        .map((request) => ({
          at: request['at'] as number,
          ...(request['refusal'] === null ? {} : { refusal: request['refusal'] as Proxy.Refusal }),
          status: request['status'] as number,
        })),
      ...(refused && !refused.plan ? { spent: { at: refused.at, message: refused.message } } : {}),
      waitSec: this.config().limits.setupSec,
    })
  }

  private async unpaid(row: Ledger.Attempt, error: unknown): Promise<Refusal> {
    const reason =
      error instanceof Harness.RequestError && this.config().payer === 'plan'
        ? await Vault.unusable(this.env)
        : undefined
    if (reason === undefined) throw error
    const text =
      'the Claude plan that pays for this run gives no credential: ' +
      reason +
      ' (' +
      Config.planSignIn +
      ')'
    this.refuse({ kind: 'plan', text, tries: 0 })
    const current = Ledger.current(this.sql, row)
    if (current)
      await this.complete(current, {
        failure: { at: Date.now(), kind: 'environment', message: text },
        reward: null,
      })
    return new Refusal(410, text)
  }

  private settled(body: Settled): Meter.Admission {
    if (typeof body?.attempt !== 'string' || !Ledger.get(this.sql, body.attempt))
      throw new Refusal(404, 'the run has no such attempt')
    if (body.refused) {
      const pauseMs = this.refuse(body.refused)
      if (pauseMs !== undefined) return { pauseMs }
      this.wake(body.attempt)
      return {}
    }
    if (body.admit)
      return this.admit({
        attempt: body.attempt,
        claim: Number(body.claim),
        waitedMs: Number(body.admit.waitedMs),
      })
    if (body.pace && typeof body.path === 'string') {
      const pauseMs = this.pace({
        attempt: body.attempt,
        claim: Number(body.claim),
        path: this.branchPath(body as Settled & { path: string }),
      })
      return pauseMs === undefined ? {} : { pauseMs }
    }
    if (body.released !== undefined)
      this.sql.run('DELETE FROM model_flights WHERE id = ?', Number(body.released))
    if (body.outcome && typeof body.path === 'string')
      this.record({
        attempt: body.attempt,
        claim: Number(body.claim),
        listed: true,
        outcome: body.outcome,
        path: this.branchPath(body as Settled & { path: string }),
        provider: body.provider === 'codex' ? 'codex' : 'claude',
      })
    return {}
  }

  private branchPath(body: Settled & { path: string }): string {
    const row = Ledger.get(this.sql, body.attempt)
    return row &&
      body.branch !== undefined &&
      body.branch >= Cascade.fixBranch &&
      Cascade.on(this.agentOf(row))
      ? Cascade.path + body.path
      : body.path
  }

  private life(runner: RunnerRow, input: { planned?: true } = {}): Admission.Life | undefined {
    const sandbox =
      runner.sandbox === null
        ? undefined
        : this.sandboxes().find((candidate) => candidate.id === runner.sandbox)
    const ends = [runner.ends_at, sandbox ? this.sandboxEnd(sandbox, input) : null].filter(
      (end): end is number => end !== null,
    )
    if (!ends.length) return undefined
    return { endsAt: Math.min(...ends), startedAt: sandbox?.created_at ?? runner.registered_at }
  }

  private fitting(runner: RunnerRow, now: number): (task: string) => boolean {
    const config = this.config()
    const life = this.life(runner)
    return (task) =>
      Admission.fits({
        life,
        now,
        rowSec: Config.rowSec(config.limits, this.task(task)),
        setupSec: config.limits.setupSec,
      })
  }

  private renews(): boolean {
    const config = this.config()
    return (
      (config.sandbox.provider === 'e2b' || config.sandbox.provider === 'gateway') &&
      this.meta()!.unrenewed === undefined
    )
  }

  private sandboxEnd(
    sandbox: Pick<SandboxRow, 'created_at' | 'expires_at' | 'paid_until' | 'state'>,
    input: { planned?: true } = {},
  ): number | null {
    return Admission.sandboxEnd(
      {
        createdAt: sandbox.created_at,
        expiresAt: sandbox.expires_at,
        paidUntil: sandbox.paid_until,
      },
      {
        ...(this.config().sandbox.provider === 'e2b' ? { longestSec: E2b.maxLifetimeSec } : {}),
        renews: this.renews() && (input.planned === true || sandbox.state !== 'ending'),
      },
    )
  }

  private reachSec(): number {
    const config = this.config()
    if (this.renews() || config.sandbox.leaseSec === undefined) return Infinity
    return (
      Math.min(config.sandbox.leaseSec, config.sandbox.timeoutSec ?? Infinity) -
      config.limits.setupSec
    )
  }

  private opened(): Fleet.Opened[] {
    const runners = new Map(this.runners().map((runner) => [runner.id, runner]))
    return this.sandboxes().map((sandbox) => {
      const runner = sandbox.runner === null ? undefined : runners.get(sandbox.runner)
      return {
        backend: runner?.backend ?? this.sandboxBackend(),
        capable: sandbox.capabilities !== null,
        inFlight: sandbox.state === 'creating' || sandbox.state === 'starting',
        refused:
          runner?.state === 'refused' && sandbox.capabilities === null
            ? (runner.error ?? 'its runner was refused')
            : null,
        template: this.templateOf(sandbox),
      }
    })
  }

  private unplanned(reasons: readonly string[]): void {
    const { unplanned, ...rest } = this.meta()!
    const message = reasons.join('; ')
    if (!message) {
      if (unplanned) this.setMeta(rest)
      return
    }
    if (unplanned?.message !== message)
      this.setMeta({ ...rest, unplanned: { at: Date.now(), message } })
  }

  private outlivedReason(count: number, longestSec: number): string {
    const config = this.config()
    return (
      count +
      (count === 1 ? ' waiting row needs ' : ' waiting rows need up to ') +
      longestSec +
      ' s, and a sandbox opened now lives ' +
      Math.min(config.sandbox.leaseSec!, config.sandbox.timeoutSec ?? Infinity) +
      ' s, its lease, which the run cannot extend (' +
      this.meta()!.unrenewed!.message +
      '): they wait for a runner that outlives them'
    )
  }

  private refusedReason(template: string, error: string): string {
    return (
      'the ' +
      template +
      ' template is not opened again for the ' +
      (this.config().sandbox.opened?.backend ?? this.sandboxBackend()) +
      ' backend, as its runner there was refused: ' +
      error.replace(/\s+/g, ' ').trim().slice(0, 300)
    )
  }

  private templateOf(row: Pick<SandboxRow, 'template'>): string {
    return row.template ?? this.config().sandbox.template ?? E2b.defaultTemplate
  }

  private ends(now: number): Map<number, number> {
    const config = this.config()
    const ends = new Map<number, number>()
    for (const row of this.rows())
      if (Ledger.active(row) && row.runner !== null)
        ends.set(
          row.runner,
          Math.max(
            ends.get(row.runner) ?? 0,
            (row.started_at ?? now) + Config.rowSec(config.limits, this.task(row.task)) * 1000,
          ),
        )
    return ends
  }

  private owed(now = Date.now()): number {
    if (this.config().sandbox.provider !== 'e2b') return 0
    const ends = this.ends(now)
    return this.sandboxes()
      .filter(
        (candidate) =>
          ['creating', 'ending', 'ready', 'starting'].includes(candidate.state) &&
          candidate.paid_until !== null &&
          candidate.runner !== null,
      )
      .reduce(
        (total, candidate) =>
          total +
          (E2b.usdPerSec(this.templateOf(candidate)) *
            Math.max(
              0,
              Math.min(ends.get(candidate.runner!) ?? 0, candidate.expires_at ?? Infinity) -
                candidate.paid_until!,
            )) /
            1000,
        0,
      )
  }

  private covered(runner: RunnerRow, now: number): (task: string) => boolean {
    const config = this.config()
    const sandbox = this.sandboxes().find((candidate) => candidate.id === runner.sandbox)
    if (config.sandbox.provider !== 'e2b' || sandbox === undefined || sandbox.paid_until === null)
      return () => true
    let left = this.uncommitted()
    let reach = Math.max(sandbox.paid_until, this.ends(now).get(runner.id) ?? 0)
    const usdPerSec = E2b.usdPerSec(this.templateOf(sandbox))
    return (task) => {
      const end = Math.min(
        now + Config.rowSec(config.limits, this.task(task)) * 1000,
        this.sandboxEnd(sandbox) ?? Infinity,
      )
      const extra = (usdPerSec * Math.max(0, end - reach)) / 1000
      if (extra > left) return false
      left -= extra
      reach = Math.max(reach, end)
      return true
    }
  }

  private async readWallet(provider = this.config().sandbox.provider): Promise<number | undefined> {
    const payer = provider === 'e2b' ? Payment.signer(this.env) : undefined
    if (payer?.kind !== 'access') return undefined
    let read: NonNullable<Meta['wallet']>
    try {
      read = { at: Date.now(), remainingUsd: await Payment.remainingUsd(payer.key) }
    } catch (error) {
      read = { at: Date.now(), error: message(error) }
    }
    this.setMeta({ ...this.meta()!, wallet: read })
    return read.remainingUsd
  }

  private sizes(): Admission.Sizes {
    const measured = this.sql
      .all('SELECT digest, bytes, unpacked_mb FROM disk_sizes')
      .map((row) => ({
        bytes: row['bytes'] as number,
        digest: row['digest'] as string,
        unpackedMb: row['unpacked_mb'] as number,
      }))
    const ratio = Admission.ratio(measured)
    return {
      ...(ratio === undefined ? {} : { ratio }),
      unpackedMb: new Map(measured.map((entry) => [entry.digest, entry.unpackedMb])),
    }
  }

  private writesMb(task: string): number {
    const row = this.sql.all('SELECT mb FROM task_writes WHERE task = ?', task)[0]
    return row ? (row['mb'] as number) : 0
  }

  private diskOf(sizes: Admission.Sizes, cached?: readonly string[]): (task: string) => number {
    const writes = new Map(
      this.sql
        .all('SELECT task, mb FROM task_writes')
        .map((row) => [row['task'] as string, row['mb'] as number]),
    )
    return (task) =>
      Admission.diskMb({
        ...(cached ? { cached } : {}),
        disks: Eval.disks(this.task(task)),
        sizes,
        writesMb: writes.get(task) ?? 0,
      })
  }

  private measured(report: Protocol.Report | undefined): void {
    if (!report?.disks && !report?.writes && !report?.usage) return
    const tasks = this.tasks()
    const bytes = new Map(
      tasks.flatMap((task) => Eval.disks(task).map((disk) => [disk.digest, disk.bytes] as const)),
    )
    const names = new Set(tasks.map((task) => task.name))
    for (const [digest, mb] of Object.entries(report.disks ?? {}))
      if (bytes.has(digest) && Number.isSafeInteger(mb) && mb > 0)
        this.sql.run(
          'INSERT INTO disk_sizes (digest, bytes, unpacked_mb) VALUES (?, ?, ?) ON CONFLICT(digest) DO UPDATE SET unpacked_mb = MAX(unpacked_mb, excluded.unpacked_mb)',
          digest,
          bytes.get(digest)!,
          mb,
        )
    for (const [task, used] of Object.entries(report.usage ?? {}))
      if (
        names.has(task) &&
        Number.isFinite(used.cpus) &&
        used.cpus >= 0 &&
        Number.isSafeInteger(used.memoryMb) &&
        used.memoryMb >= 0
      )
        this.sql.run(
          'INSERT INTO task_usage (task, cpus, memory_mb) VALUES (?, ?, ?) ON CONFLICT(task) DO UPDATE SET cpus = MAX(cpus, excluded.cpus), memory_mb = MAX(memory_mb, excluded.memory_mb)',
          task,
          used.cpus,
          used.memoryMb,
        )
    for (const [task, mb] of Object.entries(report.writes ?? {}))
      if (names.has(task) && Number.isSafeInteger(mb) && mb >= 0)
        this.sql.run(
          'INSERT INTO task_writes (task, mb) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET mb = MAX(mb, excluded.mb)',
          task,
          mb,
        )
  }

  private drain(runner: RunnerRow, now: number): string | undefined {
    const life = this.life(runner)
    if (!life) return undefined
    const open = this.rows().filter((row) => row.phase !== 'done')
    const fits = this.fitting(runner, now)
    if (!open.length || open.some((row) => fits(row.task))) return undefined
    const reason =
      'its sandbox ends in ' +
      Math.max(0, Math.floor((life.endsAt - now) / 1000)) +
      ' s, and the timeouts of every row that is left pass that'
    this.update('runners', runner.id, { drained: reason })
    Timeline.add(this.sql, { at: now, name: 'runner.drain', runner: runner.id })
    return reason
  }

  private share(runner: number, capacityMb: number): Admission.Share {
    const config = this.config()
    const runners = this.runners().filter(
      (candidate) => candidate.state === 'ready' && candidate.drained === null,
    )
    const capacity = new Map(
      runners.map((candidate) => [
        candidate.id,
        (candidate.report ? (JSON.parse(candidate.report) as Protocol.Report) : undefined)?.offer
          ?.capacityMb ?? capacityMb,
      ]),
    )
    const holders = new Set<number>()
    let otherSec = 0
    let wholeSec = 0
    for (const row of this.rows()) {
      if (row.phase === 'done') continue
      const task = this.task(row.task)
      const seconds = Config.rowSec(config.limits, task)
      const { memoryMb } = Eval.peak(task)
      if (memoryMb >= capacityMb) wholeSec += seconds
      else otherSec += (seconds * memoryMb) / capacityMb
      if (
        row.runner !== null &&
        row.runner !== runner &&
        Ledger.active(row) &&
        memoryMb >= (capacity.get(row.runner) ?? capacityMb)
      )
        holders.add(row.runner)
    }
    return { holders: holders.size, otherSec, runners: runners.length, wholeSec }
  }

  private sandboxBudget(): Budget.Budget {
    this.budget ??= Budget.create({
      limit: () => this.config().budget.sandboxUsd,
      limitUsd: this.config().budget.sandboxUsd,
      spentUsd: this.spent(),
    })
    return this.budget
  }

  private openEstimateUsd(template?: string): number {
    const config = this.config()
    if (config.sandbox.provider !== 'e2b') return 0
    const chosen = template ?? config.sandbox.template ?? E2b.defaultTemplate
    const leaseSec = Math.min(
      config.sandbox.leaseSec ?? config.sandbox.timeoutSec ?? E2b.maxTimeoutSec,
      config.sandbox.timeoutSec ?? E2b.maxTimeoutSec,
    )
    return E2b.usdPerSec(chosen) * leaseSec + E2b.requestUsd
  }

  private provider(options?: { budget?: Budget.Budget; template?: string }): Sandbox.Provider {
    const config = this.config()
    if (config.sandbox.provider === 'local')
      return Local.create({
        token: this.env.LOCAL_SANDBOX_TOKEN!,
        url: this.env.LOCAL_SANDBOX_URL!,
      })

    const budget = options?.budget ?? this.sandboxBudget()
    const onCharge = (charge: Payment.Charge, paid?: Payment.Paid) => {
      this.sql.run(
        'INSERT INTO payments (at, usd, detail, sandbox) VALUES (?, ?, ?, ?)',
        Date.now(),
        charge.usd,
        JSON.stringify(charge),
        paid ? this.paidFor(paid) : null,
      )
    }
    if (config.sandbox.provider === 'gateway')
      return Gateway.create({
        budget,
        key: this.env.TEMPO_KEY!,
        onCall: (call) =>
          Timeline.add(this.sql, {
            at: Date.now() - call.ms,
            ms: call.ms,
            name: 'gateway.' + call.operation + (call.paid ? '.paid' : '.quote'),
          }),
        onCharge,
        ...(this.env.TEMPO_GATEWAY_URL ? { url: this.env.TEMPO_GATEWAY_URL } : {}),
      })
    const payer = Payment.signer(this.env)!
    const leaseSec = Math.min(
      config.sandbox.leaseSec ?? config.sandbox.timeoutSec ?? E2b.maxTimeoutSec,
      config.sandbox.timeoutSec ?? E2b.maxTimeoutSec,
    )
    const template = options?.template ?? config.sandbox.template ?? E2b.defaultTemplate
    const depositUsd = Math.min(
      config.budget.sandboxUsd,
      options?.template
        ? E2b.usdPerSec(options.template) * leaseSec + E2b.requestUsd
        : config.sandbox.templates
          ? Math.max(...config.sandbox.templates.map((entry) => E2b.usdPerSec(entry))) * leaseSec +
            E2b.requestUsd
          : E2b.usdPerSec(template) * leaseSec + E2b.requestUsd,
    )
    return E2b.create({
      pay: Payment.payer({
        account: payer.account,
        budget,
        ...(payer.kind === 'access' ? { key: payer.key } : {}),
        depositUsd,
        maxDepositUsd: config.budget.sandboxUsd,
        onCharge,
        wallet: this.wallet,
      }),
    })
  }

  private paidFor(paid: Payment.Paid): number | null {
    const path = new URL(paid.url).pathname.split('/').filter(Boolean)
    const handled = (id: string) =>
      this.sandboxes().find(
        (row) => row.handle !== null && (JSON.parse(row.handle) as Sandbox.Handle).id === id,
      )?.id ?? null
    if (path[0] === 'v1' && path[1] === 'compute') {
      const named = (JSON.parse(paid.body ?? '{}') as { sandboxId?: unknown }).sandboxId
      return typeof named === 'string' ? handled(named) : null
    }
    if (path[0] !== 'sandboxes') return null
    if (path[1] === undefined) {
      const named = Number(
        (JSON.parse(paid.body ?? '{}') as { metadata?: Record<string, string> }).metadata?.[
          'nanoeval_sandbox'
        ],
      )
      return Number.isSafeInteger(named) ? named : null
    }
    return handled(decodeURIComponent(path[1]))
  }

  private async closeChannels(): Promise<void> {
    const payer = Payment.open(this.wallet) ? Payment.signer(this.env) : undefined
    if (!payer) return
    const startedAt = Date.now()
    const result = await Payment.close({
      account: payer.account,
      wallet: this.wallet,
    })
    const ms = Date.now() - startedAt
    result.closed.forEach(() =>
      Timeline.add(this.sql, { at: startedAt, ms, name: 'payment.close' }),
    )
    for (const unclosed of result.unclosed) {
      Timeline.add(this.sql, { at: startedAt, ms, name: 'payment.unclosed' })
      console.error('nanoeval channel not closed', unclosed.channelId, unclosed.error)
    }
  }

  private putArtifact(attempt: string, name: string, content: string | Uint8Array): void {
    const text = typeof content === 'string' ? content : Bytes.toValidText(content)
    const body = text ?? Bytes.toBase64(content as Uint8Array)
    this.sql.run('DELETE FROM artifacts WHERE attempt = ? AND name = ?', attempt, name)
    this.sql.run('DELETE FROM binary_artifacts WHERE attempt = ? AND name = ?', attempt, name)
    if (text === undefined)
      this.sql.run('INSERT INTO binary_artifacts (attempt, name) VALUES (?, ?)', attempt, name)
    for (let part = 0; part * partCharacters < Math.max(body.length, 1); part++)
      this.sql.run(
        'INSERT INTO artifacts (attempt, name, part, body) VALUES (?, ?, ?, ?)',
        attempt,
        name,
        part,
        body.slice(part * partCharacters, (part + 1) * partCharacters),
      )
  }

  private artifact(attempt: string, name: string): string | Uint8Array | undefined {
    const parts = this.sql.all(
      'SELECT body FROM artifacts WHERE attempt = ? AND name = ? ORDER BY part',
      attempt,
      name,
    )
    if (!parts.length) return undefined
    const body = parts.map((part) => part['body'] as string).join('')
    const binary = this.sql.all(
      'SELECT name FROM binary_artifacts WHERE attempt = ? AND name = ?',
      attempt,
      name,
    ).length
    return binary ? Bytes.fromBase64(body) : body
  }

  private textArtifact(attempt: string, name: string): string | undefined {
    const body = this.artifact(attempt, name)
    return typeof body === 'string' ? body : undefined
  }

  private artifactNames(attempt: string): string[] {
    return this.sql
      .all('SELECT DISTINCT name FROM artifacts WHERE attempt = ? ORDER BY name', attempt)
      .map((row) => row['name'] as string)
  }

  private requestLog(attempt: string): string | undefined {
    const requests = this.sql.all(
      'SELECT again, claim, at, path, ms, status, usage, refusal, route, wait, first_byte, first_delta, error FROM model_requests WHERE attempt = ? ORDER BY id',
      attempt,
    )
    return requests.length
      ? requests
          .map(
            ({ again, error, first_byte, first_delta, refusal, route, wait, ...request }) =>
              JSON.stringify({
                ...request,
                ...(again === null ? {} : { again: true }),
                ...(error === null ? {} : { error }),
                ...(first_byte === null ? {} : { first_byte }),
                ...(first_delta === null ? {} : { first_delta }),
                ...(refusal === null ? {} : { refusal }),
                ...(route === null ? {} : { route }),
                ...(wait === null ? {} : { wait }),
                usage: request['usage'] ? JSON.parse(request['usage'] as string) : null,
              }) + '\n',
          )
          .join('')
      : undefined
  }

  private projected(
    row: Ledger.Attempt,
    input: { events: readonly Atif.SessionEvent[]; session: string },
  ): Record<string, string> {
    const { events } = input
    return {
      [agentEvents]: events.map((event) => JSON.stringify(event) + '\n').join(''),
      [agentTrajectory]:
        JSON.stringify(
          Atif.fromEvents(events, {
            model: this.agentOf(row).model,
            name: 'nanocode',
            session: input.session,
            version: Pins.text(this.pins()),
          }),
          null,
          2,
        ) + '\n',
    }
  }

  private liveNames(row: Ledger.Attempt): string[] {
    if (!Ledger.active(row)) return []
    return [
      ...(this.submitted(row) ? [agentEvents, agentTrajectory] : []),
      ...(this.requestLog(row.id) === undefined ? [] : [modelRequests]),
    ]
  }

  private async live(row: Ledger.Attempt, name: string): Promise<string | Uint8Array | undefined> {
    if (!this.liveNames(row).includes(name)) return undefined
    if (name === modelRequests) return this.requestLog(row.id)
    try {
      return this.projected(row, {
        events: await Harness.events(this.sessions(row), row.session!, requestId),
        session: row.session!,
      })[name]
    } catch (error) {
      const ended = this.artifact(row.id, name)
      if (ended !== undefined) return ended
      throw new Refusal(
        502,
        'the session of the attempt did not give its events: ' + message(error),
      )
    }
  }

  private absent(row: Ledger.Attempt, name: string): string {
    const names = [...new Set([...this.artifactNames(row.id), ...this.liveNames(row)])].sort()
    if (row.phase === 'done')
      return 'the attempt has no ' + name + (names.length ? ': it has ' + names.join(', ') : '')
    return (
      'the attempt is in the ' +
      row.phase +
      ' phase and has no ' +
      name +
      ' yet' +
      (names.length ? ': it has ' + names.join(', ') + ' so far' : '')
    )
  }

  private view(row: Ledger.Attempt) {
    const result = row.result ? (JSON.parse(row.result) as Result.Attempt) : undefined
    return {
      agent: row.agent,
      claims: row.claims,
      failure: result?.failure ?? (row.failure ? JSON.parse(row.failure) : undefined),
      id: row.id,
      modelWaits: result?.modelWaits,
      n: row.n,
      oomKills: result?.oomKills,
      outcome: result?.outcome,
      phase: row.phase,
      retryOf: row.origin ? (JSON.parse(row.origin) as Ledger.Origin) : undefined,
      reward: result?.reward,
      runner: row.runner,
      task: row.task,
    }
  }

  private results(): Result.Attempt[] {
    return this.rows()
      .filter((row) => row.result)
      .map((row) => JSON.parse(row.result!) as Result.Attempt)
  }

  private pins(): Pins.Pins {
    const hands = this.runners().flatMap((row) => {
      const hand = row.capabilities
        ? (JSON.parse(row.capabilities) as Sandbox.Capabilities).hand
        : undefined
      return hand ? [hand] : []
    })
    return { hands: [...new Set(hands)].sort(), harness: this.meta()!.harness ?? null }
  }

  private status() {
    const meta = this.meta()!
    const config = this.config()
    const rows = this.rows()
    const results = this.results()
    const retries = new Map(
      this.sql
        .all(
          "SELECT attempt, COUNT(*) AS n FROM timeline WHERE name = 'attempt.retry' GROUP BY attempt",
        )
        .map((row) => [row['attempt'] as string, row['n'] as number]),
    )
    const unpriced = this.sql.all(
      'SELECT COUNT(*) AS responses, COALESCE(SUM(searches), 0) AS searches FROM model_requests WHERE status = 200 AND usage IS NOT NULL AND cost IS NULL',
    )[0]!
    const tools = this.sql.all(
      'SELECT COALESCE(SUM(searches), 0) AS calls, COALESCE(SUM(unpriced), 0) AS unpriced, COALESCE(SUM(tools_usd), 0) AS usd, COALESCE(SUM(listed), 0) AS listed FROM model_requests',
    )[0]!
    const claims = Ledger.claims(this.sql).filter(Ledger.lost)
    const lost = claims.at(-1)
    return {
      agents: Result.summarize(results),
      attempts: rows.map((row) => ({
        ...this.view(row),
        ...(retries.has(row.id) ? { retries: retries.get(row.id) } : {}),
      })),
      cancelled: meta.cancelled,
      counts: this.counts(),
      createdAt: meta.createdAt,
      eval: meta.eval,
      finishedAt: meta.finishedAt,
      id: meta.id,
      key: meta.key
        ? {
            ...meta.key,
            ...(meta.key.start && meta.key.end
              ? { charged: Gateway.charged(meta.key.start, meta.key.end) }
              : {}),
          }
        : null,
      ...(lost
        ? {
            lostClaim: {
              attempt: lost.attempt,
              ending: lost.ending,
              ...(lost.error === null ? {} : { error: lost.error }),
              n: lost.n,
              phase: lost.phase,
              runner: lost.runner,
            },
          }
        : {}),
      lostClaims: claims.length,
      ...(meta.wallet
        ? {
            wallet: {
              ...meta.wallet,
              owedUsd: this.owed(),
              sandboxBudgetUsd: config.budget.sandboxUsd,
              ...(config.sandbox.templates
                ? {
                    sandboxes: Object.fromEntries(
                      config.sandbox.templates.map((template) => [
                        template,
                        this.sandboxes().filter(
                          (row) =>
                            this.templateOf(row) === template &&
                            ['creating', 'ending', 'ready', 'starting'].includes(row.state),
                        ).length,
                      ]),
                    ),
                  }
                : {}),
            },
          }
        : {}),
      name: config.name,
      nanocode: this.pins(),
      opening:
        meta.opening && rows.some((row) => row.phase === 'unclaimed')
          ? Opening.view(meta.opening, { limits: config.limits, now: Date.now() })
          : null,
      paused: Boolean(meta.paused),
      payer: config.payer ?? 'deployment',
      payments: this.sql.all('SELECT at, usd, detail FROM payments ORDER BY id'),
      refused: meta.refused ?? null,
      rerunOf: config.rerun ?? null,
      unplanned:
        meta.unplanned && rows.some((row) => row.phase === 'unclaimed') ? meta.unplanned : null,
      reruns: meta.reruns,
      start: Timeline.start(Timeline.all(this.sql), meta.createdAt),
      runners: this.runners().map((row) => ({
        capabilities: row.capabilities ? JSON.parse(row.capabilities) : null,
        drained: row.drained,
        endsAt: this.life(row)?.endsAt ?? null,
        error: row.error,
        id: row.id,
        sandbox: row.sandbox,
        seenAt: row.seen_at,
        state: row.state,
      })),
      sandboxes: this.sandboxes().map((row) => ({
        capabilities: row.capabilities ? JSON.parse(row.capabilities) : null,
        error: row.error,
        expiresAt: row.expires_at,
        handle: row.handle ? (JSON.parse(row.handle) as Sandbox.Handle).id : null,
        id: row.id,
        member: row.member,
        paidUntil: row.paid_until,
        provider: config.sandbox.provider,
        runner: row.runner,
        state: row.state,
      })),
      spend: {
        listedResponses: tools['listed'] as number,
        ...(config.budget.modelUsd === undefined ? {} : { modelBudgetUsd: config.budget.modelUsd }),
        modelUsd: this.modelSpent(),
        sandboxBudgetUsd: config.budget.sandboxUsd,
        sandboxUsd: this.spent(),
        sandboxes: this.sandboxShares(),
        toolsUsd: tools['usd'] as number,
        uncostedAttempts: Result.uncosted(results),
        unpricedResponses: unpriced['responses'] as number,
        unpricedTools: tools['unpriced'] as number,
        webSearches: tools['calls'] as number,
      },
      state: meta.finishedAt === null ? 'running' : 'finished',
      strandedAt: rows.some((row) => row.phase === 'unclaimed') ? (meta.strandedAt ?? null) : null,
    }
  }

  private sandboxShares(): Spend.Shares {
    return Spend.sandboxes({
      claims: this.sql
        .all('SELECT attempt, runner, claimed_at, ended_at FROM claims')
        .map((row) => ({
          attempt: String(row['attempt']),
          claimedAt: Number(row['claimed_at']),
          endedAt: row['ended_at'] === null ? null : Number(row['ended_at']),
          runner: Number(row['runner']),
        })),
      now: Date.now(),
      paid: this.sql
        .all('SELECT sandbox, usd FROM payments WHERE sandbox IS NOT NULL')
        .map((row) => ({ sandbox: Number(row['sandbox']), usd: Number(row['usd']) })),
      sandboxOf: new Map(
        this.runners().flatMap((runner) =>
          runner.sandbox === null ? [] : [[runner.id, runner.sandbox] as const],
        ),
      ),
    })
  }

  private harbor() {
    const meta = this.meta()!
    const config = this.config()
    const rows = this.rows()
    const attempts = this.results()
    return {
      artifacts: attempts.map((attempt) => ({
        attempt: attempt.id,
        names: this.artifactNames(attempt.id),
        trial: Harbor.trialName(attempt, meta.id),
      })),
      files: {
        ...Harbor.files({
          artifacts: {},
          attempts,
          job: {
            finishedAt: meta.finishedAt,
            id: meta.id,
            name: config.name,
            startedAt: meta.createdAt,
          },
          running: rows.filter(Ledger.active).length,
          nanocode: Pins.text(this.pins()),
          source: config.eval.name + '@' + config.eval.version,
          total: rows.length,
          version,
        }),
        'timeline.json':
          JSON.stringify(
            { createdAt: meta.createdAt, id: meta.id, marks: Timeline.all(this.sql) },
            null,
            2,
          ) + '\n',
      },
    }
  }

  private async scheduleTick(delayMs = 0): Promise<void> {
    const now = Date.now()
    const at = now + Math.max(0, delayMs)
    if (delayMs === 0) this.soon = true
    if (this.alarmAt !== undefined && this.alarmAt > now && this.alarmAt <= at) return
    await this.ctx.storage.setAlarm(at)
    this.alarmAt = at
  }

  private async ensureAlarm(): Promise<void> {
    const meta = this.meta()
    if (!meta || meta.finishedAt !== null || this.ticking) return
    const now = Date.now()
    if (this.alarmAt !== undefined && this.alarmAt > now) return
    const stored = await this.ctx.storage.getAlarm().catch(() => null)
    const staleMs = Math.max(10_000, Number(this.env.TICK_MS) * 5)
    if (stored === null || stored < now - staleMs) {
      await this.scheduleTick(0)
    } else if (stored > now) {
      this.alarmAt = stored
    }
  }

  private tick(): Promise<void> {
    this.ticking ??= this.step().finally(() => {
      this.ticking = undefined
    })
    return this.ticking
  }

  private async step(): Promise<void> {
    const meta = this.meta()
    if (!meta || meta.finishedAt !== null) return
    this.soon = false

    try {
      const provider = this.config().sandbox.max > 0 ? this.provider() : undefined
      const now = Date.now()
      const leaseMs = this.config().limits.leaseSec * 1000
      for (const row of this.rows())
        if (
          Ledger.active(row) &&
          (this.driving.has(row.id) || this.isWorkspace(row) || row.runner === Workspace.runner)
        )
          Ledger.update(this.sql, row.id, { lease_until: now + leaseMs })
      await this.reclaimExpired(now)
      if (this.meta()!.cancelled) await this.cancelAll()
      if (this.hasWorkspaces()) await this.dispatch()
      await this.watch()
      if (provider) await this.advanceSandboxes(provider)
      if (!this.meta()!.cancelled) await this.enforce()
      if (provider) await this.closeIdle(provider)
      if (provider) await this.renew(provider)
      if (provider) await this.lapse(provider)
      if (provider && !this.meta()!.cancelled && !this.meta()!.paused && !this.meta()!.draining)
        await this.grow(provider)
      if (
        !provider &&
        !this.meta()!.cancelled &&
        !this.meta()!.paused &&
        !this.meta()!.draining &&
        !this.workspaced() &&
        this.wanting()
      )
        await this.adopt(false)
    } catch (error) {
      console.error('nanoeval tick failed', message(error))
    }

    const open = this.sandboxes().some((row) =>
      ['creating', 'ending', 'ready', 'starting'].includes(row.state),
    )
    if (this.rows().every((row) => row.phase === 'done') && !open) {
      await this.readKey('end')
      try {
        await this.closeChannels()
      } catch (error) {
        console.error('nanoeval channels not closed', message(error))
      }
      const finishedAt = Date.now()
      this.setMeta({ ...this.meta()!, finishedAt })
      this.askDeadlines.clear()
      this.sql.run('DELETE FROM ask_deadlines')
      this.cursors.clear()
      this.driveRetries.clear()
      this.agentMemoryErrors.clear()
      this.pollNextAt.clear()
      this.seeded.clear()
      this.evidenced.clear()
      this.warmed.clear()
      this.alarmAt = undefined
      await this.ctx.storage.deleteAlarm()
      const { errored, failed, passed } = this.counts()
      await this.list('runs/ended', {
        errored,
        failed,
        finishedAt,
        id: meta.id,
        passed,
      } satisfies Runs.Ended)
      return
    }
    this.alarmAt = undefined
    if (this.soon) {
      this.soon = false
      await this.scheduleTick(0)
    } else {
      await this.scheduleTick(Number(this.env.TICK_MS))
    }
  }

  private workspaced(): boolean {
    return this.config().sandbox.backend === 'workspace'
  }

  private hasWorkspaces(): boolean {
    return this.workspaced() || this.config().sandbox.backend === 'hybrid'
  }

  private isWorkspace(row: Pick<Ledger.Attempt, 'task'>): boolean {
    return this.task(row.task).environment.kind === 'workspace'
  }

  private sandboxBackend(): Config.Backend {
    const backend = this.config().sandbox.backend
    return backend === 'hybrid' ? 'auto' : backend
  }

  private sessions(row?: Pick<Ledger.Attempt, 'task'>): Env {
    if (row ? !this.isWorkspace(row) : !this.workspaced()) return this.env
    this.workspaceEnv ??= Harness.workspace(this.env)
    return this.workspaceEnv
  }

  private async dispatch(): Promise<void> {
    const meta = this.meta()!
    const config = this.config()
    const now = Date.now()
    const leaseMs = config.limits.leaseSec * 1000
    for (const row of this.rows())
      if (
        Ledger.active(row) &&
        (this.driving.has(row.id) || this.isWorkspace(row) || row.runner === Workspace.runner)
      )
        Ledger.update(this.sql, row.id, { lease_until: now + leaseMs })
    if (
      !meta.cancelled &&
      !meta.paused &&
      !meta.draining &&
      !(await this.overBudget()) &&
      !this.held()
    ) {
      const pace = this.feeding(now)
      const active = this.rows().filter((row) => Ledger.active(row) && this.isWorkspace(row)).length
      const capacity = config.sandbox.slots === undefined ? Infinity : config.sandbox.slots - active
      const budget = Math.max(0, Math.min(capacity, maxDrivesPerTick))
      const claimed = Ledger.claim(this.sql, {
        accepts: (row) => this.isWorkspace(row) && pace.feeds(row),
        cpusOf: () => 0,
        leaseMs,
        memoryOf: () => 0,
        now,
        offer: {
          capacityMb: 0,
          memoryMb: 0,
          slots: budget,
        },
        run: meta.id,
        runner: Workspace.runner,
        secOf: (task) => Config.rowSec(config.limits, this.task(task)),
        token: secret,
      })
      for (const row of claimed)
        Timeline.add(this.sql, {
          at: now,
          attempt: row.id,
          name: 'attempt.claimed',
          runner: Workspace.runner,
        })
      if (
        claimed.length > 0 &&
        capacity > claimed.length &&
        this.rows().some((row) => row.phase === 'unclaimed' && this.isWorkspace(row))
      )
        this.soon = true
    }
    let launched = 0
    let nextRetryAt: number | undefined
    for (const row of this.rows())
      if (
        this.isWorkspace(row) &&
        ['attach', 'claimed', 'judge', 'run', 'verify'].includes(row.phase) &&
        !this.driving.has(row.id)
      ) {
        const retry = this.driveRetries.get(row.id)
        if (retry && retry.phase === row.phase && retry.nextAt > now) {
          nextRetryAt =
            nextRetryAt === undefined ? retry.nextAt : Math.min(nextRetryAt, retry.nextAt)
          continue
        }
        const nextPollAt = this.pollNextAt.get(row.id)
        if (nextPollAt !== undefined) {
          if (nextPollAt > now) {
            nextRetryAt = nextRetryAt === undefined ? nextPollAt : Math.min(nextRetryAt, nextPollAt)
            continue
          }
          this.pollNextAt.delete(row.id)
        }
        if (launched >= maxDrivesPerTick) {
          this.soon = true
          break
        }
        launched++
        Ledger.update(this.sql, row.id, { lease_until: now + leaseMs })
        const flight = this.drive(row)
        this.driving.set(row.id, flight)
        this.ctx.waitUntil(flight)
      }
    if (nextRetryAt !== undefined && !this.soon) {
      const waitMs = Math.max(0, nextRetryAt - now)
      if (waitMs < Number(this.env.TICK_MS)) await this.scheduleTick(waitMs)
    }
  }

  private capacityBudgetMs(row: Ledger.Attempt): number {
    const config = this.config()
    try {
      return Config.rowSec(config.limits, this.task(row.task)) * 1000
    } catch {
      return Math.max(config.limits.leaseSec, 1800) * 1000
    }
  }

  private async drive(row: Ledger.Attempt): Promise<void> {
    const seedKey = row.id + ':' + (row.claim ?? '')
    try {
      await this.advance(row)
      this.driveRetries.delete(row.id)
      this.seeded.delete(seedKey)
    } catch (error) {
      if (error instanceof Refusal && error.status === 410) return
      const current = Ledger.held(this.sql, { claim: row.claim!, id: row.id })
      if (!current) {
        this.driveRetries.delete(row.id)
        this.seeded.delete(seedKey)
        return
      }
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { retryable?: unknown }).retryable === true
      ) {
        const capacity = Workspace.isCapacityBackpressureError(error)
        const decision = Workspace.nextDriveRetry({
          capacityBudgetMs: capacity ? this.capacityBudgetMs(current) : 0,
          deadlineAt: current.deadline_at,
          error,
          jitterMs: capacity ? Math.floor(Math.random() * 1000) : 0,
          maxNonRunRetries: maxNonRunDriveRetries,
          now: Date.now(),
          phase: current.phase,
          prev: this.driveRetries.get(row.id),
        })
        if (!decision.exhausted) {
          this.driveRetries.set(row.id, decision.next)
          this.ctx.waitUntil(this.scheduleTick(decision.delayMs))
          return
        }
        this.driveRetries.delete(row.id)
        this.seeded.delete(seedKey)
        await this.finish(current, {
          failure: {
            kind: 'environment',
            message:
              'the workspace of the attempt failed after ' +
              decision.count +
              ' retries: ' +
              message(error),
          },
        }).catch((failed: unknown) => {
          if (!(failed instanceof Refusal)) throw failed
        })
        return
      }
      this.driveRetries.delete(row.id)
      this.seeded.delete(seedKey)
      await this.finish(current, {
        failure: {
          kind: 'environment',
          message: 'the workspace of the attempt failed: ' + message(error),
        },
      }).catch((failed: unknown) => {
        if (!(failed instanceof Refusal)) throw failed
      })
    } finally {
      this.driving.delete(row.id)
      const rows = this.rows()
      const allDone = this.driving.size === 0 && rows.every((entry) => entry.phase === 'done')
      const hasUnclaimed = rows.some(
        (entry) => entry.phase === 'unclaimed' && this.isWorkspace(entry),
      )
      const slots = this.config().sandbox.slots
      const canClaim =
        hasUnclaimed &&
        (slots === undefined ||
          rows.filter((entry) => Ledger.active(entry) && this.isWorkspace(entry)).length < slots)
      if (allDone || canClaim) this.ctx.waitUntil(this.scheduleTick(0))
    }
  }

  private workspacePollMs(): number {
    const pollMs = Math.max(50, this.config().sandbox.pollMs)
    const holdMs = Number(this.env.HOLD_MS)
    return Math.max(pollMs, Math.min(Number.isFinite(holdMs) && holdMs > 0 ? holdMs : 5_000, 5_000))
  }

  private async retryHarness<T>(run: () => Promise<T>): Promise<T> {
    let last: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await run()
      } catch (error) {
        last = error
        if (!(error instanceof Harness.RequestError) || !error.retryable || attempt === 2)
          throw error
        if (/Subrequest depth limit exceeded/i.test(error.message)) throw error
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
      }
    }
    throw last
  }

  private async advance(claimed: Ledger.Attempt): Promise<void> {
    const task = this.task(claimed.task)
    const name = claimed.session!
    const env = this.sessions(claimed)
    const oracle = Config.harness(this.agentOf(claimed)) === 'oracle'
    if (task.environment.kind !== 'workspace')
      throw new Refusal(409, task.name + ' has a ' + task.environment.kind + ' environment')
    const environmentBlob = task.environment.files
    const seedKey = claimed.id + ':' + (claimed.claim ?? '')
    if (claimed.phase === 'claimed' && !this.seeded.has(seedKey)) {
      const seeded = Workspace.seed({ environment: environmentBlob, task })
      if (
        environmentBlob.bytes > 0 ||
        seeded.files.length > 0 ||
        task.environment.workdir !== Workspace.defaultWorkdir ||
        (task.environment.dirs?.length ?? 0) > 0 ||
        Object.keys(seeded.env).length > 0
      )
        await this.retryHarness(() => Harness.exec(env, { exec: seeded, name }))
      this.seeded.add(seedKey)
    }
    let row = this.mine(claimed)
    if (row.phase === 'claimed' || row.phase === 'attach') {
      const instruction = Bytes.toText(await this.blob(task.instruction))
      await this.agent(row, oracle ? {} : { instruction })
      row = this.mine(row)
    }
    let said = ''
    if (row.phase === 'run') {
      if (oracle) {
        const solution = await this.blob(task.solution!.archive)
        const solved = await this.retryHarness(() =>
          Harness.exec(env, { exec: Workspace.solve({ solution, task }), name }),
        )
        this.keep(
          row,
          'agent/oracle.txt',
          Workspace.log(solved) + '\nsolve.sh exited with ' + solved.code + '\n',
        )
        said = Bytes.toText(
          Tar.unpack(solution).find((entry) => entry.path === Task.finalMessagePath)?.data ??
            new Uint8Array(),
        )
        this.verify(this.mine(row), { solve: { code: solved.code } })
      } else {
        // Single-step poll per alarm() tick so workspace rows never hold a long-lived
        // waitUntil() IoContext across minutes/hours (avoids workerd waitUntil cancellation
        // and per-invocation subrequest limits leaving zombie entries in this.driving).
        const state = await this.agent(this.mine(row), { waitMs: 0 })
        if (state.state === 'completed') {
          said = state.message
        } else if (state.state === 'failed') {
          this.pollNextAt.delete(row.id)
          await this.finish(this.mine(row), { failure: { kind: 'agent', message: state.error } })
          return
        } else if (state.state !== 'timeout') {
          const delayMs = this.workspacePollMs()
          this.pollNextAt.set(row.id, Date.now() + delayMs)
          if (delayMs < Number(this.env.TICK_MS)) this.ctx.waitUntil(this.scheduleTick(delayMs))
          return
        }
        this.pollNextAt.delete(row.id)
        this.verify(this.mine(row), {})
      }
    } else if (oracle && task.solution) {
      const solution = await this.blob(task.solution.archive)
      said = Bytes.toText(
        Tar.unpack(solution).find((entry) => entry.path === Task.finalMessagePath)?.data ??
          new Uint8Array(),
      )
    } else if (!oracle && task.verifier.finalMessage) {
      const report = await Harness.turn(env, name, requestId).catch(() => undefined)
      said = report?.ok?.message ?? ''
    }
    const config = this.config()
    let answered = this.textArtifact(row.id, judgeResponse)
    let ran: Workspace.Ran | undefined
    if (this.mine(row).phase === 'verify' && answered === undefined) {
      ran = await this.retryHarness(() =>
        Harness.exec(env, {
          exec: Workspace.verifier({
            ...(task.verifier.separate ? { environment: environmentBlob } : {}),
            message: said,
            task,
            tests: task.tests,
          }),
          name,
        }),
      )
      const ask = task.verifier.judge && config.judge ? Workspace.judgeRequest(ran) : undefined
      if (ask !== undefined) {
        const first = await this.judge(this.mine(row), { request: ask })
        if (first.state === 'answered') answered = first.response
        else if (first.state === 'invalid' || first.state === 'failed') {
          await this.finish(this.mine(row), {
            failure: { kind: 'environment', message: first.error },
          })
          return
        }
      }
    }
    if (this.mine(row).phase === 'judge') {
      const judgement = await this.judge(this.mine(row), {})
      if (judgement.state === 'waiting') {
        const delayMs = this.workspacePollMs()
        this.pollNextAt.set(row.id, Date.now() + delayMs)
        if (delayMs < Number(this.env.TICK_MS)) this.ctx.waitUntil(this.scheduleTick(delayMs))
        return
      }
      this.pollNextAt.delete(row.id)
      if (judgement.state === 'answered') answered = judgement.response
      else if (judgement.state === 'timeout') {
        await this.finish(this.mine(row), {
          failure: {
            kind: 'verifier_timeout',
            message: 'the judge did not finish within ' + task.verifier.timeoutSec + ' s',
          },
        })
        return
      } else if (judgement.state === 'invalid' || judgement.state === 'failed') {
        await this.finish(this.mine(row), {
          failure: { kind: 'environment', message: judgement.error },
        })
        return
      }
    }
    if (answered !== undefined || ran === undefined)
      ran = await this.retryHarness(() =>
        Harness.exec(env, {
          exec: Workspace.verifier({
            ...(task.verifier.separate ? { environment: environmentBlob } : {}),
            ...(answered === undefined ? {} : { judgeResponse: answered }),
            message: said,
            task,
            tests: task.tests,
          }),
          name,
        }),
      )
    const current = this.mine(row)
    for (const [file, data] of ran.collected)
      this.keep(current, 'verifier/' + file, Bytes.fromBase64(data))
    this.keep(current, verifierLog, Workspace.log(ran))
    await this.finish(current, { verifier: Workspace.facts(ran) })
  }

  private async blob(blob: Eval.Blob): Promise<Uint8Array> {
    const cached = this.blobCache.get(blob.digest)
    if (cached) return cached
    const response = await Blobs.serve(
      new Request('https://blobs.internal/' + blob.digest),
      this.env,
      blob.digest,
    )
    if (!response.ok)
      throw new Error(
        'the blob ' + blob.digest + ' answered ' + response.status + ': ' + (await response.text()),
      )
    const bytes = new Uint8Array(await response.arrayBuffer())
    if ((await Bytes.sha256(bytes)) !== blob.digest)
      throw new Error('the blob ' + blob.digest + ' does not match its digest')
    if (
      bytes.byteLength <= 2 * 1024 * 1024 &&
      this.blobCacheBytes + bytes.byteLength <= 32 * 1024 * 1024
    ) {
      this.blobCache.set(blob.digest, bytes)
      this.blobCacheBytes += bytes.byteLength
    }
    return bytes
  }

  private submitted(row: Ledger.Attempt): boolean {
    return (
      Config.harness(this.agentOf(row)) === 'session' &&
      ['judge', 'run', 'verify'].includes(row.phase)
    )
  }

  private wake(row?: string): void {
    if (row === undefined) this.pollNextAt.clear()
    else this.pollNextAt.delete(row)
    this.holds.release((key) =>
      row === undefined ? key.startsWith('claim:') : key.startsWith('row:' + row + ':'),
    )
  }

  private holdMs(asked: unknown): number {
    return typeof asked === 'number' && asked > 0 ? Math.min(asked, Number(this.env.HOLD_MS)) : 0
  }

  private blocklisted(): { webBlocklist?: readonly string[] } {
    const webBlocklist = this.config().webBlocklist
    return webBlocklist ? { webBlocklist } : {}
  }

  private agentOf(row: Pick<Ledger.Attempt, 'agent'>): Config.Agent {
    return this.config().agents.find((candidate) => candidate.id === row.agent)!
  }

  private async route(
    row: Ledger.Attempt,
    reported: ReturnType<typeof Route.reported>,
  ): Promise<Route.Route | undefined> {
    const agent = this.agentOf(row)
    if (agent.provider === 'oracle' || !['judge', 'run', 'verify'].includes(row.phase))
      return undefined
    const provider = Config.wireProvider(agent)
    return {
      ...Model.paid(this.env, {
        plan:
          this.config().payer === 'plan' ||
          (provider === 'claude' && (await Plans.preferredClaudePlan(this.env))),
        provider,
      }),
      ...reported,
    }
  }

  private installed(row: Ledger.Attempt): Installed.Kind | undefined {
    const provider = this.agentOf(row).provider
    return Installed.is(provider) ? provider : undefined
  }

  private async modelToken(row: Ledger.Attempt): Promise<string> {
    const key = await crypto.subtle.importKey(
      'raw',
      Bytes.fromText(this.meta()!.runnerToken) as Uint8Array<ArrayBuffer>,
      { hash: 'SHA-256', name: 'HMAC' },
      false,
      ['sign'],
    )
    const mac = await crypto.subtle.sign(
      'HMAC',
      key,
      Bytes.fromText('model ' + row.id + ' ' + row.claim) as Uint8Array<ArrayBuffer>,
    )
    return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('')
  }

  private metered(row: Ledger.Attempt): Atif.Usage {
    return Proxy.metered(
      Config.wireProvider(this.agentOf(row)),
      this.sql
        .all(
          'SELECT path, status, usage, again FROM model_requests WHERE attempt = ? AND claim = ? ORDER BY id',
          row.id,
          row.claims,
        )
        .map((request) => ({
          again: request['again'] === 1,
          path: request['path'] as string,
          status: request['status'] as number,
          usage: request['usage']
            ? (JSON.parse(request['usage'] as string) as Proxy.Usage)
            : undefined,
        })),
    )
  }

  private async model(
    request: Request,
    parts: readonly string[],
    search: string,
  ): Promise<Response> {
    const [id, ...rest] = parts
    const row = id ? Ledger.get(this.sql, decodeURIComponent(id)) : undefined
    const kind = row ? this.installed(row) : undefined
    const presented = Proxy.token(request.headers)
    if (
      !row ||
      !kind ||
      !row.claim ||
      row.phase !== 'run' ||
      Date.now() > (row.deadline_at ?? 0) ||
      !presented ||
      !(await same(presented, await this.modelToken(row)))
    )
      return Model.refuse(request, {
        message: 'no agent of this run is running with this token',
        status: 401,
      })
    const provider = Installed.provider(kind, this.agentOf(row).api)
    if (
      Installed.releases[kind].source === 'runtime' &&
      request.method === 'GET' &&
      rest.join('/') === 'models'
    )
      return Response.json({ data: [{ id: this.agentOf(row).model, object: 'model' }] })
    const path = Proxy.route(provider, rest.join('/'))
    if (!path)
      return Model.refuse(request, {
        message: 'the run forwards no ' + rest.join('/'),
        status: 404,
      })
    if (request.method !== 'POST')
      return Model.refuse(request, {
        message: 'the run forwards POST requests only',
        status: 405,
      })
    let forwarded = request
    if (Proxy.generates(provider, path)) {
      let body = await request.text()
      let value: Record<string, unknown> | undefined
      try {
        const parsed = JSON.parse(body) as unknown
        if (typeof parsed === 'object' && parsed !== null) value = parsed as Record<string, unknown>
      } catch {}
      const model = this.agentOf(row).model
      if (value && !Fallback.served({ model, provider }).includes(value['model'] as string)) {
        this.record({
          attempt: row.id,
          claim: row.claims,
          listed: false,
          outcome: { at: Date.now(), ms: 0, refusal: 'model', status: 400 },
          path,
          provider,
        })
        return Response.json(
          {
            error: {
              message: Fallback.refusal(value['model']),
              type: 'invalid_request_error',
            },
          },
          { status: 400 },
        )
      }
      const webBlocklist = this.config().webBlocklist
      if (
        value &&
        webBlocklist &&
        ((provider === 'claude' && Blocklist.searches(value)) ||
          (provider === 'codex' && Blocklist.codexSearches(value)))
      ) {
        const filtered =
          provider === 'claude'
            ? Blocklist.anthropic(value, webBlocklist)
            : Blocklist.codex(value, webBlocklist)
        if ('refusal' in filtered) {
          this.record({
            attempt: row.id,
            claim: row.claims,
            listed: false,
            outcome: { at: Date.now(), ms: 0, refusal: 'model', status: 400 },
            path,
            provider,
          })
          return Response.json(
            { error: { message: filtered.refusal, type: 'invalid_request_error' } },
            { status: 400 },
          )
        }
        value = filtered.body
        body = JSON.stringify(value)
      }
      const limit = Number(this.env.NANOEVAL_REPLY_LIMIT ?? 0)
      if (value && path === 'responses' && limit > 0 && !value['max_output_tokens']) {
        value['max_output_tokens'] = limit
        body = JSON.stringify(value)
      }
      forwarded = new Request(request.url, {
        body,
        headers: request.headers,
        method: request.method,
      })
    }
    return Model.forward(this.env, {
      hooks: {
        admit: async (waitedMs) => this.admit({ attempt: row.id, claim: row.claims, waitedMs }),
        limited: (limited) => this.limited({ attempt: row.id, claim: row.claims, limited }),
        pace: () => this.pace({ attempt: row.id, claim: row.claims, path }),
        refused: async (refused) => this.refuse(refused),
        release: (flight) => void this.sql.run('DELETE FROM model_flights WHERE id = ?', flight),
        settle: (outcome) =>
          this.record({
            attempt: row.id,
            claim: row.claims,
            listed: false,
            outcome,
            path,
            provider,
          }),
      },
      path,
      ...(this.config().payer === 'plan' ? { plan: true } : {}),
      provider,
      request: forwarded,
      search,
      sessionKey: row.session ?? this.meta()!.id + '-' + row.id,
    })
  }

  private async within(work: Promise<unknown>): Promise<void> {
    const ended = work.catch(() => {})
    this.ctx.waitUntil(ended)
    await Promise.race([
      ended,
      new Promise((resolve) => setTimeout(resolve, Number(this.env.TICK_MS))),
    ])
  }

  private halt(session: string, env = this.sessions()): Promise<void> {
    return this.within(Harness.cancel(env, session, requestId))
  }

  private remove(session: string, env = this.sessions()): Promise<void> {
    return this.within(Harness.remove(env, session))
  }

  private judgeSessions(row: Ledger.Attempt): string[] {
    const request = this.textArtifact(row.id, judgeRequest)
    return request && row.session
      ? Judge.parse(request).map((_, index) => row.session + '-judge-' + index)
      : []
  }

  private async kept<T>(row: Ledger.Attempt, read: Promise<T>): Promise<T> {
    try {
      return await read
    } catch (error) {
      if (!(error instanceof Harness.LostError)) throw error
      return this.forgotten(row, { cause: 'no longer has its turn', said: error.message })
    }
  }

  private async forgotten(
    row: Ledger.Attempt,
    lost: { cause: string; said: string },
  ): Promise<never> {
    const gone = Claim.gone
    const { cause, said } = lost
    if (!Ledger.held(this.sql, { claim: row.claim!, id: row.id })) throw new Refusal(410, gone)
    Ledger.explain(this.sql, { claim: row.claim!, error: said })
    Timeline.add(this.sql, { at: Date.now(), attempt: row.id, name: 'attempt.forgotten' })
    await this.lose(
      row,
      'forgotten',
      row.claims < this.config().limits.claims
        ? undefined
        : 'the attempt was claimed ' +
            row.claims +
            ' times, the limit of the run, and the session of its last claim ' +
            cause +
            ': ' +
            said,
    )
    throw new Refusal(410, gone + ': ' + said)
  }

  private async lose(
    row: Ledger.Attempt,
    ending: 'expired' | 'forgotten' | 'released' | 'retried',
    final?: string,
  ): Promise<void> {
    const config = this.config()
    const submitted = this.submitted(row)
    const installed = this.installed(row) !== undefined
    const branches = row.session && !installed ? this.branchSessions(row) : []
    const verifiers = row.session ? this.verifierSessions(row) : []
    const judges = row.session ? this.judgeSessions(row) : []
    const claimLimit =
      final !== undefined
        ? 0
        : config.limits.claims <= 1
          ? config.limits.claims
          : ending === 'expired' || ending === 'released'
            ? Math.max(config.limits.claims * 4, 12)
            : config.limits.claims
    const requeued = Ledger.requeue(this.sql, {
      claim: row.claim,
      ending,
      id: row.id,
      limit: claimLimit,
      now: Date.now(),
      ...(row.session && installed && ['judge', 'run', 'verify'].includes(row.phase)
        ? { usage: JSON.stringify(this.metered(row)) }
        : {}),
    })
    if (requeued === 'stale') return
    this.wake(row.id)
    if (requeued === 'requeued') {
      this.sql.run('DELETE FROM artifacts WHERE attempt = ?', row.id)
      this.sql.run('DELETE FROM binary_artifacts WHERE attempt = ?', row.id)
      this.wake()
    }
    for (const name of [...branches, ...verifiers, ...judges]) {
      this.cursors.delete(name)
      this.evidenced.delete(name)
      this.warmed.delete(name)
      this.clearAskDeadlines(name)
    }
    if (submitted && row.phase === 'run')
      for (const name of [...branches, ...verifiers]) await this.halt(name, this.sessions(row))
    if (submitted && row.claim) {
      const usage = await Promise.race([
        Promise.all(
          branches.map((name) => Harness.events(this.sessions(row), name, requestId)),
        ).then(
          (all) => {
            const requested = Timeline.modelRequest(all[0]!)
            if (requested !== undefined)
              Timeline.add(this.sql, { at: requested, attempt: row.id, name: 'attempt.model' })
            const usages = all.map((events) => Atif.usage(events))
            return JSON.stringify(usages.length === 1 ? usages[0]! : Atif.sum(usages))
          },
          () => undefined,
        ),
        new Promise<undefined>((resolve) =>
          setTimeout(() => resolve(undefined), Number(this.env.TICK_MS)),
        ),
      ])
      const fallback = !usage ? this.metered(row) : undefined
      const recorded =
        usage ?? (fallback && fallback.modelCalls > 0 ? JSON.stringify(fallback) : undefined)
      if (recorded) Ledger.spend(this.sql, { claim: row.claim, usage: recorded })
    }
    for (const name of judges) await this.remove(name, this.env)
    if (row.phase !== 'claimed' && !installed)
      for (const name of [...branches, ...verifiers]) await this.remove(name, this.sessions(row))
    if (requeued === 'requeued') return
    const current = Ledger.get(this.sql, row.id)
    if (current && current.phase !== 'done')
      await this.complete(current, {
        collect: false,
        failure: {
          at: Date.now(),
          kind: 'environment',
          message:
            final ??
            'the attempt lost its runner ' +
              row.claims +
              ' times, the limit of the run: the lease of runner ' +
              row.runner +
              (ending === 'expired' ? ' expired' : ' was released') +
              ' in the ' +
              row.phase +
              ' phase',
        },
        reward: null,
      })
  }

  private async cancelAll(): Promise<void> {
    for (const listed of this.rows()) {
      for (;;) {
        const row = Ledger.get(this.sql, listed.id)!
        if (row.phase === 'done') break
        if (row.session && row.phase === 'run' && this.submitted(row))
          for (const name of [...this.branchSessions(row), ...this.verifierSessions(row)])
            await this.halt(name, this.sessions(row))
        const ended = await this.complete(row, {
          ending: 'cancelled',
          failure: { at: Date.now(), kind: 'cancelled', message: 'the run was cancelled' },
          reward: null,
        })
        if (ended) break
      }
    }
  }

  private async watch(): Promise<void> {
    const config = this.config()
    const now = Date.now()
    for (const runner of this.runners()) {
      const life = ['lost', 'ready', 'starting'].includes(runner.state)
        ? this.life(runner)
        : undefined
      if (life && now >= life.endsAt) {
        const lived = Math.floor((life.endsAt - life.startedAt) / 1000)
        const planned = this.life(runner, { planned: true })
        for (const row of this.rows()) {
          if (!Ledger.active(row) || row.runner !== runner.id) continue
          const seconds = Config.rowSec(config.limits, this.task(row.task))
          Ledger.explain(this.sql, {
            claim: row.claim!,
            error: 'the sandbox of runner ' + runner.id + ' ended after its ' + lived + ' s',
          })
          await this.lose(
            row,
            'expired',
            planned && Admission.outlives(planned, seconds)
              ? 'the sandbox of runner ' +
                  runner.id +
                  ' ended after its ' +
                  lived +
                  ' s with the attempt in the ' +
                  row.phase +
                  ' phase: the timeouts of the row allow ' +
                  seconds +
                  ' s, more than that sandbox lives, so it had the whole of it and is not claimed again'
              : undefined,
          )
        }
        this.update('runners', runner.id, {
          error: 'the sandbox of the runner ended',
          state: 'left',
        })
        continue
      }
      if (life && runner.state === 'ready' && runner.drained === null) this.drain(runner, now)
      if (runner.state === 'ready' && now - runner.seen_at > config.limits.leaseSec * 1000)
        this.update('runners', runner.id, {
          error: 'the runner stopped answering',
          state: 'lost',
        })
      if (
        runner.state === 'starting' &&
        runner.sandbox === null &&
        now - runner.registered_at > config.limits.setupSec * 1000
      )
        this.update('runners', runner.id, { error: 'the runner never reported', state: 'lost' })
    }
  }

  private async advanceSandboxes(provider: Sandbox.Provider): Promise<void> {
    const config = this.config()
    for (const { id } of this.sandboxes()) {
      const row = this.sandboxes().find((candidate) => candidate.id === id)!
      if (row.state === 'creating' && !this.creating.has(row.id)) {
        this.update('sandboxes', row.id, {
          error:
            'the orchestrator restarted while creating this sandbox; its outcome is unknown and it was not retried',
          state: 'unknown',
        })
        continue
      }
      if (!['ending', 'ready', 'starting'].includes(row.state)) continue
      const runner = this.runners().find((candidate) => candidate.id === row.runner)
      let started = false
      try {
        if (!runner) throw new Error('the sandbox has no runner')
        started =
          row.state === 'starting' &&
          runner.capabilities !== null &&
          ['left', 'ready', 'refused'].includes(runner.state)
        if (started) {
          this.update('sandboxes', row.id, { capabilities: runner.capabilities, state: 'ready' })
          this.setOpening(undefined)
        }
        const holds = this.rows().some((held) => Ledger.active(held) && held.runner === runner.id)
        const silent =
          runner.state === 'lost' &&
          (!holds ||
            provider.name !== 'local' ||
            Date.now() - runner.seen_at > config.limits.setupSec * 1000)
        if ((runner.state === 'refused' && !holds) || silent)
          throw new Error(runner.error ?? 'the runner of the sandbox stopped')
        if (row.state !== 'starting' || started) continue
        if (Date.now() - row.created_at > config.limits.setupSec * 1000) {
          const handle = JSON.parse(row.handle!) as Sandbox.Handle
          const log = await provider
            .connect(handle)
            .exec('tail -c 2000 ' + Sandbox.quote(handle.home + '/runner.log'))
            .then(
              (output) => output.stdout,
              () => '',
            )
          throw new Error(
            'the runner did not start within ' + config.limits.setupSec + ' s: ' + log,
          )
        }
      } catch (error) {
        await this.failSandbox(
          provider,
          row,
          message(error),
          row.state === 'starting' && !started ? { passing: false } : undefined,
        )
      }
    }
  }

  private setOpening(opening: Opening.Failed | undefined): void {
    const { opening: before, ...rest } = this.meta()!
    if (opening || before) this.setMeta(opening ? { ...rest, opening } : rest)
  }

  private async failSandbox(
    provider: Sandbox.Provider,
    row: SandboxRow,
    error: string,
    unopened?: { fatal?: boolean; passing: boolean; retryAfterSec?: number },
  ): Promise<void> {
    this.fail(row, error, unopened)
    await this.discard(provider, { ...row, error })
  }

  private fail(
    row: SandboxRow,
    error: string,
    unopened?: { fatal?: boolean; passing: boolean; retryAfterSec?: number },
  ): void {
    this.update('sandboxes', row.id, { error, state: 'failed' })
    if (row.runner !== null) {
      const runner = this.runners().find((candidate) => candidate.id === row.runner)
      if (runner && (runner.state === 'ready' || runner.state === 'starting'))
        this.update('runners', runner.id, { error, state: 'lost' })
    }
    if (unopened)
      this.setOpening(
        Opening.failed(this.meta()!.opening, {
          askedAt: row.created_at,
          at: Date.now(),
          message: error,
          ...unopened,
        }),
      )
  }

  private async discard(provider: Sandbox.Provider, row: SandboxRow): Promise<void> {
    if (row.handle) {
      const handle = JSON.parse(row.handle) as Sandbox.Handle
      await this.renewing(provider, () => provider.kill(handle).catch(() => {}))
    }
    await this.forget(row, row.error ?? undefined)
  }

  private async forget(row: Pick<SandboxRow, 'member'>, error?: string): Promise<void> {
    if (row.member === null) return
    await PoolObject.call(this.env, {
      action: 'drop',
      body: { ...(error === undefined ? {} : { error }), id: row.member, run: this.meta()!.id },
      location: this.meta()!.location,
    }).catch(() => {})
  }

  private ahead(runner: number): Protocol.Ahead[] {
    const found = new Map<string, Protocol.Ahead>()
    const config = this.config()
    const capabilities = this.known(runner).capabilities
    const reported: Pick<Sandbox.Capabilities, 'cpus' | 'slots'> = capabilities
      ? (JSON.parse(capabilities) as Sandbox.Capabilities)
      : { cpus: 0 }
    const slots = config.sandbox.slots ?? reported.slots ?? reported.cpus
    for (const row of Ledger.queue(this.sql, (task) =>
      Config.rowSec(config.limits, this.task(task)),
    )) {
      if (found.size >= slots) break
      const task = this.task(row.task)
      for (const environment of [task.environment, task.verifier.separate?.environment])
        if (environment?.kind === 'disk') found.set(environment.disk.digest, environment)
    }
    return [...found.values()]
  }

  private runnerConfig(runner: number, pool?: Protocol.Standing): Config.Runner {
    const meta = this.meta()!
    const config = this.config()
    const ahead = this.ahead(runner)
    const record = this.known(runner)
    const life = this.life(record)
    const opened = record.sandbox === null ? undefined : config.sandbox.opened
    return {
      ...(ahead.length ? { ahead } : {}),
      backend: record.backend ?? this.sandboxBackend(),
      disks: opened ? Config.disks(config.sandbox.provider) : config.sandbox.disks,
      ...(life ? { endsAt: life.endsAt } : {}),
      ...(config.sandbox.freeDiskMb === undefined ? {} : { freeDiskMb: config.sandbox.freeDiskMb }),
      ...(config.sandbox.cpusPerThread === undefined
        ? {}
        : { cpusPerThread: config.sandbox.cpusPerThread }),
      ...(config.sandbox.isolate ? { isolate: true as const } : {}),
      leaseSec: config.limits.leaseSec,
      limits: {
        attachSec: config.limits.attachSec,
        setupSec: config.limits.setupSec,
        stepRetries: config.limits.stepRetries,
      },
      ...(config.sandbox.memoryMb === undefined ? {} : { memoryMb: config.sandbox.memoryMb }),
      network: config.sandbox.network,
      oracle: Config.oracle(config) !== undefined,
      pollMs: config.sandbox.pollMs,
      ...(pool ? { pool } : {}),
      protocol: Protocol.version,
      run: meta.id,
      runner,
      ...(config.sandbox.slots === undefined ? {} : { slots: config.sandbox.slots }),
      token: meta.runnerToken,
      url: this.address(runner),
      ...(config.sandbox.packageArchive ? { packageArchive: true as const } : {}),
      ...(config.sandbox.verifierCache ? { verifierCache: true as const } : {}),
      ...(opened?.cpuOvercommit ? { cpuOvercommit: true as const } : {}),
      ...(opened?.cpusPerThread === undefined ? {} : { cpusPerThread: opened.cpusPerThread }),
      ...(opened?.memoryMb === undefined ? {} : { memoryMb: opened.memoryMb }),
      ...(opened?.memoryOvercommit ? { memoryOvercommit: true as const } : {}),
      ...(opened?.slots === undefined ? {} : { slots: opened.slots }),
    }
  }

  private backend(runner: number): string {
    const record = this.runners().find((candidate) => candidate.id === runner)
    const chosen = record?.capabilities
      ? (JSON.parse(record.capabilities) as Sandbox.Capabilities).backend
      : undefined
    return chosen && chosen !== 'none' ? chosen : this.sandboxBackend()
  }

  private address(runner: number | null): string {
    const record = runner === null ? undefined : this.runners().find((row) => row.id === runner)
    return record?.url ?? this.meta()!.publicUrl
  }

  private register(sandbox: number | null): number {
    const now = Date.now()
    const opened = sandbox === null ? undefined : this.config().sandbox.opened
    this.sql.run(
      'INSERT INTO runners (sandbox, state, registered_at, seen_at, backend, url) VALUES (?, ?, ?, ?, ?, ?)',
      sandbox,
      'starting',
      now,
      now,
      opened?.backend ?? null,
      opened?.url ?? null,
    )
    return this.sql.all('SELECT MAX(id) AS id FROM runners')[0]!['id'] as number
  }

  private async scale(body: Protocol.Scale): Promise<Protocol.Scaled> {
    const meta = this.meta()!
    const config = this.config()
    if (meta.finishedAt !== null || meta.cancelled) throw new Refusal(409, 'the run has ended')
    const scaled = Config.scaled(config, body)
    if (config.sandbox.max > 0 && config.sandbox.provider !== scaled.provider)
      throw new Refusal(
        409,
        'the run opens sandboxes of the ' +
          config.sandbox.provider +
          ' provider, and is scaled on that provider only',
      )
    if (scaled.provider === 'e2b') {
      const refused = Payment.refusal(this.env)
      if (refused) throw new Refusal(400, refused)
    }
    if (scaled.provider === 'gateway' && !this.env.TEMPO_KEY)
      throw new Refusal(400, 'the gateway provider needs TEMPO_KEY')
    const spent = this.spent()
    const left = await this.readWallet(scaled.provider)
    if (left !== undefined && scaled.budgetUsd - spent > left)
      throw new Refusal(
        400,
        Payment.overLimit({ askedUsd: scaled.budgetUsd - spent, leftUsd: left }),
      )
    if (scaled.budgetUsd < spent)
      throw new Refusal(
        400,
        'the run has spent $' + spent.toFixed(6) + ' on sandboxes, more than the budget asked',
      )
    let runtime = config.sandbox.runtime
    if (body.runtime !== undefined) {
      const head = this.env.BLOBS ? await this.env.BLOBS.head(body.runtime) : null
      if (!head)
        throw new Refusal(
          400,
          'the Worker holds no blob ' + body.runtime + ': nanoeval runtime --publish puts it there',
        )
      runtime = { bytes: head.size, digest: body.runtime }
    }
    if (!runtime && scaled.provider === 'e2b')
      throw new Refusal(
        400,
        'a sandbox starts its runner from a runtime archive: name one with --runtime-blob, which nanoeval runtime --publish prints',
      )
    const origin = new URL(scaled.opened.url ?? meta.publicUrl)
    if (scaled.provider === 'e2b' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname))
      throw new Refusal(
        400,
        'a sandbox cannot reach the Worker at ' +
          origin.origin +
          ': name the address it reaches the Worker at with --runner-url',
      )
    if (scaled.provider === 'e2b') {
      try {
        await Bootstrap.reachable(origin.origin, { timeoutMs: config.limits.attachSec * 1000 })
      } catch (error) {
        throw new Refusal(400, message(error))
      }
    }
    const longest = scaled.provider === 'e2b' ? E2b.maxLifetimeSec : Gateway.maxLifetimeSec
    if (scaled.timeoutSec !== undefined && scaled.timeoutSec > longest)
      throw new Refusal(
        400,
        'the ' + scaled.provider + ' provider keeps a sandbox for at most ' + longest + ' s',
      )
    const { templates: _templates, ...kept } = config.sandbox
    const sandbox = {
      ...kept,
      ...(scaled.leaseSec === undefined ? {} : { leaseSec: scaled.leaseSec }),
      max: scaled.max ?? Math.max(1, this.rows().filter((row) => row.phase !== 'done').length),
      opened: scaled.opened,
      provider: scaled.provider,
      ...(runtime ? { runtime } : {}),
      ...(scaled.template === undefined ? {} : { template: scaled.template }),
      ...(scaled.templates ? { templates: scaled.templates } : {}),
    }
    const open = this.rows()
      .filter((row) => row.phase !== 'done')
      .map((row) => Config.bounded(config.limits, this.task(row.task)))
    const timeoutSec =
      scaled.timeoutSec ??
      Math.min(
        Config.lifetimeSec(
          { limits: config.limits, sandbox: { ...sandbox, slots: scaled.opened.slots } },
          open,
        ),
        longest,
      )
    const leaseSec =
      scaled.leaseSec ??
      (scaled.provider === 'e2b'
        ? Config.leaseFor({
            lifetimeSec: timeoutSec,
            maxSec: E2b.maxTimeoutSec,
            noticeSec: config.limits.leaseSec,
          })
        : undefined)
    const next = {
      ...config,
      budget: { ...config.budget, sandboxUsd: scaled.budgetUsd },
      sandbox: { ...sandbox, ...(leaseSec === undefined ? {} : { leaseSec }), timeoutSec },
    }
    Config.parse(next)
    this.sql.run(
      'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)',
      'config',
      JSON.stringify(next),
    )
    const {
      budgetCapped: _capped,
      opening: _opening,
      restranded: _,
      strandedAt: __,
      ...rest
    } = this.meta()!
    this.setMeta(rest)
    Timeline.add(this.sql, { at: Date.now(), name: 'run.scaled' })
    return {
      budgetUsd: scaled.budgetUsd,
      ...(left === undefined ? {} : { keyUsd: left }),
      max: sandbox.max,
      provider: scaled.provider,
      spentUsd: spent,
      timeoutSec,
      waiting: this.rows().filter((row) => row.phase === 'unclaimed').length,
    }
  }

  private attach(body: Protocol.Attach): Config.Runner {
    const left = body?.leftSec
    if (left !== undefined && !(typeof left === 'number' && Number.isFinite(left) && left > 0))
      throw new Refusal(400, 'leftSec is the seconds the machine of the runner still lives')
    const url = body?.url
    if (url !== undefined && !(typeof url === 'string' && /^https?:\/\/[^/]+$/.test(url)))
      throw new Refusal(
        400,
        'url is the origin, http or https, at which the runner reaches the run',
      )
    const runtime = body?.runtime
    if (runtime !== undefined && !(typeof runtime === 'string' && /^[0-9a-f]{64}$/.test(runtime)))
      throw new Refusal(400, 'runtime is the SHA-256 of the archive the runner starts from')
    const backend = body?.backend
    if (backend !== undefined && backend !== 'krun' && backend !== 'ns')
      throw new Refusal(400, 'backend is krun or ns, the slots the runner boots disks in')
    const runner = this.register(null)
    if (left !== undefined)
      this.update('runners', runner, { ends_at: Date.now() + Math.floor(left * 1000) })
    if (backend !== undefined) this.update('runners', runner, { backend })
    if (runtime !== undefined) this.update('runners', runner, { runtime })
    if (url !== undefined) this.update('runners', runner, { url })
    return this.runnerConfig(runner)
  }

  private recordBudgetCap(reason: string): void {
    const limitUsd = this.config().budget.sandboxUsd
    const meta = this.meta()!
    if (meta.budgetCapped?.limitUsd !== limitUsd || meta.budgetCapped.message !== reason)
      this.setMeta({ ...meta, budgetCapped: { at: Date.now(), limitUsd, message: reason } })
    this.unplanned([reason])
  }

  private async preflightE2b(): Promise<boolean> {
    const config = this.config()
    if (config.sandbox.provider !== 'e2b') return true
    const origin = new URL(config.sandbox.opened?.url ?? this.meta()!.publicUrl)
    if (['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) return true
    try {
      await Bootstrap.reachable(origin.origin, { timeoutMs: config.limits.attachSec * 1000 })
      return true
    } catch (error) {
      const text = message(error)
      this.setOpening(
        Opening.failed(this.meta()!.opening, {
          at: Date.now(),
          fatal: Opening.fatal(error),
          message: text,
          passing: false,
        }),
      )
      this.unplanned([text])
      return false
    }
  }

  private async open(provider: Sandbox.Provider, template?: string): Promise<void> {
    const meta = this.meta()!
    const config = this.config()
    const chosen =
      template ??
      config.sandbox.template ??
      (config.sandbox.provider === 'e2b' ? E2b.defaultTemplate : undefined)
    const estimate = this.openEstimateUsd(chosen)
    let hold: Budget.Reservation | undefined
    if (estimate > 0) {
      try {
        hold = this.sandboxBudget().reserve(estimate, 'sandbox.create')
      } catch (error) {
        if (Budget.isExceeded(error)) {
          this.recordBudgetCap(message(error))
          return
        }
        throw error
      }
    }
    const asked = Date.now()
    this.sql.run(
      'INSERT INTO sandboxes (state, created_at, template) VALUES (?, ?, ?)',
      'creating',
      asked,
      chosen ?? null,
    )
    const id = this.sql.all('SELECT MAX(id) AS id FROM sandboxes')[0]!['id'] as number
    this.creating.add(id)
    const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const at = Date.now()
      try {
        return await work()
      } finally {
        Timeline.add(this.sql, { at, ms: Date.now() - at, name, sandbox: id })
      }
    }
    try {
      const opener = hold
        ? this.provider({ budget: hold.budget, ...(chosen ? { template: chosen } : {}) })
        : provider
      let created: Sandbox.Created
      try {
        created = await timed('sandbox.create', () =>
          opener.create({
            ...(config.sandbox.leaseSec === undefined ? {} : { leaseSec: config.sandbox.leaseSec }),
            metadata: { nanoeval_run: meta.id, nanoeval_sandbox: String(id) },
            template: template ?? config.sandbox.template,
            timeoutSec: config.sandbox.timeoutSec!,
          }),
        )
      } finally {
        hold?.release()
        hold = undefined
      }
      const handle = created.handle
      const expiresAt =
        created.expiresAt === null
          ? null
          : Math.min(created.expiresAt, asked + config.sandbox.timeoutSec! * 1000)
      const runner = this.register(id)
      this.update('sandboxes', id, {
        expires_at: expiresAt,
        handle: JSON.stringify(handle),
        paid_until: created.paidUntil ?? null,
        runner,
      })
      const pool = config.sandbox.warm
        ? await PoolObject.call<Protocol.Standing>(this.env, {
            action: 'enroll',
            body: {
              expiresAt,
              handle,
              idleSec: config.sandbox.warm.idleSec,
              ...(config.sandbox.leaseSec === undefined
                ? {}
                : { leaseSec: config.sandbox.leaseSec }),
              noticeSec: config.limits.leaseSec,
              paidUntil: created.paidUntil ?? null,
              run: meta.id,
              spec: { ...Members.wanted(config.sandbox), backend: this.sandboxBackend() },
              usd: config.sandbox.warm.usd,
            },
            location: meta.location,
          })
        : undefined
      if (pool) this.update('sandboxes', id, { member: pool.member })
      const sandbox = provider.connect(handle)
      const settings = JSON.stringify(this.runnerConfig(runner, pool))
      await this.renewing(provider, async () => {
        if (config.sandbox.runtime) {
          const runtime = config.sandbox.runtime
          await timed('sandbox.exec', () =>
            Sandbox.run(
              sandbox,
              Bootstrap.script({
                config: settings,
                home: handle.home,
                run: meta.id,
                runtime,
                token: meta.runnerToken,
                url: this.address(runner),
              }),
            ),
          )
        } else {
          const file = handle.home + '/' + Bootstrap.files.config
          await timed('sandbox.write', () => sandbox.write(file, Bytes.fromText(settings)))
          await timed('sandbox.exec', () =>
            Sandbox.run(sandbox, 'nanoeval runner --detach --config ' + Sandbox.quote(file)),
          )
        }
      })
      if (this.sandboxes().find((candidate) => candidate.id === id)!.state === 'creating')
        this.update('sandboxes', id, { state: 'starting' })
    } catch (error) {
      const row = this.sandboxes().find((candidate) => candidate.id === id)!
      if (['creating', 'ending', 'starting'].includes(row.state) && over(row)) {
        await this.expire(provider, row)
        this.setOpening(
          Opening.failed(this.meta()!.opening, {
            at: Date.now(),
            message: 'its lease ended while its runner started',
            passing: true,
          }),
        )
      } else if (row.state !== 'failed') {
        if (row.handle === null && Budget.isExceeded(error)) {
          const text = message(error)
          this.fail(row, text)
          this.recordBudgetCap(text)
        } else {
          const retryAfterSec = Opening.retryAfterSec(error)
          const fatal = Opening.fatal(error)
          await this.failSandbox(provider, row, message(error), {
            ...(fatal ? { fatal: true } : {}),
            passing: !fatal && row.handle === null && Opening.passing(error),
            ...(row.handle === null && retryAfterSec !== undefined ? { retryAfterSec } : {}),
          })
        }
      }
    } finally {
      hold?.release()
      this.creating.delete(id)
    }
  }

  private async enforce(): Promise<void> {
    const config = this.config()
    if (!this.rows().some((row) => row.phase === 'unclaimed')) return this.unmark()
    if (await this.overBudget()) return
    await this.strand()
    const unclaimed = this.rows().filter(
      (row) => row.phase === 'unclaimed' && !this.isWorkspace(row),
    )
    if (!unclaimed.length || config.sandbox.freeDiskMb === undefined) return

    const reports = this.runners()
      .filter((runner) => runner.state === 'ready')
      .map((runner) => (runner.report ? (JSON.parse(runner.report) as Protocol.Report) : undefined))
    const starved = reports.length > 0 && reports.every((report) => report?.starved)
    const meta = this.meta()!
    if (starved !== (meta.starvedAt !== undefined)) {
      const { starvedAt: _, ...rest } = meta
      this.setMeta(starved ? { ...rest, starvedAt: Date.now() } : rest)
    }
    if (!starved || Date.now() - (meta.starvedAt ?? Date.now()) <= config.limits.setupSec * 1000)
      return
    for (const row of unclaimed)
      await this.complete(row, {
        failure: {
          at: Date.now(),
          kind: 'environment',
          message:
            'the sandbox has ' +
            Math.max(...reports.map((report) => report?.freeDiskMb ?? 0)) +
            ' MB of free disk with no attempt running, and the run has required ' +
            config.sandbox.freeDiskMb +
            ' MB for ' +
            config.limits.setupSec +
            ' s',
        },
        reward: null,
      })
  }

  private unmark(): void {
    const { restranded, starvedAt, strandedAt, strandedPausedAt, ...rest } = this.meta()!
    if (
      restranded ||
      starvedAt !== undefined ||
      strandedAt !== undefined ||
      strandedPausedAt !== undefined
    )
      this.setMeta(rest)
  }

  private async strand(): Promise<void> {
    const config = this.config()
    const now = Date.now()
    const currentMeta = this.meta()!
    const forget = () => {
      const { restranded, strandedAt, strandedPausedAt, ...rest } = this.meta()!
      if (strandedAt !== undefined || strandedPausedAt !== undefined || restranded)
        this.setMeta(rest)
    }
    if (currentMeta.paused || currentMeta.draining) {
      if (currentMeta.strandedAt !== undefined && currentMeta.strandedPausedAt === undefined)
        this.setMeta({ ...currentMeta, strandedPausedAt: now })
      return
    }
    if (currentMeta.strandedPausedAt !== undefined) {
      const { strandedPausedAt, ...rest } = currentMeta
      const shifted =
        rest.strandedAt !== undefined
          ? rest.strandedAt + Math.max(0, now - strandedPausedAt)
          : undefined
      this.setMeta({ ...rest, ...(shifted === undefined ? {} : { strandedAt: shifted }) })
    }
    if (config.sandbox.max > 0 || !this.runners().length) return forget()
    const able = this.runners()
      .filter(
        (runner) =>
          (runner.state === 'ready' || runner.state === 'starting') && runner.drained === null,
      )
      .map((runner) => this.fitting(runner, now))
    const stranded = this.rows().filter(
      (row) => row.phase === 'unclaimed' && !able.some((fits) => fits(row.task)),
    )
    if (!stranded.length) return forget()
    const since = this.meta()!.strandedAt
    if (since === undefined) {
      Timeline.add(this.sql, { at: now, name: 'run.stranded' })
      return this.setMeta({ ...this.meta()!, strandedAt: now })
    }
    if (now - since <= config.limits.setupSec * 1000) return
    if (!this.meta()!.restranded) {
      Timeline.add(this.sql, { at: now, name: 'run.restranded' })
      return this.setMeta({ ...this.meta()!, restranded: true, strandedAt: now })
    }
    for (const row of stranded)
      await this.complete(row, {
        failure: {
          at: now,
          kind: 'unscheduled',
          message:
            Result.unscheduledPrefix +
            config.limits.setupSec +
            ' s: ' +
            (able.length
              ? 'its timeouts allow ' +
                Config.rowSec(config.limits, this.task(row.task)) +
                ' s, and the sandbox of every runner that is left ends sooner'
              : 'the run has no runner, and opens no sandbox itself'),
        },
        reward: null,
      })
    forget()
  }

  private async overBudget(): Promise<boolean> {
    const config = this.config()
    const refused = this.meta()!.refused
    if (refused && !refused.plan && Date.now() - refused.at <= config.limits.setupSec * 1000)
      return true
    if (
      !refused &&
      (config.budget.modelUsd === undefined || this.modelSpent() < config.budget.modelUsd)
    )
      return false
    for (const row of this.rows().filter((candidate) => candidate.phase === 'unclaimed'))
      await this.complete(row, {
        failure: {
          at: Date.now(),
          kind: refused?.plan ? 'environment' : 'budget',
          message: refused?.plan
            ? 'no row is started after a model request that the plan could not pay for: ' +
              refused.message
            : refused
              ? 'the payment for a model request was refused for ' +
                config.limits.setupSec +
                ' s, and no row is started after that: ' +
                refused.message
              : 'the model budget of $' + config.budget.modelUsd + ' is spent',
        },
        reward: null,
      })
    return true
  }

  private async grow(provider: Sandbox.Provider): Promise<void> {
    const config = this.config()
    const now = Date.now()
    const unclaimed = this.rows().filter((row) => row.phase === 'unclaimed')
    const lapsed = Ledger.expired(this.sql, now)
    const sandboxes = this.sandboxes()
    const live = sandboxes.filter((sandbox) =>
      ['creating', 'ready', 'starting'].includes(sandbox.state),
    )
    const ending = new Set(
      sandboxes.filter((sandbox) => sandbox.state === 'ending').map((sandbox) => sandbox.runner),
    )
    const drained = new Set(
      this.runners()
        .filter((runner) => runner.drained !== null)
        .map((runner) => runner.id),
    )
    const ready = this.runners().filter(
      (runner) => runner.state === 'ready' && !ending.has(runner.id) && !drained.has(runner.id),
    )
    const serving =
      ready.length > 0 ||
      live.some(
        (sandbox) =>
          sandbox.state === 'ready' ||
          sandbox.state === 'starting' ||
          (sandbox.state === 'creating' && sandbox.handle !== null),
      )
    const capped = this.meta()!.budgetCapped
    if (capped && capped.limitUsd === config.budget.sandboxUsd) {
      this.unplanned([capped.message])
      return
    }
    const known = this.meta()!.opening
    const opening = Opening.seen(known, { now, stranded: unclaimed.length > 0 && !serving })
    if (opening !== known) this.setOpening(opening)
    if (!unclaimed.length && !lapsed.length) return
    const fleet = config.sandbox.templates !== undefined
    if (!fleet && ready.some(room)) return
    const action = Opening.next(opening, { limits: config.limits, now })
    if (action === 'wait') return
    if (fleet)
      return action === 'end' ? undefined : this.fleet(provider, { live, ready, rows: unclaimed })
    if (action === 'end') {
      const last = Opening.ended(opening!, { limits: config.limits, now })
      if (last.startsWith('Budget.ExceededError')) {
        this.recordBudgetCap(last)
        return
      }
      for (const row of unclaimed)
        await this.complete(row, {
          failure: {
            at: Date.now(),
            kind: 'environment',
            message: last,
          },
          reward: null,
        })
      return
    }
    const claiming = live.filter(
      (sandbox) => sandbox.runner === null || !drained.has(sandbox.runner),
    )
    const starting = claiming.filter((sandbox) => sandbox.state !== 'ready').length
    const held = new Map<number, number>()
    for (const row of this.rows())
      if (row.runner !== null && Ledger.active(row))
        held.set(row.runner, (held.get(row.runner) ?? 0) + 1)
    const each =
      config.sandbox.opened?.slots ??
      config.sandbox.slots ??
      Math.max(
        1,
        ...live.flatMap((sandbox) =>
          sandbox.runner === null ? [] : [held.get(sandbox.runner) ?? 0],
        ),
      )
    const opened = this.opened()
    const backend = config.sandbox.opened?.backend ?? this.sandboxBackend()
    const template = this.templateOf({ template: null })
    const refusal =
      config.sandbox.provider === 'local' ? undefined : Fleet.refused(opened, backend).get(template)
    const reach = this.reachSec()
    const outlived = unclaimed
      .map((row) => Config.rowSec(config.limits, this.task(row.task)))
      .filter((seconds) => seconds > reach)
    this.unplanned([
      ...(refusal ? [this.refusedReason(template, refusal)] : []),
      ...(outlived.length ? [this.outlivedReason(outlived.length, Math.max(...outlived))] : []),
    ])
    const wanted = Math.min(
      config.sandbox.max - claiming.length,
      Math.ceil((unclaimed.length - outlived.length + lapsed.length) / each) - starting,
      Opening.room(opening, starting),
      config.sandbox.provider === 'local' ? Infinity : Fleet.room(opened, { backend, template }),
    )
    if (wanted < 1) return
    const estimate = this.openEstimateUsd(template)
    const affordable =
      estimate > 0 ? Math.floor(Math.max(0, this.uncommitted()) / estimate) : Infinity
    if (estimate > 0 && affordable < 1) {
      this.recordBudgetCap(
        'sandbox budget left ($' +
          Math.max(0, this.uncommitted()).toFixed(4) +
          ') is less than one ' +
          template +
          ' sandbox ($' +
          estimate.toFixed(4) +
          ')',
      )
      return
    }
    const openings = Math.min(wanted, affordable)
    if (await this.adopt(true)) return
    if (!(await this.preflightE2b())) return
    await Promise.all(Array.from({ length: openings }, () => this.open(provider)))
  }

  private shapes(): Fleet.Shape[] {
    const config = this.config()
    const opened = config.sandbox.opened
    const perThread =
      opened?.cpusPerThread === undefined ? Admission.cpusPerThread : opened.cpusPerThread
    return (config.sandbox.templates ?? []).map((template) => {
      const shape = E2b.shapes[template as keyof typeof E2b.shapes]
      return {
        cpus: perThread === null ? Infinity : shape.cpus * perThread,
        diskMb: shape.diskMb,
        memoryMb: opened?.memoryMb ?? Math.floor(shape.memoryMb * Admission.hostUtilization),
        slots: opened?.slots ?? shape.cpus * Admission.slotsPerThread,
        template,
        usdPerSec: E2b.usdPerSec(template),
      }
    })
  }

  private needs(rows: readonly Ledger.Attempt[]): Fleet.Need[] {
    const opened = this.config().sandbox.opened
    const diskOf = this.diskOf(this.sizes())
    const used = new Map(
      this.sql
        .all('SELECT task, cpus, memory_mb FROM task_usage')
        .map((row) => [
          row['task'] as string,
          { cpus: row['cpus'] as number, memoryMb: row['memory_mb'] as number },
        ]),
    )
    return rows.map((row) => {
      const task = this.task(row.task)
      const declared = Eval.peak(task)
      const measured = used.get(row.task)
      return {
        cpus: opened?.cpuOvercommit && measured ? measured.cpus : declared.cpus,
        diskMb: diskOf(row.task),
        memoryMb: opened?.memoryOvercommit && measured ? measured.memoryMb : declared.memoryMb,
        sec: Config.rowSec(this.config().limits, task),
        slots: Picker.slots(this.agentOf(row)),
      }
    })
  }

  private async fleet(
    provider: Sandbox.Provider,
    input: {
      live: readonly SandboxRow[]
      ready: readonly RunnerRow[]
      rows: readonly Ledger.Attempt[]
    },
  ): Promise<void> {
    const config = this.config()
    const opened = this.opened()
    const backend = config.sandbox.opened?.backend ?? this.sandboxBackend()
    const refused = Fleet.refused(opened, backend)
    const shapes = this.shapes().filter((shape) => !refused.has(shape.template))
    const { kept, outlived } = Fleet.lasting(this.needs(input.rows), this.reachSec())
    this.unplanned([
      ...[...refused].map(([template, error]) => this.refusedReason(template, error)),
      ...(outlived.length
        ? [this.outlivedReason(outlived.length, Math.max(...outlived.map((need) => need.sec)))]
        : []),
    ])
    await this.readWallet()
    const planned = Fleet.plan(kept, shapes, this.uncommitted())
    if (
      planned.unfit + outlived.length > 0 &&
      !input.ready.some((runner) => runner.sandbox === null && room(runner))
    )
      await this.adopt(true, {
        backend: this.sandboxBackend(),
        kind: 'machine',
        network: config.sandbox.network,
        provider: null,
        runtime: null,
        template: null,
      })
    const roomy = new Set(input.ready.filter(room).map((runner) => runner.id))
    const busy = (template: string) =>
      input.live.filter(
        (sandbox) =>
          (sandbox.template ?? config.sandbox.template) === template &&
          (sandbox.state !== 'ready' || (sandbox.runner !== null && roomy.has(sandbox.runner))),
      ).length
    const claiming = input.live.length
    let left = config.sandbox.max - claiming
    if (left < 1) return
    let usd = this.uncommitted()
    const leaseSec = Math.min(
      config.sandbox.leaseSec ?? config.sandbox.timeoutSec!,
      config.sandbox.timeoutSec!,
    )
    const wave: string[] = []
    let budgetShort = false
    for (const shape of [...shapes].sort((left, right) => left.usdPerSec - right.usdPerSec)) {
      const wanted = Math.min(
        (planned.sandboxes[shape.template] ?? 0) - busy(shape.template),
        Fleet.room(opened, { backend, template: shape.template }),
      )
      const rowSec = Math.min(planned.shortestSec[shape.template] ?? 0, config.sandbox.timeoutSec!)
      for (let n = 0; n < wanted && left > 0; n++) {
        const first = shape.usdPerSec * Math.max(leaseSec, rowSec) + E2b.requestUsd
        if (first > usd) {
          budgetShort = true
          break
        }
        usd -= first
        left--
        wave.push(shape.template)
      }
    }
    if (!wave.length) {
      if (budgetShort)
        this.unplanned([
          ...[...refused].map(([template, error]) => this.refusedReason(template, error)),
          ...(outlived.length
            ? [this.outlivedReason(outlived.length, Math.max(...outlived.map((need) => need.sec)))]
            : []),
          'sandbox budget left ($' +
            Math.max(0, this.uncommitted()).toFixed(4) +
            ') cannot open another sandbox',
        ])
      return
    }
    if (!(await this.preflightE2b())) return
    Timeline.add(this.sql, { at: Date.now(), name: 'fleet.wave' })
    this.ctx.waitUntil(Promise.all(wave.map((template) => this.open(provider, template))))
  }

  private uncommitted(): number {
    const budget = this.sandboxBudget()
    const key = this.meta()!.wallet
    const left = budget.remaining() - this.owed()
    return key?.remainingUsd === undefined
      ? left
      : Math.min(left, key.remainingUsd - budget.reservedUsd - this.owed())
  }

  private wanting(): boolean {
    if (!this.rows().some((row) => row.phase === 'unclaimed' && !this.isWorkspace(row)))
      return false
    return !this.runners().some((runner) => runner.state === 'ready' && room(runner))
  }

  private async reclaimExpired(now: number): Promise<void> {
    for (const row of Ledger.expired(this.sql, now)) {
      if (this.driving.has(row.id) || this.isWorkspace(row) || row.runner === Workspace.runner)
        continue
      if (this.lapses(row, now)) continue
      Ledger.explain(this.sql, {
        claim: row.claim!,
        error:
          'the lease of the attempt ran out: runner ' +
          row.runner +
          ' sent no word of it for the ' +
          this.config().limits.leaseSec +
          ' s that a lease lasts',
      })
      await this.lose(row, 'expired')
    }
  }

  private lapses(row: Ledger.Attempt, now: number): boolean {
    const runners = this.runners()
    const holder = runners.find((runner) => runner.id === row.runner)
    if (holder?.state !== 'lost' && holder?.state !== 'ready') return false
    if (now - holder.seen_at > this.config().limits.setupSec * 1000) return false
    const sandbox = this.sandboxes().find((candidate) => candidate.id === holder.sandbox)
    if (
      holder.sandbox !== null &&
      !['creating', 'ready', 'starting'].includes(sandbox?.state ?? '')
    )
      return false
    const leaseMs = this.config().limits.leaseSec * 1000
    return !runners.some(
      (runner) =>
        runner.id !== holder.id &&
        runner.state === 'ready' &&
        runner.drained === null &&
        now - runner.seen_at <= leaseMs &&
        room(runner),
    )
  }

  private async adopt(marked: boolean, wanted?: Members.Wanted): Promise<boolean> {
    const meta = this.meta()!
    const config = this.config()
    const at = Date.now()
    const unclaimed = this.rows().filter((row) => row.phase === 'unclaimed')
    const { member } = await PoolObject.call<{ member: Members.Taken | null }>(this.env, {
      action: 'take',
      body: {
        lifetimeSec: Config.lifetimeSec(
          config,
          unclaimed.map((row) => this.task(row.task)),
        ),
        run: meta.id,
        wanted: wanted ?? Members.wanted(config.sandbox),
      },
      location: meta.location,
    })
    const now = Date.now()
    if (member || marked) Timeline.add(this.sql, { at, ms: now - at, name: 'pool.take' })
    if (!member) return false
    let sandbox: number | null = null
    if (member.handle) {
      this.sql.run(
        'INSERT INTO sandboxes (state, created_at, handle, capabilities, expires_at, paid_until, member) VALUES (?, ?, ?, ?, ?, ?, ?)',
        'ready',
        now,
        JSON.stringify(member.handle),
        JSON.stringify(member.capabilities),
        member.expiresAt,
        member.paidUntil,
        member.id,
      )
      sandbox = this.sql.all('SELECT MAX(id) AS id FROM sandboxes')[0]!['id'] as number
    }
    const runner = this.register(sandbox)
    this.update('runners', runner, {
      capabilities: JSON.stringify(member.capabilities),
      state: 'ready',
    })
    if (sandbox !== null) this.update('sandboxes', sandbox, { runner })
    Timeline.add(this.sql, {
      at: now,
      name: 'sandbox.adopt',
      ...(sandbox === null ? {} : { sandbox }),
    })
    Timeline.add(this.sql, { at: now, name: 'runner.hello', runner })
    const { assigned } = await PoolObject.call<{ assigned: boolean }>(this.env, {
      action: 'assign',
      body: { config: { ...this.runnerConfig(runner), ready: true }, id: member.id, run: meta.id },
      location: meta.location,
    })
    if (assigned) {
      this.setOpening(undefined)
      return true
    }
    const error = 'the pool did not hand its runner to this run'
    this.update('runners', runner, { error, state: 'lost' })
    if (sandbox !== null) this.update('sandboxes', sandbox, { error, state: 'failed' })
    return false
  }

  private async closeIdle(provider: Sandbox.Provider): Promise<void> {
    const rows = this.rows()
    const waiting = rows.some((row) => row.phase === 'unclaimed')
    const drained = new Set(
      this.runners()
        .filter((runner) => runner.drained !== null)
        .map((runner) => runner.id),
    )
    const fleet = this.config().sandbox.templates !== undefined
    const unfit = new Set(
      this.runners()
        .filter((runner) => {
          const report = runner.report ? (JSON.parse(runner.report) as Protocol.Report) : undefined
          return fleet && report?.unfit === true
        })
        .map((runner) => runner.id),
    )
    for (const { id } of this.sandboxes()) {
      const record = this.sandboxes().find((candidate) => candidate.id === id)!
      if (record.state !== 'ready' && record.state !== 'ending') continue
      if (
        waiting &&
        !(record.runner !== null && (drained.has(record.runner) || unfit.has(record.runner)))
      )
        continue
      if (rows.some((row) => Ledger.active(row) && row.runner === record.runner)) continue
      const handle = JSON.parse(record.handle!) as Sandbox.Handle
      if (record.member !== null && record.state === 'ready') {
        const warm = this.config().sandbox.warm
        const { kept } = await PoolObject.call<{ kept: boolean }>(this.env, {
          action: 'settle',
          body: {
            ...(record.capabilities
              ? { capabilities: JSON.parse(record.capabilities) as Sandbox.Capabilities }
              : {}),
            id: record.member,
            ...(warm ? { idleSec: warm.idleSec, usd: warm.usd } : {}),
            paidUntil: record.paid_until,
            run: this.meta()!.id,
          },
          location: this.meta()!.location,
        })
        if (kept) {
          this.update('sandboxes', record.id, { state: 'kept' })
          if (record.runner !== null) this.update('runners', record.runner, { state: 'left' })
          continue
        }
      }
      this.update('sandboxes', record.id, { state: 'closed' })
      try {
        await this.renewing(provider, () => provider.kill(handle))
      } catch (error) {
        this.update('sandboxes', record.id, { error: message(error), state: 'failed' })
      }
      await this.forget(record)
      if (record.runner !== null) this.update('runners', record.runner, { state: 'left' })
    }
  }

  private async renewing<T>(provider: Sandbox.Provider, work: () => Promise<T>): Promise<T> {
    if (this.attended) return work()
    this.attended = true
    let ended = false
    let renewal: Promise<void> | undefined
    const failed: SandboxRow[] = []
    const renewals = async () => {
      while (!ended) {
        await new Promise((resolve) => setTimeout(resolve, Number(this.env.TICK_MS)))
        if (ended) return
        renewal = this.leases(provider).then(
          (rows) => void failed.push(...rows),
          (error) => console.error('nanoeval renewal failed', message(error)),
        )
        await renewal
      }
    }
    void renewals()
    try {
      return await work()
    } finally {
      ended = true
      await renewal
      this.attended = false
      for (const row of failed) await this.discard(provider, row)
    }
  }

  private async renew(provider: Sandbox.Provider): Promise<void> {
    for (const row of await this.leases(provider)) await this.discard(provider, row)
  }

  private async leases(provider: Sandbox.Provider): Promise<SandboxRow[]> {
    if (!provider.renew) return []
    const config = this.config()
    const failed: SandboxRow[] = []
    const leased = (id: number) => {
      const row = this.sandboxes().find((candidate) => candidate.id === id)
      return row && ['creating', 'ready', 'starting'].includes(row.state) ? row : undefined
    }
    const idle = (record: SandboxRow) =>
      config.sandbox.templates !== undefined &&
      record.state === 'ready' &&
      !this.rows().some(
        (row) => row.phase === 'unclaimed' || (Ledger.active(row) && row.runner === record.runner),
      )
    for (const { id } of this.sandboxes()) {
      const record = leased(id)
      if (!record) continue
      if (record.paid_until === null || record.expires_at === null || idle(record)) continue
      const waiting = this.renewalRetries.get(id)
      if (waiting && Date.now() < waiting.nextAt) continue
      const left = record.paid_until - Date.now()
      if (left <= 0 || left > config.limits.leaseSec * 1000) continue
      const seconds = Math.min(
        config.sandbox.leaseSec ?? Gateway.leaseSec,
        Math.floor((record.expires_at - record.paid_until) / 1000),
      )
      if (seconds < 1) {
        this.renewalRetries.delete(id)
        this.update('sandboxes', record.id, {
          error: 'its lease runs to the end of the lifetime it was created with',
          state: 'ending',
        })
        continue
      }
      try {
        const renewed = await provider.renew(
          { ...(JSON.parse(record.handle!) as Sandbox.Handle), paidUntil: record.paid_until },
          seconds,
        )
        this.renewalRetries.delete(id)
        const current = leased(id)
        if (!current) continue
        this.update('sandboxes', id, {
          error: null,
          paid_until: renewed.paidUntil,
        })
      } catch (error) {
        const current = leased(id)
        if (!current) continue
        const outcome = Opening.renewal(error, {
          createdAt: current.created_at,
          expiresAt: current.expires_at!,
          now: Date.now(),
          pollMs: config.sandbox.pollMs,
          previous: this.renewalRetries.get(id),
          stepRetries: config.limits.stepRetries,
        })
        if (outcome.action === 'shorten') {
          this.renewalRetries.delete(id)
          this.update('sandboxes', id, { expires_at: outcome.endsAt })
          continue
        }
        if (outcome.action === 'back_off') {
          this.renewalRetries.set(id, outcome.retry)
          this.update('sandboxes', id, { error: message(error) })
          continue
        }
        this.renewalRetries.delete(id)
        if (outcome.action === 'ending') {
          if (outcome.unrenewed && !this.meta()!.unrenewed)
            this.setMeta({
              ...this.meta()!,
              unrenewed: { at: Date.now(), message: message(error) },
            })
          this.update('sandboxes', id, { error: message(error), state: 'ending' })
          continue
        }
        this.fail(
          current,
          message(error),
          current.state === 'creating' || current.state === 'starting'
            ? { passing: false }
            : undefined,
        )
        failed.push({ ...current, error: message(error) })
      }
    }
    return failed
  }

  private async lapse(provider: Sandbox.Provider): Promise<void> {
    for (const { id } of this.sandboxes()) {
      const record = this.sandboxes().find((candidate) => candidate.id === id)!
      if (!['ending', 'ready', 'starting'].includes(record.state)) continue
      if (!over(record)) continue
      await this.expire(provider, record)
    }
  }

  private async expire(provider: Sandbox.Provider, record: SandboxRow): Promise<void> {
    const paid = record.paid_until ?? Infinity
    const lifetime = record.expires_at ?? Infinity
    const reason = paid <= lifetime ? 'the lease of its sandbox ended' : 'its sandbox ended'
    for (const row of this.rows())
      if (Ledger.active(row) && row.runner === record.runner) {
        Ledger.explain(this.sql, {
          claim: row.claim!,
          error: reason.replace('its sandbox', 'the sandbox of runner ' + record.runner),
        })
        await this.lose(row, 'expired')
      }
    this.update('sandboxes', record.id, {
      error: record.error ?? (paid <= lifetime ? 'its lease ended' : 'its lifetime ended'),
      state: 'closed',
    })
    if (record.runner !== null)
      this.update('runners', record.runner, { error: reason, state: 'left' })
    if (record.handle) {
      const handle = JSON.parse(record.handle) as Sandbox.Handle
      await this.renewing(provider, () => provider.kill(handle).catch(() => {}))
    }
    await this.forget(record, reason)
  }

  private async runner(request: Request, parts: readonly string[]): Promise<Response> {
    const [resource, id, action, name] = parts
    if (request.method === 'GET' && resource === 'blobs' && id) {
      const known =
        this.config().sandbox.runtime?.digest === id ||
        this.runners().some((runner) => runner.runtime === id) ||
        this.tasks().some((task) =>
          Eval.blobs(task, { solution: true }).some((blob) => blob.digest === id),
        )
      if (!known) return json({ error: 'the run names no such blob' }, 404)
      return Blobs.serve(request, this.env, id)
    }
    if (request.method === 'PUT' && resource === 'rows' && id && action === 'artifacts' && name) {
      const row = this.fenced(id, new URL(request.url).searchParams.get('claim') ?? '')
      const body = new Uint8Array(await request.arrayBuffer())
      this.keep(row, decodeURIComponent(name), body)
      return json({ stored: true })
    }
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405)
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    if (resource === 'hello') return json(await this.hello(body as unknown as Protocol.Hello))
    if (resource === 'claims') return json(await this.claim(body as Protocol.ClaimRequest))
    if (resource === 'heartbeat') return json(this.heartbeat(body as Protocol.Heartbeat))
    if (resource === 'yield') {
      const key = 'claim:' + this.known((body as Protocol.Yield).runner).id
      const yielded = this.holds.has(key)
      this.holds.end(key)
      return json({ yielded } satisfies Protocol.Yielded)
    }
    if (resource === 'leave') return json(await this.leave(body as Protocol.Leave))
    if (resource === 'rows' && id && action) {
      const row = this.fenced(id, String(body['claim'] ?? ''))
      if (Timeline.valid(body['timeline']))
        Timeline.report(this.sql, {
          attempt: row.id,
          receivedAt: Date.now(),
          report: body['timeline'],
          ...(row.runner === null ? {} : { runner: row.runner }),
        })
      if (action === 'session') return json(await this.handSession(row, body as Protocol.Hand))
      if (action === 'endpoint') return json(await this.endpoint(row))
      if (action === 'fault') return json(await this.fault(row, body as Protocol.Fault))
      if (action === 'gone') return json(await this.gone(row, body as Protocol.Fault))
      if (action === 'agent') return json(await this.agent(row, body as Protocol.Ask))
      if (action === 'verify') return json(this.verify(row, body as { solve?: { code: number } }))
      if (action === 'judge') return json(await this.judge(row, body as { request?: string }))
      if (action === 'finish') return json(await this.finish(row, body as Protocol.Finish))
    }
    return json({ error: 'route not found' }, 404)
  }

  private mine(row: Ledger.Attempt): Ledger.Attempt {
    const current = row.claim ? Ledger.held(this.sql, { claim: row.claim, id: row.id }) : undefined
    if (!current) throw new Refusal(410, Claim.gone)
    return current
  }

  private keep(row: Ledger.Attempt, name: string, body: string | Uint8Array): void {
    this.mine(row)
    this.putArtifact(row.id, name, body)
  }

  private amend(row: Ledger.Attempt, patch: Parameters<typeof Ledger.update>[2]): void {
    this.mine(row)
    Ledger.update(this.sql, row.id, patch)
  }

  private fenced(id: string, claim: string): Ledger.Attempt {
    const row = Ledger.held(this.sql, { claim, id: decodeURIComponent(id) })
    if (!row) throw new Refusal(410, Claim.gone)
    Ledger.update(this.sql, row.id, {
      lease_until: Date.now() + this.config().limits.leaseSec * 1000,
    })
    return row
  }

  private known(id: number): RunnerRow {
    const runner = this.runners().find((candidate) => candidate.id === id)
    if (!runner) throw new Refusal(404, 'the run has no runner ' + id)
    return runner
  }

  private async hello(body: Protocol.Hello & { error?: string }): Promise<Config.Runner> {
    const config = this.config()
    const runner = this.known(body.runner)
    const refuse = (error: string): never => {
      this.update('runners', runner.id, { error, seen_at: Date.now(), state: 'refused' })
      throw new Refusal(409, error)
    }
    if (body.error) refuse(body.error)
    const capabilities = body.capabilities
    const backend = runner.backend ?? this.sandboxBackend()
    if (backend === 'krun' && !capabilities.krun)
      refuse('the sandbox cannot start libkrun microVMs for the krun backend')
    if (config.agents.some((agent) => agent.branches) && !capabilities.fork)
      refuse('the run branches its agents, and the slots of this runner cannot fork')
    if (config.agents.some((agent) => agent.lazy) && !capabilities.fork_live)
      refuse(
        'the run branches its agents lazily, and the slots of this runner cannot fork after the hand starts',
      )
    if (config.agents.some((agent) => agent.picker) && !capabilities.picker)
      refuse(
        'the run picks branches with a verifier, and this runner cannot fork probe slots for it',
      )
    if (Config.kind(backend) !== Config.kind(capabilities.backend))
      refuse(
        'the runner was set up for the ' +
          capabilities.backend +
          ' backend, and the run has ' +
          Config.kind(backend) +
          ' environments',
      )
    if (capabilities.network !== config.sandbox.network)
      refuse(
        'the sandbox was set up for the ' +
          capabilities.network +
          ' network, and the run asks for ' +
          config.sandbox.network,
      )
    const now = Date.now()
    this.update('runners', runner.id, {
      capabilities: JSON.stringify(capabilities),
      error: null,
      seen_at: now,
      state: 'ready',
    })
    if (Timeline.valid(body.timeline))
      Timeline.report(this.sql, { receivedAt: now, report: body.timeline, runner: runner.id })
    Timeline.add(this.sql, { at: now, name: 'runner.hello', runner: runner.id })
    const held = new Set((body.held ?? []).map((entry) => entry.id + ' ' + entry.claim))
    for (const row of this.rows())
      if (row.runner === runner.id && Ledger.active(row) && !held.has(row.id + ' ' + row.claim))
        await this.lose(row, 'released')
    return this.runnerConfig(runner.id)
  }

  private async fault(row: Ledger.Attempt, body: Protocol.Fault): Promise<{ released: true }> {
    if (typeof body.message !== 'string')
      throw new Refusal(400, 'message is what the machine said when the slot did not come up')
    if (row.phase !== 'claimed')
      throw new Refusal(
        409,
        'the slot of the attempt came up: it is in the ' + row.phase + ' phase',
      )
    const now = Date.now()
    if (row.runner !== null) {
      this.update('runners', row.runner, {
        error: 'the machine could not bring a slot up: ' + body.message,
        seen_at: now,
        state: 'refused',
      })
      Timeline.add(this.sql, { at: now, name: 'runner.fault', runner: row.runner })
    }
    await this.lose(
      row,
      'released',
      row.claims < this.config().limits.claims
        ? undefined
        : 'the attempt was claimed ' +
            row.claims +
            ' times, the limit of the run, and the machine of runner ' +
            row.runner +
            ' could not bring its slot up: ' +
            body.message,
    )
    return { released: true }
  }

  private async gone(row: Ledger.Attempt, body: Protocol.Fault): Promise<{ released: true }> {
    if (typeof body.message !== 'string')
      throw new Refusal(400, 'message is what the machine said of the slot that ended')
    Ledger.explain(this.sql, { claim: row.claim!, error: body.message })
    Timeline.add(this.sql, {
      at: Date.now(),
      attempt: row.id,
      name: 'attempt.gone',
      ...(row.runner === null ? {} : { runner: row.runner }),
    })
    await this.lose(
      row,
      'released',
      row.claims < this.config().limits.claims
        ? undefined
        : 'the attempt was claimed ' +
            row.claims +
            ' times, the limit of the run, and the slot of its last claim ended under it in the ' +
            row.phase +
            ' phase: ' +
            body.message,
    )
    return { released: true }
  }

  private finished(): boolean {
    return this.rows().every((row) => row.phase === 'done')
  }

  private async claim(body: Protocol.ClaimRequest): Promise<Protocol.ClaimResponse> {
    const runner = this.known(body.runner)
    if (runner.state !== 'ready') throw new Refusal(409, 'the runner is ' + runner.state)
    if (Timeline.valid(body.timeline))
      Timeline.report(this.sql, {
        receivedAt: Date.now(),
        report: body.timeline,
        runner: runner.id,
      })
    const first = await this.grant(runner.id, body)
    const waitMs = this.holdMs(body.waitMs)
    if (
      first.rows.length ||
      first.finished ||
      !waitMs ||
      body.offer.slots < 1 ||
      this.meta()!.cancelled
    )
      return first
    const outcome = await this.holds.wait('claim:' + runner.id, waitMs)
    if (outcome !== 'released' || this.known(runner.id).state !== 'ready')
      return { finished: this.finished(), rows: [] }
    return this.grant(runner.id, body)
  }

  private async grant(
    runner: number,
    body: Protocol.ClaimRequest,
  ): Promise<Protocol.ClaimResponse> {
    const meta = this.meta()!
    const config = this.config()
    const now = Date.now()
    const idle = (
      unfit: boolean,
      taken: readonly Ledger.Attempt[] = [],
    ): Protocol.ClaimResponse => {
      const resources = taken.map((row) => Eval.peak(this.task(row.task)))
      const { cpus } = body.offer
      const offer = {
        ...body.offer,
        ...(cpus
          ? {
              cpus: {
                ...cpus,
                free: Math.max(
                  0,
                  resources.reduce(
                    (free, task) => free - Math.min(Math.ceil(task.cpus), cpus.capacity),
                    cpus.free,
                  ),
                ),
              },
            }
          : {}),
        memoryMb: Math.max(
          0,
          resources.reduce((free, task) => free - task.memoryMb, body.offer.memoryMb),
        ),
        slots: Math.max(0, body.offer.slots - taken.length),
      }
      this.update('runners', runner, {
        report: JSON.stringify({ ...body.report, offer, unfit }),
        seen_at: now,
      })
      return { finished: this.finished(), rows: [] }
    }
    if (meta.cancelled || meta.paused || (await this.overBudget()) || this.held())
      return idle(false)
    const record = this.known(runner)
    if (this.sandboxes().some((row) => row.id === record.sandbox && row.state === 'ending'))
      return idle(true)
    const drained =
      (meta.draining ? 'drained by operator' : undefined) ??
      record.drained ??
      this.drain(record, now)
    if (drained) return { ...idle(false), drained }
    if (body.offer.slots > 0) {
      this.update('runners', runner, {
        report: JSON.stringify({ ...body.report, offer: body.offer, unfit: false }),
        seen_at: now,
      })
      await this.reclaimExpired(now)
    }
    this.measured(body.report)
    const diskOf = this.diskOf(this.sizes(), body.offer.disk?.cached)
    const fits = this.fitting(record, now)
    const covers = this.covered(record, now)
    const pace = this.feeding(now)
    const capabilities = record.capabilities
      ? (JSON.parse(record.capabilities) as Sandbox.Capabilities)
      : undefined
    const gpuFits = (taskName: string) => {
      const peak = Eval.peak(this.task(taskName))
      const need = peak.gpus ?? 0
      if (need === 0) return true
      if ((capabilities?.gpus ?? 0) < need) return false
      if (!peak.gpuTypes?.length) return true
      const have = capabilities?.gpu_types ?? []
      return peak.gpuTypes.some((kind) => have.includes(kind))
    }
    const composeFits = (taskName: string) => {
      if (!this.task(taskName).compose) return true
      if (!capabilities) return true
      return capabilities.backend === 'ns' && capabilities.network === 'private'
    }
    const claimed = Ledger.claim(this.sql, {
      accepts: (row) =>
        !this.isWorkspace(row) &&
        composeFits(row.task) &&
        gpuFits(row.task) &&
        fits(row.task) &&
        pace.feeds(row) &&
        covers(row.task),
      cpusOf: (task) => Math.ceil(Eval.peak(this.task(task)).cpus),
      ...(body.offer.disk ? { diskOf } : {}),
      leaseMs: config.limits.leaseSec * 1000,
      memoryOf: (task) => Eval.peak(this.task(task)).memoryMb,
      now,
      offer: body.offer,
      run: meta.id,
      runner,
      secOf: (task) => Config.rowSec(config.limits, this.task(task)),
      slotsOf: (row) => Picker.slots(this.agentOf(row)),
      token: secret,
      wholeLast: !Admission.wholeFirst(this.share(runner, body.offer.capacityMb)),
    })
    this.outlast(record, claimed, now)
    for (const row of claimed) {
      Timeline.add(this.sql, { at: now, attempt: row.id, name: 'attempt.claimed', runner })
      if (!this.installed(row)) this.warm(row, 0, Branch.session(row.session!, 0))
    }
    const waiting = this.rows().some((row) => row.phase === 'unclaimed')
    const response = idle(
      !claimed.length && body.offer.slots > 0 && waiting && !pace.declined(),
      claimed,
    )
    const ahead = waiting ? this.ahead(runner) : []
    return {
      ...response,
      ...(ahead.length ? { ahead } : {}),
      rows: claimed.map((row) => ({
        agent: this.claimedAgent(row),
        claim: row.claim!,
        disk: { needMb: diskOf(row.task), writesMb: this.writesMb(row.task) },
        id: row.id,
        leaseUntil: row.lease_until!,
        slot: row.slot!,
        task: this.task(row.task),
      })),
    }
  }

  private outlast(runner: RunnerRow, claimed: readonly Ledger.Attempt[], now: number): void {
    const sandbox = this.sandboxes().find((candidate) => candidate.id === runner.sandbox)
    if (!sandbox || sandbox.expires_at === null || !claimed.length) return
    const limit = this.sandboxEnd(sandbox)
    if (limit === null || limit <= sandbox.expires_at) return
    const config = this.config()
    const end = Math.max(
      ...claimed.map((row) => now + Config.rowSec(config.limits, this.task(row.task)) * 1000),
    )
    if (end > sandbox.expires_at)
      this.update('sandboxes', sandbox.id, { expires_at: Math.min(end, limit) })
  }

  private heartbeat(body: Protocol.Heartbeat): Protocol.HeartbeatResponse {
    const config = this.config()
    const runner = this.known(body.runner)
    this.measured(body.report)
    const earlier = runner.report ? (JSON.parse(runner.report) as Protocol.Report) : {}
    this.update('runners', runner.id, {
      report: JSON.stringify({ ...earlier, ...body.report }),
      seen_at: Date.now(),
      ...(runner.state === 'lost' ? { error: null, state: 'ready' } : {}),
    })
    const ahead = this.ahead(runner.id)
    return {
      ...(ahead.length ? { ahead } : {}),
      finished: this.finished(),
      lost: Ledger.heartbeat(this.sql, {
        held: body.held,
        leaseMs: config.limits.leaseSec * 1000,
        now: Date.now(),
        runner: runner.id,
      }),
    }
  }

  private async leave(body: Protocol.Leave): Promise<{ left: true }> {
    const runner = this.known(body.runner)
    this.update('runners', runner.id, {
      seen_at: Date.now(),
      ...(runner.state === 'refused' ? {} : { state: 'left' }),
    })
    this.holds.end('claim:' + runner.id)
    for (const row of this.rows())
      if (row.runner === runner.id && Ledger.active(row)) await this.lose(row, 'released')
    await this.scheduleTick(0)
    return { left: true }
  }

  private claimedAgent(row: Ledger.Attempt): Protocol.Claimed['agent'] {
    const agent = this.agentOf(row)
    return {
      ...(Installed.is(agent.provider)
        ? {
            cli: {
              ...(agent.api ? { api: agent.api } : {}),
              ...(agent.hedgeCapPercent === undefined
                ? {}
                : { hedgeCapPercent: agent.hedgeCapPercent }),
              kind: agent.provider,
              model: agent.model,
              ...(agent.thinking ? { thinking: agent.thinking } : {}),
            },
          }
        : {}),
      ...(agent.branches ? { branches: agent.branches } : {}),
      id: agent.id,
      ...(agent.lazy ? { lazy: true as const } : {}),
      oracle: agent.provider === 'oracle',
      ...(agent.picker ? { picker: agent.picker } : {}),
      ...(agent.preflight ? { preflight: true as const } : {}),
    }
  }

  private async endpoint(row: Ledger.Attempt): Promise<Protocol.Endpoint> {
    if (!this.installed(row))
      throw new Refusal(409, 'the agent of the attempt is a session, not an installed command')
    this.attaching(row)
    const meta = this.meta()!
    return {
      token: await this.modelToken(row),
      url: this.address(row.runner) + '/v1/runs/' + meta.id + '/model/' + row.id,
    }
  }

  private async handSession(row: Ledger.Attempt, body: Protocol.Hand): Promise<Protocol.Session> {
    if (this.installed(row))
      throw new Refusal(409, 'the agent of the attempt is an installed command, not a session')
    const branch = body.branch ?? 0
    if (!Number.isInteger(branch) || branch < 0 || branch >= this.branches(row))
      throw new Refusal(400, 'the attempt has no branch ' + branch)
    if (body.verifier !== undefined && !this.agentOf(row).picker)
      throw new Refusal(400, 'the attempt has no verifier picker')
    const session = body.verifier
      ? Picker.session(row.session!, branch)
      : Branch.session(row.session!, branch)
    if (body.verifier) {
      const probed = new Set(this.probed(row))
      probed.add(branch)
      this.keep(row, Picker.probes, JSON.stringify([...probed].sort()) + '\n')
    }
    const token = await Harness.token(this.sessions(row), session)
    return {
      name: Protocol.handName,
      token,
      url:
        this.address(row.runner).replace(/^http/, 'ws') +
        '/sessions/' +
        encodeURIComponent(session) +
        '/hands',
    }
  }

  private warm(row: Ledger.Attempt, branch: number, session: string): void {
    const agent = this.agentOf(row)
    const stage = Cascade.stage(agent, branch)
    if (!Config.isSession(stage.provider)) return
    const deadline = Turn.deadline(this.config().limits, {
      limitMs: this.task(row.task).agent.timeoutSec * 1000,
      now: Date.now(),
    })
    if (deadline && !Cascade.on(agent)) this.warmed.set(session, { at: Date.now(), deadline })
    this.ctx.waitUntil(
      this.turnOf(row, { branch, deadline, prompt: '', requestId: '' })
        .then((turn) => Harness.warm(this.sessions(row), session, turn))
        .catch(() => {}),
    )
  }

  private branches(row: Pick<Ledger.Attempt, 'agent'>): number {
    return this.agentOf(row).branches ?? 1
  }

  private branchSessions(row: Ledger.Attempt): string[] {
    if (!row.session) return []
    const count = this.agentOf(row).lazy && !this.forkRecord(row) ? 1 : this.branches(row)
    return Branch.indexes(count).map((index) => Branch.session(row.session!, index))
  }

  private probed(row: Ledger.Attempt): number[] {
    const recorded = this.textArtifact(row.id, Picker.probes)
    return recorded === undefined ? [] : (JSON.parse(recorded) as number[])
  }

  private verifierSessions(row: Ledger.Attempt): string[] {
    if (!row.session || !this.agentOf(row).picker) return []
    return this.probed(row).map((index) => Picker.session(row.session!, index))
  }

  private verifierLimitMs(row: Ledger.Attempt, now: number): number {
    const agent = this.agentOf(row)
    const limitMs = Math.max(60_000, row.deadline_at! + Picker.graceSec * 1000 - now)
    return Cascade.on(agent)
      ? Cascade.verifierLimitMs(agent, {
          agentMs: this.task(row.task).agent.timeoutSec * 1000,
          limitMs,
        })
      : limitMs
  }

  private verifierDeadline(row: Ledger.Attempt, index: number): number {
    const name = Picker.session(row.session!, index)
    const sent = (this.textArtifact(row.id, Turn.record) ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { at_ms: number; request_id: string; session: string })
      .find((line) => line.session === name && line.request_id === Picker.requestId)
    return sent
      ? sent.at_ms + this.verifierLimitMs(row, sent.at_ms)
      : row.deadline_at! + Picker.graceSec * 1000
  }

  private handedOver(row: Ledger.Attempt): Cascade.Verifier | undefined {
    const recorded = this.textArtifact(row.id, Picker.file(0))
    if (recorded === undefined) return undefined
    const verification = JSON.parse(recorded) as Picker.Verification
    return {
      confidence: verification.confidence,
      message: this.textArtifact(row.id, Picker.message(0)) ?? '',
      verdict: verification.verdict,
    }
  }

  private async fixWorked(row: Ledger.Attempt): Promise<boolean> {
    const name = this.branchSessions(row)[Cascade.fixBranch]
    if (!name) return false
    try {
      return Atif.usage(await Harness.events(this.sessions(row), name, requestId)).toolCalls > 0
    } catch (error) {
      if (!(error instanceof Harness.LostError)) throw error
      return false
    }
  }

  private async verifyBranch(
    row: Ledger.Attempt,
    input: { index: number; late: boolean },
  ): Promise<
    | { verification: Picker.Verification }
    | { probe: true }
    | { waiting: { requestId: string; session: string } }
  > {
    const recorded = this.textArtifact(row.id, Picker.file(input.index))
    if (recorded !== undefined) return { verification: JSON.parse(recorded) as Picker.Verification }
    const name = Picker.session(row.session!, input.index)
    const settle = async (
      report: Harness.Report | undefined,
      error?: string,
    ): Promise<{ verification: Picker.Verification }> => {
      let usage: Atif.Usage | undefined
      let hiddenReads: string[] = []
      if (report)
        try {
          const events = await Harness.events(this.sessions(row), name, Picker.requestId)
          usage = Atif.usage(events)
          hiddenReads = Picker.hiddenReads(events, { requestId: Picker.requestId })
        } catch (failure) {
          if (!(failure instanceof Harness.LostError)) throw failure
        }
      const said = report?.status === 'completed' ? (report.ok?.message ?? '') : ''
      if (said) this.keep(row, Picker.message(input.index), said)
      const parsed: Omit<Picker.Verification, 'usd'> = said
        ? Picker.parse(said)
        : { confidence: 0, verdict: 'unsure' }
      const verification: Picker.Verification = {
        ...parsed,
        ...(error ? { error } : {}),
        hiddenReads,
        ...(usage ? { usage } : {}),
        usd: usage?.costUsd ?? 0,
      }
      this.keep(row, Picker.file(input.index), JSON.stringify(verification, null, 2) + '\n')
      return { verification }
    }
    let report: Harness.Report | undefined
    try {
      report = await Harness.turn(this.sessions(row), name, Picker.requestId)
    } catch (error) {
      if (!(error instanceof Harness.LostError)) throw error
    }
    if (!report) {
      if (input.late) return settle(undefined, 'the verifier did not start before its deadline')
      if (!(await Harness.hands(this.sessions(row), name)).includes(Protocol.handName)) {
        if (this.probed(row).includes(input.index))
          return { waiting: { requestId: Picker.requestId, session: name } }
        return { probe: true }
      }
      const instruction = this.textArtifact(row.id, Picker.instruction)
      if (instruction === undefined)
        throw new Refusal(409, 'the attempt kept no instruction for its verifier')
      const events = await Harness.events(
        this.sessions(row),
        Branch.session(row.session!, input.index),
        requestId,
      )
      await this.askVerifier(row, {
        prompt: Picker.prompt({
          instruction,
          log: Picker.log(events, { requestId }),
        }),
        session: name,
      })
      return { waiting: { requestId: Picker.requestId, session: name } }
    }
    if (report.status === 'completed') return settle(report)
    if (report.status === 'failed' || report.status === 'cancelled')
      return settle(report, report.error ?? 'the verifier turn ended as ' + report.status)
    if (input.late) {
      await Harness.cancel(this.sessions(row), name, Picker.requestId)
      return settle(report, 'the verifier did not finish before its deadline')
    }
    return { waiting: { requestId: Picker.requestId, session: name } }
  }

  private async askVerifier(
    row: Ledger.Attempt,
    input: { prompt: string; session: string },
  ): Promise<Harness.Report> {
    const agent = this.agentOf(row)
    const now = Date.now()
    const deadline = Turn.deadline(this.config().limits, {
      limitMs: this.verifierLimitMs(row, now),
      now,
    })
    const provider = Picker.provider(agent)
    const model = Picker.model(agent)
    const wire = Config.wireProvider({ model, provider })
    const thinking = agent.verifierThinking ?? agent.thinking
    const turn: Turn.Turn = {
      ...(deadline ? { deadline } : {}),
      hand: Protocol.handName,
      model,
      payer: await this.payer(wire),
      prompt: input.prompt,
      provider,
      requestId: Picker.requestId,
      ...(thinking ? { thinking } : {}),
      ...this.webSearch(row, wire),
    }
    this.mine(row)
    try {
      const report = await this.retryHarness(() =>
        Harness.submit(this.sessions(row), input.session, turn),
      )
      this.keep(
        row,
        Turn.record,
        (this.textArtifact(row.id, Turn.record) ?? '') +
          Turn.sent(turn, { at: now, session: input.session }),
      )
      return report
    } catch (error) {
      throw await this.unpaid(row, error)
    }
  }

  private forkRecord(row: Ledger.Attempt): Branch.Fork | undefined {
    const recorded = this.textArtifact(row.id, Branch.forkRecord)
    return recorded === undefined ? undefined : (JSON.parse(recorded) as Branch.Fork)
  }

  private async evidenceOf(
    row: Ledger.Attempt,
    name: string,
  ): Promise<Branch.Evidence | undefined> {
    if (!this.evidenced.has(name))
      this.evidenced.set(
        name,
        Branch.evidence(await Harness.events(this.sessions(row), name, Branch.checkRequestId), {
          requestId: Branch.checkRequestId,
        }) ?? null,
      )
    return this.evidenced.get(name) ?? undefined
  }

  private branchRecord(row: Ledger.Attempt): Branch.Record | undefined {
    const recorded = this.textArtifact(row.id, Branch.record)
    return recorded === undefined ? undefined : (JSON.parse(recorded) as Branch.Record)
  }

  private attaching(row: Ledger.Attempt): void {
    const now = Date.now()
    if (row.phase === 'claimed') {
      Timeline.add(this.sql, { at: now, attempt: row.id, name: 'attempt.environment' })
      this.amend(row, {
        phase: 'attach',
        phase_at: now,
        timing: Ledger.mark(
          Ledger.mark(row.timing, 'environmentSetup', { at: now, edge: 'finish' }),
          'agentSetup',
          { at: now, edge: 'start' },
        ),
      })
    }
  }

  private async listed(
    row: Ledger.Attempt,
    input: { session: string; waitMs: number },
  ): Promise<boolean> {
    const until = Date.now() + input.waitMs
    for (;;) {
      if ((await Harness.hands(this.sessions(row), input.session)).includes(Protocol.handName))
        return true
      const left = until - Date.now()
      if (left <= 0) return false
      await this.holds.wait(
        'row:' + row.id + ':hand',
        Math.min(left, Number(this.env.HAND_LIST_MS)),
      )
      if (!Ledger.held(this.sql, { claim: row.claim!, id: row.id }))
        throw new Refusal(410, Claim.gone)
    }
  }

  private async agent(claimed: Ledger.Attempt, body: Protocol.Ask): Promise<Protocol.Agent> {
    const task = this.task(claimed.task)
    const agent = this.agentOf(claimed)
    const harness = Config.harness(agent)
    const waitMs = this.holdMs(body.waitMs)
    if (claimed.phase === 'claimed') this.attaching(claimed)
    const row = Ledger.get(this.sql, claimed.id)!
    const session = row.session!
    if (row.phase === 'attach') {
      if (!this.isWorkspace(row) && harness !== 'installed')
        for (const name of this.branchSessions(row))
          if (!(await this.listed(row, { session: name, waitMs }))) return { state: 'waiting' }
      if (harness !== 'oracle') {
        if (
          typeof body.instruction !== 'string' ||
          (await Bytes.sha256(Bytes.fromText(body.instruction))) !== task.instruction.digest
        )
          throw new Refusal(400, 'the instruction does not match the digest of the task')
      }
      if (harness === 'installed') this.keep(row, Installed.instruction, body.instruction!)
      if (agent.picker) this.keep(row, Picker.instruction, body.instruction!)
      if (agent.preflight) {
        if (typeof body.facts !== 'string')
          throw new Refusal(
            400,
            'the agent takes a preflight, and the runner sent no facts from its probe',
          )
        this.keep(row, Preflight.artifact, body.facts)
      }
      const turnStartedAt = Date.now()
      if (Config.isSession(agent.provider))
        for (const [branch, name] of this.branchSessions(row).entries())
          await this.ask(row, {
            branch,
            ...(Cascade.on(agent)
              ? {
                  deadlineAt: Cascade.executorDeadline(agent, {
                    limitMs: task.agent.timeoutSec * 1000,
                    startedAt: turnStartedAt,
                  }),
                }
              : {}),
            prompt: this.initialPrompt(row, {
              ...(body.facts === undefined ? {} : { facts: body.facts }),
              instruction: body.instruction!,
            }),
            requestId,
            session: name,
          })
      const now = Date.now()
      this.mine(row)
      Timeline.add(this.sql, { at: turnStartedAt, attempt: row.id, name: 'attempt.agent' })
      this.amend(row, {
        deadline_at: turnStartedAt + task.agent.timeoutSec * 1000,
        phase: 'run',
        phase_at: now,
        timing: Ledger.mark(
          Ledger.mark(Ledger.get(this.sql, row.id)!.timing, 'agentSetup', {
            at: turnStartedAt,
            edge: 'finish',
          }),
          'agentExecution',
          { at: turnStartedAt, edge: 'start' },
        ),
      })
      return harness === 'session'
        ? { detached: false, state: 'running' }
        : { state: 'attached', timeoutSec: task.agent.timeoutSec, ...this.blocklisted() }
    }
    if (row.phase !== 'run' && row.phase !== 'verify')
      throw new Refusal(409, 'the attempt is in the ' + row.phase + ' phase')
    if (harness !== 'session')
      return { state: 'attached', timeoutSec: task.agent.timeoutSec, ...this.blocklisted() }
    if (this.branches(row) > 1) return this.branched(row, { body, waitMs })

    let memoryLimited = false
    const read = async (): Promise<Protocol.Agent> => {
      memoryLimited = false
      const current = Ledger.held(this.sql, { claim: row.claim!, id: row.id })
      if (!current) throw new Refusal(410, Claim.gone)
      const earlier = current.failure ? (JSON.parse(current.failure) as Result.Failure) : undefined
      if (
        earlier?.message.startsWith(Retry.refusedPrefix) ||
        earlier?.message.startsWith(Retry.memoryLimitPrefix) ||
        earlier?.message.startsWith(Retry.streamStalledPrefix)
      )
        return { error: earlier.message, state: 'failed' }
      if (earlier?.kind === 'agent_timeout' || earlier?.kind === 'environment')
        return { state: 'timeout' }
      const nowBeforeTurn = Date.now()
      const stalledBeforeTurn = this.streamStalledOut(current, nowBeforeTurn)
      if (stalledBeforeTurn) {
        this.agentMemoryErrors.delete(row.id)
        this.amend(row, { failure: JSON.stringify(stalledBeforeTurn) })
        await this.halt(session, this.sessions(current))
        return { error: stalledBeforeTurn.message, state: 'failed' }
      }
      let report: Awaited<ReturnType<typeof Harness.turn>>
      try {
        report = await this.kept(current, Harness.turn(this.sessions(current), session, requestId))
      } catch (error) {
        if (error instanceof Harness.RequestError && nowBeforeTurn > current.deadline_at!) {
          this.agentMemoryErrors.delete(row.id)
          await this.halt(session, this.sessions(current))
          this.amend(row, {
            failure: JSON.stringify({
              at: nowBeforeTurn,
              kind: 'agent_timeout',
              message: 'the agent did not finish within ' + task.agent.timeoutSec + ' s',
            } satisfies Result.Failure),
          })
          return { state: 'timeout' }
        }
        if (
          error instanceof Harness.RequestError &&
          !Workspace.isCapacityBackpressureError(error) &&
          Workspace.isMemoryLimitError(error)
        ) {
          const prev = this.agentMemoryErrors.get(row.id)
          const sameClaim = prev !== undefined && prev.claim === current.claims
          const next = {
            claim: current.claims,
            count: sameClaim ? prev.count + 1 : 1,
            since: sameClaim ? prev.since : nowBeforeTurn,
          }
          const limits = this.config().limits
          const exhausted = Retry.sessionMemoryLimit({
            count: next.count,
            error: error.message,
            leaseSec: limits.leaseSec,
            now: nowBeforeTurn,
            since: next.since,
            stepRetries: limits.stepRetries,
          })
          if (exhausted) {
            this.agentMemoryErrors.delete(row.id)
            this.amend(row, { failure: JSON.stringify(exhausted) })
            await this.halt(session, this.sessions(current))
            return { error: exhausted.message, state: 'failed' }
          }
          this.agentMemoryErrors.set(row.id, next)
          memoryLimited = true
          return { detached: false, state: 'running' }
        }
        throw error
      }
      this.agentMemoryErrors.delete(row.id)
      this.mine(current)
      if (report.status === 'completed')
        return { message: report.ok?.message ?? '', state: 'completed' }
      if (report.status === 'failed' || report.status === 'cancelled')
        return { error: report.error ?? 'the turn ended as ' + report.status, state: 'failed' }
      const now = Date.now()
      const refused = this.refusedOut(current, now)
      if (refused) {
        this.amend(row, { failure: JSON.stringify(refused) })
        Timeline.add(this.sql, { at: now, attempt: row.id, name: 'attempt.refused' })
        await this.halt(session, this.sessions(current))
        return { error: refused.message, state: 'failed' }
      }
      const stalled = this.streamStalledOut(current, now)
      if (stalled) {
        this.amend(row, { failure: JSON.stringify(stalled) })
        await this.halt(session, this.sessions(current))
        return { error: stalled.message, state: 'failed' }
      }
      const unstarted = Retry.unstarted({
        now,
        report,
        session,
        setupSec: this.config().limits.setupSec,
        submittedAt: current.phase_at!,
      })
      if (unstarted !== undefined && current.phase === 'run')
        return this.forgotten(current, { cause: 'never started its turn', said: unstarted })
      if (now > current.deadline_at!) {
        await this.halt(session, this.sessions(current))
        this.amend(row, {
          failure: JSON.stringify(
            (report.status === 'queued'
              ? {
                  at: now,
                  kind: 'environment',
                  message:
                    Retry.queued +
                    ': it was still queued after ' +
                    task.agent.timeoutSec +
                    ' s' +
                    (report.kind === 'detached' ? ', with no hand attached' : ''),
                }
              : {
                  at: now,
                  kind: 'agent_timeout',
                  message: 'the agent did not finish within ' + task.agent.timeoutSec + ' s',
                }) satisfies Result.Failure,
          ),
        })
        return { state: 'timeout' }
      }
      return { detached: report.kind === 'detached', state: 'running' }
    }
    let state = await read()
    if (state.state !== 'running' || state.detached || memoryLimited || !waitMs) return state
    const key = 'row:' + row.id + ':agent'
    const budgetMs = Math.max(1, Math.min(waitMs, row.deadline_at! - Date.now() + 1))
    const until = Date.now() + budgetMs
    const pollStepMs = 5_000
    try {
      while (Date.now() < until) {
        const remaining = until - Date.now()
        if (remaining <= 0) break
        const outcome = await this.holds.wait(key, Math.min(pollStepMs, remaining))
        try {
          state = await read()
        } catch (error) {
          if (!(error instanceof Harness.RequestError)) throw error
          return state
        }
        if (state.state !== 'running' || state.detached || memoryLimited || outcome !== 'timeout')
          return state
      }
    } finally {
      this.holds.release((held) => held === key)
    }
    return state
  }

  private async ask(
    row: Ledger.Attempt,
    input: {
      branch?: number
      deadlineAt?: number
      prompt: string
      requestId: string
      session: string
    },
  ): Promise<Harness.Report> {
    const agent = this.agentOf(row)
    if (!Config.isSession(agent.provider))
      throw new Refusal(409, 'the agent of the attempt is not a session')
    const now = Date.now()
    const askKey = input.session + '\0' + input.requestId
    const warmed = input.deadlineAt === undefined ? this.warmed.get(input.session) : undefined
    const deadline =
      this.readAskDeadline(input.session, input.requestId) ??
      (warmed && now - warmed.at < 30_000 ? warmed.deadline : undefined) ??
      Turn.deadline(this.config().limits, {
        limitMs:
          input.deadlineAt === undefined
            ? this.task(row.task).agent.timeoutSec * 1000
            : input.deadlineAt - now,
        now,
      })
    this.rememberAskDeadline(input.session, input.requestId, deadline)
    const turn = await this.turnOf(row, {
      ...(input.branch === undefined ? {} : { branch: input.branch }),
      deadline,
      prompt: input.prompt,
      requestId: input.requestId,
    })
    this.mine(row)
    try {
      const report = await Harness.submit(this.sessions(row), input.session, turn)
      this.warmed.delete(input.session)
      this.askDeadlines.delete(askKey)
      this.sql.run(
        'DELETE FROM ask_deadlines WHERE session = ? AND request_id = ?',
        input.session,
        input.requestId,
      )
      this.keep(
        row,
        Turn.record,
        (this.textArtifact(row.id, Turn.record) ?? '') +
          Turn.sent(turn, { at: now, session: input.session }),
      )
      return report
    } catch (error) {
      throw await this.unpaid(row, error)
    }
  }

  private clearAskDeadlines(session: string) {
    const prefix = session + '\0'
    for (const key of this.askDeadlines.keys()) {
      if (key.startsWith(prefix)) this.askDeadlines.delete(key)
    }
    this.sql.run('DELETE FROM ask_deadlines WHERE session = ?', session)
  }

  private readAskDeadline(session: string, requestId: string): Turn.Turn['deadline'] | undefined {
    const key = session + '\0' + requestId
    const cached = this.askDeadlines.get(key)
    if (cached !== undefined) return cached
    const row = this.sql.all(
      'SELECT deadline FROM ask_deadlines WHERE session = ? AND request_id = ?',
      session,
      requestId,
    )[0]
    if (!row || typeof row['deadline'] !== 'string') return undefined
    try {
      const parsed = JSON.parse(row['deadline']) as Turn.Turn['deadline']
      this.askDeadlines.set(key, parsed)
      return parsed
    } catch {
      this.sql.run(
        'DELETE FROM ask_deadlines WHERE session = ? AND request_id = ?',
        session,
        requestId,
      )
      return undefined
    }
  }

  private rememberAskDeadline(session: string, requestId: string, deadline: Turn.Turn['deadline']) {
    const key = session + '\0' + requestId
    if (!this.askDeadlines.has(key) && this.askDeadlines.size >= 2000) {
      const oldest = this.askDeadlines.keys().next().value
      if (oldest !== undefined) this.askDeadlines.delete(oldest)
    }
    this.askDeadlines.set(key, deadline)
    if (deadline === undefined) {
      this.sql.run(
        'DELETE FROM ask_deadlines WHERE session = ? AND request_id = ?',
        session,
        requestId,
      )
    } else {
      this.sql.run(
        'INSERT OR REPLACE INTO ask_deadlines (session, request_id, deadline, updated_at) VALUES (?, ?, ?, ?)',
        session,
        requestId,
        JSON.stringify(deadline),
        Date.now(),
      )
    }
  }

  private async turnOf(
    row: Ledger.Attempt,
    input: { branch?: number; deadline: Turn.Turn['deadline']; prompt: string; requestId: string },
  ): Promise<Turn.Turn> {
    const agent = this.agentOf(row)
    const stage = Cascade.stage(agent, input.branch ?? 0)
    const wire = Config.wireProvider(stage)
    const deadline = input.deadline
    const full: Turn.Turn = {
      ...(agent.briefFinal ? { briefFinal: true } : {}),
      ...(agent.briefFinish ? { briefFinish: true } : {}),
      ...(agent.cellYieldMs === undefined ? {} : { cellYieldMs: agent.cellYieldMs }),
      ...(agent.clearingCacheFloors ? { clearingCacheFloors: true } : {}),
      ...(agent.omitMediaOnEmptyCut ? { omitMediaOnEmptyCut: true } : {}),
      ...(agent.codesign === false ? { codesign: false } : {}),
      ...(agent.cyberAccessProgram ? { cyberAccessProgram: agent.cyberAccessProgram } : {}),
      ...(agent.contextWindow === undefined ? {} : { contextWindow: agent.contextWindow }),
      ...(deadline ? { deadline } : {}),
      ...(agent.escalateContextTokens === undefined
        ? {}
        : { escalateContextTokens: agent.escalateContextTokens }),
      ...(agent.escalateModel ? { escalateModel: agent.escalateModel } : {}),
      ...(agent.escalateToolErrors === undefined
        ? {}
        : { escalateToolErrors: agent.escalateToolErrors }),
      ...(agent.finishAmbiguity ? { finishAmbiguity: true } : {}),
      ...(agent.finishCheck ? { finishCheck: true } : {}),
      ...(agent.finishRetries === undefined ? {} : { finishRetries: agent.finishRetries }),
      ...(agent.foldFinish ? { foldFinish: true } : {}),
      ...(this.isWorkspace(row) ? {} : { hand: Protocol.handName }),
      ...(agent.lateFinishCheckMs === undefined
        ? {}
        : { lateFinishCheckMs: agent.lateFinishCheckMs }),
      ...(agent.leanCells ? { leanCells: true } : {}),
      ...(agent.lenientPatches ? { lenientPatches: true } : {}),
      ...(agent.lowEffortRounds ? { lowEffortRounds: true } : {}),
      ...(agent.maxOutputTokens === undefined ? {} : { maxOutputTokens: agent.maxOutputTokens }),
      ...(agent.minWaitMs === undefined ? {} : { minWaitMs: agent.minWaitMs }),
      model: stage.model,
      ...(agent.orchestration ? { orchestration: agent.orchestration } : {}),
      payer: await this.payer(wire),
      ...(agent.persistFinish ? { persistFinish: true } : {}),
      prompt: input.prompt,
      ...(agent.promptVariant ? { promptVariant: agent.promptVariant } : {}),
      provider: Config.turnProvider(stage.provider),
      ...(agent.refusalFallback ? { refusalFallback: agent.refusalFallback } : {}),
      requestId: input.requestId,
      ...(agent.resultEffort ? { resultEffort: agent.resultEffort } : {}),
      ...(agent.skipFinishCheck ? { skipFinishCheck: true } : {}),
      ...(agent.stallNudgeMs === undefined ? {} : { stallNudgeMs: agent.stallNudgeMs }),
      ...(agent.stopAtTarget ? { stopAtTarget: true } : {}),
      ...(agent.subagents === undefined ? {} : { subagents: agent.subagents }),
      ...(stage.thinking ? { thinking: stage.thinking } : {}),
      ...(agent.toolProfile ? { toolProfile: agent.toolProfile } : {}),
      ...(agent.toolResultClearing === undefined
        ? {}
        : { toolResultClearing: agent.toolResultClearing }),
      ...(agent.toolResultTokens === undefined ? {} : { toolResultTokens: agent.toolResultTokens }),
      ...(agent.verificationRequested ? { verificationRequested: true } : {}),
      ...(agent.singleVerification ? { singleVerification: true } : {}),
      ...this.webSearch(row, wire),
      ...(agent.yieldFloorMs === undefined ? {} : { yieldFloorMs: agent.yieldFloorMs }),
      ...(agent.yieldShare === undefined ? {} : { yieldShare: agent.yieldShare }),
    }
    return Cascade.fixing(agent, input.branch ?? 0) ? Cascade.bare(full) : full
  }

  private async branched(
    row: Ledger.Attempt,
    input: { body: Protocol.Ask; waitMs: number },
  ): Promise<Protocol.Agent> {
    const task = this.task(row.task)
    const agent = this.agentOf(row)
    const lazy = agent.lazy === true
    const cascade = Cascade.on(agent)
    const waitMs = input.waitMs
    const decided = (record: Branch.Record): Protocol.Agent => {
      const outcome = record.branches[record.chosen]!
      if (outcome.state === 'completed')
        return { branch: record.chosen, message: outcome.message, state: 'completed' }
      if (outcome.state === 'failed') return { error: outcome.error, state: 'failed' }
      return { branch: record.chosen, state: 'timeout' }
    }
    type Read = {
      agent: Protocol.Agent
      waiting?: { requestId: string; session: string }
      wakeAt?: number
    }
    const read = async (body: Protocol.Ask): Promise<Read> => {
      const current = Ledger.held(this.sql, { claim: row.claim!, id: row.id })
      if (!current) throw new Refusal(410, Claim.gone)
      const recorded = this.branchRecord(current)
      if (recorded) return { agent: decided(recorded) }
      const earlier = current.failure ? (JSON.parse(current.failure) as Result.Failure) : undefined
      if (earlier?.kind === 'agent_timeout' || earlier?.kind === 'environment')
        return { agent: { state: 'timeout' } }
      if (earlier?.message.startsWith(Retry.refusedPrefix))
        return { agent: { error: earlier.message, state: 'failed' } }
      const now = Date.now()
      const late = now > current.deadline_at!
      const startedAt = current.deadline_at! - task.agent.timeoutSec * 1000
      const fork = lazy ? this.forkRecord(current) : undefined
      const deadlineAt = lazy ? current.deadline_at! : undefined
      const executorAt = cascade
        ? Cascade.executorDeadline(agent, {
            limitMs: task.agent.timeoutSec * 1000,
            startedAt,
          })
        : undefined
      const unasked = new Set<string>()
      if (fork) {
        for (const name of this.branchSessions(current).slice(1)) {
          try {
            await Harness.turn(this.sessions(current), name, requestId)
          } catch (error) {
            if (!(error instanceof Harness.LostError)) throw error
            unasked.add(name)
          }
        }
        if (unasked.size && !late) {
          if (typeof body.instruction !== 'string') return { agent: { state: 'fork' } }
          if ((await Bytes.sha256(Bytes.fromText(body.instruction))) !== task.instruction.digest)
            throw new Refusal(400, 'the instruction does not match the digest of the task')
          if (agent.preflight && typeof body.facts !== 'string')
            throw new Refusal(
              400,
              'the agent takes a preflight, and the runner sent no facts from its probe',
            )
          for (const name of unasked)
            if (!(await this.listed(current, { session: name, waitMs })))
              return { agent: { state: 'waiting' } }
          const prompt = this.initialPrompt(current, {
            ...(body.facts === undefined ? {} : { facts: body.facts }),
            instruction: body.instruction,
          })
          for (const [branch, name] of this.branchSessions(current).entries())
            if (unasked.has(name))
              await this.ask(current, {
                branch,
                deadlineAt: current.deadline_at!,
                prompt: cascade
                  ? Cascade.handoff({ instruction: prompt, verifier: this.handedOver(current) })
                  : prompt,
                requestId,
                session: name,
              })
          unasked.clear()
        }
      }
      const outcomes: (Branch.Outcome | undefined)[] = []
      let detached = false
      let queued = 0
      let waiting: Read['waiting']
      for (const name of this.branchSessions(current)) {
        if (unasked.has(name)) {
          outcomes.push({ state: 'cancelled' })
          continue
        }
        const report = await this.kept(
          current,
          Harness.turn(this.sessions(current), name, requestId),
        )
        this.mine(current)
        const executorLate =
          executorAt !== undefined &&
          outcomes.length === 0 &&
          (fork
            ? fork.reason === 'unverified' && !fork.verifier && fork.at > executorAt
            : now > executorAt)
        if (executorLate && report.status !== 'completed') {
          if (report.status !== 'failed' && report.status !== 'cancelled')
            await Harness.cancel(this.sessions(current), name, requestId)
          outcomes.push({ state: 'timeout' })
          continue
        }
        if (report.status === 'failed' || report.status === 'cancelled') {
          outcomes.push({
            error: report.error ?? 'the turn ended as ' + report.status,
            state: 'failed',
          })
          continue
        }
        if (report.status !== 'completed') {
          if (report.status === 'queued') queued++
          if (late) {
            await Harness.cancel(this.sessions(current), name, requestId)
            outcomes.push({ state: 'timeout' })
            continue
          }
          detached ||= report.kind === 'detached'
          waiting ??= { requestId, session: name }
          outcomes.push(undefined)
          continue
        }
        const message = report.ok?.message ?? ''
        if (agent.picker) {
          outcomes.push({ message, state: 'completed', verdict: 'unknown' })
          continue
        }
        let check: Harness.Report | undefined
        try {
          check = await Harness.turn(this.sessions(current), name, Branch.checkRequestId)
        } catch (error) {
          if (!(error instanceof Harness.LostError)) throw error
        }
        if (!check && !late)
          check = await this.ask(current, {
            ...(deadlineAt === undefined ? {} : { deadlineAt }),
            prompt: Branch.prompt,
            requestId: Branch.checkRequestId,
            session: name,
          })
        if (check?.status === 'completed') {
          const evidence = lazy ? await this.evidenceOf(current, name) : undefined
          outcomes.push({
            ...(evidence ? { evidence } : {}),
            message,
            state: 'completed',
            verdict: Branch.verdict(check.ok?.message ?? ''),
          })
          continue
        }
        const open =
          check !== undefined && check.status !== 'failed' && check.status !== 'cancelled'
        if (open && !late) {
          waiting ??= { requestId: Branch.checkRequestId, session: name }
          outcomes.push(undefined)
          continue
        }
        if (open) await Harness.cancel(this.sessions(current), name, Branch.checkRequestId)
        outcomes.push({ message, state: 'completed', verdict: 'unknown' })
      }
      const verifications: (Picker.Verification | undefined)[] = []
      let verifying = false
      if (agent.picker) {
        const probe: number[] = []
        for (const [index, outcome] of outcomes.entries()) {
          if (outcome?.state !== 'completed' || (cascade && index > 0)) {
            verifications.push(undefined)
            continue
          }
          const verified = await this.verifyBranch(current, {
            index,
            late: cascade
              ? now > this.verifierDeadline(current, index)
              : now > current.deadline_at! + Picker.graceSec * 1000,
          })
          if ('verification' in verified) {
            verifications.push(verified.verification)
            continue
          }
          verifications.push(undefined)
          verifying = true
          if ('probe' in verified) probe.push(index)
          else waiting ??= verified.waiting
        }
        if (probe.length) return { agent: { branches: probe, state: 'probe' } }
      }
      let chosen: number | undefined
      if (lazy) {
        if (!fork) {
          const trunk = outcomes[0]
          const reason = agent.picker
            ? trunk === undefined
              ? cascade
                ? undefined
                : Branch.forkReason(trunk, {
                    deadlineAt: current.deadline_at!,
                    now,
                    startedAt,
                  })
              : verifying
                ? undefined
                : Picker.forkReason(trunk, verifications[0], {
                    deadlineAt: current.deadline_at!,
                    forkOn: agent.forkOn,
                    now,
                  })
            : Branch.forkReason(trunk, {
                deadlineAt: current.deadline_at!,
                now,
                startedAt,
              })
          const gate =
            agent.picker && trunk !== undefined && (reason || !verifying)
              ? {
                  ...Picker.gateOf(verifications[0], {
                    at: now,
                    model: Picker.model(agent),
                    reason,
                  }),
                  ...(cascade ? { cascade: true } : {}),
                }
              : undefined
          if (gate) this.keep(row, Picker.gate, JSON.stringify(gate, null, 2) + '\n')
          if (reason) {
            const record: Branch.Fork = {
              at: now,
              reason,
              ...(gate?.verifier ? { verifier: gate.verifier } : {}),
            }
            this.keep(row, Branch.forkRecord, JSON.stringify(record, null, 2) + '\n')
            return { agent: { state: 'fork' } }
          }
          if (trunk !== undefined && !verifying) chosen = 0
        } else if (!agent.picker) chosen = Branch.settle(outcomes)
        else if (cascade && !outcomes.includes(undefined))
          chosen = Cascade.pick(outcomes, {
            worked: await this.fixWorked(current),
          })
        if (chosen !== undefined)
          for (const [index, name] of this.branchSessions(current).entries())
            if (outcomes[index] === undefined) {
              await Harness.cancel(this.sessions(current), name, requestId)
              await Harness.cancel(this.sessions(current), name, Branch.checkRequestId)
              outcomes[index] = { state: 'cancelled' }
            }
      }
      if (chosen === undefined && (outcomes.includes(undefined) || verifying)) {
        const refused = this.refusedOut(current, now)
        if (refused) {
          this.amend(row, { failure: JSON.stringify(refused) })
          Timeline.add(this.sql, { at: now, attempt: row.id, name: 'attempt.refused' })
          for (const name of this.branchSessions(current)) {
            await Harness.cancel(this.sessions(current), name, requestId)
            await Harness.cancel(this.sessions(current), name, Branch.checkRequestId)
          }
          return { agent: { error: refused.message, state: 'failed' } }
        }
        return {
          agent: { detached, state: 'running' },
          ...(waiting ? { waiting } : {}),
          ...(lazy && !fork && outcomes[0] === undefined
            ? {
                wakeAt:
                  executorAt ?? Branch.forkAt({ deadlineAt: current.deadline_at!, startedAt }),
              }
            : cascade && !fork && verifying
              ? { wakeAt: this.verifierDeadline(current, 0) }
              : {}),
        }
      }
      const branches = outcomes as Branch.Outcome[]
      let picked: Picker.Record | undefined
      if (agent.picker) {
        const choice = cascade
          ? {
              agreement: Picker.agreement(branches, verifications),
              chosen: chosen!,
              evidence: 'cascade',
            }
          : Picker.choose(branches, verifications)
        chosen ??= choice.chosen
        const scan = this.textArtifact(current.id, Picker.probeScan)
        picked = {
          agreement: choice.agreement,
          cheatScan: {
            probeHiddenPaths: scan
              ? Object.values(JSON.parse(scan) as Picker.ProbeScan).flat().length
              : 0,
            verifierHiddenReads: verifications.reduce(
              (total, verification) => total + (verification?.hiddenReads?.length ?? 0),
              0,
            ),
          },
          evidence: chosen === choice.chosen ? choice.evidence : 'verifier',
          model: Picker.model(agent),
          verifications: verifications.map((verification) => verification ?? null),
        }
      }
      chosen ??= Branch.choose(branches)
      if (branches[chosen]!.state === 'timeout')
        this.amend(row, {
          failure: JSON.stringify(
            (queued === branches.length
              ? {
                  at: now,
                  kind: 'environment',
                  message:
                    Retry.queued +
                    ': every branch was still queued after ' +
                    task.agent.timeoutSec +
                    ' s',
                }
              : {
                  at: now,
                  kind: 'agent_timeout',
                  message: 'the agent did not finish within ' + task.agent.timeoutSec + ' s',
                }) satisfies Result.Failure,
          ),
        })
      const record: Branch.Record = {
        branches,
        chosen,
        ...(fork ? { fork } : {}),
        ...(picked ? { picker: picked } : {}),
        session: current.session!,
      }
      this.keep(row, Branch.record, JSON.stringify(record, null, 2) + '\n')
      return { agent: decided(record) }
    }
    let latest = await read(input.body)
    if (latest.agent.state !== 'running' || latest.agent.detached || !waitMs || !latest.waiting)
      return latest.agent
    const key = 'row:' + row.id + ':agent'
    const budgetMs = Math.max(
      1,
      Math.min(
        waitMs,
        row.deadline_at! +
          (latest.waiting.requestId === Picker.requestId ? Picker.graceSec * 1000 : 0) -
          Date.now() +
          1,
        (latest.wakeAt ?? Number.POSITIVE_INFINITY) - Date.now() + 1,
      ),
    )
    const until = Date.now() + budgetMs
    const pollStepMs = 5_000
    try {
      while (Date.now() < until) {
        const remaining = until - Date.now()
        if (remaining <= 0) break
        const outcome = await this.holds.wait(key, Math.min(pollStepMs, remaining))
        try {
          latest = await read({})
        } catch (error) {
          if (!(error instanceof Harness.RequestError)) throw error
          return latest.agent
        }
        if (
          latest.agent.state !== 'running' ||
          latest.agent.detached ||
          !latest.waiting ||
          outcome !== 'timeout'
        )
          return latest.agent
      }
    } finally {
      this.holds.release((held) => held === key)
    }
    return latest.agent
  }

  private verify(row: Ledger.Attempt, body: { solve?: { code: number } }): { ok: true } {
    if (row.phase === 'verify') return { ok: true }
    if (row.phase !== 'run') throw new Refusal(409, 'the attempt is in the ' + row.phase + ' phase')
    const task = this.task(row.task)
    const now = Date.now()
    Timeline.add(this.sql, { at: now, attempt: row.id, name: 'attempt.verify' })
    this.amend(row, {
      ...(body.solve && Verdict.timeoutCodes.includes(body.solve.code)
        ? {
            failure: JSON.stringify({
              at: now,
              kind: 'agent_timeout',
              message:
                'the ' +
                (this.installed(row) ? 'agent' : 'solution') +
                ' did not finish within ' +
                task.agent.timeoutSec +
                ' s',
            } satisfies Result.Failure),
          }
        : {}),
      phase: 'verify',
      phase_at: now,
      timing: Ledger.mark(
        Ledger.mark(row.timing, 'agentExecution', { at: now, edge: 'finish' }),
        'verifier',
        { at: now, edge: 'start' },
      ),
    })
    return { ok: true }
  }

  private async judge(
    row: Ledger.Attempt,
    body: { request?: string },
  ): Promise<Protocol.Judgement> {
    const config = this.config()
    const task = this.task(row.task)
    const now = Date.now()
    if (row.phase === 'verify') {
      const answered = this.textArtifact(row.id, judgeResponse)
      if (answered !== undefined) return { response: answered, state: 'answered' }
      if (typeof body.request !== 'string' || !task.verifier.judge || !config.judge)
        throw new Refusal(400, 'the attempt has no judge request')
      let requests: Judge.Request[]
      try {
        requests = Judge.parse(body.request)
      } catch (error) {
        return { error: message(error), state: 'invalid' }
      }
      this.keep(row, judgeRequest, body.request)
      try {
        this.mine(row)
        const judgePayer = await this.payer(Config.wireProvider(config.judge!))
        await Promise.all(
          requests.map((entry, index) =>
            Harness.submit(this.env, row.session + '-judge-' + index, {
              model: config.judge!.model,
              payer: judgePayer,
              prompt: entry.prompt,
              provider: config.judge!.provider,
              requestId: judgeRequestId,
              ...(config.judge!.thinking ? { thinking: config.judge!.thinking } : {}),
            }),
          ),
        )
      } catch (error) {
        throw await this.unpaid(row, error)
      }
      this.amend(row, {
        phase: 'judge',
        phase_at: now,
        timing: Ledger.mark(row.timing, 'judge', { at: now, edge: 'start' }),
      })
      return { state: 'waiting' }
    }
    if (row.phase !== 'judge')
      throw new Refusal(409, 'the attempt is in the ' + row.phase + ' phase')
    const requests = Judge.parse(this.textArtifact(row.id, judgeRequest)!)
    const reports = await this.kept(
      row,
      Promise.all(
        this.judgeSessions(row).map((name) => Harness.turn(this.env, name, judgeRequestId)),
      ),
    )
    const broken = reports.find(
      (report) => report.status === 'failed' || report.status === 'cancelled',
    )
    if (broken)
      return {
        error: 'the judge ' + broken.status + ': ' + (broken.error ?? 'no reason'),
        state: 'failed',
      }
    if (reports.some((report) => report.status !== 'completed'))
      return now - (row.phase_at ?? now) > task.verifier.timeoutSec * 1000
        ? { state: 'timeout' }
        : { state: 'waiting' }
    const response = Judge.answer(
      requests,
      reports.map((report) => report.ok?.message ?? ''),
    )
    this.keep(row, judgeResponse, response)
    this.amend(row, {
      phase: 'verify',
      phase_at: now,
      timing: Ledger.mark(row.timing, 'judge', { at: now, edge: 'finish' }),
    })
    return { response, state: 'answered' }
  }

  private async unowned(row: Ledger.Attempt): Promise<string | undefined> {
    if (Config.harness(this.agentOf(row)) !== 'session') return Claim.unowned({ row })
    const branches = this.branches(row)
    const record = branches > 1 ? this.branchRecord(row) : undefined
    const turns = this.textArtifact(row.id, Turn.record)
    const turn = row.session
      ? await Harness.turn(
          this.sessions(row),
          Branch.session(row.session, record?.chosen ?? 0),
          requestId,
        ).catch((error: unknown) => {
          if (error instanceof Harness.LostError || error instanceof Harness.RequestError)
            return undefined
          throw error
        })
      : undefined
    return Claim.unowned({ row, session: { branches, record, requestId, turn, turns } })
  }

  private async finish(row: Ledger.Attempt, body: Protocol.Finish): Promise<Protocol.Finished> {
    if (body.failure && typeof body.failure.message !== 'string')
      body = {
        ...body,
        failure: { ...body.failure, message: Protocol.failureText(body.failure.message) },
      }
    const config = this.config()
    const task = this.task(row.task)
    const own = this.imported(row.task)
    const ownSec = Config.cuts(config.limits, own) ? own.verifier.timeoutSec : undefined
    const now = Date.now()
    let end: {
      failure?: Result.Failure
      memoryMb?: number
      oomKills?: number
      reward: number | null
    }
    const refusals = new Set(
      this.sql
        .all(
          'SELECT DISTINCT refusal FROM model_requests WHERE attempt = ? AND claim = ? AND refusal IS NOT NULL',
          row.id,
          row.claims,
        )
        .map((request) => request['refusal'] as Proxy.Refusal),
    )
    const cut =
      'the model budget of $' +
      config.budget.modelUsd +
      ' ended the row, which was refused a model request'
    if (body.verifier) {
      end = {
        ...Verdict.verifier({
          ctrf: task.verifier.ctrf === true,
          ...(row.failure ? { earlier: JSON.parse(row.failure) as Result.Failure } : {}),
          facts: body.verifier,
          log: this.textArtifact(row.id, verifierLog) ?? '',
          memoryMb: Eval.verifierResources(task).memoryMb,
          now,
          ...(ownSec === undefined ? {} : { ownSec }),
          timeoutSec: task.verifier.timeoutSec,
        }),
        ...(body.verifier.memoryMb === undefined ? {} : { memoryMb: body.verifier.memoryMb }),
        ...(body.verifier.oom ? { oomKills: body.verifier.oom } : {}),
      }
      if (refusals.has('budget') && Result.outcome(end.reward, end.failure) !== 'passed')
        end = {
          ...end,
          failure: {
            at: now,
            kind: 'budget',
            message: cut + (end.failure ? ': ' + end.failure.message : ''),
          },
          reward: null,
        }
      this.amend(row, {
        timing: Ledger.mark(row.timing, 'verifier', { at: now, edge: 'finish' }),
      })
    } else if (body.failure) {
      const earlier = row.failure ? (JSON.parse(row.failure) as Result.Failure) : undefined
      const unpaid = refusals.has('plan') ? this.meta()!.refused : undefined
      const failure: Result.Failure = {
        ...Verdict.bounded(
          { at: now, kind: body.failure.kind, message: body.failure.message },
          ownSec,
        ),
        ...(body.failure.kind === 'agent' &&
        earlier?.kind === 'environment' &&
        earlier.message === body.failure.message
          ? { kind: 'environment' as const }
          : {}),
        ...(body.failure.kind === 'agent' && refusals.has('spent')
          ? { kind: 'budget' as const }
          : {}),
        ...(body.failure.kind === 'agent' && refusals.has('budget')
          ? { kind: 'budget' as const, message: cut + ': ' + body.failure.message }
          : {}),
        ...(unpaid?.plan ? { kind: 'environment' as const, message: unpaid.message } : {}),
      }
      const requests = this.sql
        .all(
          "SELECT refusal FROM model_requests WHERE attempt = ? AND claim = ? AND status IS NOT NULL AND path NOT LIKE 'judge/%' ORDER BY id",
          row.id,
          row.claims,
        )
        .map((request) =>
          request['refusal'] === null ? {} : { refusal: request['refusal'] as Proxy.Refusal },
        )
      const classified =
        Retry.rejected({ failure, requests }) ?? Retry.unserved({ failure, requests }) ?? failure
      const refusedByProvider =
        classified.kind === 'agent' && Retry.safetyRefusal(classified.message)
      end = {
        failure: refusedByProvider ? { ...classified, kind: 'agent_refusal' } : classified,
        ...(body.failure.oom ? { oomKills: body.failure.oom } : {}),
        reward: refusedByProvider ? 0 : null,
      }
    } else throw new Refusal(400, 'finishing an attempt reports a verifier or a failure')
    const unowned = body.verifier ? await this.unowned(row) : undefined
    if (unowned !== undefined)
      end = {
        ...end,
        failure: { at: now, kind: 'internal', message: Claim.refusedPrefix + unowned },
        reward: null,
      }
    if (row.session && row.phase === 'run' && this.submitted(row))
      for (const name of [...this.branchSessions(row), ...this.verifierSessions(row)])
        await this.halt(name, this.sessions(row))
    const current = this.mine(row)
    const statuses = this.sql
      .all(
        'SELECT status FROM model_requests WHERE attempt = ? AND claim = ? AND status IS NOT NULL',
        row.id,
        row.claims,
      )
      .map((request) => request['status'] as number)
    const prefetchedEvents = new Map<string, Atif.SessionEvent[]>()
    const prefetchedErrors = new Map<string, unknown>()
    let disconnected: Result.Failure | undefined
    if (Result.outcome(end.reward, end.failure) !== 'passed') {
      let chosenEvents: Atif.SessionEvent[] | undefined
      if (
        !this.isWorkspace(current) &&
        this.submitted(current) &&
        Config.harness(this.agentOf(current)) === 'session'
      ) {
        const chosen = this.branchRecord(current)?.chosen ?? 0
        const sessionName = current.session
          ? Branch.session(current.session, chosen)
          : this.meta()!.id + '-' + current.id
        try {
          chosenEvents = await this.retryHarness(() =>
            Harness.events(this.sessions(current), sessionName, requestId),
          )
          prefetchedEvents.set(sessionName, chosenEvents)
        } catch (error) {
          chosenEvents = undefined
          prefetchedErrors.set(sessionName, error)
        }
      }
      disconnected = Retry.disconnectedHand({
        at: now,
        ...(chosenEvents ? { events: chosenEvents } : {}),
        ...(end.failure ? { failure: end.failure } : {}),
      })
    }
    const stall =
      disconnected ??
      (end.failure
        ? Retry.stalled({
            failure: end.failure,
            statuses,
            ...(end.oomKills === undefined ? {} : { oomKills: end.oomKills }),
          })
        : undefined) ??
      Retry.unanswered({ at: now, statuses, ...(end.failure ? { failure: end.failure } : {}) }) ??
      (end.failure && Result.outcome(end.reward, end.failure) !== 'passed'
        ? Retry.throttled({
            failure: end.failure,
            requests: this.sql
              .all(
                "SELECT again, status, wait FROM model_requests WHERE attempt = ? AND claim = ? AND status IS NOT NULL AND path NOT LIKE 'judge/%' ORDER BY id",
                row.id,
                row.claims,
              )
              .map((request) => ({
                ...(request['again'] === null ? {} : { again: true }),
                status: request['status'] as number,
                ...(request['wait'] === null ? {} : { waitMs: request['wait'] as number }),
              })),
          })
        : undefined)
    if (stall) end = { ...end, failure: stall, reward: null }
    const cause =
      end.failure && end.reward === null
        ? Retry.infrastructure({ failure: end.failure, statuses })
        : undefined
    if (cause && Ledger.retriable(this.sql, { id: row.id, limit: config.limits.claims })) {
      Ledger.explain(this.sql, { claim: row.claim!, error: cause + ': ' + end.failure!.message })
      Timeline.add(this.sql, { at: now, attempt: row.id, name: 'attempt.retried' })
      await this.lose(current, 'retried')
      return { evict: false }
    }
    if (!(await this.complete(current, end, prefetchedEvents, prefetchedErrors)))
      throw new Refusal(410, Claim.gone)

    const disk = (name: string) => {
      const environment = this.task(name).environment
      return environment.kind === 'disk' ? environment.disk.digest : environment.files.digest
    }
    const rows = this.rows()
    const needed = rows.some(
      (other) => other.phase !== 'done' && disk(other.task) === disk(row.task),
    )
    if (rows.every((other) => other.phase === 'done')) await this.scheduleTick(0)
    return { evict: config.sandbox.disks === 'remove' && !needed }
  }

  private async complete(
    row: Ledger.Attempt,
    end: {
      collect?: boolean
      ending?: Ledger.Ending
      failure?: Result.Failure
      memoryMb?: number
      oomKills?: number
      reward: number | null
    },
    prefetchedEvents?: ReadonlyMap<string, Atif.SessionEvent[]>,
    prefetchedErrors?: ReadonlyMap<string, unknown>,
  ): Promise<boolean> {
    const meta = this.meta()!
    const config = this.config()
    const task = this.task(row.task)
    const agent = config.agents.find((candidate) => candidate.id === row.agent)!
    const session = row.session ?? meta.id + '-' + row.id
    const submitted = end.collect !== false && this.submitted(row)
    const now = Date.now()
    const judges = this.judgeSessions(row)
    const judgeUsage: Atif.Usage[] = []
    const kept: [string, string][] = []
    let requested: number | undefined
    await Promise.all(
      judges.map(async (name) => {
        try {
          judgeUsage.push(Atif.usage(await Harness.events(this.env, name, judgeRequestId)))
        } catch (error) {
          kept.push(['verifier/judge-error.txt', message(error)])
        }
        await this.remove(name, this.env)
      }),
    )

    const verifierUsage: Atif.Usage[] = []
    const fixUsage: Atif.Usage[] = []
    for (const [at, name] of this.verifierSessions(row).entries()) {
      if (submitted)
        try {
          const events = await Harness.events(this.sessions(row), name, Picker.requestId)
          verifierUsage.push(Atif.usage(events))
          const index = this.probed(row)[at]!
          for (const [file, body] of Object.entries(this.projected(row, { events, session: name })))
            kept.push([file.replace(/^agent\//, 'agent/verifier-' + index + '/'), body])
        } catch (error) {
          kept.push(['agent/verifier-error.txt', message(error)])
        }
      await this.remove(name, this.sessions(row))
    }

    let usage: Atif.Usage | null = null
    let reported: ReturnType<typeof Route.reported> = {}
    const sessions = row.session ? this.branchSessions(row) : [session]
    if (submitted) {
      try {
        const chosen = this.branchRecord(row)?.chosen ?? 0
        const usages: Atif.Usage[] = []
        for (const [index, name] of sessions.entries()) {
          const priorError = prefetchedErrors?.get(name)
          if (priorError !== undefined) throw priorError
          const events =
            prefetchedEvents?.get(name) ??
            (await this.retryHarness(() => Harness.events(this.sessions(row), name, requestId)))
          usages.push(Atif.usage(events))
          if (Cascade.fixing(agent, index)) fixUsage.push(usages.at(-1)!)
          const projected = Object.entries(this.projected(row, { events, session: name }))
          if (index !== chosen) {
            for (const [file, body] of projected)
              kept.push([file.replace(/^agent\//, 'agent/branch-' + index + '/'), body])
            continue
          }
          reported = Route.reported(events)
          requested = Timeline.modelRequest(events)
          kept.push(...projected)
        }
        usage = usages.length === 1 ? usages[0]! : Atif.sum(usages)
        if (agent.picker && verifierUsage.length) usage = Atif.sum([usage, ...verifierUsage])
      } catch (error) {
        kept.push(['agent/events-error.txt', message(error)])
        const fallback = this.metered(row)
        if (fallback.modelCalls > 0) usage = fallback
      }
    }
    if (!Ledger.current(this.sql, row)) return false
    for (const name of [...sessions, ...this.verifierSessions(row), ...judges]) {
      this.cursors.delete(name)
      this.evidenced.delete(name)
      this.warmed.delete(name)
      this.clearAskDeadlines(name)
    }
    for (const [name, body] of kept) this.putArtifact(row.id, name, body)
    if (requested !== undefined)
      Timeline.add(this.sql, { at: requested, attempt: row.id, name: 'attempt.model' })
    const kind = this.installed(row)
    if (kind && end.collect !== false && ['judge', 'run', 'verify'].includes(row.phase)) {
      const stream = this.textArtifact(row.id, Installed.events) ?? ''
      const summary =
        Installed.parseSummary(this.textArtifact(row.id, Installed.summary)) ??
        Installed.summarize(kind, stream)
      const metered = this.metered(row)
      const first = this.sql.all(
        'SELECT MIN(at) AS at FROM model_requests WHERE attempt = ? AND claim = ?',
        row.id,
        row.claims,
      )[0]?.['at']
      if (typeof first === 'number')
        Timeline.add(this.sql, { at: first, attempt: row.id, name: 'attempt.model' })
      usage = {
        ...metered,
        costUsd: metered.costUsd ?? summary.costUsd,
        toolCalls: summary.toolCalls,
      }
      if (summary.costUsd !== undefined) delete usage.unmeteredRequests
      const instruction = this.textArtifact(row.id, Installed.instruction)
      this.putArtifact(
        row.id,
        agentTrajectory,
        JSON.stringify(
          Installed.trajectory(
            kind,
            { ...(instruction === undefined ? {} : { instruction }), stream, usage },
            { model: agent.model, name: kind, session, version: Installed.releases[kind].version },
          ),
          null,
          2,
        ) + '\n',
      )
    }

    if (end.collect !== false) {
      const requests = this.sql.all(
        'SELECT claim, cost, listed, path, tools_usd, usage FROM model_requests WHERE attempt = ? ORDER BY id',
        row.id,
      )
      const priced = requests.filter(
        (request) =>
          request['claim'] === row.claims &&
          request['cost'] !== null &&
          !(request['path'] as string).startsWith(judgePath),
      )
      const listed = requests
        .filter(
          (request) =>
            request['claim'] === row.claims &&
            request['cost'] === null &&
            request['tools_usd'] !== null &&
            !(request['path'] as string).startsWith(judgePath),
        )
        .reduce((sum, request) => sum + (request['tools_usd'] as number), 0)
      const unpriced = requests.some(
        (request) =>
          request['claim'] === row.claims &&
          request['cost'] === null &&
          request['usage'] !== null &&
          !(request['path'] as string).startsWith(judgePath),
      )
      if (usage && !kind && priced.length && unpriced) {
        usage = { ...usage }
        delete usage.costUsd
        delete usage.costBy
      } else if (usage && !kind && priced.length)
        usage = {
          ...usage,
          ...(priced.some((request) => request['listed']) ? { costBy: 'list' as const } : {}),
          costUsd: priced.reduce((sum, request) => sum + (request['cost'] as number), 0),
        }
      else if (usage && !kind && usage.costUsd !== undefined && listed > 0)
        usage = { ...usage, costUsd: usage.costUsd + listed, toolsUsd: listed }
      if (agent.picker) {
        const verifier = verifierUsage.length ? Atif.sum(verifierUsage) : undefined
        const pricedVerifier = priced.filter((request) =>
          (request['path'] as string).startsWith(Picker.path),
        )
        const verifierUsd = pricedVerifier.length
          ? pricedVerifier.reduce((sum, request) => sum + (request['cost'] as number), 0)
          : (verifier?.costUsd ?? 0)
        const record: Picker.Usage = {
          branchUsd: (usage?.costUsd ?? 0) - verifierUsd,
          verifierCalls: verifierUsage.length,
          verifierUsd,
        }
        const pricedFix = priced.filter((request) =>
          (request['path'] as string).startsWith(Cascade.path),
        )
        const branches = this.branchRecord(row)
        this.putArtifact(
          row.id,
          Picker.usageRecord,
          JSON.stringify(
            {
              ...record,
              ...(Cascade.on(agent)
                ? {
                    cascade: Cascade.usage({
                      branchUsd: record.branchUsd,
                      executorTimedOut: branches?.branches[0]?.state === 'timeout',
                      fixUsd: pricedFix.length
                        ? pricedFix.reduce((sum, request) => sum + (request['cost'] as number), 0)
                        : fixUsage.reduce((sum, used) => sum + (used.costUsd ?? 0), 0),
                      fork: this.forkRecord(row),
                      verifierUsd,
                    }),
                  }
                : {}),
              pricedBy: pricedVerifier.length ? 'meter' : 'events',
              verifier,
            },
            null,
            2,
          ) + '\n',
        )
      }
      const log = this.requestLog(row.id)
      if (log !== undefined) this.putArtifact(row.id, modelRequests, log)
    }

    const route = await this.route(row, reported)
    const waits = this.sql.all(
      'SELECT COUNT(*) AS count, COALESCE(SUM(wait), 0) AS ms FROM model_requests WHERE attempt = ? AND claim = ? AND wait IS NOT NULL',
      row.id,
      row.claims,
    )[0]!
    const result: Result.Attempt = {
      agent,
      ...(config.limits.agentMaxSec === undefined
        ? {}
        : { agentMaxSec: config.limits.agentMaxSec }),
      ...(row.claims > 1 ? { claims: row.claims } : {}),
      ...(end.failure ? { failure: end.failure } : {}),
      finishedAt: now,
      id: row.id,
      index: row.n,
      ...(config.judge && judges.length
        ? {
            judge: {
              ...config.judge,
              requests: judges.length,
              usage: judgeUsage.length === judges.length ? Atif.sum(judgeUsage) : null,
            },
          }
        : {}),
      ...(waits['count']
        ? {
            modelWaits: {
              count: waits['count'] as number,
              sec: (waits['ms'] as number) / 1000,
            },
          }
        : {}),
      ...(end.oomKills ? { oomKills: end.oomKills } : {}),
      outcome: Result.outcome(end.reward, end.failure),
      ...(row.origin ? { retryOf: JSON.parse(row.origin) as Ledger.Origin } : {}),
      reward: end.reward,
      ...(route ? { route } : {}),
      sandbox:
        row.runner === null
          ? null
          : {
              backend: this.backend(row.runner),
              id: row.runner,
              ...(end.memoryMb === undefined ? {} : { memoryMb: end.memoryMb }),
              provider: config.sandbox.provider,
              slot: row.slot!,
            },
      session,
      startedAt: row.started_at ?? now,
      task: { checksum: task.checksum, name: task.name },
      timing: JSON.parse(Ledger.get(this.sql, row.id)!.timing),
      usage,
      ...(config.limits.verifierMaxSec === undefined
        ? {}
        : { verifierMaxSec: config.limits.verifierMaxSec }),
    }
    const finished = Ledger.finish(this.sql, {
      claim: row.claim,
      ...(end.ending ? { ending: end.ending } : {}),
      id: row.id,
      now,
      result,
    })
    if (!finished) return false
    if (row.phase !== 'unclaimed')
      Timeline.add(this.sql, { at: Date.now(), attempt: row.id, name: 'attempt.verdict' })
    for (const name of sessions) this.cursors.delete(name)
    this.wake(row.id)
    if (this.finished()) this.wake()
    if (row.session && row.phase !== 'unclaimed' && row.phase !== 'claimed' && !kind)
      for (const name of sessions) await this.remove(name, this.sessions(row))
    return true
  }
}
