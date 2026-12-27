"""No real upstream or account. Start only ephemeral loopback ports.

python3 -IB test_bridge.py
"""
import asyncio
from dataclasses import replace
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import bridge as b


def require(ok):
    if not ok:
        raise AssertionError("local bridge contract mismatch")


def chunk(data):
    return b"%x\r\n" % len(data) + data + b"\r\n"


class Tests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(self.tmp.cleanup)
        self.forwarded = []
        self.raw_reply = None
        self.web, self.api = await self.pair(b.FAUCET), await self.pair(b.WALLET)

    async def pair(self, endpoint):
        upstream = await asyncio.start_server(self.local_upstream, b.LOOP, 0)
        self.addAsyncCleanup(upstream.wait_closed)
        self.addCleanup(upstream.close)
        domain = Path(self.tmp.name) / endpoint.host
        domain.write_text(("old-api" if endpoint.wallet else "old-gate") + ".trycloudflare.com\n")
        domain.chmod(0o600)
        target = replace(endpoint, domain=domain, upstream=upstream.sockets[0].getsockname()[1], listen=0)
        server = await b.Bridge(target).listen()
        self.addAsyncCleanup(server.wait_closed)
        self.addCleanup(server.close)
        return replace(target, listen=server.sockets[0].getsockname()[1])

    async def local_upstream(self, reader, writer):
        try:
            line, headers = await b.read_head(reader)
            method, path, _ = line.split()
            body = await reader.readexactly(int(headers.get("content-length", 0)))
            self.forwarded.append((path, headers, body))
            if self.raw_reply is not None:
                writer.write(self.raw_reply)
            elif path.startswith("/v1/"):
                # Verify binary transport and preserve rate-limit metadata.
                writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nRetry-After: 10\r\nContent-Length: 2\r\n\r\n{}')
            else:
                writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\n\r\nok')
            await writer.drain()
        finally:
            writer.close()

    async def call(self, endpoint, path, method="GET", *, body=b"", extra=None,
                   remove=(), more=b"", raw=False, chunked=False):
        fields = {"Host": endpoint.host, "X-Xchain-Proto": "https", "X-Xchain-Client": "2001:db8::42",
                  "Accept": "*/*"}
        if method == "POST":
            fields["Origin"] = "chrome-extension://" + "a"*32 if endpoint.wallet else "https://" + endpoint.host
            fields["Content-Type"] = ("application/x-www-form-urlencoded" if path in ("/login", "/logout")
                                      else "application/json")
            if not raw:
                if chunked:
                    fields["Transfer-Encoding"] = "chunked"
                    body = chunk(body[:1]) + chunk(body[1:]) + chunk(b"")
                else:
                    fields["Content-Length"] = str(len(body))
        fields.update(extra or {})
        for k in remove:
            fields.pop(k, None)
        request = b.encode(method + " " + path + " HTTP/1.1", fields, body)
        head, payload = request.split(b"\r\n\r\n", 1)
        reader, writer = await asyncio.open_connection(b.LOOP, endpoint.listen)
        try:
            writer.write(head+more+b"\r\n\r\n"+payload)
            await writer.drain()
            writer.write_eof()
            line, headers = await b.read_head(reader)
            reply = await b.read_body(reader, headers, 5_000_000, request=False)
            require("no-store" in headers["cache-control"])
            return int(line.split()[1]), headers, reply
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_wallet(self):
        api = self.api
        for path in ("/v1/status", "/v1/tx/" + "a"*64,
                     *("/v1/wallet/xctesttwo"+sep+"q"*61 for sep in (":", "%3A", "%3a"))):
            status, headers, _ = await self.call(api, path)
            require(status == 200 and headers["retry-after"] == "10")
        for path in ("/v1/preflight", "/v1/broadcast"):
            for chunked in (False, True):
                body = b'{"raw":"abcd"}'
                status, _, _ = await self.call(api, path, "POST", body=body, chunked=chunked)
                require(status == 200)
                p, h, data = self.forwarded[-1]
                require(p == path and data == body and h["host"] == "old-api.trycloudflare.com")
                require(h["cf-connecting-ip"] == "2001:db8::42" and h["x-forwarded-proto"] == "https")
                require(h["origin"].startswith("chrome-extension://") and "transfer-encoding" not in h)
                require(h["content-length"] == str(len(body)))
        require(len(self.forwarded) == 9)

    async def test_reject_before_upstream(self):
        a, f = self.api, self.web
        for endpoint, path, method, options in (
            (a, "/v1/status?", "GET", {}), (a, "/v1/status?x", "GET", {}),
            (a, "/v1/tx/"+"f"*63, "GET", {}), (a, "/v1/wallet/xctesttwo%253A"+"q"*61, "GET", {}),
            (a, "/v1/broadcast", "GET", {}), (f, "/v1/status", "GET", {}),
            (a, "/login", "POST", {}), (f, "/session", "GET", {}),
            (a, "http://other.test/", "GET", {}), (f, "//", "GET", {}),
            (a, "/v1/status", "HEAD", {}), (f, "/%6cogin", "POST", {}),
            (a, "/v1/status", "GET", dict(extra={"X-Unknown":"1"})),
            (a, "/v1/status", "GET", dict(extra={"Cookie":"irrelevant"})),
            (a, "/v1/status", "GET", dict(extra={"Authorization":"unknown"})),
            (a, "/v1/status", "GET", dict(extra={"Host":f.host})),
            (a, "/v1/status", "GET", dict(extra={"X-Xchain-Proto":"http"})),
            (a, "/v1/status", "GET", dict(extra={"X-Xchain-Client":"bad"})),
            (a, "/v1/status", "GET", dict(extra={"Content-Length":"1"})),
            (a, "/v1/status", "GET", dict(extra={"Origin":"https://other.test"})),
            (f, "/login", "POST", dict(remove=["Origin"])),
            (f, "/login", "POST", dict(extra={"Origin":"https://old-gate.trycloudflare.com"})),
            (f, "/logout", "POST", dict(extra={"Sec-Fetch-Site":"cross-site"})),
            (f, "/head", "POST", dict(extra={"X-Team-Page":"2"})),
            (f, "/login", "POST", dict(extra={"Content-Type":"text/plain"})),
            (f, "/login", "POST", dict(body=b"x"*513)),
            (a, "/v1/broadcast", "POST", dict(extra={"Content-Length":"200129"})),
            (a, "/v1/broadcast", "POST", dict(raw=True)),
            (a, "/v1/broadcast", "POST", dict(extra={"Transfer-Encoding":"chunked"})),
            (a, "/v1/status", "GET", dict(more=b"\r\nhoST: ignored")),
            (a, "/v1/status", "GET", dict(more=b"\r\nX-Xchain-Client: 127.0.0.1")),
            (a, "/v1/status", "GET", dict(more=b"\r\n x: address")),
            (f, "/login", "POST", dict(more=b"\r\nContent-Length: 0")),
        ):
            require((await self.call(endpoint,path,method,**options))[0] >= 400)
        for body in (b"0;extra\r\n\r\n",b"0\r\nX: 1\r\n\r\n",b"1\r\nX!0\r\n\r\n",b"1\r\n"):
            reply = await self.call(a,"/v1/preflight","POST",raw=True,body=body,extra={"Transfer-Encoding":"chunked"})
            require(reply[0] >= 400)
        require(not self.forwarded)

    async def test_domain_rotation_and_failures(self):
        api = self.api
        api.domain.write_text("new.trycloudflare.com\n")
        require((await self.call(api, "/v1/status"))[0] == 200)
        require(self.forwarded[-1][1]["host"] == "new.trycloudflare.com")
        for domain in ("127.0.0.1:24681", "old.trycloudflare.com\nother", "other.example"):
            api.domain.write_text(domain)
            require((await self.call(api, "/v1/status"))[0] == 503)
        api.domain.unlink()
        api.domain.symlink_to(self.web.domain)
        require((await self.call(api,"/v1/status"))[0] == 503)
        require(len(self.forwarded) == 1)
        require((await self.call(self.web,"/"))[0] == 200)

    async def test_admission_limits_and_isolation(self):
        held = []
        try:
            # Hold the wallet budget with incomplete requests. No upstream use.
            for _ in range(8):
                stream = await asyncio.open_connection(b.LOOP,self.api.listen)
                held.append(stream)
            require((await self.call(self.api,"/v1/status"))[0] == 503)
            require((await self.call(self.web,"/"))[0] == 200)
        finally:
            for _, writer in held:
                writer.close()
                await writer.wait_closed()
        await asyncio.sleep(.02)
        require((await self.call(self.api,"/v1/status"))[0] == 200)

    async def test_maximum_payload_and_no_retry(self):
        body = b"0" * 200128
        reply = await self.call(self.api, "/v1/preflight", "POST", body=body, chunked=True)
        require(reply[0] == 200 and self.forwarded[-1][2] == body)
        self.raw_reply = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{}"
        reply = await self.call(self.api, "/v1/broadcast", "POST", body=b"{}")
        require(reply[0] == 502 and len(self.forwarded) == 2)

    async def test_response_limits(self):
        for bad in (b"Location: https://other.test/\r\n", b"Set-Cookie: unexpected\r\n",
                    b"Content-Length: 123\r\n", b"Transfer-Encoding: chunked\r\n"):
            self.raw_reply = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" + bad +
                              b"Content-Length: 2\r\n\r\n{}")
            require((await self.call(self.api,"/v1/status"))[0] == 502)
        self.raw_reply = b"HTTP/1.1 200 OK\r\nContent-Type: text/javascript\r\nConnection: close\r\n\r\n\xff\xfe\x00"
        require((await self.call(self.web,"/app.js"))[2] == b"\xff\xfe\x00")


if __name__ == "__main__":
    unittest.main(verbosity=2)
