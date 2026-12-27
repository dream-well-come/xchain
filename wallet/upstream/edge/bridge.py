"""Fixed loopback adapters for two distinct existing xChain HTTP services.

Launch with python3 -IB bridge.py. One request per connection, no automatic
redirects, retries, forwarded proxy targets, request logs or credential files.
"""
import asyncio
from dataclasses import dataclass
from http import HTTPStatus
import ipaddress
import os
from pathlib import Path
import re
import resource
import signal
import stat
import sys


LOOP = "127.0.0.1"
ROOT = Path(os.environ.get("XCHAIN_DOMAIN_DIR", "."))
HEADER_LIMIT = 16384


@dataclass(frozen=True)
class Endpoint:
    host: str
    listen: int
    upstream: int
    domain: Path
    wallet: bool


WALLET = Endpoint("wallet.xchain-team.workers.dev", 24971, 24961,
                  ROOT / "wallet/domain", True)
FAUCET = Endpoint("faucet.xchain-team.workers.dev", 24972, 24893,
                  ROOT / "faucet/domain", False)

# Transport metadata is never a source of identity. The Worker must construct
# the X-Xchain fields itself, discarding any such inbound client headers.
META = frozenset("""
    accept-encoding accept-language user-agent connection cf-ray cf-visitor
    cf-ew-via cf-connecting-ip cf-connecting-ipv6 cf-ipcountry cf-worker cdn-loop
    x-forwarded-for x-forwarded-proto
""".split())
ALLOWED = META | frozenset("""
    host x-xchain-proto x-xchain-client origin accept content-type
    cookie x-team-page sec-fetch-site content-length transfer-encoding
""".split())
SAFE_RESPONSE = frozenset("""
    content-type content-security-policy x-content-type-options x-frame-options
    referrer-policy permissions-policy cross-origin-resource-policy vary retry-after
""".split())
FAUCET_POST = {"/login", "/logout", "/head", "/claim", "/lookup"}
FAUCET_GET = {"/", "/app.js", "/app.css", "/session"}
WALLET_GET = re.compile(
    r"/v1/(?:status|tx/[a-f0-9]{64}|wallet/xctesttwo(?::|%3[Aa])[a-z0-9]{61})"
)
DOMAIN = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.]trycloudflare[.]com")
EXTENSION = re.compile(r"chrome-extension://[a-p]{32}")
SESSION = "__Host-xcteam"


class Reject(Exception):
    def __init__(self, status=400):
        self.status = status


def need(ok, status=400):
    if not ok:
        raise Reject(status)


def current_domain(path):
    # The old owners replace this file atomically whenever a tunnel is created.
    # Read only a small, regular file, without following a symlink or using DNS.
    need(path.parent.resolve() == path.parent, 503)
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
            meta = os.fstat(f.fileno())
            need(stat.S_ISREG(meta.st_mode) and meta.st_uid == os.getuid() and
                 not meta.st_mode & 0o022 and 1 <= meta.st_size <= 96, 503)
            host = f.read(97).decode("ascii").removesuffix("\n")
    except (OSError, UnicodeError):
        raise Reject(503) from None
    need(DOMAIN.fullmatch(host), 503)
    return host


async def read_head(reader):
    raw = await reader.readuntil(b"\r\n\r\n")
    need(len(raw) <= HEADER_LIMIT, 431)
    lines = raw[:-4].decode("ascii").split("\r\n")
    need(1 <= len(lines) <= 48 and len(lines[0]) <= 384)
    result = {}
    for line in lines[1:]:
        key, sep, value = line.partition(":")
        key = key.lower()
        need(sep and re.fullmatch("[a-z0-9-]{1,64}", key) and key not in result)
        need(re.fullmatch(r"[ -~]{0,4096}", value))
        result[key] = value.strip(" ")
    return lines[0], result


async def read_body(reader, headers, limit, *, request):
    size = headers.get("content-length")
    coding = headers.get("transfer-encoding")
    if coding is not None:
        need(size is None and coding.lower() == "chunked")
        output = bytearray()
        for _ in range(1024):
            line = await reader.readuntil(b"\r\n")
            need(re.fullmatch(rb"(?:0|[a-fA-F1-9][a-fA-F0-9]{0,7})\r\n", line))
            n = int(line[:-2], 16)
            need(n <= limit - len(output), 413)
            output.extend(await reader.readexactly(n))
            need(await reader.readexactly(2) == b"\r\n")  # no extensions or trailers
            if not n:
                return bytes(output)
        raise Reject(413)
    if size is not None:
        need(re.fullmatch(r"0|[1-9][0-9]{0,8}", size))
        need(int(size) <= limit, 413)
        return await reader.readexactly(int(size))
    need(not request, 411)
    # Some HTTP/1.1 upstreams delimit their response by closing the socket.
    output = bytearray()
    while part := await reader.read(32768):
        output.extend(part)
        need(len(output) <= limit, 413)
    return bytes(output)


def web_cookie(raw):
    # Host cookies are browser-scoped. Do not forward unrelated edge cookies.
    selected = ""
    for item in raw.split(";"):
        key, sep, value = item.strip().partition("=")
        need(sep and re.fullmatch(r"[A-Za-z0-9._-]{1,128}", key))
        if key == SESSION:
            need(not selected and re.fullmatch(r"[A-Za-z0-9_-]{43}", value))
            selected = key + "=" + value
    return selected


def validate(endpoint, request_line, headers):
    line = re.fullmatch(r"(GET|POST) (/[^ ?#]*) HTTP/1[.]1", request_line)
    need(line)
    method, path = line.groups()
    post = method == "POST"
    need(headers.keys() <= ALLOWED)
    need(headers.get("host", "").lower() == endpoint.host and headers.get("x-xchain-proto") == "https", 403)
    need(headers.get("connection", "close").lower() in ("close", "keep-alive"))
    ip = headers.get("x-xchain-client", "")
    need(ip and "%" not in ip and len(ip) <= 45, 403)
    try:
        ip = str(ipaddress.ip_address(ip))
    except ValueError:
        raise Reject(403) from None
    upstream = {"connection": "close", "accept-encoding": "identity",
                "x-forwarded-proto": "https", "cf-connecting-ip": ip}
    if "accept" in headers:
        upstream["accept"] = headers["accept"]
    origin = headers.get("origin")
    proof = headers.get("x-team-page")
    content_type = "application/json"
    if endpoint.wallet:
        need(path in ("/v1/preflight", "/v1/broadcast") if post else WALLET_GET.fullmatch(path), 404)
        need(origin is None or EXTENSION.fullmatch(origin), 403)
        need("cookie" not in headers and proof is None, 403)
        if origin is not None:
            upstream["origin"] = origin
    else:
        need(path in (FAUCET_POST if post else FAUCET_GET), 404)
        if post or origin is not None:
            need(origin == "https://" + endpoint.host, 403)
        if post:
            need(headers.get("sec-fetch-site", "same-origin") == "same-origin", 403)
            upstream["sec-fetch-site"] = "same-origin"
        if "cookie" in headers:
            cookie = web_cookie(headers["cookie"])
            if cookie:
                upstream["cookie"] = cookie
        if path in ("/login", "/logout"):
            content_type = "application/x-www-form-urlencoded"
        if path == "/session":
            need(proof == "1", 403)
        elif path in ("/head", "/claim", "/lookup"):
            need(proof and re.fullmatch("[0-9a-f]{64}", proof), 403)
        else:
            need(proof is None)
        if proof:
            upstream["x-team-page"] = proof
    if post:
        ct = headers.get("content-type", "").lower()
        need(re.fullmatch(re.escape(content_type) + r'(?:; *charset=(?:utf-8|"utf-8"))?', ct), 415)
        upstream["content-type"] = content_type
    else:
        need("transfer-encoding" not in headers and headers.get("content-length", "0") == "0")
        need("content-type" not in headers)
    return method, path, upstream


def encode(start, headers, body):
    block = [start] + [f"{k}: {v}" for k, v in headers.items()]
    return ("\r\n".join(block) + "\r\n\r\n").encode("ascii") + body


def response(status, headers, body):
    out = {**headers, "cache-control": "private, no-store", "cdn-cache-control": "no-store",
           "connection": "close", "content-length": len(body), "x-content-type-options": "nosniff"}
    return encode(f"HTTP/1.1 {status} {HTTPStatus(status).phrase}", out, body)


def failure(status):
    return response(status, {"content-type": "application/json"}, b'{"error":"unavailable"}')


def response_headers(endpoint, path, status, source):
    need(status in {200, 303, 400, 401, 403, 404, 405, 408, 409, 413, 415, 422, 429, 503})
    need(source.get("content-encoding", "identity").lower() == "identity")
    headers = {k: v for k, v in source.items() if k in SAFE_RESPONSE}
    mime = headers.get("content-type", "").partition(";")[0].strip().lower()
    if status == 303:
        need(not endpoint.wallet and path in ("/login", "/logout") and source.get("location") == "/")
        age = "28800" if path == "/login" else "0"
        cookie = source.get("set-cookie", "")
        sid = r"[a-zA-Z0-9_-]{43}" if path == "/login" else ""
        need(re.fullmatch(SESSION + "=" + sid + "; Secure; HttpOnly; Path=/; Max-Age=" + age +
                          "; SameSite=Strict", cookie))
        headers.update({"location": "/", "set-cookie": cookie})
        if path == "/logout":
            headers["clear-site-data"] = '"storage"'
    else:
        need("location" not in source and "set-cookie" not in source)
    if endpoint.wallet:
        need(mime == "application/json")
    else:
        need(mime in {"application/json", "text/html", "text/css", "text/javascript"})
    return headers


async def forward(endpoint, method, path, headers, body):
    domain = current_domain(endpoint.domain)
    headers["host"] = domain
    if method == "POST":
        headers["content-length"] = len(body)
        if not endpoint.wallet:
            headers["origin"] = "https://" + domain
    try:
        async with asyncio.timeout(15):
            reader, writer = await asyncio.open_connection(LOOP, endpoint.upstream, limit=HEADER_LIMIT)
            try:
                writer.write(encode(f"{method} {path} HTTP/1.1", headers, body))
                await writer.drain()
                line, received = await read_head(reader)
                match = re.fullmatch(r"HTTP/1[.]1 ([0-9]{3})(?: [ -~]*)?", line)
                need(match)
                status = int(match[1])
                outgoing = response_headers(endpoint, path, status, received)
                limit = 4 * 1024 * 1024 if endpoint.wallet else 256 * 1024
                content = await read_body(reader, received, limit, request=False)
                return response(status, outgoing, content)
            finally:
                writer.close()
    except TimeoutError:
        raise Reject(504) from None
    except OSError:
        raise Reject(503) from None
    except Exception:
        raise Reject(502) from None


class Bridge:
    def __init__(self, endpoint):
        self.endpoint = endpoint
        self.maximum = 8 if endpoint.wallet else 6
        self.active = 0

    async def process(self, reader):
        async with asyncio.timeout(8):
            line, fields = await read_head(reader)
            method, path, upstream = validate(self.endpoint, line, fields)
            body = b""
            if method == "POST":
                limit = 200128 if self.endpoint.wallet else 512
                body = await read_body(reader, fields, limit, request=True)
        return await forward(self.endpoint, method, path, upstream, body)

    async def handle(self, reader, writer):
        accepted = self.active < self.maximum
        if accepted:
            self.active += 1
        try:
            if not accepted:
                result = failure(503)
            else:
                try:
                    need(writer.get_extra_info("peername")[0] == LOOP, 403)
                    result = await self.process(reader)
                except Reject as exc:
                    result = failure(exc.status)
                except (TimeoutError, asyncio.LimitOverrunError, asyncio.IncompleteReadError,
                        UnicodeError, ValueError):
                    result = failure(400)
                except Exception:
                    result = failure(503)
            writer.write(result)
            await asyncio.wait_for(writer.drain(), timeout=5)
        except (TimeoutError, OSError):
            pass
        finally:
            writer.close()
            if accepted:
                self.active -= 1

    async def listen(self):
        return await asyncio.start_server(self.handle, LOOP, self.endpoint.listen,
                                          limit=HEADER_LIMIT, backlog=16)


async def main():
    if not ROOT.is_absolute() or ROOT.resolve() != ROOT:
        raise SystemExit("Set XCHAIN_DOMAIN_DIR to an absolute path")
    loop = asyncio.get_running_loop()
    # No access log, exceptions, request values or credentials on stdout/stderr.
    loop.set_exception_handler(lambda *_: None)
    event = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, event.set)
    wallet, faucet = Bridge(WALLET), Bridge(FAUCET)
    async with await wallet.listen(), await faucet.listen():
        await event.wait()
    async with asyncio.timeout(25):
        while wallet.active or faucet.active:
            await asyncio.sleep(.1)


if __name__ == "__main__":
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        os.umask(0o077)
        os.nice(10)
        asyncio.run(main())
    except Exception:
        sys.exit(1)
