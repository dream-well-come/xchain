import {UltraHonkBackend} from '@aztec/bb.js';
import {Noir,abi,acvm} from '@noir-lang/noir_js';
import key from './key.json';
import full from './full.json';
import {statement,words,publicInputs} from './io.mjs';
const opts={keccakZK:true};
const sha=async b=>new Uint8Array(await crypto.subtle.digest('SHA-256',b));
const readers=async name=> {
  const res=await fetch(new URL(name,import.meta.url),{credentials:'omit',redirect:'error'});
  if (!res.ok) throw Error('缺少本机证明模块');
  return new Uint8Array(await res.arrayBuffer());
};
async function run({context, factor, secretHash, keyHash, packet, iv, fp, secret, plain, proof}) {
  const pub=statement(context,await sha(factor),secretHash,keyHash,packet && {packet,iv,fp});
  const program=packet ? full : key;
  const backend=new UltraHonkBackend(program.bytecode,{threads:1,wasmPath:new URL('bb.wasm',import.meta.url).href});
  try {
    const expected=publicInputs(pub);
    if (proof) {
      if (!(await backend.verifyProof({proof,publicInputs:expected},opts))) throw Error('验证失败');
      return true;
    }
    await Promise.all([abi.default({module_or_path:await readers('abi.wasm')}),acvm.default({module_or_path:await readers('acvm.wasm')})]);
    const {witness}=await new Noir(program).execute({factor:words(factor),secret:words(secret),...pub,...(plain?{plain:Array.from(plain,String)}:{})});
    const generated=await backend.generateProof(witness,opts);
    if (generated.publicInputs.length!==expected.length || expected.some((x,i)=>x!==generated.publicInputs[i])) throw Error('承诺不符');
    return generated.proof;
  } finally {await backend.destroy()}
}
self.onmessage=async e=>{
  try { self.postMessage(await run(e.data)); }
  catch { self.postMessage(false); }
};
