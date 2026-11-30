import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Mppx, Store, tempo } from 'mppx/server'
import { KeyAuthorization } from 'ox/tempo'
import { generatePrivateKey } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { Account, Actions } from 'viem/tempo'
import { alphausd } from 'viem/tokens'
import * as Wallet from '../cli/Wallet.ts'
import * as Budget from '../src/Budget.ts'
import * as Payment from '../src/Payment.ts'

const intent = process.argv[2] ?? 'charge'
if (intent !== 'charge' && intent !== 'session')
  throw new Error('usage: node scripts/wallet-check.ts [charge|session]')
const token = alphausd.addresses[tempoModerato.id]
const root = Account.fromSecp256k1(generatePrivateKey())
const merchant = Account.fromSecp256k1(generatePrivateKey())
const privateKey = generatePrivateKey()
const authorization = await root.signKeyAuthorization(
  { address: Account.fromSecp256k1(privateKey).address, type: 'secp256k1' },
  {
    chainId: BigInt(tempoModerato.id),
    expiry: Math.floor(Date.now() / 1000) + 3600,
    limits: [{ limit: 50_000n, token }],
  },
)
const key = Payment.key(
  JSON.stringify({
    account: root.address,
    chainId: tempoModerato.id,
    keyAuthorization: KeyAuthorization.toRpc(authorization),
    privateKey,
  }),
)
const reader = Wallet.client(key)
const log = (...line: unknown[]) => console.log(...line)

log('root', root.address, 'access key', Payment.address(key))
await Actions.faucet.fundSync(reader, { account: root.address })
await Actions.faucet.fundSync(reader, { account: merchant.address })
log('state', (await Wallet.status(key, reader)).state)
log('published in', await Wallet.publish(key, reader))
for (const line of Wallet.describe(key, await Wallet.status(key, reader))) log(line)

const served = {
  realm: '127.0.0.1',
  secretKey: Buffer.from(generatePrivateKey().slice(2), 'hex').toString('base64'),
}
const paid =
  intent === 'charge'
    ? Mppx.toNodeListener(
        Mppx.create({
          ...served,
          methods: [
            tempo.charge({
              currencies: [token],
              recipient: merchant.address,
              store: Store.memory(),
              testnet: true,
            }),
          ],
        }).charge({ amount: '0.01', description: 'Create sandbox' }),
      )
    : Mppx.toNodeListener(
        Mppx.create({
          ...served,
          methods: [
            tempo.session({
              account: merchant,
              chainId: tempoModerato.id,
              currency: token,
              store: Store.memory(),
            }),
          ],
        }).session({
          amount: '0.004',
          description: 'Create sandbox',
          suggestedDeposit: '0.02',
          unitType: 'request',
        }),
      )
const server = Http.createServer(async (request, response) => {
  const result = await paid(request, response)
  if (result.status === 402) return
  response.end(JSON.stringify({ sandboxID: 'paid' }))
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/sandboxes'

const payer = Payment.signer({ TEMPO_ACCESS_KEY: JSON.stringify(key) })!
const charges: Payment.Charge[] = []
const wallet = Payment.wallet()
const pay = Payment.payer({
  account: payer.account,
  budget: Budget.create({ limitUsd: 0.015 }),
  key,
  maxDepositUsd: 0.02,
  onCharge: (charge) => void charges.push(charge),
  wallet,
})
for (let request = 1; ; request++) {
  const outcome = await pay(url, { body: '{}', method: 'POST' }).then(
    async (response) => 'answered ' + response.status + ' ' + (await response.text()),
    (error: Error) => 'refused: ' + error.message,
  )
  const deposits = wallet.kv
    .keys('channel:')
    .map((name) => (JSON.parse(wallet.kv.get(name)!) as { deposit: string }).deposit)
  log('request', request, outcome, 'deposit', deposits.join(' ') || 'none')
  if (outcome.startsWith('refused')) break
}
log('charges', JSON.stringify(charges))
if (intent === 'session')
  log('close', JSON.stringify(await Payment.close({ account: payer.account, wallet })))
for (const line of Wallet.describe(key, await Wallet.status(key, reader))) log(line)
server.close()
