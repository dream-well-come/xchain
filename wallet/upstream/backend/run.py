"""Local-only adapter for the xctest2 wallet API. Set up a follower separately."""
import os
import re
import resource
from pathlib import Path

import uvicorn
from server.app import create_app
from server.service import Wallet

def main():
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    host = os.environ['WALLET_HOST']
    alternate = host == '127.0.0.1:24971' and os.getenv('WALLET_ISOLATED') == '1'
    follower = host == '127.0.0.1:24972' and os.getenv('WALLET_ISOLATED') == '0'
    lab = host == '127.0.0.1:24961' or alternate or follower
    if not lab and not re.fullmatch(r'[a-z0-9][a-z0-9.-]*[.][a-z]{2,}', host):
        raise SystemExit('Expected the local host or an HTTPS gateway hostname')
    for name in ('WALLET_DB', 'WALLET_COOKIE', 'XCHAIN_OPENSSL_LIB'):
        path = Path(os.environ[name])
        if not path.is_absolute() or (name != 'WALLET_DB' and not path.is_file()):
            raise SystemExit('Check ' + name)
    service = Wallet.from_environment()
    app = create_app(service, hostname=host, lab=lab)
    uvicorn.run(app, host='127.0.0.1', port=24972 if follower else 24971 if alternate else 24961, http='h11', loop='asyncio',
                ws='none', proxy_headers=False, server_header=False, access_log=False,
                log_level='critical', limit_concurrency=20, timeout_keep_alive=5,
                timeout_graceful_shutdown=15)

if __name__ == '__main__':
    main()
