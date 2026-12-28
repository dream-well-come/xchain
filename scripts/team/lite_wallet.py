"""Team-only xChain Wallet 2.1 loopback service. No RPC credentials or keys here."""
import os
from pathlib import Path
import resource
import socket
import sys
import time

import uvicorn

HERE = Path(__file__).resolve().parent
HOST, PORT = '127.0.0.1', 24972
ORIGIN = 'chrome-extension://bpapooifejpapdoniekijamckafeijom'
ADAPTER = Path(os.environ.get('WEB3AI_TEAM_ADAPTER', str(HERE)))
HOSTED = 'WEB3AI_PUBLIC_ORIGIN' in os.environ
if not ADAPTER.is_absolute() or not (ADAPTER / 'remote.py').is_file() or HOSTED and ADAPTER != HERE:
    raise SystemExit('请指定可信的团队适配器绝对目录')
# Import the user's chosen team transport first. Only the Lite tree supplies
# warm(), the wallet server and its 2.1.0 network and payment rules.
sys.path.insert(0, str(ADAPTER))
from remote import Remote
sys.path[:0] = [str(HERE), str(HERE.parents[1] / 'wallet/upstream/backend')]
from extension_api import warm
from server.app import create_app, error
from server.ledger import Index, require
from server.protocol import Protocol
from server.service import TEAM, Wallet
from xchain.team import CHECKPOINT, GENESIS
if HOSTED:
    sys.path.insert(0, str(HERE.parents[1] / 'market/community/rc2'))
    from seed import transport as Remote


def index_path():
    home = Path(os.environ.get('WEB3AI_LITE_HOME', ''))
    if not home.is_absolute() or home.is_symlink():
        raise SystemExit('需要独立私有目录 WEB3AI_LITE_HOME')
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    stat = home.stat()
    if not home.is_dir() or stat.st_uid != os.getuid() or stat.st_mode & 0o077:
        raise SystemExit('需要本人所有且权限为 0700 的私有目录')
    db = home / 'lite-team-wallet.sqlite3'
    for suffix in ('', '-journal', '-wal', '-shm'):
        p = db.with_name(db.name + suffix)
        if p.is_symlink() or (p.exists() and (not p.is_file() or p.stat().st_uid != os.getuid()
                                              or p.stat().st_mode & 0o077 or p.stat().st_nlink != 1)):
            raise SystemExit('钱包索引文件类型或权限不符')
    return db


def check_team(wallet):
    status = wallet.status()
    require(wallet.isolated is False and status.get('lab', False) is False
            and status['genesis'] == GENESIS and status['network'] == 'xctest2'
            and status['checkpoint'] == CHECKPOINT and status['teamAnchor'] == TEAM
            and status['height'] >= 2073)
    require(wallet.reader.call('getblockhash', 102) == CHECKPOINT
            and wallet.reader.call('getblockhash', 2073) == TEAM)
    return status


def prepare(wallet, progress=None):
    check_team(wallet)
    warm(wallet, progress)
    # Build the protocol history before the extension starts its 12s timer.
    # Protocol.sync checks the block hashes against the independent wallet
    # index and rewinds an orphaned prefix on the next pass.
    protocol = Protocol(wallet)
    for attempt in range(6):
        try:
            with wallet.lock, wallet.index.db:
                status = check_team(wallet)
                pool = wallet.index.sync(wallet.reader, wallet.client, status)
                protocol.sync(status, (), pool)
                require(set(wallet.client.call('getrawmempool')) == pool)
                require(wallet.reader.rules()['tip'] == status['tip'])
            wallet._protocol = protocol
            return status['height']
        except Exception as exc:
            if attempt == 5:
                raise
            print('钱包协议索引待同步', type(exc).__name__, flush=True)
            time.sleep(min(8, 2**attempt))


def team_app(wallet):
    require(wallet.isolated is False)
    # As in upstream backend/run.py, lab=True selects local HTTP transport.
    # Network identity comes from Wallet(isolated=False), never a lab override.
    app = create_app(wallet, f'{HOST}:{PORT}', lab=True)

    @app.middleware('http')
    async def team_origin(request, call_next):
        origins = request.headers.getlist('origin')
        if origins and origins != [ORIGIN]:
            return error('请求来源不允许。', 403)
        return await call_next(request)

    return app


def main():
    if HOSTED:
        raise SystemExit('服务器仅允许私有钱包桥，不启动本机钱包 HTTP 服务')
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if os.environ.get('WALLET_ISOLATED', '0') != '0':
        raise SystemExit('团队钱包不能连接隔离节点')
    db = index_path()
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((HOST, PORT))
        index = Index(db)
        client = Remote()
        try:
            wallet = Wallet(client, client, index, isolated=False)
            height = prepare(wallet)
            app = team_app(wallet)
            config = uvicorn.Config(app, host=HOST, port=PORT, http='h11', loop='asyncio',
                                    ws='none', proxy_headers=False, server_header=False,
                                    access_log=False, log_level='critical', limit_concurrency=20,
                                    timeout_keep_alive=5, timeout_graceful_shutdown=15)
            print('团队钱包 2.1.0 已校验检查点，区块高度', height, flush=True)
            uvicorn.Server(config).run(sockets=[sock])
        finally:
            index.db.close()
            client.close()


if __name__ == '__main__':
    # SSH diagnostics can contain hostnames and account names. Keep only
    # sanitized progress and exception classes in the launcher's output.
    with open(os.devnull, 'wb') as sink:
        os.dup2(sink.fileno(), 2)
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        print('团队钱包服务启动或运行失败', type(exc).__name__, flush=True)
        sys.exit(1)
