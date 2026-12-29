# HTTPS 种子社区的钱包

每个社区按自己的域名构建一份扩展。种子用户只需要 Chrome 120 或更新版和该站点的扩展。团队 SDK 和跟随节点由服务端接入，用户电脑无需运行社区、节点或 SSH。

## 构建与部署

在项目根目录使用 Node.js 22、Python 3.12 和 `patch`。将示例域名替换为已配置有效 TLS 证书的社区域名，使用规范的小写 HTTPS 来源，省略路径、端口和结尾斜杠。

```sh
export WEB3AI_PUBLIC_ORIGIN=https://market.example.org
python3 -IB scripts/check-wallet-sdk.py --before-install
npm --prefix wallet/upstream/extension ci --include=dev --ignore-scripts --no-audit --no-fund
node scripts/build-wallet.mjs --seed "$WEB3AI_PUBLIC_ORIGIN"
```

构建结果在 `.stage/seed-wallet/market.example.org/`。服务器进程也需配置相同的 `WEB3AI_PUBLIC_ORIGIN`。如将产物移至只读目录，请将 `WEB3AI_WALLET_DIR` 设置为该目录的绝对路径。启动时服务器会校验 `release.json` 中的域名、扩展 ID、文件名和 ZIP 摘要。用独立可信渠道提供 SHA-256，避免用户只凭下载站点自身提供的摘要判断文件可信。

默认包使用本机 4178。旧参数 `--community` 增加网页来源，仍需本机 4178 提供钱包接口。服务器部署请使用 `--seed`。它只允许指定社区申请连接，钱包通过该域名下的 `/api/extension` 核对团队链身份和交易。旧备份中的 24972 仅作本地兼容标识。普通收付仍可选择官方 HTTPS 服务。

## 安装与授权

1. 在独立 Chrome 测试资料中打开 `chrome://extensions`，开启开发者模式，加载校验后解压的 ZIP 根目录或 `dist-unified/`。扩展沿用 Web3AI 团队版 2.2.4 的 ID。请保留原钱包、加密备份及未完成订单，避免在原资料中覆盖安装。仅用团队测试币。
2. 打开指定社区，点击「连接并授权 DID」。先核对扩展弹窗中的完整来源及账户，再确认。首次拒绝连接不会为该请求查询身份。连接和登录不授权付款。新订单在交易时核对收款人、三项费用、领取及退款权限，一次输入密码确认备款与锁款。请保留社区页面和签名窗口。备款入块后，只能对本单该笔资金签署一次锁款。自弹窗打开起 3 分钟有效，关窗、撤权或超时会停止自动锁款。已付备款费不退。遇到中断请核对原交易，确认已有备款且没有锁款时从原单继续。旧钱包和不满足条件的订单仍分步确认。
3. 密码、私钥与备份只在扩展中使用。网页登录签名绑定站点和用途，登录后该网页最多可在一小时内通过扩展读取合并余额。可在钱包撤销授权，已经签署的交易仍有效。

插件 2.2.7 支持[独立 HTTPS 节点](../scripts/team/CLAIM.md)或本机团队钱包服务，供到期退款和恢复购买数据使用。操作方式见[独立退款说明](README.md#社区停机后办理到期退款)。普通社区签名和交易仍可直接使用站点钱包桥。

## 隐私与信任边界

HTTPS 保护传输，社区服务在登记、查询合并余额或核对交易时可关联普通地址、协议账户和公钥。订单备款签名会将资金来源、金额和找零提供给提交交易的网页。公开链上记录可被其他人查询。服务端和代理应禁止缓存及记录钱包接口的路径、查询参数、请求体和返回内容。扩展 ID 与 Origin 只用于限制浏览器调用，服务器仍须独立验证签名与交易。钱包依赖所选服务返回链状态，用户仍需信任部署方并核对交易内容。

## 离线复验

使用上述示例域名构建，令 `CHROME_BIN` 指向 Google Chrome for Testing 的可执行文件绝对路径，并使用安装了团队 SDK、加密依赖及 Playwright 的 Python 环境。

```sh
node --test scripts/qa/test_open_wallet.mjs scripts/qa/test_community_origin.mjs
python3 -B scripts/qa/seed_wallet.py
python3 -B scripts/qa/checkout_popup.py --seed
```

浏览器测试使用临时资料和模拟响应，检查拒绝授权、重复请求、跨站验签、余额读取、备款签名与找零以及撤权。付款测试还会使用社区页面代码和真实扩展，核对只需一次确认、锁款签名、跨标签页拒绝、购买凭据保存及禁止重复执行。测试不广播交易，不能证明实际站点 TLS、节点同步或团队链确认正常。
