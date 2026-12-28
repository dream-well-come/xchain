"""The team community's private, sequential JSON-lines wallet worker. No HTTP listener."""
import asyncio
from contextlib import closing, contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import resource
import stat
import sys

import httpx

if __name__ == '__main__':
    # Keep diagnostics and third-party output off the IPC stream.
    output = os.fdopen(os.dup(1), 'wb')
    with open(os.devnull, 'wb') as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lite_wallet import HOST, PORT, Index, Remote, Wallet, prepare, team_app
from server.app import strict_object
from server.service import LIMIT, UNAVAILABLE

DATABASE = 'lite-bridge-wallet.sqlite3'
MAX_BODY = 2 * LIMIT + 128
MAX_LINE = 6 * MAX_BODY + 1024  # JSON string escaping plus the envelope
ADDRESS = r'xctesttwo(?::|%3[Aa])[a-z0-9]{61}'
ACCOUNT = 'account=' + ADDRESS
DAILY = r'daily=[0-9a-f]{64}'
READ = re.compile(r'/v1/(?:status|tx/[0-9a-f]{64}|wallet/' + ADDRESS +
                  rf'(?:\?(?:{ACCOUNT}(?:&{DAILY})?|{DAILY}&{ACCOUNT}))?)')
WRITE = ('/v1/protocol/check', '/v1/preflight', '/v1/broadcast')


def index_path():
    root = Path(os.environ.get('WEB3AI_LITE_HOME', ''))
    if 'WEB3AI_PUBLIC_ORIGIN' in os.environ:
        from seed import configure
        configure()
    elif (os.getenv('WEB3AI_PLUGIN') != 'team' or os.getenv('PORT') != '4178'
            or os.getenv('WEB3AI_TEAM') == '1' or os.getenv('WALLET_ISOLATED', '0') != '0'
            or not root.is_absolute() or not root.is_dir() or root.is_symlink()
            or root.resolve() == Path.home().resolve()
            or (os.getenv('WEB3AI_HOME') and root.resolve() == Path(os.environ['WEB3AI_HOME']).resolve())):
        raise ValueError('team plugin mode required')
    meta = root.stat()
    if meta.st_uid != os.getuid() or meta.st_mode & 0o077:
        raise PermissionError('private team directory required')
    for suffix in ('', '-journal', '-wal', '-shm', '.lock'):
        path = root / (DATABASE + suffix)
        if os.path.lexists(path):
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_nlink != 1):
                raise PermissionError('unsafe wallet index')
    return root / DATABASE


@contextmanager
def application(progress=None):
    db = index_path()
    with open(str(db)+'.lock', 'ab', opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW, 0o600)) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        index = Index(db)
        with closing(index.db), closing(Remote()) as remote:
            wallet = Wallet(remote, remote, index, isolated=False)
            prepare(wallet, progress)
            yield team_app(wallet)


def reject(code=400):
    message = UNAVAILABLE if code == 503 else '钱包请求无效或超出限制。'
    return dict(status=code, body=dict(detail=message))


async def dispatch(client, line):
    try:
        req = json.loads(line.decode('utf-8'), object_pairs_hook=strict_object)
        if type(req) is not dict or set(req) != {'method', 'path', 'body'}:
            return reject()
        method, path, body = req['method'], req['path'], req['body']
        if type(path) is not str:
            return reject()
        if method == 'GET' and body is None and READ.fullmatch(path):
            content = None
        elif method == 'POST' and type(body) is str and path in WRITE:
            # Preserve the exact JSON for upstream's duplicate-field and payment checks.
            content = body.encode('utf-8')
            if len(content) > MAX_BODY:
                return reject(413)
        else:
            return reject(403)
    except (ValueError, RecursionError):
        return reject()
    try:
        response = await client.request(method, path, content=content, headers={'content-type':'application/json'})
        data = response.json()
        if type(data) is not dict:
            return reject(503)
        result = dict(status=response.status_code, body=data)
        retry = response.headers.get('retry-after', '')
        if re.fullmatch('[0-9]{1,6}', retry):
            result['retryAfter'] = retry
        return result
    except Exception:
        # A failed submission can already be in the mempool. Never replay it here.
        return reject(503)


def emit(outgoing, value):
    outgoing.write(json.dumps(value, separators=(',', ':'), allow_nan=False).encode() + b'\n')
    outgoing.flush()


async def serve(app, incoming, outgoing):
    # ASGITransport only calls the in-memory app. The host is the upstream middleware's
    # loopback identity, never a proxy target or a dependency on the separate listener.
    transport = httpx.ASGITransport(app=app, client=('127.0.0.1', 4178))
    async with httpx.AsyncClient(transport=transport, base_url=f'http://{HOST}:{PORT}',
                                 trust_env=False, follow_redirects=False) as client:
        emit(outgoing, dict(ready=True))
        while line := incoming.readline(MAX_LINE + 1):
            if len(line) > MAX_LINE:
                while line and not line.endswith(b'\n'):
                    line = incoming.readline(MAX_LINE + 1)
                emit(outgoing, reject(413))
            elif not line.endswith(b'\n'):
                return  # EOF during a request is never authority to send a transaction.
            else:
                emit(outgoing, await dispatch(client, line))


if __name__ == '__main__':
    if sys.argv[1:] not in ([], ['--progress']):
        sys.exit(2)
    def progress(height, target):
        emit(output, dict(height=height, target=target))

    with output, application(progress if sys.argv[1:] else None) as app:
        asyncio.run(serve(app, sys.stdin.buffer, output))
