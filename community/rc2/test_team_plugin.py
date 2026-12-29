"""团队插件余额支付与旧版预分配回归。临时设备、合成区块和独立数据库。"""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from xchain import CScript, Transaction, TxInput, TxOutput, address, p2pqh, script_address, sha256
from xchain.protocol import CREDENTIAL, Coin, Payment, Record
from chain import Chain
from market import Market, Wallet
from wallet_fixture import Approval, BrowserSigner, GUEST, Portal, describe
from server.protocol import Request
from terms import MarketError, commitment
from test_plugin_trade import Device, OfflineNode
from test_web_proof import LOCAL, TEAM, account


class TeamPluginTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.path = self.home / 'allocations.json'
        self.node = OfflineNode()
        self.node.mine()  # 身份索引需至少一个创世块后的区块才可判断未登记。
        self.key, self.refund, self.operator = Device(), Device(), Device()
        self.acct = account(self.key)
        self.description = dict(account=describe(self.acct), publicKey=self.key.pub.hex(),
                                refundPublicKey=self.refund.pub.hex())
        self.daily = address(self.key.pub, 'xctest2')
        self.internal = Wallet('服务', account(Device()), None, None)
        self.open_market()

    def open_market(self):
        self.chain = Chain(self.node, self.home / 'chain.sqlite3', ())
        self.addCleanup(self.chain.close)
        self.market = Market(self.chain, {'internal': self.internal}, self.operator.pub, None)
        self.portal = Portal(self.market, None, TEAM, team_home=self.home)

    def allocate(self, purpose, amount, pub=None):
        coin = self.node.credit(amount, p2pqh(pub or self.key.pub))
        self.chain.sync()
        row = dict(address=self.daily, amount=amount, txid=coin.txid, vout=0, status='confirmed')
        self.path.write_text(json.dumps({'buyer': {purpose: row}}))
        self.path.chmod(0o600)
        return row

    def snapshot(self, did=None, **changes):
        return dict(**self.description, network='xctest2', walletFunding=True, did=did,
                    address=script_address(self.acct.redeem), height=self.chain.height,
                    tip=self.chain.tip, status='active' if did else 'unregistered') | changes

    def session(self, did=None, origin=TEAM):
        challenge = self.portal.connect(self.snapshot(did))['prompt']
        self.assertEqual((challenge['action'], challenge['params']['purpose']), ('signMessage', 'session'))
        return self.portal.authorize(self.key.reply(challenge, origin))

    def reply(self, prompt, key=None):
        # 与插件的独立后端使用同一校验器，确认单输入模板、金额、脚本及费用。
        request = Request(dict(**self.description, action=prompt['action'], params=prompt['params']), False)
        self.assertEqual(request.fee, 50_000)
        key = key or self.key
        result = dict(publicKey=key.pub.hex(), signature=key.sign(request.digest).hex(),
                      digest=request.digest.hex())
        return dict(id=prompt['id'], result=result)

    def register(self):
        self.allocate('registration', 150_000)
        prompt = self.session()['prompt']
        self.assertEqual(prompt['action'], 'connect')
        result = self.portal.authorize(self.reply(prompt))
        self.node.mine()
        self.chain.sync()
        self.did = result['txId']
        self.assertEqual(self.session(self.did), dict(did=self.did))

    def test_team_requires_explicit_mode_and_independent_permissions(self):
        for lab, origin, home in [(self.node, LOCAL, self.home), (None, LOCAL, self.home),
                                  (None, TEAM, Path('relative'))]:
            with self.subTest(origin=origin, home=home), self.assertRaises(MarketError):
                Portal(self.market, lab, origin, team_home=home)
        guest = self.portal.snapshot(GUEST)
        self.assertTrue(guest['chain']['team'] and guest['chain']['plugin'] and guest['chain']['guest'])
        self.assertEqual(guest['chain']['identityStatus'], 'active')
        self.assertEqual([i['did'] for i in guest['identities']], [GUEST])
        with self.assertRaises(MarketError):
            self.portal.allocate(self.acct, self.key.pub)
        for pub, refund, acct in [(self.key, self.key, self.acct), (self.refund, self.key, self.acct),
                                  (self.operator, self.refund, account(self.operator))]:
            with self.assertRaises(MarketError):
                self.portal.remember('01' * 32, acct, pub.pub, refund.pub)
        self.assertFalse(self.chain.db.execute('SELECT * FROM web_accounts').fetchall())

    def test_allocation_requires_single_exact_confirmed_entry_for_purpose(self):
        with self.assertRaises(MarketError):
            self.portal.preallocated(self.key.pub,'registration',150_000)
        row = self.allocate('registration', 150_000)
        for change in [dict(address=script_address(self.acct.redeem)), dict(amount=150_001),
                       dict(amount=150000.0), dict(vout=False), dict(status='pending'), dict(txid='ab' * 32), dict(vout=1)]:
            with self.subTest(change=change), self.assertRaises(MarketError):
                self.path.write_text(json.dumps({'buyer': {'registration': row | change}}))
                self.portal.preallocated(self.key.pub, 'registration', 150_000)
        self.path.write_text(json.dumps({role: {'registration': row} for role in ('buyer', 'seller')}))
        with self.assertRaises(MarketError):
            self.portal.preallocated(self.key.pub, 'registration', 150_000)
        self.path.write_text(json.dumps({'buyer': {'registration': row}}))
        with self.assertRaises(MarketError):
            self.portal.preallocated(self.key.pub, 'order', 150_000)
        self.assertFalse(self.node.pool)

    def test_unfunded_registration_returns_only_public_deposit_instructions_after_login_proof(self):
        with self.assertRaises(MarketError):
            self.session(origin=LOCAL)
        self.assertEqual(self.session(), dict(registrationRequired=True,address=self.daily,amount=150_000))
        self.assertFalse(self.portal.sessions.pending)
        self.assertFalse(self.chain.db.execute('SELECT * FROM web_accounts').fetchall())
        self.assertFalse(self.node.sent)

    def reject_direct(self, snapshot, portal=None):
        portal = portal or self.portal
        before = set(portal.sessions.pending), self.node.sent
        with self.assertRaises(MarketError) as denied:
            portal.connect(snapshot)
        self.assertEqual(str(denied.exception), '暂时无法核对这笔 DID 登记，请在钱包中查看确认状态，勿重复转账。')
        self.assertEqual((set(portal.sessions.pending), self.node.sent), before)

    def test_direct_proposal_only_signs_registration_and_still_requires_active_login(self):
        coin = self.node.credit(150_000, p2pqh(self.key.pub))
        self.chain.sync()
        before = self.node.sent
        snapshot = self.snapshot(registrationTxId=coin.txid)
        result = self.portal.connect(snapshot)
        self.assertEqual(set(result), {'prompt'})
        prompt = result['prompt']
        self.assertEqual(prompt['action'], 'connect')
        self.assertEqual(set(prompt['params']), {'registration'})
        tx = Transaction.parse(bytes.fromhex(prompt['params']['registration']['raw']))
        self.assertEqual(tx.inputs, (coin.input(),))
        self.assertEqual(tx.outputs, (TxOutput(CREDENTIAL, self.acct.identity_lock),
                                      TxOutput(0, self.acct.registration.script)))
        self.assertEqual(self.node.sent, before)
        self.assertFalse(self.node.pool)
        self.assertFalse(self.path.exists())
        receipt = self.reply(prompt)
        outcome = self.portal.authorize(receipt)
        did = outcome['txId']
        self.assertEqual(outcome, dict(pending=True, txId=did))
        self.assertNotIn(did, self.market.wallets)
        self.assertFalse(self.chain.db.execute('SELECT * FROM web_accounts').fetchall())
        with self.assertRaises(MarketError):
            self.portal.authorize(receipt)
        self.reject_direct(snapshot)
        self.node.mine()
        self.chain.sync()
        self.reject_direct(self.snapshot(registrationTxId=coin.txid))
        self.reject_direct(self.snapshot(did, registrationTxId=coin.txid))
        login = self.portal.connect(self.snapshot(did))['prompt']
        self.assertEqual(login['params']['purpose'], 'session')
        with self.assertRaises(MarketError):
            self.portal.authorize(dict(receipt, id=login['id']))
        with self.assertRaises(MarketError):
            self.session(did, origin=LOCAL)
        self.assertNotIn(did, self.market.wallets)
        self.assertEqual(self.session(did), dict(did=did))
        self.assertEqual(self.node.sent, before + 1)

    def test_direct_proposal_is_strictly_team_only_and_requires_exact_snapshot(self):
        row = self.allocate('registration', 150_000)
        snapshot = self.snapshot(registrationTxId=row['txid'])
        for portal in (Portal(self.market, self.node, LOCAL), Portal(self.market, None, TEAM)):
            self.reject_direct(snapshot, portal)
        for value in (None, 0, False, [], {}, '', 'ab'*31, 'ab'*33, 'AA'*32, 'gg'*32,
                      row['txid']+'\n', 'ff'*32):
            with self.subTest(txid=value):
                self.reject_direct(snapshot | dict(registrationTxId=value))
        for change in (dict(network='mainnet'), dict(status='active'), dict(status='pending'),
                       dict(did='11'*32), dict(height=self.chain.height+1), dict(tip='ab'*32),
                       dict(walletFunding=1), dict(address=self.daily), dict(amount=150_000),
                       dict(publicKey=self.refund.pub.hex()), dict(refundPublicKey=self.key.pub.hex())):
            with self.subTest(fields=list(change)):
                self.reject_direct(snapshot | change)
        self.reject_direct({k:v for k,v in snapshot.items() if k != 'did'})
        self.assertFalse(self.chain.db.execute('SELECT * FROM web_accounts').fetchall())

    def test_direct_proposal_rejects_unconfirmed_wrong_owner_value_change_and_spent(self):
        script = p2pqh(self.key.pub)
        for amount, owner in [(149_999, script), (150_001, script), (150_000, p2pqh(self.refund.pub))]:
            bad = self.node.credit(amount, owner)
            self.chain.sync()
            self.reject_direct(self.snapshot(registrationTxId=bad.txid))
        change = Transaction([TxInput('12'*32, 0)], [TxOutput(90_000, script), TxOutput(150_000, script)])
        self.node.broadcast(change)
        self.node.mine()
        self.chain.sync()
        self.reject_direct(self.snapshot(registrationTxId=change.txid))
        deposit = Transaction([TxInput('13'*32, 0)], [TxOutput(150_000, script)])
        self.node.broadcast(deposit)
        self.reject_direct(self.snapshot(registrationTxId=deposit.txid))
        self.node.mine()
        self.chain.sync()
        snapshot = self.snapshot(registrationTxId=deposit.txid)
        signature = self.reply(self.portal.connect(snapshot)['prompt'])
        self.node.broadcast(Transaction([Coin.at(deposit).input()], [TxOutput(100_000, self.acct.lock)]))
        self.reject_direct(snapshot)
        with self.assertRaises(MarketError):
            self.portal.authorize(signature)
        self.node.mine()
        self.chain.sync()
        self.reject_direct(self.snapshot(registrationTxId=deposit.txid))

    def test_direct_proposal_does_not_disclose_or_replace_configured_source(self):
        first = self.node.credit(150_000, p2pqh(self.key.pub))
        chosen = self.allocate('registration', 150_000)
        self.reject_direct(self.snapshot(registrationTxId=first.txid))
        snapshot = self.snapshot(registrationTxId=chosen['txid'])
        signature = self.reply(self.portal.connect(snapshot)['prompt'])
        self.path.write_text('invalid configuration')
        self.reject_direct(snapshot)
        self.path.write_text(json.dumps({'buyer': {'order': chosen}}))
        self.reject_direct(snapshot)
        self.path.unlink()
        self.reject_direct(snapshot)
        with self.assertRaises(MarketError):
            self.portal.authorize(signature)
        self.assertFalse(self.node.pool)

    def test_direct_proposal_requires_daily_key_and_stops_after_unknown_broadcast(self):
        row = self.allocate('registration', 150_000)
        before = self.node.sent
        snapshot = self.snapshot(registrationTxId=row['txid'])
        challenge = self.portal.connect(snapshot)['prompt']
        with self.assertRaises(MarketError):
            self.portal.authorize(self.reply(challenge, self.refund))
        with self.assertRaises(MarketError):
            self.portal.authorize(self.reply(challenge))
        self.assertEqual(self.node.sent, before)
        one, two = [self.reply(self.portal.connect(snapshot)['prompt']) for _ in range(2)]
        self.node.timeout = True
        with self.assertRaises(TimeoutError):
            self.portal.authorize(one)
        self.node.timeout = False
        self.reject_direct(snapshot)
        with self.assertRaises(MarketError):
            self.portal.authorize(two)
        self.assertEqual(self.node.sent, before + 1)
        self.assertFalse(self.node.pool)
        self.assertFalse(self.chain.db.execute('SELECT * FROM web_accounts').fetchall())

    def test_own_confirmed_deposit_registers_then_allows_signed_listing_without_allocation_file(self):
        parent = Transaction([TxInput('31'*32, 1)], [TxOutput(150_000,p2pqh(self.key.pub)),
                                                   TxOutput(20_000,p2pqh(self.refund.pub))])
        self.node.broadcast(parent)
        self.assertEqual(self.session(), dict(registrationRequired=True,address=self.daily,amount=150_000))
        self.node.mine()
        self.chain.sync()
        response = self.reply(self.session()['prompt'])
        result = self.portal.authorize(response)
        did = result['txId']
        self.assertEqual(result, dict(pending=True,txId=did))
        self.assertEqual(self.node.pool[did].inputs[0].txid,parent.txid)
        self.assertNotIn(did,self.market.wallets)
        with self.assertRaises(MarketError):
            self.portal.authorize(response)
        self.node.mine()
        self.chain.sync()
        self.assertEqual(self.session(did),dict(did=did))
        record = dict(seller=did,fingerprint='dataset-v1:'+sha256(b'fixture').hex(),
                      license='use',mode='bundle',delivery='key',type='list',title='新钱包挂单',
                      summary='摘要',level='processed',tags=[],price='1000000')
        args = dict(op='submit',record=record,context={})
        signer = self.market.wallets[did].signer
        with self.assertRaises(Approval) as pending, signer.operation(did,args,None):
            self.market.submit(did,record,{})
        self.assertEqual(pending.exception.prompt['params']['purpose'],'listing')
        receipt = self.key.reply(pending.exception.prompt, TEAM)
        with signer.operation(did,args,receipt):
            self.assertEqual(self.market.submit(did,record,{})['status'],'saved')
        self.assertEqual(self.node.sent,2)
        self.assertFalse(self.path.exists())

    def test_discovery_ignores_foreign_amount_change_reward_spent_and_nonregistration_funds(self):
        script = p2pqh(self.key.pub)
        self.node.credit(149_999,script)
        self.node.credit(150_001,script)
        self.node.credit(150_000,p2pqh(self.refund.pub))
        self.node.broadcast(Transaction([TxInput('00'*32,0xffffffff)], [TxOutput(150_000,script)]))
        self.node.broadcast(Transaction([TxInput('aa'*32,1)], [TxOutput(80_000,script),TxOutput(150_000,script)]))
        self.node.mine()
        coin = self.node.credit(150_000,script)
        self.node.broadcast(Transaction([coin.input()], [TxOutput(100_000,self.acct.lock)]))
        self.node.mine()
        self.node.credit(250_000,script)
        self.chain.sync()
        self.assertTrue(self.session()['registrationRequired'])
        with self.assertRaises(MarketError):
            self.portal.preallocated(self.key.pub,'order',250_000)

    def test_discovery_rechecks_pending_spends_duplicate_inputs_and_orphans_before_submit(self):
        coin = self.node.credit(150_000,p2pqh(self.key.pub))
        self.chain.sync()
        proof = self.reply(self.session()['prompt'])
        self.node.broadcast(Transaction([coin.input()], [TxOutput(100_000,self.acct.lock)]))
        with self.assertRaisesRegex(MarketError,'暂不可用'):
            self.portal.authorize(proof)
        self.node.pool.clear()
        proof = self.reply(self.session()['prompt'])
        self.node.credit(150_000,p2pqh(self.key.pub))
        with self.assertRaisesRegex(MarketError,'多笔'):
            self.portal.authorize(proof)
        self.node.blocks.popitem()
        self.chain.sync()
        proof = self.reply(self.session()['prompt'])
        self.node.blocks.popitem()
        with self.assertRaisesRegex(MarketError,'已变化'):
            self.portal.authorize(proof)
        self.assertFalse(self.node.pool)

    def test_discovery_rejects_disagreement_between_index_and_node(self):
        self.node.credit(150_000,p2pqh(self.key.pub))
        self.chain.sync()
        with patch.object(self.node,'get_output',return_value=None), self.assertRaises(MarketError):
            self.session()
        self.assertFalse(self.node.pool)

    def test_unrelated_allocations_do_not_block_new_wallet_or_authorize_an_order(self):
        other = self.allocate('registration',150_000,self.refund.pub)
        other['address'] = address(self.refund.pub,'xctest2')
        self.path.write_text(json.dumps({'other':{'registration':other}}))
        self.assertEqual(self.session(),dict(registrationRequired=True,address=self.daily,amount=150_000))
        coin = self.node.credit(150_000,p2pqh(self.key.pub))
        self.chain.sync()
        prompt = self.session()['prompt']
        tx = Transaction.parse(bytes.fromhex(prompt['params']['registration']['raw']))
        self.assertEqual(tx.inputs[0].txid,coin.txid)
        with self.assertRaises(MarketError):
            self.portal.preallocated(self.key.pub,'order',150_000)
        self.assertFalse(self.node.pool)

    def test_registration_config_takes_precedence_and_invalid_entries_never_trigger_fallback(self):
        self.node.credit(150_000,p2pqh(self.key.pub))
        row = self.allocate('registration',150_000)
        challenge = self.session()['prompt']
        tx = Transaction.parse(bytes.fromhex(challenge['params']['registration']['raw']))
        self.assertEqual(tx.inputs[0].txid,row['txid'])
        for change in [dict(amount=150_001), dict(status='pending'), dict(txid='ae'*32), dict(vout=1)]:
            self.path.write_text(json.dumps({'buyer': {'registration': row | change}}))
            with self.subTest(change=change), self.assertRaises(MarketError):
                self.session()
        self.assertFalse(self.node.pool)

    def test_registration_declines_changed_source_and_does_not_consume_reserved_order_coin(self):
        row = self.allocate('registration',150_000)
        proof = self.reply(self.session()['prompt'])
        self.path.unlink()
        with self.assertRaisesRegex(MarketError,'已变化'):
            self.portal.authorize(proof)
        self.path.write_text(json.dumps({'buyer':{'order':row}}))
        self.path.chmod(0o600)
        with self.assertRaisesRegex(MarketError,'预分配占用'):
            self.session()
        self.assertFalse(self.node.pool)

    def test_private_allocation_file(self):
        self.allocate('registration', 150_000)
        self.path.chmod(0o644)
        with self.assertRaises(MarketError):
            self.portal.preallocated(self.key.pub, 'registration', 150_000)
        self.path.chmod(0o600)
        moved = self.path.rename(self.home/'other')
        self.path.symlink_to(moved)
        with self.assertRaises(MarketError):
            self.portal.preallocated(self.key.pub, 'registration', 150_000)

    def test_allocation_rechecks_chain_owner_value_and_pending_spend(self):
        for pub, value in [(self.refund.pub, 150_000), (self.key.pub, 149_999)]:
            row = self.allocate('registration', value, pub)
            self.path.write_text(json.dumps({'buyer': {'registration': dict(row, amount=150_000)}}))
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.portal.preallocated(self.key.pub, 'registration', 150_000)
        row = self.allocate('registration', 150_000)
        coin = self.portal.preallocated(self.key.pub, 'registration', 150_000)
        self.assertEqual(coin.txid, row['txid'])
        self.node.broadcast(Transaction((coin.input(),), (TxOutput(100_000, self.acct.lock),)))
        for confirmed in (False, True):
            if confirmed:
                self.node.mine()
                self.chain.sync()
            with self.subTest(confirmed=confirmed), self.assertRaises(MarketError):
                self.portal.preallocated(self.key.pub, 'registration', 150_000)

    def test_registration_requires_team_challenge_unchanged_allocation_and_daily_key(self):
        self.allocate('registration', 150_000)
        with self.assertRaises(MarketError):
            self.session(origin=LOCAL)
        wrong = self.reply(self.session()['prompt'], self.refund)
        with self.assertRaises(MarketError):
            self.portal.authorize(wrong)
        stale = self.reply(self.session()['prompt'])
        self.allocate('registration', 150_000)
        with self.assertRaises(MarketError):
            self.portal.authorize(stale)
        self.assertFalse(self.node.pool)
        self.assertFalse(self.chain.db.execute('SELECT * FROM web_accounts').fetchall())

    def test_registration_pending_no_session_no_replay_no_automatic_mining(self):
        row = self.allocate('registration', 150_000)
        before = self.node.sent
        reply = self.reply(self.session()['prompt'])
        result = self.portal.authorize(reply)
        tx = self.node.pool[result['txId']]
        self.assertEqual(result, dict(pending=True, txId=tx.txid))
        self.assertEqual(tx.inputs[0].txid, row['txid'])
        self.assertEqual(tx.outputs, (TxOutput(CREDENTIAL, self.acct.identity_lock),
                                      TxOutput(0, self.acct.registration.script)))
        self.assertNotIn(tx.txid, self.market.wallets)
        self.assertFalse(self.chain.db.execute('SELECT * FROM web_accounts').fetchall())
        with self.assertRaises(MarketError):
            self.portal.authorize(reply)
        with self.assertRaises(MarketError):
            self.session()
        self.assertEqual(self.node.sent, before + 1)
        self.node.mine()
        self.chain.sync()
        self.assertEqual(self.session(tx.txid), dict(did=tx.txid))
        self.assertEqual(self.node.sent, before + 1)

    def test_restart_restores_public_descriptor_but_not_approval_or_private_key(self):
        self.register()
        signer = self.market.wallets[self.did].signer
        with self.assertRaises(Approval) as pending, signer.operation(self.did, {}, None):
            signer.message('listing', sha256(b'test'))
        receipt = self.key.reply(pending.exception.prompt, TEAM)
        self.chain.close()
        self.open_market()
        self.assertIn(self.acct, self.chain.accounts)
        restored = self.market.wallets[self.did]
        self.assertEqual(restored.account, self.acct)
        self.assertIsInstance(restored.signer, BrowserSigner)
        self.assertEqual(restored.signer.pubkey, self.key.pub)
        self.assertEqual(restored.signer.refund.pubkey, self.refund.pub)
        self.assertIsNone(restored.fund)
        with self.assertRaises(MarketError):
            restored.signer.sign(sha256(b'test'))
        with self.assertRaises(MarketError), restored.signer.operation(self.did, {}, receipt):
            self.fail('重启后不应接受旧回执')
        with self.assertRaises(MarketError):
            self.portal.remember(self.did, self.acct, self.key.pub, Device().pub)
        self.assertEqual(self.session(self.did), dict(did=self.did))
        rows = self.chain.db.execute('SELECT * FROM web_accounts').fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(tuple(rows[0]), (self.did, json.dumps(describe(self.acct)), self.key.pub, self.refund.pub))

    def prepare_funding(self):
        self.register()
        self.order = dict(id='02' * 32, buyer=self.did, amount='100000', lockFee='50000',
                          settleFee='50000', payerLock=self.acct.lock.hex(), anchor=True)
        self.source = self.allocate('order', 250_000)

    def fund(self, reply=None):
        wallet = self.market.wallets[self.did]
        with wallet.signer.operation(self.did, dict(action='lock', tradeId=self.order['id']), reply):
            return self.market._funding(self.order, wallet, 200_000)

    def funding_reply(self, key=None):
        with self.assertRaises(Approval) as approval:
            self.fund()
        prompt = approval.exception.prompt
        self.assertEqual(prompt['action'], 'signFunding')
        self.assertEqual(prompt['params']['termsHash'], commitment('order', self.order).hex())
        return self.reply(prompt, key)

    def balance_fund(self, receipt=None, *, capability=True, page_flag=False):
        wallet = self.market.wallets[self.did]
        args = dict(op='transfer', data=dict(action='lock', tradeId=self.order['id']))
        if capability is not None:
            args['walletOrderFunding'] = capability
        if page_flag:
            args['data']['walletOrderFunding'] = True
        with wallet.signer.operation(self.did, args, receipt):
            return self.market._funding(self.order, wallet, 200_000)

    def balance_prompt(self):
        with self.assertRaises(Approval) as approval:
            self.balance_fund()
        prompt = approval.exception.prompt
        self.assertEqual(prompt['action'], 'fundOrder')
        self.assertEqual(prompt['params'], dict(amount=200_000, termsHash=commitment('order',self.order).hex()))
        return prompt

    def balance_receipt(self, sources, *, fee=50_000, amount=200_000, to=None, change=None,
                        terms=None, bad_signature=False):
        prompt = self.balance_prompt()
        note = Record.data_hash(terms or bytes.fromhex(prompt['params']['termsHash']))
        outputs = [TxOutput(amount,to or self.acct.lock)]
        rest = sum(c.value for c,_ in sources) - amount - fee
        if rest:
            outputs.append(TxOutput(rest,change or sources[-1][0].prevout.script))
        outputs.append(TxOutput(0,note.script))
        tx = Transaction([TxInput(c.txid,c.vout) for c,_ in sources],outputs)
        for i,(coin,key) in enumerate(sources):
            if coin.prevout.script==self.acct.lock:
                digest = tx.sighash(i,coin.prevout,self.acct.redeem)
                tx = tx.with_script(i,CScript([key.sign(digest),key.pub,0,self.acct.redeem]))
            else:
                tx = tx.sign(i,coin.prevout,key)
        if bad_signature:
            raw = tx.inputs[0].script
            tx = tx.with_script(0,raw[:20]+bytes([raw[20]^1])+raw[21:])
        return dict(id=prompt['id'], result=dict(raw=tx.serialize().hex(),txid=tx.txid))

    def test_session_only_payment_mode_and_unconsumed_legacy_allocation(self):
        self.prepare_funding()
        ordinary = Device()
        coin = self.node.credit(300_000,p2pqh(ordinary.pub))
        self.chain.sync()
        for flag in (None,False,1,'true'):
            with self.assertRaises(Approval) as legacy:
                self.balance_fund(capability=flag,page_flag=True)
            self.assertEqual(legacy.exception.prompt['action'],'signFunding')
        # Changing capability under an outstanding approval invalidates it.
        with self.assertRaises(MarketError):
            self.balance_fund(self.balance_receipt([(coin,ordinary)]),capability=None)
        with self.assertRaises(MarketError):
            self.balance_fund(self.funding_reply())
        receipt = self.balance_receipt([(coin,ordinary)])
        # A second browser logging into this DID cannot switch an active
        # operation to a different funding method.
        self.session(self.did)
        result = self.balance_fund(receipt)
        tx = self.node.pool[result['txId']]
        self.assertEqual(tx.inputs[0].txid,coin.txid)
        self.assertEqual(tx.outputs[1],TxOutput(50_000,p2pqh(ordinary.pub)))
        self.assertEqual(self.portal.preallocated(self.key.pub,'order',250_000).txid,self.source['txid'])
        self.assertEqual(self.fund(),result)
        self.assertEqual(len(self.node.pool),1)

    def test_mixed_wallet_inputs_keep_change_and_wait_for_external_confirmation(self):
        self.prepare_funding()
        self.path.unlink()
        ordinary = Device()
        a = self.node.credit(130_000,p2pqh(ordinary.pub))
        b = self.node.credit(150_000,self.acct.lock)
        self.chain.sync()
        before = self.node.sent
        receipt = self.balance_receipt([(a,ordinary),(b,self.key)])
        result = self.balance_fund(receipt)
        tx = self.node.pool[result['txId']]
        self.assertEqual(tx.outputs[:2],(TxOutput(200_000,self.acct.lock),TxOutput(30_000,self.acct.lock)))
        self.assertEqual(result,dict(status='fundingPending',txId=tx.txid))
        self.assertEqual(self.balance_fund(),result)
        with self.assertRaises(MarketError):
            self.balance_fund(receipt)
        self.node.mine()
        self.chain.sync()
        self.assertEqual(self.balance_fund(),Coin.at(tx))
        self.assertEqual(self.node.sent,before+1)

    def test_wallet_refuses_invalid_proofs_key_reuse_change_and_wrong_order(self):
        self.prepare_funding()
        a,b = Device(),Device()
        cash = self.node.credit(300_000,p2pqh(a.pub))
        other = self.node.credit(300_000,p2pqh(b.pub))
        refund = self.node.credit(300_000,p2pqh(self.refund.pub))
        daily = self.node.credit(300_000,p2pqh(self.key.pub))
        self.chain.sync()
        before = self.node.sent
        for change in (dict(fee=49_999),dict(amount=199_999),dict(terms=sha256(b'other')),
                       dict(to=self.internal.account.lock),dict(change=p2pqh(b.pub)),dict(bad_signature=True)):
            with self.subTest(change=tuple(change)), self.assertRaises(MarketError):
                self.balance_fund(self.balance_receipt([(cash,a)],**change))
        for inputs in ([(cash,a),(other,b)],[(refund,self.refund)],[(daily,self.key)]):
            with self.assertRaises(MarketError):
                self.balance_fund(self.balance_receipt(inputs))
        duplicate = self.balance_receipt([(cash,a),(other,b)])
        raw = duplicate['result']['raw']
        duplicate['result']['raw'] = raw.replace(bytes.fromhex(other.txid)[::-1].hex(),
                                                bytes.fromhex(cash.txid)[::-1].hex(),1)
        self.assertNotEqual(raw,duplicate['result']['raw'])
        with self.assertRaises(MarketError):
            self.balance_fund(duplicate)
        stale = self.balance_receipt([(cash,a)])
        self.order['amount'] = '100001'
        with self.assertRaises(MarketError):
            self.balance_fund(stale)
        self.assertEqual(self.node.sent,before)
        self.assertFalse(self.market.db.execute('SELECT * FROM order_funding').fetchall())

    def test_wallet_rejects_reserved_mempool_and_unconfirmed_sources(self):
        self.prepare_funding()
        source = self.node.credit(300_000,self.acct.lock)
        self.chain.sync()
        with self.market.db:
            self.market.db.execute('INSERT INTO order_funding VALUES (?,?,0)',('another',source.txid))
        with self.assertRaisesRegex(MarketError,'预留'):
            self.balance_fund(self.balance_receipt([(source,self.key)]))
        ordinary = Device()
        cash = self.node.credit(300_000,p2pqh(ordinary.pub))
        self.chain.sync()
        spend = Transaction([TxInput(cash.txid,0)],[TxOutput(250_000,p2pqh(ordinary.pub))])
        self.node.broadcast(spend)
        before = self.node.sent
        for coin in (cash,Coin.at(spend)):
            with self.assertRaises(MarketError):
                self.balance_fund(self.balance_receipt([(coin,ordinary)]))
        self.assertEqual(self.node.sent,before)

    def test_wallet_rejected_preflight_and_unknown_broadcast_are_never_replayed(self):
        self.prepare_funding()
        ordinary = Device()
        inputs = [(self.node.credit(300_000,p2pqh(ordinary.pub)),ordinary)]
        self.chain.sync()
        before = self.node.sent
        self.node.allowed = False
        with self.assertRaises(MarketError):
            self.balance_fund(self.balance_receipt(inputs))
        self.assertEqual(self.node.sent,before)
        self.assertFalse(self.market.db.execute('SELECT * FROM order_funding').fetchall())
        self.node.allowed, self.node.timeout = True, True
        receipt = self.balance_receipt(inputs)
        with self.assertRaises(TimeoutError):
            self.balance_fund(receipt)
        self.chain.close()
        self.open_market()
        self.node.timeout = False
        saved = self.market.db.execute('SELECT txid FROM order_funding WHERE id=?',(self.order['id'],)).fetchone()
        self.assertEqual(saved[0],receipt['result']['txid'])
        for mode in (True,None):
            with self.assertRaises(MarketError):
                self.balance_fund(capability=mode)
        self.assertEqual(self.node.sent,before+1)

    def test_funding_binds_order_and_daily_signature_then_waits_for_confirmation(self):
        self.prepare_funding()
        before = self.node.sent
        with self.assertRaises(MarketError):
            self.fund(self.funding_reply(self.refund))
        stale = self.funding_reply()
        self.order['amount'] = '100001'
        with self.assertRaises(MarketError):
            self.fund(stale)
        self.order['amount'] = '100000'
        reply = self.funding_reply()
        result = self.fund(reply)
        tx = self.node.pool[result['txId']]
        self.assertEqual(result, dict(status='fundingPending', txId=tx.txid))
        self.assertEqual(tx.inputs[0].txid, self.source['txid'])
        self.assertEqual(tx.outputs, (TxOutput(200_000, self.acct.lock),
                                      TxOutput(0, Record.data_hash(commitment('order', self.order)).script)))
        with self.assertRaises(MarketError):
            self.fund(reply)
        self.assertEqual(self.fund(), result)
        self.node.mine()
        self.chain.sync()
        self.assertEqual(self.fund(), Coin.at(tx))
        self.assertEqual(self.node.sent, before + 1)

    def test_funding_preflight_denial_and_unknown_broadcast_do_not_replay(self):
        self.prepare_funding()
        before = self.node.sent
        self.node.allowed = False
        with self.assertRaises(MarketError):
            self.fund(self.funding_reply())
        self.assertFalse(self.chain.db.execute('SELECT * FROM order_funding').fetchall())
        self.assertEqual(self.node.sent, before)
        self.node.allowed, self.node.timeout = True, True
        with self.assertRaises(TimeoutError):
            self.fund(self.funding_reply())
        self.chain.close()
        self.open_market()
        self.assertEqual(self.chain.db.execute('SELECT COUNT(*) FROM order_funding').fetchone()[0], 1)
        self.node.timeout = False
        with self.assertRaises(MarketError):
            self.fund()
        self.assertEqual(self.node.sent, before + 1)

    def test_lock_and_refund_need_separate_keys_across_restart(self):
        self.prepare_funding()
        self.order.update(seller='internal', commission='0')
        oid = self.order['id']
        self.fund(self.funding_reply())
        self.node.mine()
        self.chain.sync()
        funding = self.fund()
        payment = Payment(self.chain.height + 1, sha256(self.operator.pub), sha256(self.refund.pub),
                          self.acct.lock, sha256(b'fixture'), (TxOutput(100_000, self.internal.account.lock),),
                          50_000)

        def approve(coin, refund=False):
            signer = self.market.wallets[self.did].signer
            args = dict(action='refund' if refund else 'lock', tradeId=oid)

            def invoke(reply=None):
                with signer.operation(self.did, args, reply):
                    signer.payment(self.market, self.order, payment, coin, refund=refund)
                    if refund:
                        return self.chain.refund('refund/' + oid, oid, signer.refund)
                    return self.chain.lock(oid, payment, coin, signer, 50_000, self.acct)

            def challenge(key):
                with self.assertRaises(Approval) as pending:
                    invoke()
                prompt = pending.exception.prompt
                self.assertEqual(prompt['action'], 'signRefund' if refund else 'signLock')
                return self.reply(prompt, key)

            wrong, right = (self.key, self.refund) if refund else (self.refund, self.key)
            with self.assertRaises(MarketError):
                invoke(challenge(wrong))
            self.assertFalse(self.node.pool)
            return invoke(challenge(right))

        lock_id = approve(funding)
        self.node.mine(36)
        self.chain.close()
        self.open_market()
        signer = self.market.wallets[self.did].signer
        with self.assertRaisesRegex(ValueError, '尚未到退款高度'):
            self.chain.refund('refund/' + oid, oid, signer.refund)
        self.node.mine()
        self.chain.sync()
        refund_id = approve(Coin.at(self.chain.tx(lock_id)), refund=True)
        self.assertEqual(self.node.pool[refund_id].outputs, (TxOutput(100_000, self.acct.lock),))
        self.node.mine()
        self.chain.sync()
        self.assertEqual(self.chain.settlement(lock_id)['status'], 'refunded')
        self.assertEqual(self.chain.height, payment.block + 37)


if __name__ == '__main__':
    unittest.main()
