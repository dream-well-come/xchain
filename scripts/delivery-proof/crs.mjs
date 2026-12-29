// Pin the BN254 parameters at build and load time. No request goes to an external origin.
export class Crs {
  static async new(numPoints) {
    const read=async (name, hash)=>{
      const res=await fetch(new URL(name,import.meta.url),{credentials:'omit',redirect:'error'});
      if(!res.ok) throw Error('缺少验证参数');
      const bytes=new Uint8Array(await res.arrayBuffer());
      const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
      if(actual!==hash) throw Error('验证参数指纹不符');
      return bytes;
    };
    if(numPoints>524289) throw Error('超出验证参数范围');
    const g1=await read('g1.dat','1df37a2ce1da3713c7300691a65ffe84de144ea64899d5cfbf0061aaaeb6ad31');
    const g2=await read('g2.dat','01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f');
    return {numPoints,getG1Data:()=>g1.subarray(0,numPoints*64),getG2Data:()=>g2};
  }
}
export class GrumpkinCrs {static new(){throw Error('不支持该电路')}}
