import { WorkerEntrypoint } from 'cloudflare:workers'
import { PythonSci } from 'nanocode-ts/bash'
import module from '../node_modules/nanocode-ts/dist/python.wasm'

type Env = {
  ASSETS: Fetcher
}

type RunRequest = Parameters<PythonSci.Service['run']>[0]
type RunSpawn = Parameters<PythonSci.Service['run']>[1]
type RunResult = ReturnType<PythonSci.Service['run']>

export default class Python extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return PythonSci.serve(request, {
      data: PythonSci.assets(this.env.ASSETS, ['python.data']),
      maxRetainBytes: 0,
      module,
    })
  }

  run(request: RunRequest, spawn?: RunSpawn): RunResult {
    return PythonSci.run(request, {
      data: PythonSci.assets(this.env.ASSETS, ['python.data']),
      maxRetainBytes: 0,
      module,
      ...(spawn ? { spawn } : {}),
    })
  }
}
