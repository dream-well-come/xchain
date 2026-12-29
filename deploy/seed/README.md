# 部署种子社区

目标是单机单站点、单个市场进程、一个独立领款进程和一个已同步的 xctest2 无钱包跟随节点。社区服务器提供网页、社区 API 和站点专用扩展。用户电脑上只需新版 Chrome 和这个扩展。MindPack 可独立安装，第三方工具可按[交接协议](../../market/community/MINDPACK.md)接入。

**范围**　当前供受控的测试币与非敏感数据试用。普通文件锁款前仍显示“未完整验包”。详见[本版核验和备份范围](../../TRADE.md)。浏览器信任站点下发的页面和信令。公网放量前请看[验证结果和未覆盖事项](../../SEED-REVIEW.md)。不要把旧的 4178 工作台、4197 服务、MindPack、节点 RPC 或服务器源码目录反代到公网。

## 1. 准备站点与依赖

示例使用 `market.example.org`、端口 443 和独立账号 `web3ai`。请将示例域名在构建、配置和证书路径中统一换成自己的小写 HTTPS 域名。仅支持根路径。先准备专用虚拟机、加密磁盘、可信时间同步和防火墙，入站只向试用范围开放 443。保留独立管理通道。域名一经初始化即绑定历史签名及本地数据库。

使用 Linux x86_64、glibc、systemd 247+、Nginx、Node.js 22.13.1+、npm、patch、Python 3.12 含 venv、OpenSSL 3.5+。以下命令假定源码已由部署人员放在 `/opt/web3ai`，此目录和运行时最终对服务账号只读。不要以 root 身份运行 npm 或钱包构建。只使用本发布包，不要混用同名 RC2 wheel。

```bash
cd /opt/web3ai
sha256sum -c --quiet SHA256SUMS
node scripts/delivery-proof/verify.mjs market/community/proof
# 系统库低于 3.5 时指定已核验的绝对路径，并在服务环境中同样设置
# export XCHAIN_OPENSSL_LIB=/opt/openssl/lib/libcrypto.so.3
bash deploy/seed/prepare-runtime.sh
export WEB3AI_PUBLIC_ORIGIN=https://market.example.org
npm --prefix wallet/upstream/extension ci --include=dev --ignore-scripts --no-audit --no-fund
node scripts/build-wallet.mjs --seed "$WEB3AI_PUBLIC_ORIGIN"
build=".stage/seed-wallet/${WEB3AI_PUBLIC_ORIGIN#https://}"
install -d -m 755 site-wallet
install -m 644 "$build/release.json" "$build/Web3AI-xChain-Chrome-2.2.7-unified.zip" site-wallet/
sha256sum site-wallet/Web3AI-xChain-Chrome-2.2.7-unified.zip
```

Python 依赖使用 [Linux 哈希清单](linux.lock)，可预设 `WEB3AI_WHEELHOUSE` 指向可信离线缓存。团队 SDK 随源码提供，摘要以 `9a914cea` 开头。扩展也可在受信任的构建机生成，只部署对应域名的 ZIP 和 release.json。请在独立可信渠道提供 ZIP 的 SHA-256。服务器不需要运行 MindPack 或专用前端打包器。

## 2. 私有目录与团队节点

以下安装示例由系统管理员执行。账号只创建一次。两个新目录必须为空，使用真实路径，不能嵌套。若已有数据，请按备份恢复流程处理。

```bash
cd /opt/web3ai
useradd --system --user-group --home-dir /var/lib/web3ai --shell /usr/sbin/nologin web3ai
install -d -m 0750 -o root -g web3ai /var/lib/web3ai
install -d -m 0700 -o web3ai -g web3ai /var/lib/web3ai/{market,claim}
install -d -m 0700 /etc/web3ai
install -m 0600 deploy/seed/site.env.example /etc/web3ai/site.env
install -m 0644 deploy/seed/web3ai-*.service /etc/systemd/system/
systemctl daemon-reload
```

按 [site.env.example](site.env.example) 编辑 `/etc/web3ai/site.env`。此文件仅 root 可读。服务通过 systemd 获取所需变量。请核实服务账号可读源码、执行运行时并穿过所有父目录，不能改写源码、运行时或安装包。

- 模板面向同机的独立无钱包跟随节点。RPC 仅监听回环，认证文件须为 web3ai 所有、0600 的普通文件。按实际值填写 cookie、RPC 端口和唯一团队对端的本机端口。P2P 上游及隧道由节点运营方管理。预检核对网络、创世块、规则、对端和 102、2073 两个锚点。旧 SSH 适配器见[团队说明](../../scripts/team/SEED.md)，默认 systemd 单元只允许访问本机，不能直接用于远程 SSH。
- 不设置 `WEB3AI_TOOL_ORIGINS` 时，本机 MindPack 可直接交接，其他合规 HTTPS 工具需用户逐次确认。显式设置时只接收列表内来源，空串关闭交接。外部工具只能提供待核对草稿。模型默认不外联，按需在 `WEB3AI_MODEL_ORIGINS` 列出独立 HTTPS 来源，逗号分隔。用户另行配置并选用模型才会发送所选内容。
- 默认允许 WebRTC 直连，双方可能看到彼此的网络地址。跨网或需要隐藏对端地址时，在仅 root 可读的 `/etc/web3ai/relay.env` 设置 `WEB3AI_TURN_URL=turns:turn.example.org:5349?transport=tcp` 和 `WEB3AI_TURN_SECRET`。使用与自建 coturn 一致的高熵共享秘密，至少 32 字符。配置后强制中继，失败不回落直连。仅已登录且有待交付订单的用户可申请一小时凭据。中继应限制带宽、并发和访问目的地址，拒绝访问内网、链节点、回环与云实例元数据。浏览器直接连接中继，需另行配置该服务的防火墙及证书。
- 不要设置 `WEB3AI_TEAM`、`WEB3AI_TEAM_ADAPTER`、`WEB3AI_CLAIM_HOME` 或通用静态 `ICE_SERVERS`。领款目录只由独立单元和首次初始化命令指定。

## 3. 初始化、预检和启动

在 Bash 中执行。首次初始化不会覆盖已有文件，也不会登记用户 DID、领币或广播交易。初始化后先将领款密钥单独加密离线备份。

```bash
cd /opt/web3ai
seed_admin() {
  systemd-run --quiet --collect --wait --pipe --uid=web3ai --gid=web3ai \
    --working-directory=/opt/web3ai -p EnvironmentFile=/etc/web3ai/site.env \
    -p UMask=0077 -p LimitCORE=0 "$@"
}
# 仅新站执行一次
seed_admin -p Environment=WEB3AI_CLAIM_HOME=/var/lib/web3ai/claim /bin/bash deploy/seed/start.sh init
seed_admin /bin/bash deploy/seed/start.sh check
systemctl enable --now web3ai-claim.service
# 等待首次同步后核对领款心跳与链尖，换块期间可稍后重查
seed_admin /bin/bash deploy/seed/start.sh health
systemctl enable --now web3ai-site.service
systemctl is-active web3ai-claim.service web3ai-site.service
```

`health` 核对最近 30 秒内完成的领款同步、链高及区块标识，供运维侧定期只读检查。首次同步须等 `claim.sock` 与 `pulse.sock` 就绪。市场启动校验域名、SDK、领款公钥与插件摘要。两个进程同属专用账号，共享交易索引和私有套接字，网页服务用挂载隔离隐藏领款目录。操作系统管理员和同机运行环境属于信任范围。部署现场核验 mount namespace、服务进程权限和请求日志。启动失败请先核对节点、目录和原服务，禁止重复初始化。

## 4. TLS 与上线验证

用已签发的证书替换 [nginx.conf](nginx.conf) 的路径和所有示例域名，将文件包含在 Nginx 的 `http` 块内。此模板面向直接接收 TLS 的单层代理。不要让不受信任的代理设置客户端 IP 或改写请求来源。请关闭上游访问日志、抓包、缓存、请求体记录与自动重发。交接依赖跨来源窗口的短暂通信，不能添加会切断 opener 的 COOP 或 COEP 配置。

```bash
nginx -t
systemctl reload nginx
curl --fail --silent --show-error https://market.example.org/api/chain-status
curl --fail --silent --show-error https://market.example.org/api/seed-config
```

接单前分开核对三项结果。

| 检查 | 通过条件 |
|---|---|
| `start.sh health` | 领款进程的最新心跳与跟随节点链尖一致，输出 `claimant OK` |
| `GET /api/chain-status` | 市场返回 `xctest2` 和当前同步高度 |
| `GET /api/seed-config` | 站点和插件摘要正确，且 `walletSync.phase` 为 `ready` |

钱包服务独立启动。`starting` 表示正在连接节点，`indexing` 的 `height` 和 `target` 分别为已核验区块高度与本轮目标高度。两者相等时仍需在 `checking` 阶段核对交易池和协议状态。`ready` 表示启动校验完成，每次交易仍会重新核对链上状态。

若出现 `unavailable`，服务冷却 15 秒后可由新的只读查询重新启动。连接窗口在前台每 3 至 5 秒自动检查一次，最长 15 分钟，关闭即可停止。恢复只会重新启用操作按钮。反复失败时请核对节点连接和钱包索引目录权限，勿删除索引、重复初始化或重发交易。

确认返回 xctest2 及实际同步高度，站点来源和插件摘要与独立记录相符。用全新 Chrome 测试资料加载[本站专用插件](../../wallet/SEED.md)。核对新旧 DID、领测试币、授权、签名发布、样本、跨网交付、锁款、领取、下载验指纹、签收和评价。另开一笔专用测试单验证到期退款，勿为测试停止共享链或干预其他订单。测试币支出及链上写入应在约定范围内进行。

## 5. 维护与恢复

- 单实例使用本地 SQLite 和内存会话。站点重启后重新登录，进行中的握手重建。不要启动多个写入实例。监控磁盘余量、领款心跳、链高与窗口、队列拥堵和证书到期。429 或 503 时先查订单及链状态，禁止自动重复支付。
- 在无待结算风险的维护窗口冻结写入，一致备份市场目录各数据库、站点配置、领款库和发布包。单独离线加密保存 `claim.key`，禁止与数据库明文同包。交易数据、用户设备密钥和浏览器本地密文需要分别恢复。保留原域名和领款公钥，在隔离副本上验证还原。
- 回退先停止新流量，核对在途资金并维持原单领款能力。使用同一域名、密钥和兼容的数据备份恢复本版。V0.9 仍用原本机目录，不能用它直接打开新站数据库。
