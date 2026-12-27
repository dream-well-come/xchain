# xChain 钱包 1.2.0 · Chrome 安装与升级

**[下载最新版 Chrome 插件 ZIP](https://github.com/cokechen1108-source/xchain-wallet-releases/releases/latest/download/xChain-Chrome-Team.zip)** · [查看发布页](https://github.com/cokechen1108-source/xchain-wallet-releases/releases/latest)

请下载 `xChain-Chrome-Team.zip`。GitHub 自动生成的两个 Source code 压缩包只含说明，无法安装。以下步骤适用于 1.2.0。

使用电脑端 Chrome 120 或更高版本，仅限 xctest2 测试币。钱包已内置固定入口。无需配置地址或团队访问码。个人钱包密码由自己设置，管理员只提供领取页密码。

## 从 1.1.0 或 1.0.1 升级

**请先备份，保留原插件和原文件夹。** 若有待确认转账或未领完的申请，请记下原编号并在原入口查清。新领币页不会带入旧网页的登录状态或本机申请记录。

1. 在旧钱包的「设置 → 下载加密备份」保存 JSON，确认有对应密码，关闭钱包页面。请把备份放在插件目录之外。
2. 解压新版 ZIP，打开直接包含 `manifest.json` 的那层文件夹。把里面所有文件和子目录复制到原先加载的插件目录，合并子目录并替换同名文件，保留原目录名和位置。不要把新版目录嵌套到旧目录里。
3. 打开 `chrome://extensions/`，在原钱包卡片点「重新加载」，核对版本为 1.2.0。如 Chrome 提示授权，请核对钱包站点为 `wallet.xchain-team.workers.dev`。在原个人资料使用原密码解锁，核对收款地址、余额和历史。
4. 如果看到「创建钱包」，先检查 Chrome 个人资料和插件路径，不要卸载旧插件。需要恢复时，请在另一份 Chrome 个人资料导入备份 JSON，使用备份时的密码。

## 首次安装

1. 将 `xChain-Chrome-Team.zip` 解压到长期保留的文件夹。
2. 在 Chrome 地址栏输入 `chrome://extensions/`，打开「开发者模式」，点「加载已解压的扩展程序」。选择直接包含 `manifest.json` 的文件夹。1.2.0 版解压后，这个文件夹名为 `xChain-Chrome-Team-1.2.0`。
3. 打开「xChain 钱包 · 团队测试」。选择「创建钱包」，设置至少 12 个字符的个人密码，下载加密备份。分开保管备份和密码，管理员无法代为重置。已有备份可以选择「恢复钱包」。
4. 在「设置 → 网络信息 · 自动同步」核对固定钱包地址，首页底部显示已同步和区块高度后即可使用。

## 使用

- 点「领取测试币」打开[固定领取页](https://faucet.xchain-team.workers.dev/)，使用团队管理员提供的领币密码登录，原密码继续有效。粘贴并核对以 `xctesttwo:` 开头的公开地址。如果登录时复制了密码，回钱包点「收款」重新复制地址。领取页永远不需要钱包密码、私钥或备份。
- 收款请分享地址或二维码。转账前仔细核对网络、地址、金额、手续费和找零。结果不明时先查原交易编号，不要重复付款。
- 同步异常时点刷新。管理员维护或服务重启可能让入口短时不可用，保留钱包和原交易编号即可。固定域名不变时无需重新安装。

[Chrome 官方加载说明](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world)

版本 1.2.0 的 ZIP 校验值（SHA-256）为 `0810a66c227fe2c54acb90a1eb27f98a2a9e361f55be713c53b856db26608481`。
