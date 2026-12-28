# Web3AI 服务器版 V0.8

本地源码已加入[自动传输与点对点私聊](market/community/PEERS.md)。启动更新后的市场服务后，两端重新打开社区即可使用。已发布标签和下载包保留原状。

面向种子用户的单站点数据交易社区。服务器连接 xctest2 团队测试链，提供 HTTPS 市场、独立领款进程和站点专用 Chrome 钱包。用户可直接从浏览器访问，按需接入本地 MindPack 或自建工具。

[下载服务器版](https://github.com/dream-well-come/xchain/releases/tag/Server-V0.8) · [Linux 部署](deploy/seed/README.md) · [按域名构建钱包](wallet/SEED.md) · [接入工具](market/community/MINDPACK.md) · [实测与限制](SEED-REVIEW.md) · [来源与许可](SOURCES.md)

## 下载与部署

| 附件 | 适用场景 |
|---|---|
| `Web3AI-Server-V0.8-Deploy-Source.zip` | 部署站点。包含市场、钱包源码、团队 SDK、领款服务、MindPack 与 Linux 配置模板。须另备已同步的跟随节点 |
| `Web3AI-Server-V0.8-Full-Source.zip` | 审阅全部源码、构建节点及进行本机回归，包含部署版内容和 xChain RC2 工程 |
| `SHA256SUMS.txt` | 核对以上两个附件。解压后的 `SHA256SUMS` 可逐文件校验 |

先按[部署手册](deploy/seed/README.md)准备专用 Linux 主机、跟随节点、域名和 TLS 证书。构建时使用自己的 HTTPS 来源，单独公布本站插件摘要。插件只授权构建时指定的站点。安装后通过 DID 签名登录，私钥和口令保存在浏览器扩展中。

打开站点前，分别检查领款心跳、市场高度与 `/api/seed-config` 的 `walletSync.phase`。钱包完成索引和协议核验后才会进入 `ready`。网页在同步期间仍可浏览市场。服务恢复后，页面不会替用户重新授权或支付。

## 从发布到结算

1. 卖家选择本地文件、文件夹或开放链接，也可以接收 MindPack 等工具交接的草稿。核对公开描述、价格、授权范围和样本后签名发布。
2. 买家抽样并签名下单。双方在线时自动传输密文，卖家核对并签单，买家核对密文和成交条款后分别批准备款与锁款。付款前的密文核验不能保证解密后的全部内容符合预期。
3. 交易页按区块高度显示距最早领取的剩余块数。时间按每块约 2 分钟估算，实际到账以领取交易确认为准。买家解密、核验并签收后可按原规则评价。

## 使用范围

仅供受控的测试币和非敏感数据试用。请勿将节点 RPC、钱包进程、旧工作台或本地工具暴露到公网。正式站点仍需核验服务隔离、跨网传输和故障恢复。发布包不含站点密钥、测试钱包、运行数据库或团队访问凭据。

本版本基于[合版简化版 V0.9](https://github.com/dream-well-come/xchain/releases/tag/V0.9)分出，使用独立标签 `Server-V0.8`。[合版 V0.8](https://github.com/dream-well-come/xchain/releases/tag/V0.8) 保留旧工作台。本机回归请在完整源码包中查看[构建说明](00-SOURCE.md)。GitHub 自动压缩包可能展开上游源码中的版本占位符，逐文件校验请使用上述发布附件或检出本版标签。
