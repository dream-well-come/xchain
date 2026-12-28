# 种子站点的团队链接入与独立领款

用于合版简化版的 `xctest2` 测试。使用专用非 root 服务账号、加密磁盘、独立的无钱包跟随节点和测试币。站点采用单机单实例，通过本机 TLS 反向代理提供访问。市场、钱包桥和独立领款程序都只连接指定团队链。用户自己在插件中管理密钥和确认签名。

## 准备

- 在仓库根目录按 [Linux 运行时脚本](../../deploy/seed/prepare-runtime.sh) 准备 CPython 3.12、团队版 SDK 及依赖。SDK 需要 OpenSSL 3.5 或更高版本。必要时设置 `XCHAIN_OPENSSL_LIB` 为受信任的 `libcrypto.so.3` 绝对路径。
- 用同一个域名[构建站点钱包](../../wallet/SEED.md)，按 [Nginx 模板](../../deploy/seed/nginx.conf) 配置证书、请求限制和日志。只开放 TLS 入口，禁止公开 Node、RPC、钱包后端和 Unix 套接字。
- 两个服务使用同一专用账号访问私有套接字和交易索引。把领款目录仅挂载到领款服务，或在网页服务的 systemd 单元使用 `InaccessiblePaths=/var/lib/web3ai/claim`。网页服务和领款服务都设置 `UMask=0077` 和 `LimitCORE=0`。同一 UID 的文件权限本身无法隔离进程，部署前应实际验证网页服务看不到领款文件。
- 使用同一配置运行初始化、领款和网页服务。以下命令假设在仓库根目录，示例域名、路径和服务账号均需替换成实际值。

```sh
umask 077
export XCHAIN_PYTHON="$PWD/.runtime/wallet-python/bin/python"
export WEB3AI_PUBLIC_ORIGIN=https://market.example.org
export WEB3AI_PLUGIN=team PORT=8418
export WEB3AI_LITE_HOME=/var/lib/web3ai/market
export WEB3AI_FOLLOWER_COOKIE=/var/lib/web3ai/follower/data/xctest2/.cookie
export WEB3AI_FOLLOWER_RPC=42832 WEB3AI_FOLLOWER_PEER=24680
```

跟随节点只在本机回环地址提供 RPC。认证文件必须是服务账号私有的普通文件。跟随节点应通过可信本机隧道或本机团队端口接入唯一的授权对端。SDK 核验网络规则、创世块、对端标识和同步状态，检查高度 102 及 2073 的历史锚点和一致的链尖。任一配置异常时停止对应操作。使用既有 SSH 适配器时不设置上述三个 `WEB3AI_FOLLOWER_*` 变量，并按[团队说明](README.md)设置主机指纹、受限账号、密钥及已部署的远程任务。无需给种子用户 SSH、RPC 或服务器账号。

## 初始化与启动

1. 预先准备两个独立的空目录，真实绝对路径、0700 权限、无软链接且互不嵌套。只在首次部署时运行初始化。若已有密钥或数据，程序会拒绝覆盖。

```sh
WEB3AI_CLAIM_HOME=/var/lib/web3ai/claim "$XCHAIN_PYTHON" -IB scripts/team/lite_site.py --init
```

2. 在领款服务中单独设置 `WEB3AI_CLAIM_HOME`，启动独立进程。等待检查点校验和历史同步完成，确认 `claim.sock` 与 `pulse.sock` 已在市场目录创建。

```sh
WEB3AI_CLAIM_HOME=/var/lib/web3ai/claim "$XCHAIN_PYTHON" -IB scripts/team/lite_site.py --claim
```

3. 在网页服务中加载公共配置。不要设置旧测试账号、隔离模式和领款目录。网页只使用已固定的领款公钥，启动时验证独立进程返回的加密公钥签名。钱包桥通过私有标准输入输出启动。

```sh
unset WEB3AI_CLAIM_HOME WEB3AI_TEAM WEB3AI_HOME WEB3AI_TEAM_ADAPTER WALLET_ISOLATED
export XCHAIN_STORE="$WEB3AI_LITE_HOME/board.db"
node market/community/rc2/server.mjs --provider "$PWD/scripts/team/lite_site.py"
```

4. 正式邀请前，核对网页和插件域名、团队链高度和领款进程健康状态。在真实站点用独立临时钱包验证登记、首次授权、交付、结清和退款。保留原有交易、抽样、签收和评价条件。若广播状态未知，先查原交易，禁止重复提交或配置反向代理自动重试写操作。

## 保护与恢复

- 新站无需预设买卖方、分配表或 macOS 钥匙串。登记仍核对钱包确认的登记专款，订单仍由用户在钱包确认备款和锁款。网页登录和业务签名严格区分域名与用途，链上交易沿用原生签名规则。
- `seed.json` 与 `chain.db` 分别固定本站来源和领款公钥。禁止将其他域名或旧本机测试数据直接复制到新站。未经迁移方案不要更改域名、重新生成领款密钥或切换到其他网络。
- 领款服务使用 `claim.key` 中独立的签名和存储密钥，按订单用 AES-256-GCM 加密 `operator.db` 中的签单、签名和一次性秘密。索引仍含订单号和秘密摘要。密钥文件本身依赖权限、挂载隔离和磁盘加密。市场与钱包索引仍含业务元数据、公开链记录和账户关联信息。链上领取后公开的材料无法撤回。
- 在受控维护窗口保持各数据库一致备份，私钥另行加密离线保管。禁记 RPC 凭据、请求体、原始交易、钱包查询参数、密钥和订单秘密。定期演练还原。缺失领款密钥可能使未结订单无法按期领取，用户只能按原链上条件处理超时退款。

## 本地回归

```sh
"$XCHAIN_PYTHON" -IB -m unittest discover -s market/community/rc2 -p test_seed.py
"$XCHAIN_PYTHON" -IB -m unittest discover -s scripts/qa -p test_lite_bridge.py
```

使用临时密钥、合成区块和模拟 HTTP 传输，覆盖 HTTPS 域签名、两类备款、领取、超时退款、密钥与目录隔离，以及真实 SDK 的跟随节点检查。这些用例无法验证部署现场的 TLS、进程隔离、实际节点同步、出块时间或可用性。
