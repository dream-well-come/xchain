import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes, createHash, hkdfSync, createCipheriv } from 'node:crypto';
import { UltraHonkBackend } from '@aztec/bb.js';
import { Noir } from '@noir-lang/noir_js';
import { statement, words, publicInputs } from './io.mjs';
import { checkedBytes } from './verify.mjs';
import assert from 'node:assert/strict';

const mode = process.argv[2];
assert(['key', 'full'].includes(mode));
const full = mode === 'full';
const program = JSON.parse(readFileSync(mode + '.json'));
const noir = new Noir(program);
const sha = b => createHash('sha256').update(b).digest();
const factor = randomBytes(32), secret = randomBytes(32), plain = randomBytes(16);
const fp = sha(plain), iv = randomBytes(12), aad = 'sha256:' + fp.toString('hex');
const context = JSON.stringify(['ds-delivery-rc2', ...[16,32,32,32].map(n => randomBytes(n).toString('hex')),
  '100000', aad, 'use', 'bundle', '50000', '50000', '0', '100000']);
const derive = info => Buffer.from(hkdfSync('sha256', factor, secret, info, 32));
const key = derive(context);
const cipher = createCipheriv('aes-256-gcm', key, iv);
cipher.setAAD(Buffer.from(aad));
const packet = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
const pub = statement(context, sha(factor), sha(secret), sha(key), full && { fp, iv, packet });
const privateInputs = { factor: words(factor), secret: words(secret), ...(full ? { plain: Array.from(plain, String) } : {}) };
const input = { ...privateInputs, ...pub };

if (!full) {
  for (const info of ['a', 'a'.repeat(54), 'a'.repeat(55), '数'.repeat(252) + 'ab']) {
    const fields = statement(info, sha(factor), sha(secret), sha(derive(info)));
    await noir.execute({ ...privateInputs, ...fields });
  }
  for (const info of ['', '数'.repeat(253)]) {
    assert.throws(() => statement(info, sha(factor), sha(secret), sha(key)), /上下文长度/);
  }
  console.log('key: context length checks passed');
}

for (const field of ['factor', 'secret', 'fh', 'sh', 'kh', ...(full ? ['fp', 'iv', 'plain', 'packet'] : [])]) {
  const bad = structuredClone(input);
  bad[field][0] = String(BigInt(bad[field][0]) ^ 1n);
  await assert.rejects(noir.execute(bad), /constraint|assert|unsatisfied/i);
}
console.log(mode, 'inconsistent inputs rejected');

const { witness } = await noir.execute(input);
const crsPath = '.bb-crs';
mkdirSync(crsPath, { recursive: true });
for (const name of ['g1.dat', 'g2.dat']) {
  writeFileSync(crsPath + '/bn254_' + name, checkedBytes('dist', name));
}
const backend = new UltraHonkBackend(program.bytecode, { threads: 2, crsPath });
const opts = { keccakZK: true };
try {
  const generated = await backend.generateProof(witness, opts);
  assert.deepEqual(generated.publicInputs, publicInputs(pub));
  assert(await backend.verifyProof(generated, opts));
  console.log(mode, 'verified', generated.proof.length, 'bytes');
  const changed = structuredClone(pub);
  changed.info[0][0] = String(BigInt(changed.info[0][0]) ^ 1n);
  assert.equal(await backend.verifyProof({ proof: generated.proof, publicInputs: publicInputs(changed) }, opts), false);
  console.log(mode, 'changed order context rejected');
} finally {
  await backend.destroy();
}
