import { spawnSync } from 'node:child_process'
import * as Fs from 'node:fs'
import * as FsPromises from 'node:fs/promises'
import * as Path from 'node:path'
import type * as Eval from '../src/Eval.ts'

const krun = Path.resolve(import.meta.dirname, '../krun')

export function environment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...(!base['NANOEVAL_KRUN'] && !base['NANOEVAL_KRUN_SOURCE'] && Fs.existsSync(krun)
      ? { NANOEVAL_KRUN_SOURCE: krun }
      : {}),
    ...base,
  }
}

export type Kvm = 'absent' | 'closed' | 'open'

export type Machine = { kvm: Kvm; krunfw: boolean }

export function kvm(device = '/dev/kvm'): Kvm {
  if (!Fs.existsSync(device)) return 'absent'
  try {
    Fs.accessSync(device, Fs.constants.R_OK | Fs.constants.W_OK)
    return 'open'
  } catch {
    return 'closed'
  }
}

function readableFile(file: string): boolean {
  try {
    Fs.accessSync(file, Fs.constants.R_OK)
    return Fs.statSync(file).isFile()
  } catch {
    return false
  }
}

export function krunfw(): boolean {
  const name = 'libkrunfw.so.5'
  const listed = spawnSync('ldconfig', ['-p'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: (process.env['PATH'] ?? '') + ':/usr/sbin:/sbin' },
  })
  if (listed.status === 0) {
    for (const line of listed.stdout.split('\n')) {
      if (!line.includes(name)) continue
      const arrow = line.indexOf('=>')
      if (arrow === -1) return true
      if (readableFile(line.slice(arrow + 2).trim())) return true
    }
  }
  return [
    ...(process.env['LD_LIBRARY_PATH'] ?? '').split(':').filter(Boolean),
    '/usr/local/lib',
    '/usr/local/lib64',
    '/lib',
    '/usr/lib',
    '/lib64',
    '/usr/lib64',
  ].some((directory) => readableFile(Path.join(directory, name)))
}

export type PreflightFacts = {
  backend: 'dir' | 'krun' | 'ns'
  forwardDrop?: string
  freeDiskMb: number
  ipForward?: boolean
  krunfw: boolean
  kvm: Kvm
  minFreeDiskMb: number
  network: 'host' | 'private'
}

export const defaultMinFreeDiskMb = {
  dir: 256,
  krun: 1024,
  ns: 1024,
} as const

export function minFreeDiskMb(
  backend: 'dir' | 'krun' | 'ns',
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env['NANOEVAL_MIN_FREE_DISK_MB']
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return defaultMinFreeDiskMb[backend]
}

export function detectForwardDrop(input: {
  iptablesForward?: string
  ufwConfig?: string
  ufwStatus?: string
}): string | undefined {
  const rules = input.iptablesForward ?? ''
  if (rules) {
    const lines = rules
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const defaultDrop = lines.some((line) => /^-P\s+FORWARD\s+DROP\b/.test(line))
    const allowsNev = lines.some(
      (line) =>
        /^-A\s+FORWARD\b/.test(line) &&
        (/(?:^|\s)-i\s+nev\+/.test(line) || /(?:^|\s)-s\s+10\.213\.0\.0\/16\b/.test(line)) &&
        /(?:^|\s)-j\s+ACCEPT\b/.test(line),
    )
    if (defaultDrop && !allowsNev) {
      const ufwMentioned = lines.some((line) => /ufw-/i.test(line))
      return ufwMentioned
        ? 'UFW / iptables FORWARD chain defaults to DROP without allowing nev+ egress: run sudo ufw route allow in on nev+ or set DEFAULT_FORWARD_POLICY="ACCEPT" in /etc/default/ufw'
        : 'iptables FORWARD chain defaults to DROP without allowing nev+ egress: run sudo iptables -I FORWARD -i nev+ -j ACCEPT && sudo iptables -I FORWARD -o nev+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT'
    }
  }
  const ufwActive = Boolean(input.ufwStatus && /Status:\s*active/i.test(input.ufwStatus))
  const ufwDrop = Boolean(
    input.ufwConfig && /^\s*DEFAULT_FORWARD_POLICY\s*=\s*"?DROP"?/m.test(input.ufwConfig),
  )
  const ufwAllowsNev = Boolean(
    input.ufwStatus && /\bnev\+|\b10\.213\.0\.0\/16\b/.test(input.ufwStatus),
  )
  if (ufwActive && ufwDrop && !ufwAllowsNev)
    return 'UFW is active with DEFAULT_FORWARD_POLICY="DROP" and no allow rule for nev+: run sudo ufw route allow in on nev+ or set DEFAULT_FORWARD_POLICY="ACCEPT" in /etc/default/ufw'
  return undefined
}

export function checkPreflight(facts: PreflightFacts): string[] {
  const errors: string[] = []
  if (facts.backend === 'krun') {
    if (facts.kvm === 'absent')
      errors.push('krun backend requires /dev/kvm, which is absent on this machine')
    else if (facts.kvm === 'closed')
      errors.push('krun backend requires read/write access to /dev/kvm for this user')
    if (!facts.krunfw)
      errors.push(
        'krun backend requires libkrunfw.so.5 to be installed and loadable (run nanoeval doctor --backend krun for the install command and sudo ldconfig)',
      )
  }
  if (facts.backend === 'ns' && facts.network === 'private') {
    if (facts.ipForward === false)
      errors.push(
        'IPv4 forwarding is disabled (/proc/sys/net/ipv4/ip_forward != 1): run sudo sysctl -w net.ipv4.ip_forward=1',
      )
    if (facts.forwardDrop) errors.push(facts.forwardDrop)
  }
  if (facts.freeDiskMb < facts.minFreeDiskMb)
    errors.push(
      'free disk space is ' +
        facts.freeDiskMb +
        ' MB, below the ' +
        facts.minFreeDiskMb +
        ' MB minimum required before claiming rows (free space or set NANOEVAL_MIN_FREE_DISK_MB)',
    )
  return errors
}

function commandOutput(command: string, args: readonly string[]): string | undefined {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: { ...process.env, PATH: (process.env['PATH'] ?? '') + ':/usr/sbin:/sbin' },
  })
  return result.status === 0 ? result.stdout : undefined
}

async function leastFreeDiskMb(paths: readonly string[]): Promise<number> {
  let least = Infinity
  for (const dir of paths) {
    const stat = await FsPromises.statfs(dir).catch(() => undefined)
    if (stat) least = Math.min(least, Math.floor((stat.bavail * stat.bsize) / (1024 * 1024)))
  }
  return Number.isFinite(least) ? least : 0
}

export async function preflight(input: {
  backend: 'dir' | 'krun' | 'ns'
  env?: NodeJS.ProcessEnv
  minFreeDiskMb?: number
  network: 'host' | 'private'
  paths: readonly string[]
}): Promise<string[]> {
  const freeDiskMb = await leastFreeDiskMb(input.paths)
  const ipForward =
    input.backend === 'ns' && input.network === 'private'
      ? Fs.existsSync('/proc/sys/net/ipv4/ip_forward')
        ? Fs.readFileSync('/proc/sys/net/ipv4/ip_forward', 'utf8').trim() === '1'
        : false
      : undefined
  const forwardDrop =
    input.backend === 'ns' && input.network === 'private'
      ? detectForwardDrop({
          iptablesForward: commandOutput('iptables', ['-S', 'FORWARD']),
          ufwConfig: Fs.existsSync('/etc/default/ufw')
            ? Fs.readFileSync('/etc/default/ufw', 'utf8')
            : undefined,
          ufwStatus: commandOutput('ufw', ['status', 'verbose']),
        })
      : undefined
  return checkPreflight({
    backend: input.backend,
    ...(forwardDrop ? { forwardDrop } : {}),
    freeDiskMb,
    ...(ipForward === undefined ? {} : { ipForward }),
    krunfw: input.backend === 'krun' ? krunfw() : true,
    kvm: input.backend === 'krun' ? kvm() : 'open',
    minFreeDiskMb: input.minFreeDiskMb ?? minFreeDiskMb(input.backend, input.env),
    network: input.network,
  })
}

export function machine(): Machine {
  return { krunfw: krunfw(), kvm: kvm() }
}

export function microvm(found: Machine): string | undefined {
  if (found.kvm === 'absent') return 'this machine has no /dev/kvm'
  if (found.kvm === 'closed') return 'this user cannot read and write /dev/kvm'
  if (!found.krunfw) return 'libkrunfw.so.5 is not installed on this machine'
  return undefined
}

export function launcher(env: NodeJS.ProcessEnv = environment()): 'built' | 'given' | 'none' {
  if (env['NANOEVAL_KRUN']) return 'given'
  const source = env['NANOEVAL_KRUN_SOURCE']
  if (!source) return 'none'
  return Fs.existsSync(
    Path.join(env['CARGO_TARGET_DIR'] ?? Path.join(source, 'target'), 'release', 'nanoeval-krun'),
  )
    ? 'built'
    : 'none'
}

let writes = 0

async function replace(file: string, content: string): Promise<void> {
  const temporary = file + '.' + process.pid + '.' + ++writes
  await FsPromises.writeFile(temporary, content)
  await FsPromises.rename(temporary, file)
}

export async function describe(prefix: string, meta: Eval.Meta): Promise<void> {
  await replace(prefix + '.env', meta.env.map((line) => line + '\n').join(''))
  await replace(prefix + '.user', meta.user + '\n')
  await replace(prefix + '.workdir', meta.workdir + '\n')
}
