"""Public testnet wallet via a loopback-only JSON API. No RPC passthrough, docs or access logs."""
import asyncio
import ipaddress
import json
import re
import time
from collections import OrderedDict, deque
from threading import Lock

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from .service import Wallet, Rejected, check, LIMIT, UNAVAILABLE


def error(message, status, code=None):
    return JSONResponse({'detail': message, **({'code': code} if code else {})}, status_code=status,
                        headers={'Cache-Control': 'no-store'})


def strict_object(items):
    obj = dict(items)
    if len(obj) != len(items):
        raise ValueError("duplicate field")
    return obj


async def transaction_body(request, protocol=False):
    check(request.headers.get('content-type', '').partition(';')[0].strip() == 'application/json',
          "请使用 JSON 格式。", 415)
    max_size = 2 * LIMIT + 128
    data = bytearray()
    async for part in request.stream():
        check(len(data) + len(part) <= max_size, "请求过大。", 413)
        data.extend(part)
    try:
        if protocol:
            payload = json.loads(data.decode('utf-8'), object_pairs_hook=strict_object)
            check(type(payload) is dict, '协议请求须为对象。')
            return payload
        pairs = json.loads(data, object_pairs_hook=lambda items: items)
        check(data.strip().startswith(b'{') and type(pairs) is list and len(pairs) == 1
              and pairs[0][0] == 'raw' and type(pairs[0][1]) is str, "仅允许提交已签名交易。")
        return pairs[0][1]
    except (ValueError, UnicodeError, RecursionError):
        raise Rejected("交易请求格式错误。") from None


class Window:
    """Bound the total RPC work across all callers."""
    def __init__(self, capacity, seconds):
        self.capacity = capacity
        self.seconds = seconds
        self.calls = deque()
        self.lock = Lock()

    def accept(self):
        with self.lock:
            now = time.monotonic()
            while self.calls and self.calls[0] <= now - self.seconds:
                self.calls.popleft()
            if len(self.calls) >= self.capacity:
                return False
            self.calls.append(now)
            return True


def limited(seconds):
    response = error("请求过多，请稍后再试。", 429)
    response.headers['Retry-After'] = str(seconds)
    return response


class ClientWindows:
    """Bounded short-lived buckets. Never write client addresses to disk."""
    def __init__(self):
        self.last = OrderedDict()

    def accept(self, peer, write):
        now = time.monotonic()
        while self.last and next(iter(self.last.values()))[0] <= now - 10:
            self.last.popitem(last=False)
        if peer not in self.last:
            if len(self.last) >= 2048:
                return False
            self.last[peer] = (now, Window(48, 10), Window(8, 10))
        _, reads, writes = self.last[peer]
        self.last[peer] = (now, reads, writes)
        self.last.move_to_end(peer)
        return (writes if write else reads).accept()


def caller(request):
    # cloudflared is the sole external ingress. No user-supplied forwarding chain.
    values = request.headers.getlist('cf-connecting-ip')
    if len(values) == 1 and '%' not in values[0]:
        try:
            ip = ipaddress.ip_address(values[0])
            if ip.version == 6:
                return ip.ipv4_mapped or ipaddress.ip_network((ip, 64), strict=False)
            return ip
        except ValueError:
            pass
    return 'unknown'


def create_app(wallet, hostname, *, lab=False):
    if lab and not re.fullmatch(r'127[.]0[.]0[.]1:[0-9]{1,5}', hostname):
        raise ValueError('local endpoint required')
    if getattr(wallet, 'isolated', False) and not lab:
        raise ValueError('isolated node must not be exposed through a gateway')
    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    queries, sends = Window(120, 10), Window(24, 10)
    clients = ClientWindows()

    @api.middleware("http")
    async def protect(request: Request, call_next):
        origins = request.headers.getlist('origin')
        hosts = request.headers.getlist('host')
        # No query forwarding. Only a bounded, unique wallet read selector.
        query = request.query_params
        portfolio = (lab and not any(name in request.headers for name in (
                         'forwarded', 'x-forwarded-proto', 'x-forwarded-for', 'x-forwarded-host',
                         'cf-connecting-ip', 'x-real-ip'))
                     and request.method == 'GET' and re.fullmatch(r'/v1/wallet/[^/]+', request.url.path)
                     and 'account' in query and set(query) <= {'account', 'daily'}
                     and len(query.multi_items()) == len(query)
                     and len(request.scope['query_string']) <= 256)
        if (len(hosts) != 1 or hosts[0].lower() != hostname
                or (not lab and request.headers.getlist('x-forwarded-proto') != ['https'])
                or request.client is None or request.client.host != '127.0.0.1'
                or (request.scope.get('query_string') and not portfolio)
                or len(origins) > 1 or (origins and not re.fullmatch(r'chrome-extension://[a-p]{32}', origins[0]))):
            return error('请求来源不允许。', 403)
        write = request.method == 'POST'
        # Read-only signature checks share the query budget. Both broadcast
        # routes and preflights retain the existing tighter write limits.
        spend = write and request.url.path != '/v1/protocol/check'
        if not clients.accept(caller(request), spend):
            return limited(10)
        bucket = sends if spend else queries
        if not bucket.accept():
            return limited(bucket.seconds)
        if request.method not in ('GET', 'POST'):
            return error('接口或请求方式不支持。', 405)
        if write:
            length = request.headers.get('content-length')
            if length is not None and (not re.fullmatch('[0-9]{1,7}', length) or int(length) > 2 * LIMIT + 128):
                return error('请求过大。', 413)
        try:
            response = await call_next(request)
            response.headers['Cache-Control'] = 'no-store'
            response.headers['X-Content-Type-Options'] = 'nosniff'
            return response
        except Exception:
            return error(UNAVAILABLE, 503)

    @api.exception_handler(Rejected)
    async def invalid(request, exc):
        return error(exc.message, exc.status, exc.code)

    @api.exception_handler(404)
    @api.exception_handler(405)
    async def unsupported(request, exc):
        return error("接口或请求方式不支持。", exc.status_code)

    @api.get('/v1/status')
    def status():
        return wallet.view()

    @api.get('/v1/wallet/{address}')
    def account(address: str, account: str | None = None, daily: str | None = None):
        if account is None:
            return wallet.view(address=address)
        return wallet.view(address=address, account=account, daily=daily)

    @api.get('/v1/tx/{txid}')
    def transaction(txid: str):
        return wallet.view(tid=txid)

    async def body(request, protocol=False):
        try:
            return await asyncio.wait_for(transaction_body(request, protocol), timeout=8)
        except asyncio.TimeoutError:
            raise Rejected('接收交易超时。', 408) from None

    @api.post('/v1/preflight')
    async def preflight(request: Request):
        return await run_in_threadpool(wallet.submit, await body(request), False)

    @api.post('/v1/broadcast')
    async def broadcast(request: Request):
        return await run_in_threadpool(wallet.submit, await body(request), True)

    @api.post('/v1/protocol/check')
    async def protocol_check(request: Request):
        return await run_in_threadpool(wallet.protocol, await body(request, True), 'check')

    @api.post('/v1/protocol/preflight')
    async def protocol_preflight(request: Request):
        return await run_in_threadpool(wallet.protocol, await body(request, True), 'preflight')

    @api.post('/v1/protocol/broadcast')
    async def protocol_broadcast(request: Request):
        return await run_in_threadpool(wallet.protocol, await body(request, True), 'broadcast')

    return api
