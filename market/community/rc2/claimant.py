"""用独立进程和独立权限保管一次性秘密。RPC 仅经本机私有 Unix 套接字。"""
import json
import os
import socket
import socketserver
import sqlite3
import sys
import time
import threading
from contextlib import contextmanager, nullcontext, suppress
from fcntl import flock, LOCK_EX
from pathlib import Path

from xchain import Key, sha256
from chain import Chain
from custody import Receiver
from terms import canonical, check_terms, commitment, conditions, require


@contextmanager
def exclusive(path):
    with open(str(path)+'.lock', 'a') as handle:
        flock(handle, LOCK_EX)
        yield


def request(path, **message):
    with socket.socket(socket.AF_UNIX) as peer:
        peer.settimeout(12)
        peer.connect(str(path))
        peer.sendall(canonical(message) + b'\n')
        answer = json.loads(peer.makefile('rb').readline(16384))
    require('error' not in answer, '独立领款程序拒绝了订单，请核对签单和本单秘密')
    return answer


class Operator:
    def __init__(self, chain, signer, private_file, *, cipher=None):
        require(cipher is not None or 'WEB3AI_PUBLIC_ORIGIN' not in os.environ, '服务器领款库需要加密密钥')
        self.cipher = cipher
        self.chain, self.signer = chain, signer
        self.receiver = Receiver(signer)
        self.vault = sqlite3.connect(private_file)
        os.chmod(private_file,0o600)
        self.vault.execute('''CREATE TABLE IF NOT EXISTS custody(
            id TEXT PRIMARY KEY, body BLOB, signature TEXT, secret BLOB UNIQUE)''')

    def _pack(self, order, signature, secret):
        if self.cipher is None:
            return canonical(order), signature, secret
        nonce = os.urandom(12)
        aad = b'web3ai-claim-v1\0' + order['id'].encode()
        data = canonical([order, signature, secret.hex()])
        # Only the id and the one-way uniqueness check stay queryable.
        return nonce + self.cipher.encrypt(nonce, data, aad), None, sha256(secret)

    def _unpack(self, oid, body, signature, secret):
        if self.cipher is None:
            return json.loads(body), signature, secret
        aad = b'web3ai-claim-v1\0' + oid.encode()
        order, sig, raw = json.loads(self.cipher.decrypt(body[:12], body[12:], aad))
        require(signature is None and order['id'] == oid and sha256(bytes.fromhex(raw)) == secret,
                '领款保管记录不匹配')
        return order, sig, bytes.fromhex(raw)

    def hold(self, order=None, signature=None, envelope=None):
        if order is None and signature is None and envelope is None:
            return self.receiver.description.copy()
        secret = self.receiver.open(order, envelope)
        require(len(secret) == 32 and sha256(secret).hex() == order['secretHash'], '秘密不匹配')
        self.chain.sync()
        check_terms(self.chain, order, signature, self.signer.pubkey)
        oid = order['id']
        with self.vault:
            self.vault.execute('INSERT OR IGNORE INTO custody VALUES (?,?,?,?)',
                               (oid, *self._pack(order, signature, secret)))
            row = self.vault.execute('SELECT * FROM custody WHERE id=?', (oid,)).fetchone()
            require(row and canonical(self._unpack(*row)[0]) == canonical(order), '禁止跨订单重复使用秘密或替换订单')
        return dict(proof=self.signer.sign(commitment('custody', order), network='xctest2').hex())

    def tick(self, pause_test_order=None):
        self.chain.sync()
        healthy = True
        for oid, body, sig, secret in self.vault.execute('SELECT id,body,signature,secret FROM custody'):
            try:
                if pause_test_order and pause_test_order(oid,body):
                    continue
                lock = self.chain.status(oid)
                if not lock or lock['status'] != 'confirmed':
                    continue
                if self.chain.settlement(lock['txId']):
                    continue
                p = self.chain.payment(oid)
                if not p or not p.block+p.wait <= self.chain.height+1 <= p.deadline:
                    continue
                order, sig, secret = self._unpack(oid, body, sig, secret)
                check_terms(self.chain, order, sig, self.signer.pubkey, historical=True)
                require(conditions(order, lock['height']) == p, '实际锁与订单不一致')
                tx = self.chain.tx(lock['txId'])
                prev = self.chain.funding(oid)
                require(prev and prev.prevout.script.hex() == order.get('payerLock', order['refundLock'])
                        and tx.fee([prev.prevout]) == int(order['lockFee']),
                        '锁款来源或费用不符')
                self.chain.claim('claim/'+oid, oid, self.signer, secret)
            except Exception as e:
                # 单笔异常不影响其他订单。禁止记录报文、秘密或解锁脚本。
                healthy = False
                print('领款待复核', oid, type(e).__name__, file=sys.stderr)
        return healthy


class Heartbeat:
    """Only a completed background tick can publish a fresh chain tip. Probes never tick."""
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.last = None

    def update(self, op, pause_test_order):
        # Keep the last completed tick during a slow refresh. Never extend its age.
        # Clear it on any failed tick, including an exception in the operator.
        snapshot = None
        try:
            if op.tick(pause_test_order):
                snapshot = (self.clock(), op.chain.height, op.chain.tip)
        finally:
            self.last = snapshot

    def read(self):
        snapshot = self.last
        if snapshot is not None:
            when, height, tip = snapshot
            age = int((self.clock() - when) * 1000)
            if 0 <= age <= 30000:
                return dict(ready=True, network='xctest2', height=height, tip=tip, ageMs=age)
        return dict(ready=False)


@contextmanager
def pulse_server(path, heartbeat):
    """Serve a bounded, read-only snapshot even while the signer is waiting for SSH.

    This listener never touches the signer, custody or either SQLite connection.
    The parent directory is private and the caller sets umask 077 before binding.
    """
    if path.is_socket() and not path.is_symlink():
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(1)
            try:
                probe.connect(str(path))
            except ConnectionRefusedError:
                path.unlink()
            else:
                raise RuntimeError('独立心跳服务已在运行')

    class Status(socketserver.StreamRequestHandler):
        timeout = 1

        def handle(self):
            with suppress(ConnectionError, TimeoutError):
                line = self.rfile.readline(128)
                if line == canonical({'op':'teamHealth'})+b'\n':
                    self.wfile.write(canonical(heartbeat.read())+b'\n')

    with socketserver.UnixStreamServer(str(path), Status) as status:
        path.chmod(0o600)
        inode = path.stat().st_ino
        thread = threading.Thread(target=status.serve_forever, args=(0.1,), daemon=True)
        thread.start()
        try:
            yield
        finally:
            status.shutdown()
            thread.join()
            if path.is_socket() and path.lstat().st_ino == inode:
                path.unlink()


def serve(path, database, client, accounts, signer, private_file, *, pause_test_order=None, interval=1,
          team_health=False, cipher=None):
    path = Path(path)
    os.umask(0o077)
    for parent in (path.parent, Path(private_file).parent):
        st=parent.stat()
        require(st.st_uid==os.getuid() and not st.st_mode & 0o077, '领款服务需要仅本人可访问的目录')
    with exclusive(database):
        if path.is_socket():
            try:
                request(path)
            except ConnectionRefusedError:
                path.unlink()
            else:
                raise ValueError('领款服务已在运行')
        op = Operator(Chain(client, database, accounts),signer,private_file,cipher=cipher)

    heartbeat = Heartbeat()

    class Handler(socketserver.StreamRequestHandler):
        timeout = 10
        def handle(self):
            try:
                message = json.loads(self.rfile.readline(65536))
                if team_health and message == {'op':'teamHealth'}:
                    answer = heartbeat.read()
                elif message:
                    with exclusive(database):
                        answer = op.hold(**message)
                else:
                    answer = op.hold()
            except Exception:
                answer = dict(error=True)
            with suppress(ConnectionError, TimeoutError):
                self.wfile.write(canonical(answer)+b'\n')

    class Server(socketserver.UnixStreamServer):
        next_check = 0
        def service_actions(self):
            if time.monotonic() >= self.next_check:
                try:
                    with exclusive(database):
                        if team_health:
                            heartbeat.update(op, pause_test_order)
                        else:
                            op.tick(pause_test_order)
                except Exception as e:
                    print('领款同步待重试', type(e).__name__, file=sys.stderr)
                self.next_check = time.monotonic()+interval

    pulse = pulse_server(path.with_name('pulse.sock'), heartbeat) if team_health else nullcontext()
    with Server(str(path), Handler) as server, pulse:
        server.serve_forever(poll_interval=0.25)


if __name__ == '__main__':
    # 仅隔离测试入口。真实接入方单独调用 serve 并传入持久化的专用签名器。
    from xchain import Client
    from xchain.protocol import Account
    os.umask(0o077)
    root = Path(sys.argv[1])
    accounts = [Account(tuple(map(bytes.fromhex, row))) for row in json.loads(sys.argv[3])]
    serve(root/'claim.sock', root/'chain.db',
          Client(int(sys.argv[2]),cookie=root/'data/xctest2/.cookie'),accounts,Key.generate(),root/'operator.db')
