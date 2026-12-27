"""社区挂单。每次变更都签名，历史版本只供核对，不再接受下单。"""
import json
import time
from uuid import uuid4

from xchain import sha256
from xchain.crypto import checked_sign
from terms import canonical, check_listing, commitment, require


def _target(record):
    return record['listingId'] if record['type']=='withdraw' else record.get('replaces')


def _read(row):
    body=json.loads(row['body'])
    check_listing(body,row['id'],row['pubkey'],row['signature'])
    require(_target(body['record'])==row['replaces'], '挂单版本关系不符')
    return body


def merge(db, listings, accounts, blocked, owner):
    for row in db.execute('SELECT * FROM signed_listings ORDER BY rowid'):
        # 已被替代的报价不能因新记录损坏或密钥轮换而重新挂牌。
        listings.pop(row['replaces'],None)
        try:
            body=_read(row)
        except (ValueError,KeyError,TypeError):
            continue
        record=body['record']
        if record['type']=='withdraw':
            continue
        seller=record['seller']
        active=(accounts.get(seller)==sha256(row['pubkey'])
                and (owner(seller),record['fingerprint']) not in blocked)
        listings[row['id']]=dict(record,id=row['id'],offchain=True,active=active,
                                 publishedAt=body['publishedAt'],sample=body['sample'])


def restore(listings, trade):
    body=trade['listing']
    try:
        check_listing(body,trade['listingId'],bytes.fromhex(trade['sellerKey']),bytes.fromhex(trade['listingSignature']))
    except (ValueError,KeyError,TypeError):
        return
    listings[trade['listingId']]=dict(body['record'],id=trade['listingId'],offchain=True,active=False,
                                      publishedAt=body['publishedAt'],sample=None)


def save(db, signer, state, record, sample, ref):
    withdraw=record['type']=='withdraw'
    target=_target(record)
    visible={item['id']:item for item in state['listings'] if item['active']}
    prior=db.execute('SELECT * FROM signed_listings WHERE ref=? ORDER BY rowid DESC LIMIT 1',(ref,)).fetchone()
    if prior:
        body=_read(prior)
        require(body['record']==record,'原挂单内容不符')
        if withdraw:
            return dict(status='withdrawn',listingId=target)
        if prior['id'] in visible:
            require(body['sample']==sample, '已存在不同内容的记录，请刷新核对')
            return dict(status='saved',listingId=prior['id'])
        # 原始挂单撤销后可用相同内容重新发布，旧编号永不复用。
        while prior and body['record']['type']!='withdraw':
            prior=db.execute('SELECT * FROM signed_listings WHERE replaces=?',(prior['id'],)).fetchone()
            if prior:
                body=_read(prior)
        require(prior and not target,'原挂单已被修改或失效，请核对最新版')
    fields=signer.listing_fields() if hasattr(signer,'listing_fields') else dict(
        publishedAt=int(time.time()*1000),nonce=uuid4().hex)
    if target is not None:
        old=visible.get(target)
        require(old and old['seller']==state['did'] and (withdraw or old['fingerprint']==record['fingerprint']),
                '只能修改或撤销本人仍有效的同一数据挂单，请刷新后重试')
        require(not any(t.get('listingId')==target for t in state['trades']), '已有交易记录的挂单不能修改或撤销')
        fields=dict(fields,publishedAt=old['publishedAt'])
    body=dict(schema='community/listing/2',record=record,sample=sample,**fields)
    digest=commitment('listing',body)
    pubkey=signer.pubkey
    if hasattr(signer,'message'):
        signature=signer.message('listing',digest,listing=fields)
        check_listing(body,digest.hex(),pubkey,signature)
    else:
        signature=checked_sign(signer,digest,'xctest2',pubkey=pubkey,keyword_network=True)
    with db:
        db.execute('INSERT INTO signed_listings VALUES (?,?,?,?,?,?)',
                   (digest.hex(),ref,canonical(body),pubkey,signature,target))
    return dict(status='withdrawn',listingId=target) if withdraw else dict(status='saved',listingId=digest.hex())
