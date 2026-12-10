import type { PythonSci } from 'nanocode-ts/bash'
import type { App } from 'nanocode-ts/cloudflare'
import type * as Relay from './Relay.ts'
import type * as WorkersAi from './WorkersAi.ts'
import type { PlanVault } from './Vault.ts'

export type Env = App.Env & {
  ACCESS_TOKEN: string
  ANTHROPIC_API_KEY?: string
  ANTHROPIC_AUTH_TOKEN?: string
  ANTHROPIC_BASE_URL?: string
  BLOBS?: R2Bucket
  CELL_YIELD_MS?: string
  CHATGPT_ACCESS_TOKEN?: string
  CHATGPT_ACCOUNT_ID?: string
  CHATGPT_LOGIN_URL?: string
  CHATGPT_RELAY?: Relay.Namespace
  CHATGPT_RELAY_INSTANCES?: string
  CHATGPT_RELAY_SECRET?: string
  CHATGPT_RELAY_TIMEOUT_MS?: string
  CHATGPT_RELAY_URL?: string
  CLAUDE_PLAN_URL?: string
  CLAUDE_CODE_OAUTH_TOKEN?: string
  CLAUDE_LOGIN_URL?: string
  COMMIT?: string
  EVALS: DurableObjectNamespace
  EVENT_PAGE_SIZE: string
  HAND_LIST_MS: string
  HOLD_MS: string
  ISOLATE_MEMORY_BUDGET_BYTES?: string
  LOCAL_SANDBOX_TOKEN?: string
  MAX_CONCURRENT_ACTIVE_RUNTIMES?: string
  MODEL_STREAM_IDLE_MS?: string
  LOCAL_SANDBOX_URL?: string
  LOGIN_SECRET?: string
  NANOCODE_TS_REVISION?: string
  NANOEVAL_REPLY_LIMIT?: string
  OPENAI_API_KEY?: string
  OPENAI_BASE_URL?: string
  PLAN_SECRET?: string
  PLANS: DurableObjectNamespace<PlanVault>
  POOL: DurableObjectNamespace
  PUBLIC_URL?: string
  PYTHON?: Fetcher & Partial<PythonSci.Service>
  REMOTE_TIMEOUT_MS: string
  RUN_LOCATION_HINT?: string
  RUNS: DurableObjectNamespace
  SELF: Fetcher
  STORE_SECRET?: string
  STORE_URL?: string
  TEMPO_GATEWAY_URL?: string
  TEMPO_ACCESS_KEY?: string
  TEMPO_KEY?: string
  TEMPO_PRIVATE_KEY?: string
  TICK_MS: string
  WORKSPACES?: DurableObjectNamespace
  /** The Workers AI binding that answers a codex session's `@cf/` model when no WORKERS_AI_TOKEN is set. */
  AI?: WorkersAi.Binding
  /** An AI Gateway that the binding's requests go through. */
  WORKERS_AI_GATEWAY?: string
  WORKERS_AI_GATEWAY_URL?: string
  WORKERS_AI_TOKEN?: string
}

export const account = 'nanoeval'

export const locations = ['afr', 'apac', 'eeur', 'enam', 'me', 'oc', 'sam', 'weur', 'wnam'] as const
