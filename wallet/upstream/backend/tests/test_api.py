"""Offline request and throttling checks. No node or credentials."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.app import create_app
from server.service import decode
import asyncio,httpx
class Probe:
    def __init__(self):self.inputs=[]
    def view(self,**kw):return dict(ok=True)
    def submit(self,raw,broadcast):
        self.inputs.append((raw,broadcast))
        decode(raw)
        raise AssertionError()
async def exercise():
    w=Probe()
    domain='internal.test'
    site=create_app(w,domain)
    opts={'x-forwarded-proto':'https','origin':'chrome-extension://'+'a'*32,'cf-connecting-ip':'192.0.2.10'}
    n=0
    async def req(exp,method='GET',path='/v1/status',h=None,**kwargs):
        nonlocal n
        r=await c.request(method,path,headers=opts if h is None else h,**kwargs)
        assert r.status_code==exp,(path,r.status_code,exp)
        assert r.headers.get('cache-control')=='no-store'
        n+=1
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=site,client=('127.0.0.1',123)),base_url='http://'+domain) as c:
        await req(200)
        await req(403,h={})
        for h in [{'origin':'https://invalid.test'},{'host':'invalid.test'},{'x-forwarded-proto':'http'}]:
            await req(403,h={**opts,**h})
        await req(403,path='/v1/status?param=no')
        await req(403,path='/v1/wallet/ordinary?account=account&daily='+'0'*64)
        await req(404,path='/docs')
        await req(404,path='/rpc')
        await req(405,path='/v1/broadcast')
        await req(400,'POST','/v1/preflight',json={'raw':'00'})
        await req(400,'POST','/v1/broadcast',json={'unsigned':'00'})
        await req(413,'POST','/v1/preflight',json={'raw':'a'*200200})
        await req(415,'POST','/v1/preflight',content=b'x')
        assert w.inputs==[('00',False)]
        for count in range(49):
            await req(200 if count<48 else 429,h={**opts,'cf-connecting-ip':'192.0.2.11'})
        for count in range(9):
            await req(400 if count<8 else 429,'POST','/v1/preflight',h={**opts,'cf-connecting-ip':'192.0.2.11'},json={})
        await req(200,h={**opts,'cf-connecting-ip':'192.0.2.12'})
        for count in range(68):
            await req(200 if count<67 else 429,h={**opts,'cf-connecting-ip':'198.51.100.'+str(1+count)})
    print('protocol and per-client/global throttle checks passed',n)
if __name__=='__main__':asyncio.run(exercise())
