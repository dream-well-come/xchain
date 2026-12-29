import { compile, createFileManager } from '@noir-lang/noir_wasm';
import { Noir } from '@noir-lang/noir_js';
import { copyFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

// Expose only the fixed-size AES-GCM relation so edge cases can use known key bytes.
async function vectorCircuit() {
  const root = await mkdtemp(join(tmpdir(), 'delivery-gcm-'));
  try {
    await mkdir(join(root, 'src'));
    await copyFile('full/Nargo.toml', join(root, 'Nargo.toml'));
    await copyFile('full/src/gcm.nr', join(root, 'src/gcm.nr'));
    await writeFile(join(root, 'src/main.nr'), `mod gcm;
fn main(key: [u8;32], iv: pub [u8;12], aad: pub [u8;71], plain: [u8;16], packet: pub [u8;32]) {
    gcm::check_gcm(key, iv, aad, plain, packet);
}
`);
    const { program } = await compile(createFileManager(root));
    return new Noir(program);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const noir = await vectorCircuit();
for (const fill of [0, 255, null]) {
  const bytes = n => fill === null ? crypto.getRandomValues(new Uint8Array(n)) : new Uint8Array(n).fill(fill);
  const key = bytes(32), iv = bytes(12), plain = bytes(16);
  const aad = new TextEncoder().encode('sha256:' + Buffer.from(await crypto.subtle.digest('SHA-256', plain)).toString('hex'));
  const k = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const packet = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, k, plain));
  const input = Object.fromEntries(Object.entries({ key, iv, aad, plain, packet }).map(([name, value]) => [name, Array.from(value, String)]));
  await noir.execute(input);
  console.log('AES-GCM vector passed', fill ?? 'random');
  if (fill === null) {
    for (const [name, index] of [['key', 0], ['key', 31], ['iv', 11], ['plain', 15], ['aad', 0], ['aad', 70], ['packet', 15], ['packet', 31]]) {
      const bad = structuredClone(input);
      bad[name][index] = String(Number(bad[name][index]) ^ 1);
      await assert.rejects(noir.execute(bad), /constraint|assert|unsatisfied/i);
      console.log('AES-GCM rejected', name, index);
    }
  }
}
