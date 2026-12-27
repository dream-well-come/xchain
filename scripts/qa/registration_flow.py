"""One bounded registration on a purpose-created Chrome for Testing profile.

No seed material, no alternate recipient, no retries of unsafely interrupted
writes. Only use after an explicitly approved registration_grant.py payment.
"""
from contextlib import closing
import fcntl
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import sys
import time
import traceback

from playwright.sync_api import expect, sync_playwright
from xchain import address, address_script, p2pqh, sha256, Transaction, TxOutput
from xchain.protocol import Account

import lite_team_trade as qa
from merged_browser import button, check_manifest
from registration_device import save
from registration_entry import registration_window


def confirmed(txid):
    assert qa.HASH.fullmatch(txid)
    until = time.monotonic() + 640
    while time.monotonic() < until:
        with closing(HTTPConnection('127.0.0.1',4178,timeout=20)) as c:
            c.request('GET','/api/extension/v1/tx/'+txid,headers={'X-Web3AI-Wallet':'2.2'})
            r = c.getresponse()
            raw = r.read(16384)
            if r.status == 200:
                data = json.loads(raw)
                assert data['txid']==txid and data['state'] != 'detached'
                if data['state']=='confirmed' and data['confirmations']>0:
                    assert data['height'] >= 2073
                    return data['height']
        time.sleep(9)
    raise TimeoutError('confirmation')


class Trial:
    def __init__(self,user,grant):
        self.user = user
        self.grant = grant
        self.ordinary = grant['address']
        self.device = qa.devices['seller']
        self.pub = bytes.fromhex(self.device['publicKey'])
        self.daily = address(self.pub,'xctest2')
        self.allow_send = False
        self.allow_register = False
        self.hold = None
        self.sent = False
        self.registered = False
        self.session_signed = False
        self.fee = None
        assert self.daily != self.ordinary and sha256(self.pub).hex()==self.device['account']['keys'][0]
        user.ctx.route(re.compile(r'^https?://'),self.limit)

    def limit(self,route):
        try:
            req = route.request
            assert req.url.startswith(qa.SITE+'/') and req.redirected_from is None
            path = req.url[len(qa.SITE):]
            if req.method != 'GET':
                assert req.method=='POST' and not self.user.errors
                data = req.post_data_json
                if path=='/api/plugin/connect':
                    s = data['snapshot']
                    assert all(s[k]==self.device[k] for k in self.device)
                    if s['status']=='unregistered':
                        assert s['did'] is None and s['registrationTxId']==qa.record['internal']
                        assert 'registration' not in qa.record
                    else:
                        assert s['status']=='active' and s['did']==qa.record['registration']
                        assert 'registrationTxId' not in s
                elif path=='/api/plugin/authorize':
                    if 'digest' in data['result']:
                        assert self.allow_register and not self.registered and 'registerAttempt' in qa.record
                        self.registered=True
                    else:
                        assert set(data['result'])=={'publicKey','signature'}
                        assert 'registration' in qa.record and not self.session_signed
                        self.session_signed=True
                elif path=='/api/plugin/logout':
                    assert self.session_signed and data=={}
                elif path=='/api/extension/v1/protocol/check':
                    assert data['action']=='connect'
                    if data['params']:
                        assert self.allow_register
                        self.registration(data['params']['registration'])
                elif path in ('/api/extension/v1/preflight','/api/extension/v1/broadcast'):
                    assert self.allow_send and not self.sent and set(data)=={'raw'}
                    tx = Transaction.parse(bytes.fromhex(data['raw']))
                    assert len(tx.inputs)==1 and tx.inputs[0].txid==self.grant['txid'] and tx.inputs[0].vout==0
                    assert tx.outputs==(TxOutput(150000,p2pqh(self.pub)),
                                        TxOutput(15000-self.fee,address_script(self.ordinary,'xctest2')))
                    if path.endswith('preflight'):
                        assert self.hold is None
                        self.hold=tx.txid
                    else:
                        assert self.hold==tx.txid and 'internal' not in qa.record
                        self.sent=True
                        qa.checkpoint('internal',tx.txid)
                else:
                    raise AssertionError()
        except Exception as error:
            print('Blocked request',type(error).__name__,traceback.extract_tb(error.__traceback__)[-1].lineno,flush=True)
            self.user.errors.append('unexpected request')
            return route.abort()
        return route.continue_()

    def registration(self,params):
        a = self.device['account']
        account = Account(tuple(bytes.fromhex(k) for k in a['keys']),a['delay'])
        assert params['prevout']==dict(amount=150000,script=p2pqh(self.pub).hex())
        tx = Transaction.parse(bytes.fromhex(params['raw']))
        assert len(tx.inputs)==1 and tx.inputs[0].txid==qa.record['internal'] and tx.inputs[0].vout==0
        assert tx.outputs==(TxOutput(100000,account.identity_lock),TxOutput(0,account.registration.script))

    def wait_prompt(self, follow):
        u=self.user
        u.page.bring_to_front()
        if not follow:
            u.launcher.click()
            u.page.locator('[data-connect-now]').click()
        end=time.monotonic()+540
        while time.monotonic()<end:
            assert not u.errors
            if any(p.url.startswith(qa.PREFIX+'protocol.html#') for p in u.ctx.pages):
                return
            status=u.page.locator('[data-plugin-panel] [role=status]')
            if u.page.locator('[data-connect-now]:enabled').count() and not u.page.get_by_text('检查进度',exact=True).count():
                print('Stopped',re.sub('[^一-鿿，。 ]','',status.inner_text())[:80],flush=True)
                raise AssertionError('Registration stopped')
            u.page.wait_for_timeout(300)
        raise TimeoutError('Automatic continuation')

    def login(self, follow):
        u=self.user
        self.wait_prompt(follow)
        assert u.did==qa.record['registration'] and not self.session_signed
        u.prompt('登录身份验证')
        u.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        assert u.state()['did']==qa.record['registration'] and self.session_signed and not u.errors
        expect(u.launcher.locator('[data-wallet-did]')).to_have_attribute('title',u.did)
        print('PASS single login signature and confirmed DID displayed',flush=True)
        u.launcher.click()
        u.page.locator('[data-disconnect]').click()
        u.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        u.did=None
        assert u.state()['chain']['guest'] and not u.errors

    def prepare(self):
        u = self.user
        page=registration_window(u)
        print('PASS unregistered wallet opens its local registration flow without signing in',flush=True)
        worker=next(w for w in u.ctx.service_workers if w.url==qa.PREFIX+'protocol-unified-2.2.4.js')
        # Check the disposable wallet without changing its saved service.
        assert worker.evaluate('chrome.runtime.getManifest().version')=='2.2.4'
        assert worker.evaluate("""async addr => {
            const {unifiedWallet,sending}=await chrome.storage.local.get(['unifiedWallet','sending'])
            return !sending && unifiedWallet.ordinary.address===addr
        }""",self.ordinary)
        assert page.url==qa.PREFIX+'index.html#did'
        page.locator('input[name=pass]').fill(u.secret)
        button(page,'解锁').click()
        page.locator('form.stack .big, main [role=alert], main [role=status]').first.wait_for(timeout=55000)
        if not page.locator('form.stack .big').count():
            print('Review',re.sub('[^一-鿿，。 ]','',page.locator('main [role=alert], main [role=status]').first.inner_text())[:80])
            raise AssertionError()
        assert page.locator('form.stack code').inner_text()==self.daily
        assert page.locator('form.stack .big').inner_text().strip()=='0.0015 测试币'
        text=page.locator('form.stack').inner_text()
        assert '普通收款' in text and '首次登记' in text and not u.errors
        fee=re.search(r'手续费\s*0\.(\d{1,8})(?!\d)',text)
        assert fee
        self.fee=int(fee[1].ljust(8,'0'))
        assert 0<self.fee<=10000 and self.fee+self.grant['fee']+165000<=200000
        assert 'sendAttempt' not in qa.record
        qa.checkpoint('sendAttempt',self.fee)
        print('Verified daily address, own ordinary source, registration amount and fee',self.fee,flush=True)
        self.allow_send=True
        button(page,'确认签名并发送').click()
        page.locator('main h2, main [role=alert]').first.wait_for(timeout=80000)
        assert not u.errors and self.sent and self.hold==qa.record['internal']
        expect(page.locator('main code')).to_have_text(self.hold)
        print('PASS internal transfer submitted once',flush=True)
        page.close()

    def register(self,follow):
        self.allow_register=True
        u=self.user
        self.wait_prompt(follow)
        assert not u.did and not self.session_signed
        prompts=[r.json()['prompt'] for path,code,r in u.events if path=='/api/plugin/connect' and code==200]
        assert len(prompts)==1 and prompts[0]['action']=='connect'
        self.registration(prompts[0]['params']['registration'])
        u.prompt('登记协议身份',point=qa.record['internal']+':0',guard='registerAttempt')
        end=time.monotonic()+80
        while time.monotonic()<end:
            assert not u.errors
            for path,code,r in u.events:
                if path=='/api/plugin/authorize' and 'digest' in r.request.post_data_json['result']:
                    assert self.registered and code==200
                    result=r.json()
                    assert result['pending'] is True and qa.HASH.fullmatch(result['txId'])
                    qa.checkpoint('registration',result['txId'])
                    print('PASS registration submitted once, no preallocation file',flush=True)
                    return
            u.page.wait_for_timeout(300)
        raise TimeoutError('register')


def main():
    if not __debug__ or sys.argv[1:]!=['--register-once']:
        raise SystemExit('One approved fresh wallet only')
    os.umask(0o077)
    check_manifest()
    assert Path(os.environ['CHROME_BIN']).name=='Google Chrome for Testing'
    assert qa.HOME.is_absolute() and qa.HOME==qa.HOME.resolve()
    qa.HOME=qa.private(qa.HOME/'qa-did-221',True)
    lock=os.open(qa.HOME/'lite-team-trade.lock',os.O_CREAT|os.O_NOFOLLOW|os.O_RDWR,0o600)
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    qa.RECEIPT=qa.HOME/'registration-flow.json'
    if qa.RECEIPT.exists():
        qa.record.update(qa.read(qa.RECEIPT.name))
    qa.devices.update(qa.read('devices.json'))
    grant=qa.read('grant.json')
    assert grant['role']=='buyer' and grant['address']==qa.read('device.json')['ordinary']
    assert grant['status']=='confirmed' and grant['amount']==165000 and 0<grant['fee']<=10000
    assert grant['vout']==0 and confirmed(grant['txid'])==grant['height']
    print('PASS grant confirmed at height',grant['height'],flush=True)
    qa.EXTENSION=qa.EXTENSION.with_name('dist-unified')
    qa.SERVICE=qa.SITE
    with sync_playwright() as pw, qa.actor(pw,'seller') as u:
        trial=Trial(u,grant)
        started='internal' not in qa.record
        if started:
            assert 'sendAttempt' not in qa.record
            trial.prepare()
        submitted='registration' not in qa.record
        if submitted:
            assert 'registerAttempt' not in qa.record
            trial.register(started)
        trial.login(submitted)
        print('PASS internal confirmed at height',confirmed(qa.record['internal']),flush=True)
        print('PASS DID confirmed at height',confirmed(qa.record['registration']),flush=True)
        path=qa.HOME/'lite-team-trade.json'
        data=dict(sellerRegistration=qa.record['registration'])
        if not path.exists():
            save(path,data)
        assert qa.read(path.name)==data


if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        print('STOP',type(exc).__name__,[(f.name,f.lineno) for f in traceback.extract_tb(exc.__traceback__)
              if f.filename in (__file__,qa.__file__)],flush=True)
        sys.exit(1)
