export function words(b) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Array.from({length:b.length/4},(_,i)=>String(view.getUint32(i*4)));
}
export function statement(context, factorHash, secretHash, keyHash, full) {
  const data = new TextEncoder().encode(context);
  const n = Math.ceil((data.length+10)/64);
  if (!data.length || n>12) throw Error('订单上下文长度超出电路范围');
  const padded = new Uint8Array(12*64);
  padded.set(data);
  padded[data.length]=1;
  padded[data.length+1]=128;
  new DataView(padded.buffer).setUint32(n*64-4,(64+data.length+1)*8);
  const info = Array.from({length:12},(_,i)=>words(padded.subarray(i*64,i*64+64)));
  const fields = {fh:words(factorHash), sh:words(secretHash), kh:words(keyHash),info,count:String(n)};
  if (full) Object.assign(fields,{fp:words(full.fp),iv:Array.from(full.iv,String),packet:Array.from(full.packet,String)});
  return fields;
}
export const publicInputs = fields=>Object.values(fields).flat(3).map(v=>'0x'+BigInt(v).toString(16).padStart(64,'0'));
