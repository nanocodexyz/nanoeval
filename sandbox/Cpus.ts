import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import * as Admission from '../src/Admission.ts'
import * as Memory from './Memory.ts'

async function read(file: string): Promise<string | undefined> {
  return Fs.readFile(file, 'utf8').then(
    (content) => content.trim(),
    () => undefined,
  )
}

export function allowed(status: string): number[] | undefined {
  const list = /^Cpus_allowed_list:\s*([0-9,-]+)$/m.exec(status)?.[1]
  return list?.split(',').flatMap((range) => {
    const [first, last = first] = range.split('-').map(Number)
    return Array.from({ length: last! - first! + 1 }, (_, index) => first! + index)
  })
}

export async function pinned(options: limit.Options): Promise<number[] | undefined> {
  return allowed((await read(options.status)) ?? '')
}

export function quota(max: string): number | undefined {
  const found = /^([0-9]+) ([0-9]+)$/.exec(max.trim())
  return found ? Number(found[1]) / Number(found[2]) : undefined
}

export async function limit(options: limit.Options): Promise<number | undefined> {
  let found = allowed((await read(options.status)) ?? '')?.length
  const path = Memory.group((await read(options.self)) ?? '')
  if (!path) return found
  for (let directory = path; ; directory = Path.posix.dirname(directory)) {
    const share = quota((await read(Path.join(options.cgroups, directory, 'cpu.max'))) ?? '')
    if (share !== undefined) found = Math.min(share, found ?? share)
    if (directory === '/' || directory === '.') return found
  }
}

export declare namespace limit {
  type Options = Memory.limit.Options & { status: string }
}

export const cpusPerThread = Admission.cpusPerThread

export const slotsPerThread = Admission.slotsPerThread

export function crowded(slots: number, threads: number): boolean {
  return slots > threads * slotsPerThread
}

export function crowding(input: crowding.Input): string | undefined {
  if (!crowded(input.slots + input.peers, input.threads)) return undefined
  return (
    input.slots +
    ' slots' +
    (input.peers > 0 ? ' and ' + Math.round(input.peers) + ' of other runners' : '') +
    ' on ' +
    input.threads +
    ' threads: above two a thread; wall-clock limits will be hit sooner'
  )
}

export declare namespace crowding {
  type Input = { peers: number; slots: number; threads: number }
}

export function overcommitting(input: overcommitting.Input): string | undefined {
  if (input.vcpus === undefined)
    return (
      'the declared vCPUs of rows are not counted on ' +
      input.threads +
      ' threads: wall-clock limits will be hit sooner'
    )
  if (input.vcpus + input.peers <= input.threads * cpusPerThread) return undefined
  return (
    input.vcpus +
    ' declared vCPUs' +
    (input.peers > 0 ? ' and ' + Math.round(input.peers) + ' of other runners' : '') +
    ' on ' +
    input.threads +
    ' threads: above one a thread; wall-clock limits will be hit sooner'
  )
}

export declare namespace overcommitting {
  type Input = { peers: number; threads: number; vcpus: number | undefined }
}

export function slots(threads: number, held: number): number {
  return Math.max(1, Math.floor(threads * slotsPerThread - held))
}

export function threads(online: number, limited: number | undefined): number {
  return Math.max(1, Math.floor(Math.min(online, limited ?? online)))
}

export const host: limit.Options = { ...Memory.host, status: '/proc/self/status' }

export function vcpus(threads: number, options: vcpus.Options): number {
  return Math.max(1, Math.floor(threads * options.perThread - options.held))
}

export declare namespace vcpus {
  type Options = { held: number; perThread: number }
}
