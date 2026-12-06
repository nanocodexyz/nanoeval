import { WorkerEntrypoint } from 'cloudflare:workers'
import { Cc } from 'nanocode-ts/bash'

type Env = {
  ASSETS?: Fetcher
}

type RunRequest = Cc.CompileRequest
type RunResult = Promise<Cc.CompileResult>

export default class CcWorker extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return Cc.serve(request)
  }

  run(request: RunRequest): RunResult {
    return Cc.runLocal(request)
  }
}
