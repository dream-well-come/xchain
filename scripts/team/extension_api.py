"""R9 MV3 API on loopback. Only the authenticated remote team worker sees RPC.

Preload validated history in transactions of at most 128 blocks before opening
the HTTP listener. A moving tip cannot invalidate previously committed batches.
All public reads/writes then use the pinned wallet's full chain and pool sync.
"""
import os
from pathlib import Path
import resource
import socket
import sys
import time

import uvicorn

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "wallet")]
from remote import Remote
from backend import Index, Wallet, create_app
from server.ledger import require
from server.service import TEAM
from xchain.team import GENESIS, CHECKPOINT

HOST = '127.0.0.1'
PORT = 24961
BATCH = 128


def append(index, reader, status, start, end):
    """Append one checked, contiguous prefix. Never serve this partial view."""
    parent = index.block(start - 1)
    require(parent and start <= end <= status['height'] and end - start < BATCH)
    heights = range(start, end + 1)
    blocks = reader.get_blocks(heights)
    require(len(blocks) == len(heights))
    expected = ('xctest2', GENESIS, status['tip'], status['height'] + 1)
    view, meta = reader._read_many('getblock', [(b['block_hash'], 1) for b in blocks], expected)
    require(view == expected and len(meta) == len(blocks))
    with index.db:
        index._drop('pending')
        for h, block, info in zip(heights, blocks, meta, strict=True):
            txs = block['transactions']
            digest = block['block_hash']
            require(h == block['height'] == info['height'] and info['hash'] == digest)
            require(parent == block['previous_hash'] == info['previousblockhash'])
            require(block['network'] == 'xctest2' and block['genesis'] == GENESIS)
            require(block['tip'] == status['tip'] and info['confirmations'] == status['height'] - h + 1)
            require(txs and len(txs) == info['nTx'] and [tx.txid for tx in txs] == info['tx'])
            if h in (102, 2073):
                require(digest == (CHECKPOINT if h == 102 else TEAM))
            index.q('INSERT INTO blocks VALUES(?,?)', (h, digest))
            index._add((tx, h, info['time'], i == 0) for i, tx in enumerate(txs))
            parent = digest
        require(parent == reader.call('getblockhash', end))


def warm_once(wallet, progress=None):
    """Discard only a stale suffix. Upstream reconciliation handles the tail."""
    index, reader = wallet.index, wallet.reader
    with wallet.lock:
        status = wallet.status()
        top = status['height']
        height = index.q('SELECT max(h) FROM blocks').fetchone()[0]
        common = min(height, top)
        while common > 0 and index.block(common) != reader.call('getblockhash', common):
            common -= 1
        if common < height:
            with index.db:
                index._drop('pending')
                index._drop('confirmed', common)
                index.q('DELETE FROM blocks WHERE h>?', (common,))
        if progress:
            progress(common, top)
        for start in range(common + 1, top + 1, BATCH):
            end = min(top, start + BATCH - 1)
            append(index, reader, status, start, end)
            if progress:
                progress(end, top)
            else:
                print('Validated extension index', end, '/', top, flush=True)
        require(index.block(102) == CHECKPOINT and index.block(2073) == TEAM)
        require(index.block(top) == status['tip'])
        with index.db:
            pool = index.sync(reader, wallet.client, status)
            require(set(wallet.client.call('getrawmempool')) == pool)
            require(reader.rules()['tip'] == status['tip'])
            require(index.q('SELECT count(*) FROM blocks').fetchone()[0] == top + 1)
            require(index.q('PRAGMA quick_check').fetchone()[0] == 'ok')
        return top


def warm(wallet, progress=None):
    for attempt in range(6):
        try:
            return warm_once(wallet, progress)
        except Exception as error:
            print('Index warming paused', type(error).__name__, flush=True)
            if attempt == 5:
                raise RuntimeError('Team wallet index did not reach a verified tip') from None
            time.sleep(min(8, 2 ** attempt))


def main():
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    home = Path(os.environ['WEB3AI_HOME'])
    if not home.is_absolute() or home.is_symlink():
        raise SystemExit('Require an absolute private WEB3AI_HOME')
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    if home.stat().st_uid != os.getuid() or home.stat().st_mode & 0o077:
        raise SystemExit('Require a private WEB3AI_HOME owned by the current user')
    db = home / 'extension-wallet.sqlite3'
    if db.is_symlink() or (db.exists() and (not db.is_file() or db.stat().st_mode & 0o077)):
        raise SystemExit('Require a private wallet index')
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((HOST, PORT))
        client = Remote()
        index = Index(db)
        try:
            wallet = Wallet(client, client, index)
            height = warm(wallet)
            app = create_app(wallet, f'{HOST}:{PORT}', lab=True)
            config = uvicorn.Config(app, host=HOST, port=PORT, http='h11', loop='asyncio',
                                    ws='none', proxy_headers=False, server_header=False,
                                    access_log=False, log_level='critical', limit_concurrency=20,
                                    timeout_keep_alive=5, timeout_graceful_shutdown=15)
            print('R9 extension API on loopback, team anchor verified, height', height, flush=True)
            uvicorn.Server(config).run(sockets=[sock])
        finally:
            index.db.close()
            client.close()


if __name__ == '__main__':
    main()
