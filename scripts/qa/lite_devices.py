"""Provision two independent Chrome test wallets for the approved team QA flow.
No spending. Only run before the Lite market is started on the same origin.
"""
import http.client
import json
import os
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SITE = 'http://127.0.0.1:4178'
ID = 'bpapooifejpapdoniekijamckafeijom'
PREFIX = 'chrome-extension://'+ID+'/'
DIST = ROOT / 'wallet/dist-team'
PAGE = b"""<!doctype html><button>Connect xChain test wallet</button>
<script>document.querySelector("button").onclick=async()=>{
 const id=crypto.randomUUID().replaceAll("-","");
 const result=await chrome.runtime.sendMessage("bpapooifejpapdoniekijamckafeijom",
 {id,v:1,action:'connect',params:{},network:'xctest2'});
 window.response=result?.v===1 && result.id===id && result.ok ? result.result : {error:true}
}</script>"""


class Local(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get('Host') != '127.0.0.1:4178' or self.path!='/':
            return self.send_error(404)
        self.send_response(200)
        self.send_header('Content-Type','text/html')
        self.send_header('Cache-Control','no-store')
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self,*args):
        pass


def check():
    conn=http.client.HTTPConnection('127.0.0.1',24972,timeout=16)
    try:
        conn.request('GET','/v1/status')
        res=conn.getresponse()
        assert res.status == 200
        s=json.loads(res.read())
        assert s.get('lab',False) is False and s['network']=='xctest2' and s['height']>=2073
        assert s['teamAnchor']=='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
        assert s['checkpoint']=='eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224'
    finally:
        conn.close()


def device(pw,path,password):
    assert not path.is_symlink()
    path.mkdir(mode=0o700,exist_ok=True)
    assert not path.stat().st_mode & 0o077
    browser=pw.chromium.launch_persistent_context(str(path),executable_path=os.environ['CHROME_BIN'],
        headless=True,args=['--load-extension='+str(DIST),'--disable-extensions-except='+str(DIST),
        '--disable-background-networking','--disable-component-update','--disable-sync',
        '--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--proxy-server=http://127.0.0.1:1'])
    try:
        worker=browser.service_workers[0] if browser.service_workers else browser.wait_for_event('serviceworker')
        assert worker.url==PREFIX+'protocol-worker.js'
        p=browser.new_page()
        p.goto(SITE+'/')
        p.locator('button').click()
        until=time.monotonic()+60
        while time.monotonic()<until:
            if p.evaluate('Boolean(window.response)'):
                break
            pops=[q for q in browser.pages if q.url.startswith(PREFIX+'protocol.html#')]
            if pops:
                q=pops[0]
                q.locator('#approve').wait_for()
                assert q.locator('#title').inner_text()=='连接网页' and q.locator('#origin').inner_text()==SITE
                assert '团队测试链' in q.locator('#mode').inner_text()
                if q.locator('#repeat').is_visible():
                    q.locator('#repeat').fill(password)
                q.locator('#password').fill(password)
                q.locator('#approve').click()
                break
            p.wait_for_timeout(120)
        p.wait_for_function('Boolean(window.response)',timeout=65000)
        r=p.evaluate('window.response')
        assert r['network']=='xctest2' and r.get('status')=='unregistered' and not r.get('did') and r.get('walletFunding')
        return r
    finally:
        browser.close()


def main():
    if not __debug__ or sys.argv[1:]!=['--team-setup']:
        raise SystemExit('Use --team-setup with assertions enabled')
    os.umask(0o077)
    home=Path(os.environ['WEB3AI_LITE_HOME'])
    assert home.is_absolute() and home.resolve()==home and not home.stat().st_mode & 0o077 and home.stat().st_uid==os.getuid()
    for name in ['devices.json','allocations.json']:
        assert not (home/name).exists()
    assert json.loads((DIST/'manifest.json').read_text())['host_permissions']==['http://127.0.0.1:24972/*']
    check()
    key=home/'qa-passwords.json'
    if not key.exists():
        assert all(not (home/('qa-'+role)).exists() for role in ('seller','buyer'))
        with key.open('x') as f:
            json.dump({k:secrets.token_hex(32) for k in ('seller','buyer')},f)
    assert key.is_file() and not key.is_symlink() and key.stat().st_uid==os.getuid() and not key.stat().st_mode & 0o077
    auth=json.loads(key.read_text())
    devices={}
    with ThreadingHTTPServer(('127.0.0.1',4178),Local) as server, sync_playwright() as pw:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            for k in ['seller','buyer']:
                devices[k]=device(pw,home/('qa-'+k),auth[k])
                print('Verified team connection',k,'height',devices[k]['height'],flush=True)
            assert devices['seller']['address']!=devices['buyer']['address']
            with (home/'devices.json').open('x') as f:
                json.dump(devices,f)
        finally:
            server.shutdown()


if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        # A browser error can include Playwright's fill arguments.
        sys.exit('测试钱包初始化中止，请核对原资料。'+type(exc).__name__)
