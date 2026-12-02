import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Wallet from '../cli/Wallet.ts'

test('a login names how long its access key lives and what it may spend of each token', () => {
  assert.deepEqual(Wallet.policy({ expires: '7d', spend: ['USDC.e=5', 'ousd=0.25', 'mach=2'] }), {
    expiry: '7d',
    limits: [
      { limit: '5', token: 'usdc.e' },
      { limit: '0.25', token: 'ousd' },
      { limit: '2', token: 'mach' },
    ],
    network: 'mainnet',
  })
  assert.equal(
    Wallet.policy({ chain: 'testnet', expires: '12h', spend: ['usdc.e=1'] }).network,
    'testnet',
  )
  assert.throws(() => Wallet.policy({ spend: ['usdc.e=5'] }), /--expires/)
  assert.throws(() => Wallet.policy({ expires: '0d', spend: ['usdc.e=5'] }), /--expires/)
  assert.throws(() => Wallet.policy({ expires: '7d' }), /--spend/)
  assert.throws(() => Wallet.policy({ expires: '7d', spend: ['usdc.e=0'] }), /above 0/)
  assert.throws(() => Wallet.policy({ expires: '7d', spend: ['usdc.e=0.0000001'] }), /TOKEN=AMOUNT/)
  assert.throws(() => Wallet.policy({ expires: '7d', spend: ['usdc.e=1', 'USDC.e=2'] }), /once/)
  assert.throws(
    () => Wallet.policy({ chain: 'devnet', expires: '7d', spend: ['usdc.e=1'] }),
    /--chain/,
  )
})

test('a session without an access key that signs here holds no key', () => {
  assert.throws(() => Wallet.held(undefined), Wallet.SignedOutError)
  assert.throws(
    () =>
      Wallet.held({
        accessKey: {
          account: '0x0000000000000000000000000000000000000001',
          chainId: 4217,
          keyAuthorization: {} as never,
        },
      } as never),
    /does not sign here/,
  )
})
