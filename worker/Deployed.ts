import { RelayContainer as BaseRelayContainer } from 'nanocode-ts/plans/cloudflare/container'
import * as Relay from './Relay.ts'

export * from './index.ts'
export { default } from './index.ts'

export class RelayContainer extends BaseRelayContainer {
  private readonly guarded = Relay.guardian({
    destroy: () => this.destroy(),
    waitUntil: (promise) => this.ctx.waitUntil(promise),
  })

  override fetch(request: Request): Promise<Response> {
    return this.guarded(request, (forwarded) => super.fetch(forwarded))
  }
}
