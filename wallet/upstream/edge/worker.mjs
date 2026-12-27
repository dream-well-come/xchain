// A public testnet Worker with one private, fixed-host VPC Service binding.
// No generic URL forwarding, sessions at the edge, streaming uploads or persistent logs.
const noCache = { 'cache-control':'private, no-store', 'cdn-cache-control':'no-store', 'content-type':'application/json', 'x-content-type-options':'nosniff' };
const fail = (status, msg) => new Response(JSON.stringify({detail:msg}), {status, headers:noCache});
export default {
  async fetch(req, env) {
    const u=new URL(req.url);
    const kind=env.SITE;
    if (!['wallet','faucet'].includes(kind) || u.origin!=='https://'+kind+'.xchain-team.workers.dev' || u.search || u.hash) return fail(403,'不支持该入口。');
    const wallet = kind==='wallet', path=u.pathname, post=req.method==='POST';
    if (!post && req.method!=='GET') return fail(405,'不支持该请求。');
    const origin=req.headers.get('origin');
    const from=req.headers.get('sec-fetch-site');
    if (wallet) {
      if (origin!==null && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return fail(403,'请从钱包访问。');
      const valid = post ? ['/v1/preflight','/v1/broadcast'].includes(path)
        : path==='/v1/status' || /^\/v1\/tx\/[0-9a-f]{64}$/.test(path) || /^\/v1\/wallet\/xctesttwo(?::|%3[aA])[a-z0-9]{61}$/.test(path);
      if (!valid) return fail(404,'不支持该请求。');
    } else {
      if ((post && (origin!==u.origin || (from && from!=='same-origin'))) || (origin!==null && origin!==u.origin)) return fail(403,'请在领取页操作。');
      if (!(post?['/login','/logout','/claim','/head','/lookup']:['/','/app.css','/app.js','/session']).includes(path)) return fail(404,'不支持该请求。');
    }
    const hdr = new Headers();
    const ip=req.headers.get('cf-connecting-ip');
    if (!ip || !/^[0-9a-fA-F.:]{2,45}$/.test(ip)) return fail(403,'请求来源无法验证。');
    hdr.set('X-Xchain-Proto','https');hdr.set('X-Xchain-Client',ip);
    for(const k of ['origin','accept','content-type', ...(!wallet?['cookie','x-team-page','sec-fetch-site']:[])]){
      if (req.headers.has(k)) hdr.set(k,req.headers.get(k));
    }
    let body;
    if(post) {
      const limit=wallet?200128:512;
      const type=hdr.get('content-type')?.split(';')[0].toLowerCase().trim();
      if(type!==(!wallet && (path==='/login'||path==='/logout')?'application/x-www-form-urlencoded':'application/json'))return fail(415,'请检查提交格式。');
      if(+req.headers.get('content-length')>limit || req.headers.has('content-encoding')) return fail(413,'请求过大。');
      if(!req.body)return fail(400,'缺少请求内容。');
      const buf=new Uint8Array(limit);let length=0;
      const reader=req.body.getReader();
      for(;;) {
        const {value,done}=await reader.read(); if(done)break;
        if((length+value.byteLength)>limit){await reader.cancel();return fail(413,'请求过大。')}
        buf.set(value,length);length+=value.byteLength;
      }
      body=buf.slice(0,length);
    }
    try{
      const res=await env.ORIGIN.fetch('http://'+u.hostname+path,{method:req.method,headers:hdr,body,redirect:'manual',signal:AbortSignal.timeout(13000)});
      if(res.status>=300 && res.status<400 && (wallet || res.status!==303 || res.headers.get('location')!=='/'))return fail(502,'服务返回异常。');
      const out=new Headers(noCache);
      for (const h of ['content-type','content-security-policy','retry-after','referrer-policy','permissions-policy','x-frame-options','cross-origin-resource-policy','clear-site-data',...(!wallet?['set-cookie','location','vary']:[])]){
        if (res.headers.has(h))out.set(h,res.headers.get(h));
      }
      return new Response(res.body,{status:res.status,headers:out});
    }catch{return fail(503,'服务连接暂不可用。请按原交易编号查询，切勿重复提交。')}
  }
};
