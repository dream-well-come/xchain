# 独立钱包服务

社区停机时，钱包可通过可信服务核对锁款、查询当前有效链已确认的领取材料，或核验并广播买家签好的到期退款。已有本机团队钱包服务的用户可继续使用 `127.0.0.1:24972`。远程服务使用独立的 HTTPS 域名、跟随节点、进程和索引，用户自行在钱包中添加该域名。

## 运行环境

使用安装了团队 SDK 和钱包后端依赖的 Python 3.12、OpenSSL 3.5 及以上版本、专用非 root 账号和一个无钱包的 xctest2 跟随节点。跟随节点需启用完整交易索引，通过受信任的本机隧道连接唯一的团队对端。服务核对网络、创世块、102 和 2073 高度锚点、同步状态以及链尖。RPC 只监听回环地址。认证文件使用当前账号所有的私有普通文件，索引目录独立且权限为 0700。

在仓库根目录运行，替换示例域名、端口和绝对路径。服务不加载社区配置、用户钱包、领款密钥或 SSH 身份。

```sh
umask 077
unset WEB3AI_PUBLIC_ORIGIN WEB3AI_TEAM_ADAPTER
export WALLET_HOST=recovery.example.org WALLET_ISOLATED=0
export WEB3AI_LITE_HOME=/var/lib/web3ai/recovery
export WALLET_COOKIE=/var/lib/web3ai/follower/data/xctest2/.cookie
export WALLET_NODE_PORT=42832 WALLET_PEER_PORT=24680
export XCHAIN_OPENSSL_LIB=/opt/openssl/lib/libcrypto.so.3
.runtime/wallet-python/bin/python -IB scripts/team/claim_gateway.py
```

服务将索引和退款提交记录保存在 `claim-gateway.sqlite3`，同一目录只运行一个实例。保留索引，尤其在广播结果不明时。只有完成校验和同步后才监听 `127.0.0.1:24973`。

## HTTPS 反向代理

在专用域名的 TLS 虚拟主机内配置，拒绝其他域名。仅公开 HTTPS，关闭站点和上游的请求日志、响应缓存和自动重试。用真实对端地址覆盖客户端提供的限流标头。示例假定 Nginx 直接面向客户端。

```nginx
location /v1/ {
    access_log off;
    error_log /dev/null crit;
    client_max_body_size 200k;
    proxy_set_header Host recovery.example.org;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    proxy_cache off;
    proxy_next_upstream off;
    proxy_pass http://127.0.0.1:24973;
}
```

## 接口与边界

- `GET /v1/status` 返回团队链标识、锚点和链尖。独立 HTTPS 服务还须声明 `"recovery": "xctest2/recovery/1"`。不支持该版本时，钱包不会发送本单查询或退款。用 `GET /v1/tx/{txid}` 查询交易状态。
- `GET /v1/claim/{lockTxId}` 只接受 64 位小写十六进制非零锁款交易号。核对有效链上的锁款输出、领取签名、付款凭据和秘密摘要后，返回 `lockTxId`、`txid`、`height`、`confirmations`、`secret`。无锁、未领取、仅在待确认池、已退款、撤块或不符合当前单收款模板时返回 404。链尖变化或证据不一致时返回 503。一次确认后仍可能撤块，已上链公开的材料无法收回。
- `POST /v1/protocol/check`、`preflight` 和 `broadcast` 只接受 `signRefund`。锁款高度为 H，领取窗口为 H+6 至 H+36，最早退款区块为 H+37。广播前核对原锁、未花费状态、退款去向、签名和节点预检。广播结果未知时按原交易号查证，不自动重试或改投其他节点。
- 网关可看到请求者的网络地址、查询的交易号及所提交的退款交易。不要记录路径、请求体或响应。插件来源限制用于浏览器隔离，任何能查询公链的人均可能读取已经公开的领取材料。私钥、买家解密材料和文件内容均无须上传。社区钱包桥的接口白名单保持不变。

## 本地验证

```sh
.runtime/wallet-python/bin/python -IB -m unittest discover -s scripts/qa -p test_wallet_claim.py
.runtime/wallet-python/bin/python -IB -m unittest discover -s scripts/qa -p test_lite_bridge.py
```

用例使用真实 SDK 临时签名、合成区块、内存数据库和进程内 HTTP 请求。部署后仍需单独核验实际证书、反向代理、跟随节点同步及服务可用性，可先只读检查 `https://recovery.example.org/v1/status`。
