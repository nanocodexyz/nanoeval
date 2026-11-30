import * as Yaml from 'yaml'

export class InvalidError extends Error {
  override name = 'Compose.InvalidError'
}

export class UnsupportedError extends Error {
  override name = 'Compose.UnsupportedError'
}

export type Condition = 'completed' | 'healthy' | 'started'

export type Check = {
  intervalSec: number
  retries: number
  startSec: number
  test: readonly string[]
  timeoutSec: number
}

export type Capability = 'SYS_PTRACE'

export type Main = {
  capabilities: readonly Capability[]
  check?: Check
  needs: Record<string, Condition>
}

export type Service<Image> = {
  check?: Check
  command?: readonly string[]
  entrypoint?: readonly string[]
  env: Record<string, string>
  image: Image
  name: string
  needs: Record<string, Condition>
  user?: string
  workdir?: string
}

export type Compose<Image> = { main: Main; services: readonly Service<Image>[] }

export type Loaded = Compose<string> & { env: Record<string, string>; image?: string }

export const files = ['environment/docker-compose.yaml', 'environment/docker-compose.yml']

const capabilities: readonly Capability[] = ['SYS_PTRACE']
const conditions: Record<string, Condition> = {
  service_completed_successfully: 'completed',
  service_healthy: 'healthy',
  service_started: 'started',
}
const defaults = { intervalSec: 30, retries: 3, startSec: 0, timeoutSec: 30 }
const ignored = ['cpus', 'expose', 'shm_size']
const mainKeys = ['cap_add', 'depends_on', 'environment', 'healthcheck', 'image', 'network_mode']
const namePattern = /^[a-z0-9][a-z0-9_.-]*$/
const serviceKeys = [
  'command',
  'depends_on',
  'entrypoint',
  'environment',
  'healthcheck',
  'image',
  'user',
  'working_dir',
  ...ignored,
]
const units: Record<string, number> = { h: 3600, m: 60, ms: 0.001, ns: 1e-9, s: 1, us: 1e-6 }

export function load(source: string, file: string): Loaded {
  let raw: unknown
  try {
    raw = Yaml.parse(source)
  } catch (error) {
    throw new InvalidError(file + ' is not valid YAML: ' + (error as Error).message)
  }
  const top = mapping(raw, file)
  for (const key of Object.keys(top))
    if (key !== 'services')
      throw new UnsupportedError(file + ': the key ' + key + ' is not supported')
  const declared = mapping(top['services'], file + ': services')
  const names = Object.keys(declared)
  for (const name of names)
    if (!namePattern.test(name))
      throw new InvalidError(file + ': ' + name + ' is not a service name')
  const known = new Set([...names, 'main'])
  const at = (name: string) => file + ': ' + name
  const main = mapping(declared['main'] ?? {}, at('main'))
  keys(main, mainKeys, at('main'))
  const mode = main['network_mode']
  if (
    mode !== undefined &&
    !(typeof mode === 'string' && mode.startsWith('service:') && known.has(mode.slice(8)))
  )
    throw new UnsupportedError(at('main') + ': network_mode is service:NAME of another service')
  const added = list(main['cap_add'], at('main') + ': cap_add').map((entry) => {
    if (!capabilities.includes(entry as Capability))
      throw new UnsupportedError(
        at('main') + ': cap_add ' + String(entry) + ' is not supported, only SYS_PTRACE',
      )
    return entry as Capability
  })
  const image = main['image'] === undefined ? undefined : pinned(main['image'], at('main'))
  const check = health(main['healthcheck'], at('main'))
  const services = names
    .filter((name) => name !== 'main')
    .map((name): Service<string> => {
      const service = mapping(declared[name], at(name))
      keys(service, serviceKeys, at(name))
      const check = health(service['healthcheck'], at(name))
      const command = argv(service['command'], at(name) + ': command')
      const entrypoint = argv(service['entrypoint'], at(name) + ': entrypoint')
      const user =
        service['user'] === undefined ? undefined : text(service['user'], at(name) + ': user')
      const workdir =
        service['working_dir'] === undefined
          ? undefined
          : text(service['working_dir'], at(name) + ': working_dir')
      return {
        ...(check ? { check } : {}),
        ...(command ? { command } : {}),
        ...(entrypoint ? { entrypoint } : {}),
        env: environment(service['environment'], at(name)),
        image: pinned(service['image'], at(name)),
        name,
        needs: needs(service['depends_on'], at(name), known),
        ...(user === undefined ? {} : { user }),
        ...(workdir === undefined ? {} : { workdir }),
      }
    })
  if (!services.length) throw new InvalidError(file + ' declares no service beside main')
  const loaded: Loaded = {
    env: environment(main['environment'], at('main')),
    ...(image === undefined ? {} : { image }),
    main: {
      capabilities: added,
      ...(check ? { check } : {}),
      needs: needs(main['depends_on'], at('main'), known),
    },
    services,
  }
  order(loaded)
  return loaded
}

export function order<Image>(compose: Compose<Image>): string[] {
  const needed = new Map<string, Record<string, Condition>>([
    ['main', compose.main.needs],
    ...compose.services.map((service) => [service.name, service.needs] as const),
  ])
  const checked = (name: string) =>
    name === 'main'
      ? compose.main.check !== undefined
      : compose.services.some((service) => service.name === name && service.check !== undefined)
  const done: string[] = []
  const visit = (name: string, path: readonly string[]) => {
    if (done.includes(name)) return
    if (path.includes(name))
      throw new InvalidError(
        'the services depend on each other in a cycle: ' + [...path, name].join(' -> '),
      )
    const wanted = needed.get(name)
    if (!wanted) throw new InvalidError('a service depends on ' + name + ', which is not declared')
    for (const [other, condition] of Object.entries(wanted).sort(([left], [right]) =>
      left < right ? -1 : 1,
    )) {
      if (condition === 'healthy' && !checked(other))
        throw new InvalidError(
          name + ' waits for ' + other + ' to be healthy, and ' + other + ' has no healthcheck',
        )
      visit(other, [...path, name])
    }
    done.push(name)
  }
  for (const name of [...needed.keys()].sort()) visit(name, [])
  return done
}

export function duration(value: unknown, key: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value !== 'string' || !/^(\d+(\.\d+)?(h|ms|m|s|us|ns))+$/.test(value))
    throw new InvalidError(key + ' is a duration such as 2s or 1m30s')
  let seconds = 0
  for (const [, amount, , unit] of value.matchAll(/(\d+(\.\d+)?)(h|ms|m|s|us|ns)/g))
    seconds += Number(amount) * units[unit!]!
  return seconds
}

function health(value: unknown, at: string): Check | undefined {
  if (value === undefined) return undefined
  const where = at + ': healthcheck'
  const check = mapping(value, where)
  keys(check, ['disable', 'interval', 'retries', 'start_period', 'test', 'timeout'], where)
  if (check['disable'] === true) return undefined
  const test = check['test']
  let command: string[]
  if (typeof test === 'string') command = ['/bin/sh', '-c', unescape(test, where)]
  else {
    const words = list(test, where + '.test').map((word) => unescape(text(word, where), where))
    const [kind, ...rest] = words
    if (kind === 'NONE') return undefined
    if (kind === 'CMD' && rest.length) command = rest
    else if (kind === 'CMD-SHELL' && rest.length === 1) command = ['/bin/sh', '-c', rest[0]!]
    else
      throw new InvalidError(
        where + '.test is CMD with a command, CMD-SHELL with one string, or NONE',
      )
  }
  const retries = check['retries'] ?? defaults.retries
  if (typeof retries !== 'number' || !Number.isSafeInteger(retries) || retries < 1)
    throw new InvalidError(where + '.retries is a whole number of at least 1')
  const seconds = (key: string, fallback: number) =>
    check[key] === undefined ? fallback : duration(check[key], where + '.' + key)
  return {
    intervalSec: seconds('interval', defaults.intervalSec),
    retries,
    startSec: seconds('start_period', defaults.startSec),
    test: command,
    timeoutSec: seconds('timeout', defaults.timeoutSec),
  }
}

function needs(value: unknown, at: string, known: Set<string>): Record<string, Condition> {
  if (value === undefined) return {}
  const result: Record<string, Condition> = {}
  const add = (name: string, condition: Condition) => {
    if (!known.has(name))
      throw new InvalidError(at + ' depends on ' + name + ', which is not declared')
    result[name] = condition
  }
  if (Array.isArray(value)) {
    for (const name of value) add(text(name, at + ': depends_on'), 'started')
    return result
  }
  for (const [name, entry] of Object.entries(mapping(value, at + ': depends_on'))) {
    const options = mapping(entry ?? {}, at + ': depends_on.' + name)
    keys(options, ['condition'], at + ': depends_on.' + name)
    const condition = conditions[String(options['condition'] ?? 'service_started')]
    if (!condition)
      throw new InvalidError(at + ': depends_on.' + name + '.condition is not a Compose condition')
    add(name, condition)
  }
  return result
}

function environment(value: unknown, at: string): Record<string, string> {
  if (value === undefined) return {}
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((line) => {
        const entry = text(line, at + ': environment')
        const split = entry.indexOf('=')
        if (split < 1)
          throw new UnsupportedError(
            at + ': environment ' + entry + ' takes its value from the host',
          )
        return [entry.slice(0, split), entry.slice(split + 1)]
      })
    : Object.entries(mapping(value, at + ': environment'))
  const result: Record<string, string> = {}
  for (const [name, entry] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw new InvalidError(at + ': environment ' + name + ' is not a variable name')
    if (entry === null || typeof entry === 'object')
      throw new UnsupportedError(at + ': environment ' + name + ' has no value of its own')
    const said = unescape(String(entry), at + ': environment ' + name)
    if (/[\r\n]/.test(said))
      throw new InvalidError(at + ': environment ' + name + ' is not one line')
    result[name] = said
  }
  return result
}

function argv(value: unknown, key: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string')
    throw new UnsupportedError(key + ' is a list of arguments, not a string')
  return list(value, key).map((word) => {
    if (typeof word !== 'string' && typeof word !== 'number')
      throw new InvalidError(key + ' is a list of strings')
    return unescape(String(word), key)
  })
}

function pinned(value: unknown, at: string): string {
  const image = text(value, at + ': image')
  if (!/@sha256:[0-9a-f]{64}$/.test(image))
    throw new UnsupportedError(at + ': image ' + image + ' is not pinned by a digest')
  return image
}

function unescape(value: string, key: string): string {
  return value.replace(/\$(\$|\{|[A-Za-z_])?/g, (match, next: string | undefined) => {
    if (next === '$') return '$'
    if (next !== undefined) throw new UnsupportedError(key + ' interpolates a variable: ' + value)
    return match
  })
}

function keys(table: Record<string, unknown>, allowed: readonly string[], at: string): void {
  for (const key of Object.keys(table))
    if (!allowed.includes(key))
      throw new UnsupportedError(at + ': the key ' + key + ' is not supported')
}

function list(value: unknown, key: string): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new InvalidError(key + ' is a list')
  return value
}

function mapping(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new InvalidError(key + ' is a mapping')
  return value as Record<string, unknown>
}

function text(value: unknown, key: string): string {
  if (typeof value === 'number') return String(value)
  if (typeof value !== 'string' || !value) throw new InvalidError(key + ' is a nonempty string')
  return value
}
