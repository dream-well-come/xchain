"""Independent RC2 follower. Only confirmed claims, status, tx and signed refunds."""
from contextlib import closing
import fcntl
import os
from pathlib import Path
import re
import resource
import sys

import uvicorn

if __name__ == '__main__' and ('WEB3AI_PUBLIC_ORIGIN' in os.environ or 'WEB3AI_TEAM_ADAPTER' in os.environ):
    raise SystemExit('请使用独立的团队链跟随节点和服务环境')

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lite_wallet import HOST, Wallet, check, error, index_path, prepare, team_app

PORT = 24973
READ = re.compile(r'/v1/(?:status|(?:tx|claim)/[^/]+)')
REFUND = ('/v1/protocol/check', '/v1/protocol/preflight', '/v1/protocol/broadcast')


class RecoveryWallet(Wallet):
    def view(self, **query):
        result = super().view(**query)
        # The regular wallet service exposes the same chain status but does
        # not serve claims or refunds. Never add fields to transaction replies.
        return result if query else dict(result, recovery='xctest2/recovery/1')

    def protocol(self, payload, operation):
        check(payload.get('action') == 'signRefund', '仅允许核对或提交退款。', 403)
        return super().protocol(payload, operation)


def gateway_app(wallet, hostname):
    if not isinstance(wallet, RecoveryWallet) or not re.fullmatch(
            r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}', hostname):
        raise ValueError('需要独立退款服务及其 HTTPS 域名')
    app = team_app(wallet, hostname=hostname)

    @app.middleware('http')
    async def recovery_only(request, call_next):
        path = request.url.path
        if (request.method == 'GET' and READ.fullmatch(path)
                or request.method == 'POST' and path in REFUND):
            return await call_next(request)
        return error('不支持此接口。', 403)

    return app


def main():
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if os.getenv('WALLET_ISOLATED', '0') != '0':
        raise SystemExit('独立钱包服务不能访问隔离网络')
    for name in ('WALLET_COOKIE', 'XCHAIN_OPENSSL_LIB'):
        path = Path(os.environ[name])
        if not path.is_absolute() or not path.is_file():
            raise SystemExit('请检查 ' + name)
    cookie = Path(os.environ['WALLET_COOKIE'])
    meta = cookie.stat()
    if (cookie.resolve() != cookie or meta.st_uid != os.getuid()
            or meta.st_mode & 0o077 or meta.st_nlink != 1):
        raise SystemExit('跟随节点认证文件须为本账号独有的私有文件')
    db = index_path(gateway=True)
    os.environ['WALLET_DB'] = str(db)
    with open(str(db)+'.lock', 'ab', opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW, 0o600)) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        wallet = RecoveryWallet.from_environment()
        with closing(wallet.index.db):
            app = gateway_app(wallet, os.environ['WALLET_HOST'])
            prepare(wallet)
            uvicorn.run(app, host=HOST, port=PORT, http='h11', loop='asyncio', ws='none',
                        proxy_headers=False, server_header=False, access_log=False,
                        log_level='critical', limit_concurrency=20, timeout_keep_alive=5,
                        timeout_graceful_shutdown=15)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print('独立钱包服务启动或运行失败', type(exc).__name__, flush=True)
        sys.exit(1)
