import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const proofHashes = {
  'abi.wasm': 'cd335230bc08e1bf38c6cf6d8f75e6f6bf18a9033616fa6da29d712011438b2c',
  'acvm.wasm': '36738ca69cc9aa77314c097bb03707345928026c9a7268e519dedc00b9686896',
  'bb.wasm': '6441bdea6015fde5a6084ff9b7e1f4ccdf5fda685f38ecea70864028d7e61715',
  'browser.js': 'de56c311fb9868dc978038868a6642fad95d7d9499dd8f392851dd405ccb8936',
  'main.worker.js': '4f686a436477d54140b13e8d86443ed9809a1095b46966be4d9d1dadd9c4ddbc',
  'g1.dat': '1df37a2ce1da3713c7300691a65ffe84de144ea64899d5cfbf0061aaaeb6ad31',
  'g2.dat': '01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f'
};

// Single immutable copy of each public asset per process. No order data or user files here.
const pending = new Map();
export async function serveProof(name, req, res, types) {
  if (!Object.hasOwn(proofHashes,name)) return res.writeHead(404).end();
  const hash = proofHashes[name];
  if (!pending.has(name)) {
    const task = readFile(new URL('../proof/'+name,import.meta.url)).then(data => {
      if (createHash('sha256').update(data).digest('hex') !== hash) throw Error('交付证明组件校验失败');
      return data;
    });
    pending.set(name,task);
    task.catch(() => pending.delete(name));
  }
  const data = await pending.get(name);
  const tag = '"'+hash+'"';
  res.setHeader('Cache-Control','private, no-cache');
  res.setHeader('ETag',tag);
  if (req.headers['if-none-match'] === tag) return res.writeHead(304).end();
  res.setHeader('Content-Type',types[name.split('.').pop()]);
  res.setHeader('Content-Length',data.byteLength);
  return res.end(data);
}
