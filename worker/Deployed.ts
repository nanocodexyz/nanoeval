/**
 * The Worker with nanocode-egress's `RelayContainer` bound as `CHATGPT_RELAY`, the entry of
 * wrangler.relay.jsonc: a deployment that pays codex plan requests through its own relay (see
 * worker/Relay.ts). wrangler.jsonc, which local and end-to-end Workers use, builds no container.
 */
export * from './index.ts'
export { default } from './index.ts'
export { RelayContainer } from 'nanocode-egress/cloudflare/container'
