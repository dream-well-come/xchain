"""当前有效链、本社区可核实的成交和评价。只返回计数和分数，不公布资金路径。"""
from collections import defaultdict

from xchain import script

MATURE = 144
WINDOW = 36
MIN_PEERS = 2
BASE_WEIGHT = 20
ROLES = (('buyer', 'seller'), ('seller', 'buyer'))


def _registered(chain, did):
    for event in chain.index.identity_history.get(did, ()):
        h = event.get('height')
        if (event.get('phase') == 'register' and event.get('accepted') is True
                and event.get('txid') == did and type(h) is int and 0 < h <= chain.height):
            return h


def _returned(chain, t):
    """按原签单定位收款输出 0。仅检查它的第一次直接支出，含部分转回。"""
    evidence = chain.index.output_evidence(t['txId'], 0)
    if (not evidence['complete'] or evidence['missing'] or evidence['source_hash'] != t['blockHash']
            or evidence['source_height'] != t['height']):
        return None
    if evidence['status'] == 'unspent':
        return False
    h = evidence['spent_height']
    if evidence['status'] != 'spent' or type(h) is not int or not t['height'] <= h <= chain.height:
        return None
    if h - t['height'] > WINDOW:
        return False
    tx = chain.tx(evidence['spender'])
    if tx is None or tx.txid != evidence['spender'] or not t.get('payerKey') or not t.get('payerLock'):
        return None
    p2pqh = script.CScript([script.OP_DUP, script.OP_SHA256, bytes.fromhex(t['payerKey']),
                            script.OP_EQUALVERIFY, script.OP_CHECKPQSIG])
    destinations = (p2pqh, bytes.fromhex(t['payerLock']))
    return any(out.amount > 0 and out.script in destinations for out in tx.outputs)


class _Ratings:
    """同一统计范围内，每个已知独立对手只保留最近一票。"""
    def __init__(self):
        self.trades = self.reviews = self.reciprocal = self.returned = self.unknown = 0
        self.peers, self.reviewers, self.votes = set(), set(), {}

    def record(self, peer, grade, mutual, back):
        self.trades += 1
        self.reciprocal += int(mutual)
        self.returned += int(back is True)
        self.unknown += int(back is None)
        self.peers.add(peer)
        if grade:
            self.reviews += 1
            self.reviewers.add(peer)

    def summary(self):
        total = weighted = mature_count = mature_weight = 0
        for grade, weight, mature in self.votes.values():
            total += weight
            weighted += grade * weight
            if mature:
                mature_count += 1
                mature_weight += weight
        # 初步分加入一票中性 3 星。先验不算人数或权重，正式分去掉先验。
        provisional = total > 0 and (mature_count < MIN_PEERS or mature_weight < 100)
        prior = 100 if provisional else 0
        denominator = total + prior
        score = ((weighted + 3 * prior) * 100 + denominator // 2) // denominator if total else None
        return dict(trades=self.trades, peers=len(self.peers), reviews=self.reviews,
                    reviewers=len(self.reviewers), counted=len(self.votes), reciprocal=self.reciprocal,
                    returned=self.returned, unknown=self.unknown, weight100=total, score100=score,
                    matureCount=mature_count, matureWeight100=mature_weight, provisional=provisional)


def _stars(value):
    return type(value) is int and 1 <= value <= 5


def valid_review_marker(trade, record):
    # 已签名的未签收标记反映评价当时的状态，后续签收不会改写原评价。
    return (type(trade.get('delivered')) is bool and
            (record.get('unaccepted') is True or ('unaccepted' not in record and trade['delivered'])))


def summaries(chain, states, trades, reviews, owner, products=None):
    # _state 已核对原锁、付款条件、卖家签单和有效分支的领取交易。
    first = {did: _registered(chain, did) for did in states}
    settled, seen = {}, set()
    for t in trades:
        if t.get('status') != 'confirmed' or t.get('settlement') != 'claimed':
            continue
        buyer, seller = t['buyer'], t['seller']
        if (buyer not in states or seller not in states or owner(buyer) == owner(seller)
                or not 0 < t['lockHeight'] < t['height'] <= chain.height
                or not 6 <= t['height'] - t['lockHeight'] <= 36
                or t['id'] in settled or t['txId'] == t['lockTxId']
                or t['txId'] in seen or t['lockTxId'] in seen):
            continue
        seen.update((t['txId'], t['lockTxId']))
        settled[t['id']] = t

    # 双向扫描，避免只标后单、漏掉较早的同向单，复杂度不随同一对手的笔数平方增长。
    claims = sorted(settled.values(), key=lambda t: (t['height'], t['index'], t['txId']))
    reciprocal = set()
    for seq in (claims, reversed(claims)):
        last = {}
        for t in seq:
            a, b = owner(t['buyer']), owner(t['seller'])
            if (b, a) in last and abs(t['height'] - last[b, a]) <= WINDOW:
                reciprocal.add(t['id'])
            last[a, b] = t['height']

    grades = {}
    for r in reviews:
        t = settled.get(r['tradeId'])
        if (t and valid_review_marker(t, r) and 'pendingUntil' not in r
                and r['author'] in (t['buyer'], t['seller'])
                and _stars(r.get('score'))
                and ('productScore' not in r or (r['author'] == t['buyer'] and _stars(r['productScore'])))
                and isinstance(r.get('text'), str) and r['text'].strip()):
            grades.setdefault((t['id'], r['author']), r)

    profiles, items = defaultdict(_Ratings), defaultdict(_Ratings)

    def scopes(t, role, review):
        yield profiles[t[role], 'all'], review.get('score')
        yield profiles[t[role], role], review.get('score')
        # 商品只取买家明确给出的商品星级，旧评价不推断商品质量。
        if products is not None and role == 'seller' and t.get('listingId'):
            yield items[t['listingId']], review.get('productScore')

    events = []
    for t in claims:
        back = _returned(chain, t)
        mutual = t['id'] in reciprocal
        for role, other in ROLES:
            review = grades.get((t['id'], t[other]), {})
            for scope, grade in scopes(t, role, review):
                scope.record(owner(t[other]), grade, mutual, back)
        if (not mutual and back is False
                and all(first[d] and first[d] <= t['lockHeight'] and states[d][0] == 'active'
                        for d in (t['buyer'], t['seller']))):
            events.append((t['lockHeight'], 0, t['lockIndex'], t['id']))
            # 未签收的结清订单可以投票，但不能积累对手历史、提高后续投票权重。
            if t['delivered'] is True:
                events.append((t['height'], 1, t['index'], t['id']))

    # 先用锁款前的同角色历史计票，再纳入本块成交。签收、评价以当前有效快照为准。
    history, totals = defaultdict(dict), defaultdict(int)
    for _, stage, _, oid in sorted(events):
        t = settled[oid]
        for role, author_role in ROLES:
            did, author = t[role], t[author_role]
            review = grades.get((oid, author), {})
            peer = owner(author)
            old_enough = t['lockHeight'] - first[author] >= MATURE
            if stage:
                # 作为他人历史的对手仍须达到原账龄。无评价不能抹掉既有星级。
                key = (did, role)
                prior = history[key]
                if old_enough and (review or peer not in prior):
                    grade = review.get('score', 1)
                    totals[key] += grade - prior.get(peer, 0)
                    prior[peer] = grade
            elif review:
                # 排除被评者本人。买家评商品与卖家时共用自己的买家历史。
                key = (author, author_role)
                past, target = history[key], owner(did)
                n = len(past) - int(target in past)
                mature = old_enough and n >= MIN_PEERS
                weight = (totals[key] - past.get(target, 0)) * 100 // (5 * n) if mature else BASE_WEIGHT
                for scope, grade in scopes(t, role, review):
                    if grade:
                        scope.votes[peer] = grade, weight, mature

    if products is not None:
        products.clear()
        products.update((lid, item.summary()) for lid, item in items.items())
    return {did: dict(profiles[did, 'all'].summary(), firstHeight=h,
                      buyer=profiles[did, 'buyer'].summary(), seller=profiles[did, 'seller'].summary())
            for did, h in first.items()}
