"""Signing boundary for identity changes. Never submits, retries or holds a key."""
from ..network import NetworkError


class IdentityRefused(ValueError):
    def __init__(self, reason, result=None):
        self.reason = reason
        self.result = result
        super().__init__(reason)


class IdentityClient:
    """Use a pinned local client and a complete index kept in sync by the caller.

    Call from a single writer per identity. Automatic identity recognition is
    intentionally stricter than manual actions. Independent original-terms
    payments are not identity changes and never pass through this interface.
    """
    def __init__(self, client, index):
        self.client = client
        self.index = index

    def _anchor(self):
        c, ix = self.client, self.index
        rules = c.rules()
        if (not c.genesis or rules.get("genesis") != c.genesis or
                rules.get("network") != ix.network or c.network != ix.network):
            raise NetworkError("expected pinned node and matching index network")
        point = (rules["next_height"] - 1, rules["tip"])
        if not ix.complete or ix.tip != point:
            raise IdentityRefused("incomplete-or-stale-index")
        return point

    def _check(self, did, target, phase, coins, automatic):
        if type(automatic) is not bool:
            raise ValueError("specify automatic=True or False")
        anchor = self._anchor()
        result = self.index.check_identity(did, target, phase)
        if result["status"] != "ok":
            raise IdentityRefused(result["reason"], result)
        if automatic and not result["automatic"]:
            raise IdentityRefused("manual-review-required", result)
        points = [(coin.txid, coin.vout) for coin in coins]
        if len(set(points)) != len(points):
            raise IdentityRefused("duplicate-input")
        for ref in points:
            if self.index.output_evidence(*ref)["status"] != "unspent":
                raise IdentityRefused("input-unverified")
        if self.client.get_outputs(points) != tuple(coin.prevout for coin in coins):
            raise IdentityRefused("input-unavailable")
        if anchor != self._anchor():
            raise IdentityRefused("chain-changed")
        return anchor

    def _finish(self, anchor, tx):
        if anchor != self._anchor():
            raise IdentityRefused("chain-changed")
        return tx

    def register(self, account, coin, phone, fee, *, automatic):
        anchor = self._check(None, account, "register", (coin,), automatic)
        tx = account.register(coin, phone, fee, network=self.client.network)
        return self._finish(anchor, tx)

    def transition(self, did, target, credential, balance, fee_coin, payer, fee, *,
                   phase, automatic, signers=(), start=None):
        if phase not in ("start", "cancel", "finish", "rotate"):
            raise ValueError("expected a transition")
        anchor = self._check(did, target, phase, (credential, balance, fee_coin), automatic)
        prior = self.index.identities[did]
        if prior.credential != credential:
            raise IdentityRefused("credential-mismatch")
        if phase == "start" and start != anchor[0] + 1:
            raise IdentityRefused("wrong-start-height")
        if phase in ("cancel", "finish") and start != prior.pending[1]:
            raise IdentityRefused("wrong-original-start")
        tx = prior.account.transition(did, target, credential, balance, fee_coin, payer, fee,
                                      phase=phase, signers=signers, start=start,
                                      network=self.client.network)
        return self._finish(anchor, tx)


    def publish(self, did, credential, fee_coin, phone, record, fee):
        """Only attribute a new publication to a verified active credential."""
        anchor = self._anchor()
        item = self.index.identities.get(did)
        if not item or item.credential != credential or item.pending:
            raise IdentityRefused("unavailable-credential")
        action = self.index.check_action(did, item.account, automatic=True, identify=True)
        if action['pause']:
            raise IdentityRefused(action['reason'], action)
        points = [(coin.txid, coin.vout) for coin in (credential, fee_coin)]
        if (points[0] == points[1] or any(self.index.output_evidence(*ref)['status'] != 'unspent' for ref in points)
                or self.client.get_outputs(points) != (credential.prevout, fee_coin.prevout)):
            raise IdentityRefused("input-unavailable")
        if anchor != self._anchor():
            raise IdentityRefused("chain-changed")
        tx = item.account.publish(credential, fee_coin, phone, record, fee, network=self.client.network)
        return self._finish(anchor, tx)
