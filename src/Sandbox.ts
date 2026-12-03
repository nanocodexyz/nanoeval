import type * as Slot from './Slot.ts'

export type Capabilities = {
  arch: string
  backend: Slot.Backend | 'none'
  bwrap: boolean
  ca_bundle: boolean
  cgroup: boolean
  cpus: number
  fork?: boolean
  fork_live?: boolean
  gpu_types?: readonly string[]
  gpus?: number
  hand?: string
  kernel: string
  krun: boolean
  kvm: boolean
  picker?: boolean
  memory_mb: number
  network: Slot.Network | 'none'
  ns: boolean
  slot_env: boolean
  slot_forward: boolean
  slots?: number
  userns: boolean
  vcpus?: number
}

export type Output = {
  exitCode: number
  stderr: string
  stdout: string
}

export type Handle = Record<string, unknown> & { home: string; id: string }

export type Created = {
  expiresAt: number | null
  handle: Handle
  paidUntil?: number
}

export type Sandbox = {
  exec(command: string): Promise<Output>
  write(path: string, data: Uint8Array): Promise<void>
}

export type Provider = {
  readonly name: string
  connect(handle: Handle): Sandbox
  create(options: {
    leaseSec?: number
    metadata: Record<string, string>
    template: string | undefined
    timeoutSec: number
  }): Promise<Created>
  kill(handle: Handle): Promise<void>
  renew?(handle: Handle, seconds: number): Promise<{ paidUntil: number }>
}

export class CommandError extends Error {
  override name = 'Sandbox.CommandError'
}

export function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export async function run(sandbox: Sandbox, command: string): Promise<string> {
  const output = await sandbox.exec(command)
  if (output.exitCode !== 0)
    throw new CommandError(
      'the sandbox command exited with ' +
        output.exitCode +
        ': ' +
        (output.stderr.trim() || output.stdout.trim()).slice(-2000),
    )
  return output.stdout
}
