import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { addressFor, type Coin, type Quote } from '../src/core.ts'
import { address, keyHash, program } from '../src/protocol/check.ts'
import { walletScripts, planSpend, signSpend, planRelease } from '../src/spend.ts'

const seed = () => crypto.getRandomValues(new Uint8Array(32))
const ordinary = seed(),
  daily = seed(),
  other = seed()
after(() => [ordinary, daily, other].forEach((s) => s.fill(0)))
const { publicKey, secretKey } = ml_dsa44.keygen(daily.slice())
secretKey.fill(0)
const account = {
  keys: [keyHash('01' + bytesToHex(publicKey)), 'ab'.repeat(32), 'cd'.repeat(32)],
  delay: 1440,
}
const from = addressFor(ordinary),
  to = addressFor(other)
const scripts = walletScripts(from, account)
const terms = 'ef'.repeat(32)
const dust = 3829
const coin = (amount: number, script = scripts.ordinary, vout = 0): Coin => ({
  txid: '14'.repeat(32),
  vout,
  script,
  amount,
})

// Independent Python SDK parses the signed bytes. Only synthetic public data
// and the signed transaction are passed to this local, offline checker.
function check(q: Quote, signed: { raw: string; txid: string }, termsHash?: string) {
  const local = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url))
  const python = process.env.XCHAIN_PYTHON || (existsSync(local) ? local : 'python3')
  const sdk = fileURLToPath(new URL('../../sdk', import.meta.url))
  const result = spawnSync(
    python,
    [
      '-IB',
      '-c',
      `
import json, sys
sys.path.insert(0,sys.argv[1])
from xchain import CScript, Transaction, TxOutput, address_script, verify, sha256, p2pqh
from xchain.protocol import Account, Record
data=json.load(sys.stdin)
a=Account(tuple(bytes.fromhex(k) for k in data['account']['keys']), data['account']['delay'])
q=data['q']
tx=Transaction.parse(bytes.fromhex(data['raw']))
assert tx.txid == data['txid'] and tx.serialize().hex() == data['raw']
assert tx.version==2 and tx.locktime==0 and tx.expiry==0
ordinary=address_script(data['from'])
prev=[TxOutput(c['amount'],bytes.fromhex(c['script'])) for c in q['inputs']]
expected=[TxOutput(q['amount'],address_script(q['to']))]
if q['change']:
    expected.append(TxOutput(q['change'],prev[-1].script))
if data.get('termsHash'):
    assert expected[0].script==a.lock
    expected.append(TxOutput(0,Record.data_hash(bytes.fromhex(data['termsHash'])).script))
assert tuple(expected)==tx.outputs and tx.fee(prev)==q['fee']
for i,(v,c,p) in enumerate(zip(tx.inputs,q['inputs'],prev,strict=True)):
    assert (v.txid,v.vout,v.sequence)==(c['txid'],c['vout'],0xffffffff)
    sig,pub=v.script[3:2424],v.script[2427:3740]
    if p.script==ordinary:
        assert p2pqh(pub)==ordinary and v.script==CScript([sig,pub])
        digest=tx.sighash(i,p)
    else:
        assert p.script==a.lock and sha256(pub)==a.keys[0]
        assert v.script==CScript([sig,pub,0,a.redeem])
        digest=tx.sighash(i,p,a.redeem)
    assert verify(pub,digest,sig,'xctest2')
`,
      sdk,
    ],
    {
      input: JSON.stringify({ q, from, account, termsHash, ...signed }),
      encoding: 'utf8',
      timeout: 30000,
    },
  )
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
}
test('买家可合用普通与协议资金完成订单备款，找零退回最后一个来源', () => {
  const q = planSpend(
    from,
    account,
    [coin(700000), coin(300000, scripts.protocol, 1)],
    address(account),
    800000,
    1000,
    dust,
    terms,
  )
  assert.equal(q.fee, 50000)
  assert.equal(q.change, 150000)
  assert.equal(q.inputs.length, 2)
  assert.equal(q.inputs[1].script, scripts.protocol)
  check(q, signSpend(ordinary, daily, q), terms)
})

test('卖家仅用结算款转账，日常钥匙必需，协议找零按实际字节计费', () => {
  const q = planSpend(from, account, [coin(1000000, scripts.protocol)], to, 500000, 1000, dust)
  assert.equal(q.fee, 5006)
  assert.equal(q.change, 494994)
  assert.throws(() => signSpend(ordinary, undefined, q))
  assert.throws(() => signSpend(ordinary, other, q))
  const s = signSpend(ordinary, daily, q)
  assert.equal(s.raw.length / 2, 5006)
  check(q, s)
  assert.throws(() => signSpend(ordinary, daily, q), /失效/)
})

test('普通收款可以支付，免用协议日常钥匙，备款只去本人协议账户', () => {
  const input = coin(1000000)
  const q = planSpend(from, account, [input], address(account), 950000, 1000, dust, terms)
  assert.equal(q.fee, 50000)
  assert.equal(q.change, 0)
  assert.throws(() => signSpend(other, daily, q))
  check(q, signSpend(ordinary, undefined, q), terms)
  for (const t of [to, from])
    assert.throws(() => planSpend(from, account, [input], t, 300000, 1000, dust, terms))
  for (const t of ['', '0x' + terms, terms + '0'])
    assert.throws(() => planSpend(from, account, [input], address(account), 300000, 1000, dust, t))
})

test('两种余额合并转出，统一价单锁定输入并拒绝外部草稿', () => {
  const pool = [coin(500000), coin(700000, scripts.protocol, 1)]
  const q = planSpend(from, account, pool, to, 900000, 1000, dust)
  pool[0].amount = 30000
  assert.equal(q.inputs[1].amount, 500000)
  assert.equal(q.fee, 8791)
  assert.ok(Object.isFrozen(q) && Object.isFrozen(q.inputs) && q.inputs.every(Object.isFrozen))
  assert.throws(() => signSpend(ordinary, daily, { ...q }), /失效/)
  assert.throws(() => signSpend(ordinary, daily, JSON.parse(JSON.stringify(q))), /失效/)
  check(q, signSpend(ordinary, daily, q))
})

test('取消预留仅消耗指定协议输出，扣除本笔手续费后全额退回本人的普通地址', () => {
  const held = coin(700000, scripts.protocol)
  const q = planRelease(from, account, held, 1000, dust)
  assert.equal(q.to, from)
  assert.equal(q.change, 0)
  assert.equal(q.fee, 4962)
  assert.equal(q.amount, 695038)
  check(q, signSpend(ordinary, daily, q))
  assert.throws(() => planRelease(from, account, coin(700000), 1000, dust))
  assert.throws(() =>
    planSpend(from, account, [held, coin(20000, scripts.ordinary, 1)], from, 400000, 1000, dust),
  )
})

test('订单备款不能额外吞掉小额找零，提高费率时拒签超过上限的交易', () => {
  const fund = (coins: Coin[], rate = 1000) =>
    planSpend(from, account, coins, address(account), 800000, rate, dust, terms)
  const tiny = coin(850001)
  assert.throws(() => fund([tiny]))
  const q = fund([tiny, coin(5000, scripts.protocol, 1)])
  assert.equal(q.fee, 50000)
  assert.equal(q.change, 5001)
  check(q, signSpend(ordinary, daily, q), terms)
  assert.throws(() => fund([tiny, coin(5000, scripts.protocol, 1)], 10000), /手续费上限/)
  assert.throws(() => fund([coin(900000)], 100000), /手续费上限/)
})

test('拒绝身份凭证和陌生脚本、同一输入重复归属、代币和超范围金额', () => {
  const pay = (coins: Coin[]) => planSpend(from, account, coins, to, 20000, 1000, dust)
  for (const c of [
    coin(50000, 'aa20' + bytesToHex(sha256(sha256(program(account, true)))) + '87'),
    coin(50000, 'aa20' + 'aa'.repeat(32) + '87'),
    coin(2_100_000_000_000_001),
    coin(Number.MAX_SAFE_INTEGER + 1),
    coin(50000, scripts.protocol, -1),
    { ...coin(100000), tokenData: {} },
    { ...coin(100000), token: 1 },
  ])
    assert.throws(() => pay([c]))
  assert.throws(() => pay([coin(50000), coin(50000, scripts.protocol)]), /重复/)
  assert.throws(() => walletScripts(addressFor(daily), account))
  assert.throws(
    () => pay(Array.from({ length: 21 }, (_, i) => coin(5000, scripts.protocol, i))),
    /输入过多/,
  )
})

test('备款遇费率上涨时仍可选用单个足额普通输入，优先恰好足额的币', () => {
  const pool = [coin(900000, scripts.protocol), coin(850000, scripts.ordinary, 1)]
  const q = planSpend(from, account, pool, address(account), 800000, 10000, dust, terms)
  assert.equal(q.change, 0)
  assert.equal(q.inputs.length, 1)
  check(q, signSpend(ordinary, undefined, q), terms)
})

test('卖家收到的协议资金可直接用于新订单，找零留在原协议账户', () => {
  const q = planSpend(
    from,
    account,
    [coin(900000, scripts.protocol)],
    address(account),
    800000,
    1000,
    dust,
    terms,
  )
  assert.equal(q.change, 50000)
  check(q, signSpend(ordinary, daily, q), terms)
})
