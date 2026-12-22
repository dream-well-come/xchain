import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

// 仅用于 xcpriv 实验。不要把这个一次性协议当成生产钱包或正式合约。
if (!process.env.XCHAIN_SDK) throw new Error('请设置 XCHAIN_SDK，指向 xchain/sdk/js');
export const sdk = await import(pathToFileURL(resolve(process.env.XCHAIN_SDK, 'src/index.js')));
const { concatBytes: join, pushData: push, sha256, hash256, txOut, p2sh32Script, Transaction } = sdk;
const bytes = Uint8Array.of.bind(Uint8Array);
const digest = record => sha256(Buffer.from(JSON.stringify(record)));
const reserve = 10000n; // 测试挂单 UTXO，成交后单独原额退给卖家或续挂。
export const transfer = (key, value) => txOut({ script: key.script, value });

export function anchor(record) {
  const { type, fingerprint, listingId, tradeId, reviewId } = record;
  const link = listingId ?? tradeId ?? reviewId;
  const data = join(Buffer.from('DS1/' + type + '\0'), digest(record),
    fingerprint ? sdk.hexToBytes(fingerprint.slice('sha256:'.length)) : bytes(),
    link ? sdk.hexToBytes(link) : bytes());
  return txOut({ script: join(bytes(0x6a), push(data)), value: 0n });
}

// 本测试的数额都大于 16。Script 正整数为小端，最高位是符号。
function amount(value) {
  assert(value > 16n);
  const out = [];
  for (; value; value >>= 8n) out.push(Number(value & 255n));
  if (out.at(-1) & 128) out.push(0);
  return push(bytes(...out));
}

export function listingContract(record, seller, client, fee) {
  const repeat = record.mode === 'perUse';
  const price = BigInt(record.price);
  const split = [transfer(seller, price - fee)];
  if (fee) split.push(transfer(client, fee));
  for (const out of split) assert(out.value >= sdk.dustThreshold(out), '分账输出低于 SDK 粉尘阈值');

  // 固定合约为输入 0，防止多个挂单共用同一笔收款。输入 1 由买家签署。
  const script = [push(digest(record)), bytes(0x75, 0xc0, 0x00, 0x9d, 0xc3, 0x52, 0x9d)];
  const outputs = [transfer(seller, reserve), ...split];
  outputs.forEach((out, i) => {
    const index = i ? 0x50 + i : 0;
    // OP_OUTPUTVALUE / OP_OUTPUTBYTECODE 对金额、收款脚本逐项校验。
    // 按次付费用 OP_UTXOBYTECODE 将挂单本身续到输出 0。
    script.push(bytes(index, 0xcc), amount(out.value), bytes(0x9d, index, 0xcd),
      !i && repeat ? bytes(0, 0xc7) : push(out.script), bytes(0x88));
  });
  const redeem = join(...script, bytes(0x51));
  const locked = txOut({ value: reserve, script: p2sh32Script(hash256(redeem)) });
  if (repeat) outputs[0] = locked;
  return { locked, redeem, outputs, repeat };
}

// 一个真实的 P2PQH 付款输入，可另带一个挂单输入。固定使用 2 聪/字节。
export function signed(coin, outputs, contract) {
  const inputs = [];
  if (contract) inputs.push({ txid: contract.txid, vout: 0, scriptSig: push(contract.redeem) });
  const i = inputs.length;
  inputs.push({ txid: coin.txid, vout: coin.vout });
  const tx = new Transaction({ inputs, outputs: [...outputs, transfer(coin.key, 0n)] });
  const change = tx.outputs.at(-1);
  const size = tx.serialize().length + sdk.P2PQH_INPUT_SIZE - 41;
  change.value = coin.value + (contract?.locked.value ?? 0n) - outputs.reduce((s, o) => s + o.value, 0n) - 2n * BigInt(size);
  assert(change.value >= sdk.DUST, '测试输入不足');
  const sig = sdk.signInput(tx, i, coin.key, coin.key.script, coin.value);
  tx.inputs[i].scriptSig = sdk.p2pqhScriptSig(sig, coin.key.pubkey);
  assert.equal(tx.serialize().length, size);
  assert(sdk.verifyP2PQHInput(tx, i, coin.key.script, coin.value));
  return tx;
}
