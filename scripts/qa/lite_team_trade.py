"""Single controlled 2.1.0 team plugin trade. QA profiles only, no personal browser."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import sys
import time

from playwright.sync_api import sync_playwright, expect

SITE = 'http://127.0.0.1:4178'
SERVICE = 'http://127.0.0.1:24972'
EXTENSION = Path(__file__).resolve().parents[2] / 'wallet/dist-team'
PREFIX = 'chrome-extension://bpapooifejpapdoniekijamckafeijom/'
ROLES = ('seller', 'buyer')
HOME = Path(os.environ.get('WEB3AI_LITE_HOME', ''))
RECEIPT = HOME / 'lite-team-trade.json'
TIMEOUT = 100_000
HASH = re.compile('[a-f0-9]{64}')
PRIVATE = 'private-lite.example'
record = {}
devices = {}
allocations = {}


def private(path, directory=False):
    assert not path.is_symlink() and (path.is_dir() if directory else path.is_file()), 'QA path'
    st = path.stat()
    assert st.st_uid == os.getuid() and not st.st_mode & 0o077 and (directory or st.st_nlink == 1), 'QA permissions'
    return path


def read(name):
    return json.loads(private(HOME / name).read_bytes())


def save():
    tmp = RECEIPT.with_suffix('.' + secrets.token_hex(6))
    with tmp.open('x') as f:
        json.dump(record, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(RECEIPT)


def checkpoint(name, value=True):
    assert name not in record or record[name] == value, 'Changed receipt ' + name
    record[name] = value
    save()


def view(path):
    c = http.client.HTTPConnection('127.0.0.1', 24972, timeout=25)
    try:
        c.request('GET', '/v1/' + path)
        r = c.getresponse()
        if r.status in (429, 503):
            raise ConnectionError('Team wallet not ready')
        assert r.status == 200, 'Team service returned ' + str(r.status)
        return json.loads(r.read())
    finally:
        c.close()


def team():
    manifest = json.loads((EXTENSION / 'manifest.json').read_bytes())
    assert manifest['version'] == '2.1.0' and manifest['host_permissions'] == [SERVICE + '/*']
    s = view('status')
    assert s['network']=='xctest2' and s['height'] >= 2073 and not s.get('lab')
    assert s['genesis'] == '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'
    assert s['checkpoint'] == 'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224'
    assert s['teamAnchor'] == '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
    return s


def source(role, kind):
    row = allocations[role][kind]
    assert HASH.fullmatch(row['txid']) and row['vout'] == 0 and row['status'] == 'confirmed'
    assert int(row['amount']) == (150000 if kind == 'registration' else 250000)
    return row['txid'] + ':0'


def confirmed(txid):
    assert HASH.fullmatch(txid)
    tx = view('tx/' + txid)
    assert tx['txid'] == txid
    if tx['state'] == 'confirmed' and tx['confirmations'] > 0:
        return tx['height']


class Actor:
    def __init__(self, ctx, role):
        self.ctx, self.role = ctx, role
        self.secret = read('qa-passwords.json')[role]
        self.address = devices[role]['address']
        self.did = None
        self.events, self.errors = [], []
        self.page = ctx.new_page()
        ctx.on('response', self.response)
        ctx.on('request', self.privacy)
        self.page.goto(SITE + '/')
        self.launcher = self.page.locator('[data-wallet-connect]:visible')
        self.launcher.wait_for()
        self.state()

    def privacy(self, r):
        if r.url.startswith(('http:', 'https:')):
            payload = r.url.encode() + (r.post_data_buffer or b'')
            if not r.url.startswith((SITE+'/', SERVICE+'/')) or any(
                    k in payload for k in (self.secret.encode(), b'privateKey', b'seedPhrase', PRIVATE.encode())):
                self.errors.append('nonlocal or private request')

    def response(self, r):
        if r.url.startswith(SITE + '/api/') and r.request.method == 'POST':
            path = r.url[len(SITE):]
            self.events.append((path, r.status, r))
            if r.status >= 400 and r.status != 428:
                try:
                    error = r.json().get('error','')
                    message = re.sub(r'[^\u4e00-\u9fff，。、 ]','',error)[:90]
                    print('Request rejected',self.role,path,r.status,message,flush=True)
                except Exception:
                    print('Request failed',self.role,path,r.status,flush=True)
            if path == '/api/plugin/connect':
                s = r.request.post_data_json['snapshot']
                if not all(s.get(k) == devices[self.role][k] for k in
                           ('account', 'publicKey', 'refundPublicKey', 'address', 'network')):
                    self.errors.append('changed device')
                self.did = s.get('did')

    def state(self):
        for attempt in range(3):
            try:
                return self.snapshot()
            except ConnectionError:
                if attempt == 2:
                    raise
                self.page.wait_for_timeout(1200)

    def snapshot(self):
        s = self.page.evaluate("""async () => {
            const r = await fetch('/api/community', {cache:'no-store',redirect:'error'})
            return r.ok ? await r.json() : {httpStatus:r.status}
        }""")
        if s.get('httpStatus') in (400, 503):
            raise ConnectionError('Community sync')
        assert not self.errors and s['chain']['team'] and s['chain']['plugin'] and not s['chain']['isolated']
        assert s['chain']['height'] >= 2073 and PRIVATE not in json.dumps(s)
        if self.did:
            assert s['did'] == self.did
        return s

    def button(self, label):
        return self.page.get_by_role('button', name=label, exact=True)

    @property
    def dialog(self):
        return self.page.locator('dialog[open]:visible').last

    def prompt(self, title, *, purpose=None, terms=None, point=None, guard=None):
        end = time.monotonic() + 100
        while True:
            if self.events and self.events[-1][1] >= 400 and self.events[-1][1] != 428:
                raise AssertionError('Request failed before approval')
            pages = [p for p in self.ctx.pages if p.url.startswith(PREFIX+'protocol.html#')]
            if pages:
                assert len(pages) == 1
                popup = pages[0]
                break
            ended = self.page.locator('[data-plugin-panel] [data-connect-now]:enabled')
            if time.monotonic() > end or (title=='登录身份验证' and ended.count()):
                raise AssertionError('Missing popup ' + title)
            self.page.wait_for_timeout(180)
        popup.locator('#approve').wait_for()
        assert popup.url.startswith(PREFIX+'protocol.html#') and self.page.url.startswith(SITE+'/')
        label = '社区服务' if EXTENSION.name=='dist-unified' else '本机跟随节点'
        assert '团队测试链 · '+label in popup.locator('#mode').inner_text()
        assert popup.locator('#origin').inner_text() == SITE
        actual = popup.locator('#title').inner_text()
        if actual == '连接网页' and title == '登录身份验证':
            assert not popup.locator('#repeat').is_visible()
        else:
            assert actual == title, 'Unexpected popup'
        rows = popup.locator('#rows').inner_text()
        assert not self.errors and self.address in rows
        if actual == '登录身份验证':
            assert '不支付资金' in popup.locator('#notice').inner_text()
        if actual == '登记协议身份':
            assert point and all(x in rows for x in ('0.0015 测试币','0.001 测试币','0.0005 测试币'))
            assert popup.locator('#approve').inner_text() == '确认登记并签字'
        if purpose:
            assert purpose in rows
        if terms:
            assert HASH.fullmatch(terms) and terms in rows
        if point:
            assert point in rows, 'Unexpected funding outpoint'
        if actual == '签署备款交易':
            assert self.role=='buyer' and point and terms and '找零' not in rows
            assert all(x in rows for x in ('0.0025 测试币','0.002 测试币','0.0005 测试币'))
            assert popup.locator('#approve').inner_text() == '确认签字'
        if actual == '签署条件锁款':
            assert self.role=='buyer' and point and terms
            assert all(x in rows for x in ('①','②','③','④','本机独立钥匙',devices['seller']['address'],
                                           '0.001 测试币','0.0015 测试币','0.0005 测试币'))
            assert not popup.locator('#rights').is_checked()
            popup.locator('#rights').check()
        assert popup.url.startswith(PREFIX+'protocol.html#') and not self.errors
        popup.locator('#password').fill(self.secret)
        if guard:
            assert guard not in record, 'Prior signing attempt, reconcile receipt'
            checkpoint(guard)
        # A block may advance during a real review. Only confirm the same
        # previously approved identity request, once, with no new password.
        follow = actual in ('连接网页','登录身份验证','登记协议身份') and EXTENSION.name=='dist-unified'
        popup.locator('#approve').click()
        while not popup.is_closed():
            if follow and not self.errors:
                try:
                    updated = popup.evaluate("""() => {
                        const byId=id=>document.getElementById(id)
                        if (!byId('password')?.hidden || byId('approve').disabled ||
                            !byId('error').textContent.includes('无需重输密码')) return null
                        return [byId('title').innerText,byId('origin').innerText,byId('rows').innerText]
                    }""")
                except Exception:
                    if popup.is_closed():
                        break
                    raise
                if updated:
                    assert updated[:2]==[actual,SITE]
                    clean=lambda s:re.sub(r'第 [0-9]+ 块','第 N 块',s)
                    assert clean(rows)==clean(updated[2]) and not self.errors
                    follow=False
                    popup.locator('#approve').click()
            if time.monotonic() > end:
                raise AssertionError('Unresolved popup '+actual)
            self.page.wait_for_timeout(180)
        print('Approved', self.role, actual, flush=True)
        if actual != title:
            self.prompt(title)

    def login(self, register=False):
        self.page.bring_to_front()
        self.ctx.clear_cookies()
        if self.did:
            self.page.reload()
        self.launcher.wait_for()
        self.launcher.click()
        self.page.locator('[data-connect-now]').click()
        self.prompt('登录身份验证')
        if register:
            assert self.did is None, 'Already registered, reconcile the existing DID'
            n = len(self.events)
            self.prompt('登记协议身份', point=source(self.role, 'registration'), guard=self.role+'RegisterAttempt')
            deadline = time.monotonic()+90
            while time.monotonic() < deadline:
                for path, status, r in self.events[n:]:
                    if path != '/api/plugin/authorize' or status != 200:
                        continue
                    data = r.json()
                    if data.get('pending') is True and HASH.fullmatch(data['txId']):
                        checkpoint(self.role+'Registration', data['txId'])
                        print('Registration pending',self.role,data['txId'],flush=True)
                        return
                self.page.wait_for_timeout(300)
            raise AssertionError('Registration result unknown, do not repeat')
        self.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        self.launcher.wait_for()
        assert self.did and self.did == record[self.role+'Registration']
        s = self.state()
        assert s['did'] == self.did and not s['chain']['guest']
        print('DID verified', self.role, flush=True)


@contextmanager
def actor(pw, role):
    profile = private(HOME / ('qa-'+role), True)
    args = ['--load-extension=' + str(EXTENSION),'--disable-extensions-except=' + str(EXTENSION),
            '--disable-background-networking','--disable-sync','--disable-component-update',
            '--allow-loopback-in-peer-connection','--disable-features=WebRtcHideLocalIpsWithMdns',
            '--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            '--proxy-server=http://127.0.0.1:1']
    ctx = pw.chromium.launch_persistent_context(str(profile), args=args, headless=True,
        viewport={'width':1390,'height':960}, executable_path=os.environ['CHROME_BIN'])
    user = None
    try:
        ctx.set_default_timeout(TIMEOUT)
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
        name = 'protocol-unified-2.2.4.js' if EXTENSION.name=='dist-unified' else 'protocol-worker.js'
        if worker.url!=PREFIX+name:
            worker=ctx.wait_for_event('serviceworker',predicate=lambda w:w.url==PREFIX+name)
        assert worker.url == PREFIX+name
        if EXTENSION.name == 'dist-unified':
            ctx.clear_cookies()
        user = Actor(ctx, role)
        yield user
    except Exception:
        if user:
            print(role,'POST events',[(path,status) for path,status,_ in user.events[-6:]],flush=True)
        raise
    finally:
        ctx.close()


def click(container, name):
    container.get_by_role('button', name=name, exact=True).click()


def balance(user, amount):
    assert re.fullmatch('[a-zA-Z0-9:]+', user.address)
    account = view('wallet/' + user.address)
    assert not account.get('lab') and account['available'] == amount
    assert int(user.state()['chain']['protocolBalance']) == amount
    return account


def check_ledger(seller, buyer):
    """Cross-check the two preallocated P2PQH addresses and the two protocol accounts."""
    def entry(account, txid, delta):
        item, = (row for row in account['history'] if row['txid'] == txid)
        assert item['state'] == 'confirmed' and item['confirmations'] > 0
        assert item['delta'] == delta and item['fee'] == 50_000

    for user in (seller,buyer):
        address = allocations[user.role]['registration']['address']
        assert re.fullmatch('[a-zA-Z0-9:]+',address)
        daily = view('wallet/' + address)
        assert daily['address'] == address and not daily['available'] and not daily['pending']
        entry(daily,record[user.role+'Registration'],-150_000)
        if user is buyer:
            assert allocations['buyer']['order']['address'] == address
            entry(daily,record['termsTxId'],-250_000)
    payer = balance(buyer,0)
    entry(payer,record['termsTxId'],200_000)
    entry(payer,record['lockTxId'],-200_000)
    entry(balance(seller,100_000),record['txId'],100_000)
    checkpoint('ledger',dict(price=100_000,tradeFees=150_000,registrationFees=100_000))


def trade(seller, buyer):
    assert buyer.did != seller.did
    point = source('buyer', 'order')
    if 'nonce' not in record:
        checkpoint('nonce', secrets.token_hex(16))
    assert re.fullmatch('[a-f0-9]{32}',record['nonce'])
    title = '团队插件验收 ' + record['nonce'][:10]
    url = 'https://' + PRIVATE + '/' + record['nonce'] + '?v=4#sample'
    fingerprint = 'link-v1:' + hashlib.sha256(b'DataSovereign/link-v1\0' + url.encode()).hexdigest()
    buyer_trade = buyer.page.locator('.trade').filter(has_text=title)
    seller_trade = seller.page.locator('.trade').filter(has_text=title)

    def lookup(actor, optional=False):
        state = actor.state()
        listings = [l for l in state['listings'] if l['title'] == title]
        if not listings and optional:
            assert 'listing' not in record
            return
        listing, = listings
        assert listing['seller'] == seller.did and HASH.fullmatch(listing['id'])
        assert listing['fingerprint'] == fingerprint and listing['delivery'] == 'link'
        assert int(listing['price']) == 100_000
        if 'listing' not in record:
            checkpoint('listing',listing['id'])
        assert listing['id'] == record['listing']
        matches = [t for t in state['trades'] if t.get('listingId') == listing['id']]
        if not matches and optional:
            assert 'order' not in record
            return
        order, = matches
        assert order['seller'] == seller.did and order['buyer'] == buyer.did
        assert order['fingerprint'] == fingerprint and order['delivery'] == 'link'
        assert order['network'] == 'xctest2' and not int(order['commission'])
        assert int(order['amount']) == int(order['sellerNet']) == 100_000
        assert all(int(order[k]) == 50_000 for k in ('fundingFee', 'lockFee', 'settleFee'))
        assert order['status'] in ('ordered','pending','locked','claimPending','confirmed')
        assert order.get('id')
        for field, key in [('id','order'),('termsHash','termsHash'),('termsTxId','termsTxId'),
                           ('lockTxId','lockTxId'),('txId','txId')]:
            value = order.get(field)
            if not value and key not in record:
                continue
            assert value and (re.fullmatch('[a-f0-9]{32}',value) if key=='order' else HASH.fullmatch(value))
            if key not in record:
                checkpoint(key,value)
                print(key, value, flush=True)
            assert record[key] == value
        return order

    def poll(stage, done, seconds=160):
        end, last = time.monotonic() + seconds, None
        while time.monotonic() < end:
            try:
                order = lookup(buyer)
                height = team()['height']
                if (height,order['status']) != last:
                    last = height,order['status']
                    print('Waiting for',stage,'height',height,'status',order['status'],flush=True)
                if done(order):
                    return order
            except (ConnectionError, TimeoutError):
                pass
            buyer.page.wait_for_timeout(1500 if seconds < 200 else 9500)
        raise AssertionError('Read-only poll expired ' + stage)

    existing = lookup(seller, optional=True)
    if 'listing' not in record:
        balance(seller,0)
        balance(buyer,0)
        seller.button('发布数据').click()
        form = seller.dialog
        click(form,'开放链接')
        form.locator('[data-source-url]').fill(url)
        form.locator('[data-source-hash]').wait_for()
        form.locator('[name=title]').fill(title)
        form.locator('[name=summary]').fill('团队链插件交易验收，测试链接，仅供验证加密交付。')
        form.locator('[name=price]').fill('0.001')
        expect(form.locator('[name=delivery]')).to_have_value('link')
        click(form,'确认发布')
        seller.prompt('签署业务消息',purpose='listing')
        seller.page.locator('.grid').get_by_text(title).wait_for()
        assert not lookup(seller,optional=True) and 'listing' in record
    if not existing:
        buyer.page.reload()
        buyer.button('数据广场').click()
        assert not lookup(buyer,optional=True)
        click(buyer.page.locator('.grid .card').filter(has_text=title),'发起交易')
        click(buyer.dialog,'创建订单')
        buyer.prompt('签署业务消息',purpose='buy')
        buyer_trade.wait_for()
    order = lookup(buyer)
    print('PASS signed listing and order, exact identities, amount, fees and fingerprint',flush=True)
    pay = buyer.dialog.locator('[data-pay]')
    if not order.get('termsTxId'):
        assert 'fundingAttempt' not in record and not order.get('fundingPending')
        assert order['status'] == 'ordered' and not order.get('lockTxId')
        balance(seller,0)
        balance(buyer,0)
        buyer.button('我的交易').click()
        click(buyer_trade,'接收链接')
        if not order.get('termsHash'):
            click(buyer.dialog,'开始接收')
            seller.button('我的交易').click()
            click(seller_trade,'发送链接')
            click(seller.dialog,'连接并发送')
            seller.prompt('签署业务消息',purpose='order')
            seller.dialog.get_by_role('button',name='完成',exact=True).wait_for()
            seller.page.keyboard.press('Escape')
        pay.wait_for()
        assert PRIVATE not in buyer.dialog.inner_text()
        order = lookup(buyer)
        assert order['status']=='ordered' and order['termsHash'] and not order.get('termsTxId')
        assert not seller.errors and not buyer.errors
        print('PASS encrypted delivery and seller terms signature, plaintext hidden',flush=True)
        pay.click()
        buyer.prompt('签署备款交易',terms=order['termsHash'],point=point,guard='fundingAttempt')
        order = poll('funding submission',lambda t:t.get('termsTxId'))
    assert record['fundingAttempt'] and record['termsHash']
    if not order.get('lockTxId'):
        assert 'lockAttempt' not in record and order['status']=='ordered' and order['fundingPending']
        order = poll('funding confirmation',lambda t:confirmed(t['termsTxId']),1200)
        assert not order.get('lockTxId') and order['fundingPending']
        # Resume on the original order, with the encrypted packet from the same QA profile.
        buyer.page.reload()
        buyer.button('我的交易').click()
        click(buyer_trade,'继续锁款')
        pay.wait_for()
        assert PRIVATE not in buyer.dialog.inner_text()
        assert not seller.errors and not buyer.errors
        pay.click()
        buyer.prompt('签署条件锁款',terms=order['termsHash'],point=order['termsTxId']+':0',guard='lockAttempt')
        poll('lock submission',lambda t:t.get('lockTxId'))
    assert record['lockAttempt']
    completed = poll('claim confirmation',lambda t:t['status']=='confirmed' and confirmed(t['txId']),2700)
    assert completed['settlement'] == 'claimed'
    ids = [completed[k] for k in ('termsTxId','lockTxId','txId')]
    assert len(set(ids)) == 3
    funding, lock, claim = (confirmed(txid) for txid in ids)
    assert funding < lock == completed['lockHeight']
    assert lock + 6 == completed['firstClaim'] <= claim <= completed['lastClaim'] == lock + 36
    checkpoint('heights',dict(funding=funding,lock=lock,claim=claim))
    check_ledger(seller,buyer)
    print('PASS confirmed funding, lock, claim, balances and fees',record['heights'],record['ledger'],flush=True)
    if not completed['delivered']:
        buyer.page.reload()
        buyer.button('我的交易').click()
        click(buyer_trade,'核验链接')
        link = buyer.dialog.locator('a[target=_blank]')
        link.wait_for()
        assert link.get_attribute('href') == url
        buyer.page.keyboard.press('Escape')
        assert not lookup(buyer)['delivered']
        buyer.page.reload()
        buyer.button('我的交易').click()
        click(buyer_trade,'核验链接')
        assert link.get_attribute('href') == url
        checkpoint('verified')
        click(buyer.dialog,'确认链接可用并签收')
        buyer.dialog.get_by_text('已签收',exact=True).wait_for()
    assert record['verified'] and lookup(buyer)['delivered'] and lookup(seller)['delivered']
    assert not seller.errors and not buyer.errors
    checkpoint('delivered')
    print('PASS exact decryption, explicit receipt, both parties in sync, no external navigation',flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    modes = ap.add_mutually_exclusive_group(required=True)
    modes.add_argument('--team-register', action='store_true')
    modes.add_argument('--team-trade', action='store_true')
    opts = ap.parse_args()
    if not __debug__:
        raise RuntimeError('Assertions required')
    os.umask(0o077)
    assert HOME.is_absolute() and HOME == HOME.resolve() and HOME != Path.home()
    private(HOME, True)
    lock = os.open(HOME/'lite-team-trade.lock',os.O_CREAT|os.O_NOFOLLOW|os.O_RDWR,0o600)
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    devices.update(read('devices.json'))
    allocations.update(read('allocations.json'))
    assert devices['buyer']['address'] != devices['seller']['address']
    if RECEIPT.exists():
        record.update(read(RECEIPT.name))
    checkpoint('network','xctest2')
    checkpoint('addresses',{role:devices[role]['address'] for role in ROLES})
    print('Team checkpoints verified at height',team()['height'],flush=True)
    with sync_playwright() as pw:
        for role in ROLES:
            source(role,'registration')
            if role+'Registration' in record:
                print('Registration already submitted',role,record[role+'Registration'],flush=True)
            elif opts.team_register:
                assert role+'RegisterAttempt' not in record, 'Registration signing unresolved'
                with actor(pw, role) as user:
                    user.login(register=True)
        if opts.team_trade:
            for role in ROLES:
                assert confirmed(record[role+'Registration']), 'DID confirmation pending'
            with actor(pw,'seller') as seller, actor(pw,'buyer') as buyer:
                seller.login()
                buyer.login()
                trade(seller,buyer)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Never expose Playwright fill arguments, secrets or wallet records in console logs.
        import traceback
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        print('STOP',type(exc).__name__,[(f.name,f.lineno) for f in frames],flush=True)
        sys.exit(1)
