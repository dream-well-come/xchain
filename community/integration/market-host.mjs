import assert from 'node:assert/strict';
import { createCommunity, hasAsset } from '../src/community.js';
import { sdk, signed, transfer, anchor, listingContract } from './contract.mjs';

// 只为联调而设。公开记录原文留在这个试验进程中，另一节点独立验证承诺与资金流。
// 只跟踪本轮已知交易，不承担生产索引器的历史发现、持久化和并发控制。
export function marketHost({ rpc, peer, sync, mine, board, keys, client, deliver }) {
  const events = [], assets = [], delivered = new Set(), contexts = new Map();
  const identities = [...keys.keys()].map(did => ({ did }));
  let listings, trades, reviews, statements, contracts;
  const rejected = [];

  async function snapshot(did) {
    listings = []; trades = []; reviews = []; statements = [];
    contracts = new Map();
    const tip = await peer.call('getblockcount');
    for (const event of events) {
      const { id, record: r, height, block, index, contract } = event;
      const active = height <= tip && await peer.call('getblockhash', height) === block;
      if (!active) {
        if (r.type === 'buy') trades.push({ ...r, id, txId: id, status: 'pending', demandId: contexts.get(id)?.demandId });
        continue;
      }
      if (r.type === 'list') {
        listings.push({ ...r, id, active: true, sample: contexts.get(id)?.sample });
        contracts.set(id, { ...contract, txid: id });
      } else if (r.type === 'buy') {
        const old = contracts.get(r.listingId);
        const listing = listings.find(l => l.id === r.listingId);
        assert.equal(old.txid, contract.txid);
        listing.active = old.repeat;
        if (old.repeat) contracts.set(listing.id, { ...old, txid: id });
        trades.push({ ...r, id, txId: id, height, index, status: 'confirmed',
          demandId: contexts.get(id)?.demandId, delivered: delivered.has(id) });
      } else if (r.type === 'review') reviews.push({ ...r, id });
      else if (r.type === 'reply') reviews.find(v => v.id === r.reviewId).reply = r.text;
      else if (r.type === 'statement') statements.push({ ...r, id });
    }
    return { did, assets, identities, listings, trades, reviews, statements };
  }

  async function submit(did, record, context) {
    const { type } = record;
    assert.equal(did, record.author ?? (type === 'buy' ? record.buyer : record.seller));
    const key = keys.get(did);
    const coin = (await rpc.findCoins([key])).filter(c => !c.token)
      .reduce((best, c) => !best || c.value > best.value ? c : best, null);
    assert(coin, '没有可用的成熟测试币');
    let contract, outputs = [];
    if (type === 'list') {
      // 实测把应用层原有的完整公开挂单直接序列化上链。
      const json = Buffer.from(JSON.stringify(record));
      const script = sdk.concatBytes(Uint8Array.of(0x6a), sdk.pushData(json));
      const plain = signed(coin, [sdk.txOut({ script, value: 0n })]);
      const [probe] = await rpc.call('testmempoolaccept', [plain.toHex()]);
      assert.equal(probe.allowed, false);
      assert.match(probe['reject-reason'], /oversize-op-return/);
      console.log('listing JSON', json.length, 'bytes rejected, using commitment script', anchor(record).script.length, 'bytes');
      // 两个测试场景分别使用约定的固定分账、无抽佣。均非正式费率。
      contract = listingContract(record, key, client, record.delivery === 'key' ? 5000n : 0n);
      outputs.push(contract.locked);
    }
    if (type === 'buy') {
      contract = contracts.get(record.listingId);
      assert(contract);
      outputs = [...contract.outputs];
      assert.equal(outputs.slice(1).reduce((s, o) => s + o.value, 0n), BigInt(record.amount));
      // 每个错误输出都重新签名，以区分签名错误与契约拒绝。
      async function mustReject(reason, wrong, operation = 'OP_NUMEQUALVERIFY') {
        const bad = signed(coin, [...wrong, anchor(record)], contract);
        const [test] = await rpc.call('testmempoolaccept', [bad.toHex()]);
        assert.equal(test.txid, bad.txid());
        assert.equal(test.allowed, false, reason);
        assert.match(test['reject-reason'], /script/i);
        assert(test['reject-details']?.includes(operation), JSON.stringify(test));
        rejected.push({ reason, error: test['reject-details'] ?? test['reject-reason'] });
      }
      const short = outputs.map(o => ({ ...o }));
      short.at(-1).value -= 1n;
      await mustReject('少付一聪', short);
      if (!contract.repeat) {
        await mustReject('遗漏分账', outputs.slice(0, -1));
        await mustReject('收款地址不符', outputs.map((o, i) => i === 1 ? transfer(key, o.value) : o), 'OP_EQUALVERIFY');
        // 反例仅做预检。正确分账也可缺少成交承诺，不能据收款本身认定业务成交。
        const noRecord = signed(coin, outputs, contract);
        const [probe] = await rpc.call('testmempoolaccept', [noRecord.toHex()]);
        assert.equal(probe.allowed, true, JSON.stringify(probe));
        console.log('policy: correct split without purchase record accepted (preflight only)');
      } else {
        await mustReject('未续挂', [transfer(key, outputs[0].value), ...outputs.slice(1)], 'OP_EQUALVERIFY');
      }
    }
    outputs.push(anchor(record));
    const tx = signed(coin, outputs, type === 'buy' ? contract : null);
    const id = tx.txid();
    const [test] = await rpc.call('testmempoolaccept', [tx.toHex()]);
    assert(test.allowed, JSON.stringify(test));
    assert.equal(await rpc.sendRawTransaction(tx), id);
    assert((await rpc.call('getrawmempool')).includes(id));
    events.push({ id, record, contract, did, outputs, fee: 2 * tx.serialize().length });
    if (context) contexts.set(id, context);
    return { status: 'pending', txId: id };
  }

  // 广播后另行出块。按第二节点的活跃区块定位交易，核对实际输入的归属和输出字节。
  async function confirm(id) {
    const e = events.find(x => x.id === id);
    const [hash] = await mine(1);
    assert.equal(await sync(), hash);
    const block = await peer.call('getblock', hash, 1);
    const index = block.tx.indexOf(id);
    assert(index > 0);
    const raw = await peer.call('getrawtransaction', id, true, hash);
    assert(raw.in_active_chain && raw.confirmations > 0);
    const tx = sdk.Transaction.parse(raw.hex);
    assert.equal(tx.txid(), id);
    assert.deepEqual(tx.outputs.slice(0, -1), e.outputs);
    assert.deepEqual(tx.outputs.at(-2), anchor(e.record));
    const i = tx.inputs.length - 1;
    const prev = tx.inputs[i];
    const parent = sdk.Transaction.parse(await peer.call('getrawtransaction', prev.txid));
    const coin = parent.outputs[prev.vout];
    const key = keys.get(e.did);
    assert.deepEqual(coin.script, key.script);
    assert(sdk.verifyP2PQHInput(tx, i, coin.script, coin.value));
    assert.deepEqual(tx.outputs.at(-1).script, key.script);
    if (e.record.type === 'buy') {
      assert.equal(tx.inputs[0].txid, e.contract.txid);
      assert.equal(tx.inputs[0].vout, 0);
      assert.equal(await peer.call('gettxout', e.contract.txid, 0), null);
      for (const [n, expected] of e.contract.outputs.entries()) {
        const unspent = await peer.call('gettxout', id, n);
        assert.equal(unspent.scriptPubKey.hex, sdk.bytesToHex(expected.script));
        assert.equal(sdk.toSatoshis(unspent.value), expected.value);
      }
    }
    const funds = coin.value + (i ? e.contract.locked.value : 0n);
    assert.equal(funds - tx.outputs.reduce((s, o) => s + o.value, 0n), BigInt(e.fee));
    Object.assign(e, { height: block.height, block: hash, index });
    return hash;
  }

  function service(did) {
    return createCommunity({
      snapshot: () => snapshot(did), board,
      saveAsset(asset) { if (!hasAsset(assets, asset)) assets.push(asset); },
      submit: (record, context) => submit(did, record, context),
      async deliver(args) {
        await deliver(args, contexts.get(args.txId));
        delivered.add(args.txId);
        return { status: 'delivered' };
      },
    });
  }
  return { service, confirm, rejected, events };
}
