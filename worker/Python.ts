import { WorkerEntrypoint } from 'cloudflare:workers'
import { PythonSci } from 'nanocode-ts/bash'
import module from '../node_modules/nanocode-ts/dist/python.wasm'

type Env = {
  ASSETS: Fetcher
}

type RunRequest = Parameters<PythonSci.Service['run']>[0]
type RunSpawn = Parameters<PythonSci.Service['run']>[1]
type RunResult = ReturnType<PythonSci.Service['run']>

let active: Promise<void> = Promise.resolve()

async function serialized<T>(work: () => Promise<T>): Promise<T> {
  const previous = active
  let release!: () => void
  active = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  try {
    return await work()
  } finally {
    release()
  }
}

export default class Python extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return serialized(() =>
      PythonSci.serve(request, {
        data: PythonSci.assets(this.env.ASSETS, ['python.data']),
        maxRetainBytes: 0,
        module,
      }),
    )
  }

  run(request: RunRequest, spawn?: RunSpawn): RunResult {
    return serialized(() =>
      PythonSci.run(request, {
        data: PythonSci.assets(this.env.ASSETS, ['python.data']),
        maxRetainBytes: 0,
        module,
        ...(spawn ? { spawn } : {}),
      }),
    )
  }
}
