import { PythonSci } from 'nanocode-ts/bash'
import module from 'nanocode-ts/python.wasm'

type Env = { ASSETS: Fetcher }

export default {
  fetch: (request, env) =>
    PythonSci.serve(request, { data: PythonSci.assets(env.ASSETS, ['python.data']), module }),
} satisfies ExportedHandler<Env>
