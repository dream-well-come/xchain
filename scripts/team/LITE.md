# Lite 团队链测试入口

适用于已有团队测试账户、独立领款人和跟随节点的原 Mac。使用[已构建的 Lite](../../00-SOURCE.md)、Node 22.13 或更新版本、团队 SDK 和 [Web3AI 统一钱包 2.2.7](../../wallet/README.md)。这里只连接 xctest2。团队网页端口固定为 4178，Chrome 中保留完整的回环地址，使用 [http://127.0.0.1:4178/](http://127.0.0.1:4178/)。

## 连接和核对

先按[原团队配置](README.md)核对 SSH 主机指纹、代理和跟随节点。也可用环境变量 `WEB3AI_TEAM_ADAPTER` 指向已审核、固定主机指纹的原适配器目录绝对路径。该目录的 Python 代码会被执行，请只选择可信本机源码。

以下命令均从 Lite 根目录执行。设置 `WEB3AI_HOME` 为原团队测试账户私有目录，`WEB3AI_LITE_HOME` 为独立的 Lite 目录，均使用绝对路径，目录权限 700，文件权限 600。首次部署新测试环境才创建空目录。恢复时始终使用上一次相同目录和钥匙串。插件资料、口令、身份描述、拨付回执和领取数据库都留在私有目录，禁止入库。

```sh
umask 077
export XCHAIN_PYTHON="$PWD/.runtime/wallet-python/bin/python"
export XCHAIN_OPENSSL_LIB="$PWD/.runtime/lib/libcrypto.3.dylib"
: "${WEB3AI_HOME:?需要原测试目录}" "${WEB3AI_LITE_HOME:?需要 Lite 私有目录}"
```

保持环境变量一致，分终端启动缺少的服务。已在运行时先执行下方只读检查。领款服务会自动处理本目录已授权且进入领取期的订单，请保留进程。

```sh
# 1. 独立领款进程。第一次同步需要等待 claim.sock 和 pulse.sock 就绪
"$XCHAIN_PYTHON" -IBu scripts/team/lite_site.py --claim

# 2. 市场，随市场自动启动独立的钱包索引进程
PORT=4178 WEB3AI_PLUGIN=team XCHAIN_STORE="$WEB3AI_LITE_HOME/board.db" ICE_SERVERS="[]" \
  node market/community/rc2/server.mjs --provider "$PWD/scripts/team/lite_site.py"

# 3. 配对工具
WEB3AI_MARKET_PORT=4178 MINDPACK_HOME="$WEB3AI_LITE_HOME/mindpack" \
  node mindpack/dist/cli.js serve --port 4789
```

只读检查会比对团队检查点、市场高度、跟随节点与领款心跳的区块哈希、索引、插件下载包、访客限制、跨来源拒绝及 MindPack 配对。连接中断后请先核对 SSH 授权、进程与原始回执。

```sh
"$XCHAIN_PYTHON" -IB scripts/team/lite_status.py
```

## 账户和订单

- 插件 ID 为 `bpapooifejpapdoniekijamckafeijom`，社区接口由 4178 市场自动启动，索引初次同步可能需几分钟。统一版直接使用 `wallet/dist-unified`，常规交易无需 24972。[独立退款](../../wallet/README.md#社区停机后办理到期退款)需另启本机 24972 跟随服务。4179 用的是另一份隔离链扩展。两边需要分别连接。用户只在插件弹窗核对来源、输入口令和批准请求。
- 已有活跃 DID 的用户通过会话签名登录。新用户授权连接后，余额不足时从官方领币页领到普通地址。钱包自动检查到账情况，并在确认转账前列出 0.0015 测试币和转账手续费。插件根据本钱包密钥计算目的地址，转账和登记分两次确认。社区直接查找已确认、未花费、金额精确、属于本人的登记款。无需管理员手填预分配文件。登记前无需签署登录挑战，保持原连接窗口打开，登记确认后签署一次登录证明。卖家发布、买家下单和卖家签单分别使用消息签名。
- 2.2.4 及更新版的已登记用户直接用钱包可用余额下单。插件通过 `fundOrder` 选择已确认的普通收款和协议收入，自动找零。用户核对售价、三项费用和找零后确认。每项费用 0.0005 测试币。2.2.7 钱包在同一窗口授权普通新订单，备款入块后复核并签署锁款。旧插件或超时恢复时，在原订单选择「继续锁款」。详见[可用余额与第三方接入](../../WALLET-BALANCE.md)。
- 新钱包下单无需 `allocations.json`。旧插件 `signFunding` 仍可读取历史专用拨款文件。一条角色记录可包含 `registration` 和 `order` 两项，分别包含 `address`、最小单位整数 `amount`、已确认的 `txid`、整数 `vout`（当前为 0）和 `status`（confirmed）。程序再次核对有效分支、日常地址脚本、确切金额和交易池。签过的备款不因 HTTP 超时自动重发。
- 保留买家浏览器本地密文和原配置。在锁款块后的第 6 至第 36 块，独立服务可领取。若未领取，第 37 块起可由原退款权限申请退款。领取确认后由买家核验内容再签收。页面挂单与签收保存在本机，链记录用于身份、付款和结算。

## 受控验收工具

统一版复查已成交的专用测试资料时，运行 `scripts/qa/merged_team_login.py --team-login`，只批准原测试身份连接和会话签名，核对双方原订单和插件内余额。无需再登记、拨款或购买。

以下命令仅供历史 **2.1 跟随版** 专用 QA 使用。原始 QA 资料只供测试，不导入日常 Chrome。新环境中先启动 24972，市场端口尚未占用时 `scripts/qa/lite_devices.py --team-setup` 通过 Chrome for Testing 建立两个独立配置。QA 浏览器脚本依赖 Playwright Python 和 `CHROME_BIN` 指向的可执行文件。已有资料时不重复初始化。

`scripts/qa/lite_allocations.py --team-allocate` 仅用于已获授权、可访问 4197 工作台的专用拨付，会支出测试币。随后启动市场，`scripts/qa/lite_team_trade.py --team-register` 和 `--team-trade` 分别提交真实测试 DID 和订单，使用相同的测试资料和断点。遇到签名结果不明，先查原交易，禁止删除审批记录重新付款。以上写入操作均不属于日常启动或状态检查。

已成交并签收后可离线复核本次验收数据。该命令不向节点发请求，不触发交易。

```sh
"$XCHAIN_PYTHON" -IB scripts/qa/lite_audit.py
```
