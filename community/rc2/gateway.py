"""回环 HTTP 宿主的私有标准输入输出通道。没有浏览器可调用的通用 RPC。"""
import argparse
import json
import os
from pathlib import Path
import runpy
import sys
from contextlib import ExitStack, nullcontext

if os.name=='nt':
    sys.exit('RC2 领款服务需要 Unix 套接字与文件锁，请在 Linux、macOS 或 WSL2 中运行')

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # Support -I without adding the caller's working directory.
from xchain.crypto import SigningCancelled, SigningUnavailable, SignatureMismatch
from xchain.protocol.guard import IdentityRefused
from claimant import exclusive, request
from chain import GENESIS
from terms import MarketError, require


def user_error(error):
    if isinstance(error, MarketError):
        return str(error)
    if isinstance(error, IdentityRefused):
        return '身份凭证、输入或链尖状态已变化，已停止签字，请同步后核对'
    if isinstance(error, SigningCancelled):
        return '已取消签字，请核对原订单状态'
    if isinstance(error, SigningUnavailable):
        return '签名器暂不可用，请检查原授权设备'
    if isinstance(error, SignatureMismatch):
        return '签名与原授权不符，已停止提交'
    return '请求未确认，请刷新核对链上状态，勿重复付款'


def team_health(chain, database):
    # Remote.rules verifies the pinned peer, network and checkpoints. Only read the shared index.
    rules = chain.client.rules()
    require(rules.get('network') == 'xctest2' and rules.get('genesis') == GENESIS, '团队网络不符')
    height, tip = rules['next_height'] - 1, rules['tip']
    require(type(height) == int and height >= 2073 and isinstance(tip,str) and len(tip)==64,
            '链尖未核实')
    beat = request(Path(database).parent/'pulse.sock', op='teamHealth')
    require(beat.get('ready') is True and beat.get('network') == 'xctest2' and
            beat.get('height') == height and beat.get('tip') == tip and
            type(beat.get('ageMs')) == int and 0 <= beat['ageMs'] <= 30000, '领款服务尚未同步')
    row = chain.db.execute('SELECT h,hash FROM rc_blocks ORDER BY h DESC LIMIT 1').fetchone()
    require(row is not None and tuple(row) == (height,tip), '团队索引尚未同步')
    return dict(ready=True, network='xctest2', height=height, claimantAgeMs=beat['ageMs'])


def gateway(market, database, session, sandbox=None, portal=None):
    market.delivery_proof = bool(portal and portal.team_home) or os.getenv('WEB3AI_DELIVERY_PROOF')=='1'
    if portal:
        from plugin import Approval
    else:
        Approval = ()
    team=getattr(market, 'team_funds', None) if not sandbox else None
    def dispatch(op, did=None, **args):
        if op=='expireUnpaid' and did is None and not args:
            with exclusive(database):
                return market.expire_unpaid()
        if portal and portal.lab and op=='confirmTransfers':
            # Extension transfers go straight to its own backend. Never mine on an
            # external network, or while an order is being processed by this gateway.
            with exclusive(database):
                if sandbox.client.call('getrawmempool'):
                    require(not sandbox.client.call('getnetworkinfo')['networkactive'], '节点未隔离')
                    sandbox.mine()
                    market.chain.sync()
            return True
        if portal and op=='plugin':
            with exclusive(database):
                if args['action']=='connect':
                    return portal.connect(args['data'].get('snapshot'))
                require(args['action']=='authorize','未知授权')
                return portal.authorize(args['data'])
        if portal and op=='session':
            user=args.get('pluginDid')
            require(user=='visitor' or user in market.wallets and user not in portal.hidden,'插件会话已失效')
            return user
        if op == 'teamHealth':
            require(team and did is None and not args, '仅用于团队状态核对')
            return team_health(market.chain, database)
        if op=='session':
            if sandbox:
                user = args.get('testDid', next(iter(market.wallets)))
                if user not in market.wallets and not args.get('strictIdentity'):
                    user=next(iter(market.wallets))
            elif team:
                # teamDid is supplied only by the authenticated loopback host via stdio.
                user=session(args.get('teamDid'))
            else:
                user=session(args.get('cookie',''))
            require(user in market.wallets, '请先通过宿主身份验证')
            return user
        if portal:
            require(did not in portal.hidden and (did in market.wallets or
                    did=='visitor' and op in ('snapshot','chainStatus')), '请先连接钱包')
        else:
            require(did in market.wallets, '身份不可用')
        if op=='wallet' and not sandbox and not team:
            # 外接钱包需由宿主提供独立、已授权的余额来源。
            return dict(mode='xctest2')
        if op=='chainStatus':
            # 仅通过 SDK 读取并验证节点网络与创世块，不同步市场索引或读取订单。
            rules = market.chain.client.rules()
            return dict(mode='isolated' if sandbox else 'xctest2', height=rules['next_height']-1)
        action=args.get('data',{}).get('action')
        # seal 会请求另一进程自行获取链锁核验。网关本身顺序处理命令。
        with (nullcontext() if op=='transfer' and action in ('seal','custodyKey') else exclusive(database)):
            if team and op in ('wallet','quote','send','retry'):
                funds=team[did]
                if op=='wallet':
                    info=funds.summary(did)
                    info.update(network='xctest2',connected=True,name=market.wallets[did].name)
                    return info
                data=args['data']
                require(set(data)=={'quote':{'address','amount'}, 'send':{'address','amount','quoteId'},
                                    'retry':{'txId'}}[op], '钱包请求参数不匹配')
                if op=='retry':
                    return funds.retry(data['txId'])
                return (funds.send if op=='send' else funds.quote)(**data)
            if op=='wallet':
                from wallet_summary import isolated_summary
                return isolated_summary(market,did)
            if op=='snapshot':
                if portal:
                    state=portal.snapshot(did)
                    if did!='visitor' and args.get('withBalance',True):
                        from wallet_summary import isolated_summary
                        state['chain']['protocolBalance']=isolated_summary(market,did,synced=True)['available']
                    return state
                state=market.snapshot(did)
                state['chain']['isolated']=bool(sandbox)
                if team:
                    state['chain']['team']=True
                return state
            if op=='importRecord':
                return market.import_record(did,args.get('txId'),args['record'],args.get('context') or {})
            if op=='submit':
                result=market.submit(did,args['record'],args.get('context') or {})
            elif op=='transfer':
                result=market.transfer(did,args['data'])
            else:
                raise ValueError('未知请求')
        return sandbox.confirm(result,action) if sandbox else result

    def handle(op, did=None, approval=None, **args):
        if portal and op in ('submit','transfer'):
            require(did in market.wallets and did not in portal.hidden and (portal.lab or portal.team_home), '请先用插件登录')
            with market.wallets[did].signer.operation(did,dict(op=op,**args),approval):
                return dispatch(op,did,**args)
        return dispatch(op,did,**args)

    print(json.dumps(dict(ready=True)),flush=True)
    for line in sys.stdin:
        try:
            response=dict(result=handle(**json.loads(line)))
        except Approval as e:
            response=dict(prompt=e.prompt)
        except Exception as e:
            # 不把节点日志、认证文件、签名、请求内容或解锁脚本写到页面及日志。
            print('RC2 请求未完成',type(e).__name__,file=sys.stderr)
            response=dict(error=user_error(e))
        print(json.dumps(response,ensure_ascii=False),flush=True)


if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--isolated',type=Path)
    mode.add_argument('--provider',type=Path)
    args=parser.parse_args()
    if 'WEB3AI_PUBLIC_ORIGIN' in os.environ:
        from suite import TEAM
        require(args.provider and args.provider.resolve(strict=True)==TEAM/'lite_site.py'
                and os.getenv('WEB3AI_PLUGIN')=='team' and not os.getenv('WEB3AI_TEAM'),
                '服务器只允许团队插件模式')
    if args.isolated:
        from sandbox import Sandbox, node, temporary_root
        with ExitStack() as stack:
            root=stack.enter_context(temporary_root())
            demo=Sandbox(stack.enter_context(node(args.isolated,root)),root)
            market=stack.enter_context(demo.market())
            portal=None
            if os.getenv('WEB3AI_PLUGIN')=='isolated':
                from plugin import Portal,wallet_service
                stack.enter_context(wallet_service(demo))
                portal=Portal(market,demo,'http://127.0.0.1:'+os.environ['PORT'])
            gateway(market,root/'chain.db',None,demo,portal)
    else:
        # 由宿主提供已授权钱包、节点、保管服务和会话解析器，禁止回退到演示签名器。
        if os.getenv('WEB3AI_PLUGIN')=='team':
            # lite_site.py 会加入其自带的社区路径，先绑定当前独立版的订单和签名逻辑。
            from plugin import Portal
        provider=runpy.run_path(str(args.provider.resolve(strict=True)))
        sys.path.insert(0, str(HERE))
        with provider['connect']() as (market,database,session):
            portal=None
            if os.getenv('WEB3AI_PLUGIN')=='team':
                from web_proof import team_origin, valid_port
                require(valid_port() and session is None, '团队插件入口不匹配')
                portal=Portal(market,None,team_origin().decode(),team_home=Path(os.environ['WEB3AI_LITE_HOME']))
            gateway(market,database,session,portal=portal)
