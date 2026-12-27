"""One in-memory active branch. Only the node can attest its contents and tip."""
from ..network import get_network
from ..transaction import Transaction, TxInput
from .. import script as s
from .common import height as check_height
from .account import Account
from .grant import Grant
from .payment import Payment


def _hash(value):
    return TxInput(value, 0).txid


def _payment_key(payment):
    # The script commits to the absolute deadline. Distinct (H, margin) pairs
    # can have that same deadline, while the LOCK record also commits to H.
    return payment.block, s.hash256(payment.redeem)


class BranchHistory:
    """Use either block mode or legacy transaction mode on a given instance."""

    def _init_history(self, network, complete):
        if type(complete) is not bool:
            raise ValueError("complete must be a boolean")
        self.network = get_network(network).name
        self._attested = complete
        self._history = []
        self._blocks = {}
        self._hashes = set()
        self._genesis = None
        self._tip = 0
        self._mode = None

    def _reset_evidence(self):
        self._locations = {}
        self._spent = {}
        self._offset = {}
        self._siblings = {}
        self.missing = {}

    @property
    def tip(self):
        return self._tip, self._blocks.get(self._tip, self._genesis)

    @property
    def complete(self):
        """Contiguous from height 1 AND caller attests complete transaction coverage."""
        return self._attested and self._genesis is not None and self._tip > 0

    def _locate(self, txid):
        h, position = self._locations.get(txid, (None, None))
        return dict(txid=txid, height=h, block_hash=self._blocks.get(h), position=position)

    def output_evidence(self, txid, vout):
        """Branch-local facts only. A missing source is not proof of nonpayment."""
        ref = TxInput(txid, vout)
        point = ref.txid, ref.vout
        source = self._locate(ref.txid)
        spender = self._spent.get(point)
        spent = self._locate(spender)
        missing = []
        if not self.complete:
            missing.append("complete-history")
        if source["height"] is None:
            missing.append("source-transaction")
        elif not spender and point not in self._live:
            missing.append("positive-output")
        status = "spent" if spender else "unknown" if missing else "unspent"
        h, tip_hash = self.tip
        return dict(network=self.network, height=h, block_hash=tip_hash, complete=self.complete,
                    txid=ref.txid, vout=ref.vout, status=status, spender=spender, missing=missing,
                    source_height=source["height"], source_hash=source["block_hash"],
                    spent_height=spent["height"], spent_hash=spent["block_hash"])

    def _append(self, h, tx):
        txid = tx.txid
        if txid in self._locations:
            raise ValueError("duplicate transaction")
        pos = self._offset.get(h, 0)
        self._offset[h] = pos + 1
        self._locations[txid] = (h, pos)
        self._history.append((h, tx))
        self._apply(h, tx)

    def connect(self, block, tx):
        """Legacy input: sorted confirmed transactions, no proof of complete blocks."""
        h = check_height(block)
        if self._mode == "blocks":
            raise ValueError("cannot mix transactions and blocks")
        if not isinstance(tx, Transaction) or h < self._tip:
            raise ValueError("expected ordered confirmed transactions")
        self._mode = "legacy"
        self._append(h, tx)
        self._tip = h

    def _append_block(self, h, txs):
        # A confirmed block may contain a funding output *after* its consumer.
        # Never reorder independent transitions or credit a spent output twice.
        for tx in txs:
            txid = tx.txid
            self._siblings.update({(txid, n): out for n, out in enumerate(tx.outputs) if out.amount})
        try:
            for tx in txs:
                self._append(h, tx)
        finally:
            self._siblings = {}

    def connect_block(self, height, block_hash, txs, previous_hash, *, network=None):
        """Consume one verified block; gaps and forks require an explicit rewind."""
        if self._mode == "legacy":
            raise ValueError("cannot mix transactions and blocks")
        if network is not None and get_network(network).name != self.network:
            raise ValueError("wrong network")
        h = check_height(height)
        block_hash, previous_hash = _hash(block_hash), _hash(previous_hash)
        if block_hash == previous_hash or block_hash == self._genesis or block_hash in self._hashes:
            raise ValueError("duplicate block")
        if self._tip and (h != self._tip + 1 or previous_hash != self.tip[1]):
            raise ValueError("gap or fork: rewind to verified common block")
        if not self._tip:
            if self._attested and h != 1:
                raise ValueError("complete coverage must begin at height 1")
            if self._genesis and (h != 1 or previous_hash != self._genesis):
                raise ValueError("wrong genesis")
        txs = tuple(txs)
        ids, inputs = set(), set()
        for tx in txs:
            if not isinstance(tx, Transaction) or tx.txid in self._locations or tx.txid in ids:
                raise ValueError("invalid or duplicate transaction")
            ids.add(tx.txid)
            for i in tx.inputs:
                point = i.txid, i.vout
                if point == ("00"*32, 0xffffffff):
                    continue
                if point in self._spent or point in inputs:
                    raise ValueError("conflicting input history")
                inputs.add(point)
        prior_tip, prior_genesis, prior_mode = self._tip, self._genesis, self._mode
        self._mode = "blocks"
        self._blocks[h] = block_hash
        self._hashes.add(block_hash)
        self._tip = h
        if h == 1:
            self._genesis = previous_hash
        try:
            self._append_block(h, txs)
        except Exception:
            self._genesis, self._mode = prior_genesis, prior_mode
            self.rewind(prior_tip)
            raise

    def _rebuild(self):
        from itertools import groupby
        keep = self._history
        self._history = []
        self._reset()
        for h, rows in groupby(keep, lambda x: x[0]):
            if self._mode == "blocks":
                self._append_block(h, tuple(tx for _, tx in rows))
            else:
                for _, tx in rows:
                    self._append(h, tx)

    def rewind(self, tip, block_hash=None):
        """Rebuild retained history, optionally pinning the common ancestor hash."""
        if type(tip) is not int or tip < 0:
            raise ValueError("nonnegative height")
        expected = self._blocks.get(tip) if tip else self._genesis
        if block_hash is not None and _hash(block_hash) != expected:
            raise ValueError("common ancestor mismatch")
        if self._mode == "blocks" and tip and expected is None:
            raise ValueError("unknown block height")
        self._history = [(h, tx) for h, tx in self._history if h <= tip]
        self._blocks = {h: b for h, b in self._blocks.items() if h <= tip}
        self._hashes = set(self._blocks.values())
        self._tip = tip if self._mode == "blocks" else (self._history[-1][0] if self._history else 0)
        self._rebuild()

    def register_descriptors(self, *, accounts=(), grants=(), payments=()):
        """Load public terms. Late additions replay retained history; no node fetch."""
        additions = []
        for objects, cls, store, key in (
                (accounts, Account, self._accounts, lambda a: s.hash256(a.credential)),
                (grants, Grant, self._grants, lambda g: s.hash256(g.redeem)),
                (payments, Payment, self._payments, _payment_key)):
            new = {}
            for obj in objects:
                if not isinstance(obj, cls):
                    raise ValueError("wrong descriptor type")
                k = key(obj)
                if store.get(k, obj) != obj or new.get(k, obj) != obj:
                    raise ValueError("descriptor mismatch")
                if k not in store:
                    new[k] = obj
            additions.append((store, new))
        added = sum(len(new) for _, new in additions)
        for store, new in additions:
            store.update(new)
        if added and self.missing:
            # Ignore unrelated gaps (e.g. a missing upstream transaction).
            # A batch of late public terms incurs at most one retained replay.
            account_set, grant_set, payment_set = [new for _, new in additions]
            supplied = {"account:" + k.hex() for k in account_set}
            supplied.update("grant-owner:" + obj.lock.hex() for obj in account_set.values())
            supplied.update("grant:" + k.hex() for k in grant_set)
            supplied.update(f"payment:{h}:" + k.hex() for h, k in payment_set)
            self._repair_gaps(supplied)
        return added

    def _repair_gaps(self, supplied):
        if any(supplied.intersection(gaps) for gaps in self.missing.values()):
            self._rebuild()

    def register_account(self, account):
        return self.register_descriptors(accounts=(account,))

    def register_grant(self, grant):
        return self.register_descriptors(grants=(grant,))

    def register_payment(self, payment):
        return self.register_descriptors(payments=(payment,))
