"""Read-only checks for RC2 native payments. No signer, broadcaster or retry loop.

Money is in base units and rates are per 1,000 serialized bytes. All history
and pool answers are scoped to the local node at the reported tip.
"""
from .. import script as s
from ..network import NetworkError
from ..rpc import RPCError
from ..transaction import Transaction, TxInput, TxOutput
from . import _account as vm
from .account import CREDENTIAL
from .common import amount, payee
from .records import ACCOUNT, PAID, Record, Reference

# Wire sizes only. No signer is called and no transaction placeholder is returned.
_PROOF = (bytes(2421), bytes(1313))
_INPUT_BYTES = len(TxInput('00' * 32, 0, script=s.CScript(_PROOF)).serialize())


def fee_for_bytes(size, rate_per_kb):
    """RC2 CFeeRate::GetFee. This is the relay floor, not an inclusion guarantee."""
    if type(size) is not int or size < 0:
        raise ValueError('expected nonnegative byte count')
    amount(rate_per_kb, allow_zero=True)
    return max(1, size * rate_per_kb // 1000) if size and rate_per_kb else 0


def dust_threshold(output, dust_per_kb):
    """RC2 PQ-active policy for native payment outputs and data records."""
    amount(dust_per_kb, allow_zero=True)
    if output.script.startswith(bytes([s.OP_RETURN])):
        return 0
    payee(output.script)
    return fee_for_bytes(len(output.serialize()) + _INPUT_BYTES, dust_per_kb)


def permissions(payment, refund_account=None):
    """Show four distinct facts. A matching public descriptor cannot prove key access."""
    lock = payment.refund_lock
    if refund_account is not None:
        if refund_account.lock != lock:
            raise ValueError('refund account does not match agreed destination')
        spend = refund_account.keys[0]
    else:
        spend = lock[3:35] if len(lock) == 37 else None
    return dict(claim_key_hash=payment.claimant.hex(), refund_key_hash=payment.refund_key.hex(),
                refund_script=lock.hex(), spend_key_hash=spend.hex() if spend else None,
                spend_access='unverified')


def payment_quote(payment, source, lock_fee, *, relay_per_kb, dust_per_kb,
                  account=None, extra_fees=(), budget=None):
    """Estimate original single-input templates including both settlement branches.

    extra_fees are distinct already identified expenses, e.g. coin preparation.
    Only the higher of the two mutually exclusive settlement size floors is needed.
    """
    missing = [key for key, value in (('lock_fee', lock_fee), ('relay_per_kb', relay_per_kb),
                                      ('dust_per_kb', dust_per_kb), ('extra_fees', extra_fees))
               if value is None]
    if missing:
        return dict(total=None, broadcast=False, missing=missing, issues=['incomplete-quote'])
    lock_fee = amount(lock_fee)
    extras = tuple(amount(n, allow_zero=True) for n in extra_fees)
    required = amount(payment.value + lock_fee)
    total = amount(required + sum(extras))
    if account is None:
        if len(payee(source.prevout.script)) != 37:
            raise ValueError('expected P2PQH input or the matching account descriptor')
        spend = _PROOF
    else:
        source.require(account.lock)
        spend = _PROOF + (0, account.redeem)
    h = payment.block
    lock = Transaction((source.input(),), (payment.output, TxOutput(0, payment.record.script)),
                       locktime=h - 1, expiry=h)
    # Fixed-width references, signatures and preimage. No secret is needed to quote.
    receipt = Record(PAID, bytes(34) + s.hash256(payment.redeem))
    claim = Transaction((TxInput('00' * 32, 0, sequence=payment.wait),),
                        payment.payments + (TxOutput(0, receipt.script),), expiry=payment.deadline)
    refund = Transaction((TxInput('00' * 32, 0, sequence=0xfffffffe),),
                         (TxOutput(payment.principal, payment.refund_lock),), locktime=payment.deadline)
    sizes, floors, small, issues = {}, {}, [], []
    for name, tx, args, fee in (
            ('lock', lock, spend, lock_fee),
            ('claim', claim, _PROOF + (bytes(32), 1, payment.redeem), payment.fee),
            ('refund', refund, _PROOF + (0, payment.redeem), payment.fee)):
        sizes[name] = len(tx.with_script(0, s.CScript(args)).serialize())
        floors[name] = fee_for_bytes(sizes[name], relay_per_kb)
        if fee < floors[name]:
            issues.append(name + '-fee-below-relay')
        for n, output in enumerate(tx.outputs):
            minimum = dust_threshold(output, dust_per_kb)
            if output.amount < minimum:
                small.append(dict(path=name, vout=n, value=output.amount, minimum=minimum))
    if small:
        issues.append('dust')
    if source.value != required:
        issues.append('insufficient-funds' if source.value < required else 'exact-input-required')
    if budget is not None and total > amount(budget, allow_zero=True):
        issues.append('over-budget')
    return dict(source=source.value, required_input=required, lock_fee=lock_fee,
                locked=payment.value, settlement_fee=payment.fee, principal=payment.principal,
                outputs=[dict(script=o.script.hex(), amount=o.amount) for o in payment.payments],
                extra_fees=list(extras), total=total, net_cost_if_refunded=total-payment.principal,
                bytes=sizes, relay_floor=floors, dust=small, issues=issues,
                broadcast=False, missing=[], relay_per_kb=relay_per_kb, dust_per_kb=dust_per_kb)


def migration_check(old, new, did, credential, selected, fee_coin, known_funds, tx, *, unsettled=()):
    """Reconcile a rotate transaction with the caller's inventory, not a wallet scan."""
    credential.require(old.identity_lock, CREDENTIAL)
    if old == new or old.delay != new.delay or len(payee(fee_coin.prevout.script)) != 37:
        raise ValueError('unexpected target or fee input')
    inventory = old.migration(known_funds, selected, unsettled)
    coins = (credential, selected, fee_coin)
    if tuple((i.txid, i.vout) for i in tx.inputs) != tuple((c.txid, c.vout) for c in coins):
        raise ValueError('different input references')
    if not isinstance(did, str) or TxInput(did, 0).txid != did:
        raise ValueError('expected registration id')
    record = Record(ACCOUNT, bytes.fromhex(did) + bytes([vm.ROTATE]) + s.hash256(new.credential))
    if tx.outputs != (TxOutput(CREDENTIAL, new.identity_lock), TxOutput(selected.value, new.lock),
                      TxOutput(0, record.script)):
        raise ValueError('credential, selected value or record mismatch')
    return dict(inventory, fee=tx.fee([c.prevout for c in coins]), credential_value=CREDENTIAL,
                known_balance=selected.value + inventory['remaining_amount'],
                scope='supplied-inventory-only')


def payment_status(client, index, payment, tx, source, *, delivery_clear=None, prior_block=None):
    """Snapshot of one attempt, never permission to pay, sign, deliver or release funds.

    Only explicit delivery_clear=True asserts that the caller has checked for
    delivery or disclosure risk. Detached history and earlier attempts stay with
    the caller. A stale/incomplete view never enables a replacement decision.
    """
    if not payment.accepts(tx, payment.block) or (tx.inputs[0].txid, tx.inputs[0].vout) != (
            source.txid, source.vout) or source.value <= payment.value:
        raise ValueError('expected the original lock transaction and input')
    data = dict(txid=tx.txid, vout=0, first_claim=payment.block + payment.wait,
                last_claim=payment.deadline, first_refund=payment.deadline + 1,
                state='unknown', payer_may_choose=False, missing=[], choices=[], auto_pay=False,
                retry=False, can_spend=None, received=None, refunded=None, remaining_locked=None)
    try:
        _read_payment(data, client, index, payment, tx, source, prior_block)
    except NetworkError:
        data['missing'] = ['network-mismatch']
    except (OSError, RPCError, ValueError, KeyError, TypeError):
        data['missing'] = ['node-or-evidence-unavailable']
    if data['missing']:
        data.update(state='unknown', received=None, refunded=None, remaining_locked=None)
        for field in ('settlement_txid', 'settlement_fee', 'refund_output'):
            data.pop(field, None)
    elif data['state'] == 'expired-unspent':
        if delivery_clear is True:
            data.update(payer_may_choose=True, choices=['close', 'review_and_resign'])
        else:
            data['state'] = 'review-delivery'
    return data


def _read_payment(data, client, index, payment, tx, source, prior_block):
    rules = client.rules()
    tip, h = rules['tip'], rules['next_height'] - 1
    funding = index.output_evidence(source.txid, source.vout)
    lock = index.output_evidence(tx.txid, 0)
    data.update(network=rules['network'], block_hash=tip, height=h, funding=funding, lock=lock)
    for proof in (funding, lock):
        if proof['network'] != rules['network'] or (proof['height'], proof['block_hash']) != (h, tip):
            data['missing'].append('stale-or-different-chain')
            return
        if proof['complete'] is not True:
            data['missing'].append('incomplete-history')
            return
    if funding['missing'] or funding['source_height'] is None:
        data['missing'].append('funding-source')
        return
    if prior_block is not None:
        previous = client.status(tx, block_hash=prior_block)
        data['prior_block'] = prior_block
        data['prior_state'] = previous['state']
        if previous['tip'] != tip or previous['state'] not in ('detached', 'confirmed'):
            data['missing'].append('prior-block')
            return
    pool = _pool(client)
    if pool is None:
        data['missing'].append('mempool')
        return
    data['in_pool'] = tx.txid in pool
    if funding['status'] == 'unspent' and lock['source_height'] is None:
        chain = client.get_output(source.txid, source.vout, include_mempool=False)
        now = client.get_output(source.txid, source.vout)
        if chain != source.prevout or (now is not None and now != chain):
            data['missing'].append('funding-mismatch')
        elif data['in_pool']:
            data['state'] = 'pending'
        elif now is None:
            data['state'] = 'input-in-use'
        else:
            data['state'] = 'expired-unspent' if h >= payment.block else 'not-yet-confirmed'
    elif funding['status'] == 'spent' and funding['spender'] and funding['spender'] != tx.txid:
        data['state'] = 'input-conflict'
    elif (funding['status'] == 'spent' and funding['spender'] == tx.txid
          and lock['source_height'] == payment.block and lock['source_hash'] == funding['spent_hash']
          and not data['in_pool'] and not lock['missing']):
        prior = Transaction.parse(bytes.fromhex(client.call(
            'getrawtransaction', source.txid, False, funding['source_hash'])))
        if (prior.txid != source.txid or source.vout >= len(prior.outputs)
                or prior.outputs[source.vout] != source.prevout
                or client.call('getblockhash', funding['source_height']) != funding['source_hash']):
            data['missing'].append('funding-mismatch')
        elif client.call('getblockhash', payment.block) != lock['source_hash']:
            data['missing'].append('lock-block-changed')
        elif index.payments.get(tx.txid) == 'locked' and lock['status'] == 'unspent':
            if client.get_output(tx.txid, 0, include_mempool=False) != payment.output:
                data['missing'].append('different-lock')
            elif client.get_output(tx.txid, 0) != payment.output:
                data['state'] = 'settlement-pending'
            elif h + 1 < data['first_claim']:
                data['state'] = 'waiting'
            elif h + 1 <= payment.deadline:
                data['state'] = 'claim-window'
            else:
                data['state'] = 'refund-window'
            if not data['missing']:
                data.update(received=0, refunded=0, remaining_locked=payment.value)
        elif lock['status'] == 'spent' and index.payments.get(tx.txid) in ('claimed', 'refunded'):
            _read_settlement(data, client, index.payments[tx.txid], payment, lock)
            if data['state'] == 'refunded':
                proof = index.output_evidence(lock['spender'], 0)
                if (proof['block_hash'] != tip or proof['missing']
                        or proof['source_hash'] != lock['spent_hash']):
                    data['missing'].append('refund-output')
                else:
                    data['refund_output'] = proof
        else:
            data['missing'].append('settlement-unverified')
    else:
        data['missing'].append('history-or-payment-unverified')
    if pool != _pool(client) or client.call('getbestblockhash') != tip:
        data['missing'].append('node-view-changed')


def _pool(client):
    try:
        row = client.call('getrawmempool')
        if isinstance(row, list):
            return {TxInput(txid, 0).txid for txid in row}
    except (OSError, RPCError, ValueError):
        pass
    return None


def _read_settlement(data, client, state, payment, lock):
    height, block, txid = lock['spent_height'], lock['spent_hash'], lock['spender']
    if not txid or not block or not height or client.call('getblockhash', height) != block:
        data['missing'].append('unverified-settlement-block')
        return
    raw = client.call('getrawtransaction', txid, False, block)
    tx = Transaction.parse(bytes.fromhex(raw))
    if state == 'claimed':
        receipt = Record(PAID, Reference(data['txid'], 0).encode() + s.hash256(payment.redeem))
        expected = payment.payments + (TxOutput(0, receipt.script),)
        on_time = data['first_claim'] <= height <= tx.expiry <= payment.deadline
    else:
        expected = (TxOutput(payment.principal, payment.refund_lock),)
        on_time = height > payment.deadline
    if (tx.txid != txid or len(tx.inputs) != 1 or tx.inputs[0].txid != data['txid']
            or tx.inputs[0].vout != 0 or not on_time or tx.outputs != expected
            or tx.fee((payment.output,)) != payment.fee):
        data['missing'].append('settlement-mismatch')
        return
    data.update(state=state, settlement_txid=txid, settlement_fee=payment.fee,
                received=payment.principal if state == 'claimed' else 0,
                refunded=payment.principal if state == 'refunded' else 0, remaining_locked=0)
