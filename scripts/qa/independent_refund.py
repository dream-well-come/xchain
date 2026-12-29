"""Disposable Chrome + actual isolated xctest2. No configured wallet or network.

Browser requests stay in-process. --remote uses the actual recovery ASGI
gateway, a synthetic HTTPS origin and a temporary manifest pre-grant for
that origin. The chain anchor and displayed height are fixtures. The SDK,
original lock, signature, preflight and confirmation use an offline node.
"""
from pathlib import Path
import json
import os
import re
import secrets
import shutil
import sys
import tempfile

from playwright.sync_api import expect, sync_playwright
from merged_browser import EXT, Offline, REMOTE, STATUS, button, create

ROOT = Path(__file__).resolve().parents[2]
DIST = Path(os.environ.get('WALLET_QA_DIST', ROOT / 'wallet/dist-unified'))
BACKEND = ROOT / 'wallet/upstream/backend'
sys.path[:0] = [str(BACKEND), str(BACKEND/'tests'), str(ROOT/'market/community/rc2'), str(ROOT/'scripts/team')]
from test_protocol_lab import node, Person, FEE
from server.service import Rejected, Wallet
from refund import ticket
from xchain import Key, TxOutput, address, p2pqh, sha256
from xchain.protocol import Account, Coin, Payment, fund

API = 'http://127.0.0.1:24972/v1/'
RECOVERY = 'https://recovery.example.org'
GATEWAY = RECOVERY + '/v1/'


class Follower(Offline):
    bad_network = False
    broadcasts = 0
    checks = 0
    lose_reply = True
    local_down = remote_down = fork = reject = False
    remote_offset = 0
    wrong_tx = False
    missing_capability = False
    last_rpc = None

    def respond(self, route):
        req = route.request
        remote = req.url.startswith(GATEWAY)
        if not req.url.startswith(API) and not remote:
            assert not self.offline or not req.url.startswith('http://127.0.0.1:4178')
            return super().respond(route)
        assert self.password not in (req.post_data or '') and 'cookie' not in req.headers
        assert 'authorization' not in req.headers and 'referer' not in req.headers
        target = req.url[len(GATEWAY if remote else API):]
        if (remote and self.remote_down) or (not remote and self.local_down):
            return route.abort()
        def gateway():
            headers = {'x-forwarded-proto':'https'}
            for key in ('origin', 'content-type'):
                if key in req.headers:
                    headers[key] = req.headers[key]
            return self.gateway.request(req.method, '/v1/' + target, headers=headers, content=req.post_data)
        if target == 'status':
            status = gateway().json() if remote else self.wallet.status()
            assert status['lab'] is True and status['height'] >= 102
            if remote:
                assert status['recovery'] == 'xctest2/recovery/1'
                if self.missing_capability:
                    del status['recovery']
            status['height'] += 2073
            status.update(lab=False, teamAnchor=STATUS['teamAnchor'], checkpoint=STATUS['checkpoint'])
            if self.bad_network:
                status['teamAnchor'] = 'ee'*32
            if remote:
                status['height'] += self.remote_offset
                if self.fork:
                    status['tip'] = 'ce'*32
            return route.fulfill(json=status)
        if target.startswith('tx/'):
            r = gateway().json() if remote else self.wallet.view(tid=target[3:])
            if r['height']:
                r['height'] += 2073
            if self.wrong_tx:
                r['txid'] = 'ee'*32
            return route.fulfill(json=r)
        assert target in ('protocol/check','protocol/preflight','protocol/broadcast')
        data = req.post_data_json
        assert data['action'] == 'signRefund' and req.method == 'POST'
        assert req.headers.get('origin') == EXT[:-1]
        self.last_rpc = 'remote' if remote else 'local'
        if target == 'protocol/check':
            self.checks += 1
            assert 'raw' not in data
            if remote and self.reject:
                return route.fulfill(json={'code':'REPLAY'}, status=409)
        elif remote:
            # No signed material in a remote preflight, only one final submission.
            assert target == 'protocol/broadcast'
        if remote:
            response = gateway()
            if response.status_code != 200:
                return route.fulfill(json=response.json(), status=response.status_code)
            result = response.json()
        else:
            try:
                result = self.wallet.protocol(data, target.split('/')[1])
            except Rejected as err:
                return route.fulfill(json={'code':err.code}, status=err.status)
        if target == 'protocol/check':
            result['height'] += 2073
        if target == 'protocol/broadcast':
            self.broadcasts += 1
            assert self.broadcasts == 1
            self.sent = result['txid']
            if self.lose_reply:
                return route.abort()
        return route.fulfill(json=result)


def execute(ctx, client, use_remote):
    net = Follower(secrets.token_hex(24))
    net.offline = False
    net.wallet = Wallet.from_environment()
    if use_remote:
        from fastapi.testclient import TestClient
        from claim_gateway import RecoveryWallet, gateway_app
        from server.ledger import Index
        class Fixture(RecoveryWallet):
            def status(self):
                return net.wallet.status()
        net.backend = Fixture(client, client, Index(':memory:'))
        net.gateway = TestClient(gateway_app(net.backend, 'recovery.example.org'), base_url=RECOVERY,
                                 client=('127.0.0.1', 8443))
    ctx.route(re.compile(r'^https?://'), net.intercept)
    home = ctx.new_page()
    create(home,net)
    keys = home.evaluate("async () => (await chrome.storage.local.get('unifiedWallet')).unifiedWallet.protocol.keys")
    buyer = Account(tuple(map(bytes.fromhex,keys['account']['keys'])),keys['account']['delay'])
    seller = Person().account
    refunder = sha256(bytes.fromhex(keys['refundPublicKey']))
    operator = Key.generate()
    def mine(n=1):
        assert len(client.call('generatetoaddress',n,address(operator.pubkey))) == n
    for _ in range(6):
        mine(18)
    amount = 123456
    base = client.call('getblock',client.call('getblockhash',1),1)['tx'][0]
    coin = Coin(base,0,TxOutput(5000000000,p2pqh(operator.pubkey)))
    value = amount + 2*FEE
    source = fund(coin,operator,(TxOutput(value,p2pqh(operator.pubkey)),
                 TxOutput(coin.value-value-FEE,p2pqh(operator.pubkey))),FEE)
    client.broadcast(source)
    mine()
    h = client.call('getblockcount')+1
    payment = Payment(h,sha256(operator.pubkey),refunder,buyer.lock,sha256(b'lab-secret'),
                      (TxOutput(amount,seller.lock),),FEE)
    lock = payment.create(Coin.at(source),operator,FEE)
    client.broadcast(lock)
    mine(18)
    mine(18)
    record = ticket(lock.txid,payment,(seller,buyer))
    assert len(record['accounts']) == 2
    print('PASS minted temporary isolated order, no community',flush=True)
    net.offline = True
    home.reload()
    with ctx.expect_page() as event:
        button(home,'独立退款').click()
    page = event.value
    page.set_default_timeout(45000)
    expect.set_options(timeout=45000)
    page.on('pageerror',lambda _: net.violations.append(('pageerror',0)))
    page.wait_for_url(EXT+'refund.html')
    state = page.locator('#status')
    def read(t=record,txid=lock.txid):
        page.locator('#file').set_input_files(dict(name='refund.json',mimeType='application/json',
            buffer=json.dumps(t).encode()))
        page.locator('#expected').fill(txid)
        page.locator('#check').click()
    def sign(password=net.password):
        page.locator('#confirm').check()
        page.locator('#password').fill(password)
        page.locator('#submit').click()
    read(txid='ab'*32)
    expect(state).to_contain_text('不符')
    read(dict(record,genesis='aa'*32))
    expect(state).to_contain_text('网络')
    other = json.loads(json.dumps(record))
    other['payment'][2] = 'ab'*32
    read(other)
    expect(state).to_contain_text('身份')
    other['payment'][2] = record['payment'][2]
    other['payment'][3] = other['payment'][5][0][1]
    read(other)
    expect(state).to_contain_text('不符')
    read(ticket(lock.txid,payment))
    expect(state).to_contain_text('旧凭据')
    assert not net.checks
    print('PASS rejected wrong lock, genesis, authority, replacement destination and missing descriptors',flush=True)
    net.bad_network = True
    read()
    expect(state).to_contain_text('网络')
    net.bad_network = False
    read()
    expect(state).to_contain_text('尚未到退款高度')
    mine()
    assert client.call('getblockcount') == h+36
    bad_amount = json.loads(json.dumps(record))
    bad_amount['payment'][5][0][0] += 1
    read(bad_amount)
    expect(state).to_contain_text('不符',timeout=45000)
    read()
    expect(state).to_contain_text('已到退款高度')
    expect(page.locator('#details')).to_contain_text('0.00123456 测试币')
    expect(page.locator('#details')).to_contain_text('0.0005 测试币')
    expect(page.locator('#details')).to_contain_text(net.protocol)
    button(page,'签名并提交退款').click()
    expect(state).to_contain_text('请先核对')
    button(page,'取消').click()
    expect(page.locator('#review')).to_be_hidden()
    read()
    sign('incorrect')
    expect(state).to_contain_text('钱包密码')
    read()
    expect(state).to_contain_text('已到退款高度')
    mine()
    sign()
    expect(state).to_contain_text('区块或分支已变化')
    assert not net.broadcasts and not client.call('getrawmempool')
    print('PASS wrong network, early H+35, tampered principal, H+36, consent, cancellation, password, changed tip',flush=True)
    page.locator('#node-settings summary').click()
    def add(origin):
        page.locator('#node-url').fill(origin)
        page.locator('#add-node').click()
    add('https://account:secret@invalid.example/endpoint')
    expect(state).to_contain_text('请填写')
    for bad in (REMOTE[:-4], 'https://wallet.xchain-team.workers.dev:8443', 'https://faucet.xchain-team.workers.dev'):
        add(bad)
        expect(state).to_contain_text('独立恢复服务')
    page.evaluate("url => chrome.storage.local.set({independentNodes:[url]})", REMOTE[:-4])
    expect(page.locator('#nodes')).not_to_contain_text('wallet.xchain-team')
    print('PASS malformed, ordinary wallet and faucet endpoints rejected; obsolete setting ignored',flush=True)
    if use_remote:
        net.bad_network = True
        add(RECOVERY)
        expect(state).to_contain_text('网络')
        net.bad_network = False
        net.missing_capability = True
        add(RECOVERY)
        expect(state).to_contain_text('未提供独立退款')
        expect(page.locator('#nodes')).not_to_contain_text(RECOVERY)
        net.missing_capability = False
        add(RECOVERY)
        expect(page.locator('#nodes')).to_contain_text(RECOVERY)
        net.fork = True
        before = net.checks
        read()
        expect(state).to_contain_text('不同区块')
        assert net.checks == before
        net.fork = False
        net.remote_offset = -1
        read()
        expect(state).to_contain_text('已到退款高度')
        assert net.last_rpc == 'local'
        net.remote_offset = 0
        net.missing_capability = True
        read()
        expect(state).to_contain_text('已到退款高度')
        assert net.last_rpc == 'local'
        net.missing_capability = False
        net.reject = True
        before = net.checks
        read()
        expect(state).to_contain_text('该来源已用过')
        assert net.checks == before + 1 and net.last_rpc == 'remote'
        net.reject = False
        read()
        expect(state).to_contain_text('已到退款高度')
        assert net.last_rpc == 'remote'
        net.remote_down = True
        sign()
        expect(state).to_contain_text('无法连接')
        assert not net.broadcasts and not client.call('getrawmempool')
        read()
        expect(state).to_contain_text('已到退款高度')
        assert net.last_rpc == 'local'
        button(page,'移除').click()
        expect(page.locator('#review')).to_be_hidden()
        expect(page.locator('#nodes')).not_to_contain_text(RECOVERY)
        print('PASS HTTPS gateway, anchors, capability, divergent tips, stale node, no fallback on replay, pinned approval, read failover, removal',flush=True)
        net.local_down = True
        net.remote_down = False
        add(RECOVERY)
        expect(page.locator('#nodes')).to_contain_text(RECOVERY)
    read()
    expect(state).to_contain_text('已到退款高度')
    sign()
    expect(state).to_contain_text('提交结果未知',timeout=45000)
    assert net.broadcasts == 1 and net.sent in client.call('getrawmempool')
    assert net.last_rpc == ('remote' if use_remote else 'local')
    page.reload()
    net.wrong_tx = True
    read()
    expect(state).to_contain_text('不符')
    assert net.broadcasts == 1
    net.wrong_tx = False
    read()
    expect(state).to_contain_text('退款待确认')
    mine()
    page.locator('#check').click()
    expect(state).to_contain_text('退款已确认')
    assert client.get_output(net.sent,0) == TxOutput(amount,buyer.lock)
    assert net.broadcasts == 1
    net.clean()
    print('PASS', net.last_rpc,'Chrome refund signature, SDK preflight, isolated broadcast, lost ACK, reload, wrong txid, principal, no duplicate',flush=True)
    net.wallet.index.db.close()
    if use_remote:
        net.gateway.close()
        net.backend.index.db.close()


if __name__ == '__main__':
    if not __debug__: raise RuntimeError('assertions required')
    assert (DIST/'refund.html').is_file()
    with tempfile.TemporaryDirectory(prefix='independent-refund-') as root, node(Path(root)) as local, sync_playwright() as pw:
        if '--remote' in sys.argv[1:]:
            # Headless Chromium cannot interact with the native grant dialog.
            # Pre-grant exactly one intercepted origin to this disposable copy.
            DIST = Path(shutil.copytree(DIST, Path(root)/'fixture'))
            path = DIST/'manifest.json'
            manifest = json.loads(path.read_text())
            assert manifest['optional_host_permissions'] == ['https://*/*']
            assert RECOVERY+'/*' not in manifest['host_permissions']
            manifest['host_permissions'].append(RECOVERY+'/*')
            path.write_text(json.dumps(manifest))
        ctx = pw.chromium.launch_persistent_context(
            str(Path(root)/'chrome'), executable_path=os.environ['CHROME_BIN'], headless=True,
            args=['--disable-extensions-except='+str(DIST),'--load-extension='+str(DIST),
                  '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:1',
                  '--proxy-bypass-list=<-loopback>','--disable-background-networking',
                  '--disable-sync','--disable-component-update','--no-first-run','--disable-quic'])
        try:
            execute(ctx,local, use_remote='--remote' in sys.argv[1:])
        finally:
            ctx.close()
