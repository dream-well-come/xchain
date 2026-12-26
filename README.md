# DataSovereign 社区 V1.1.6

卖家可评估并发布数据，买家可按用途、交付方式和预算筛选，双方可交易原件、加密链接或分析结果。AI 可选。

[V1.1.5 → V1.1.6 修正项与测试报告](community/V1.1.6.md) · [快速开始](community/QUICKSTART.md) · [功能与接口](community/README.md) · [RC2 接入与复验](community/rc2/README.md)

V1.1.6 支持卖家在社区签名发布、修改和撤销普通挂单，立即生效，免挂单费。买家确认锁款时，成交条款摘要随备款交易上链。新版本还加强了含费预算校验，在需求响应中明确展示计费方式。

继续支持 [MindPack 经验包交接与错时交付](community/MINDPACK.md)和[导入外部签发的链上挂单](community/rc2/RECORD.md)。社区源码包附带 MindPack 适配补丁，使用时单独安装 MindPack。上版变化见 [V1.1.5 版本报告](community/V1.1.5.md)。

## 本机演示

安装 Node.js 22.13.1 或更高版本，在项目根目录运行以下命令。

```sh
node community/demo/server.js
```

打开 [http://127.0.0.1:4173/](http://127.0.0.1:4173/)。演示使用样例身份和模拟回执，无需下载模型。服务重启后演示订单重置。运行 `cd community && node --test` 可执行 JavaScript 测试。

## 测试链接入

RC2 模式使用独立的本机节点和 Python SDK。请按[环境说明](community/rc2/README.md)核对候选 SDK 文件摘要和运行依赖。源码包不含节点、SDK 安装包、模型权重、钱包或账户凭据。

当前仅供测试。付款前尚无独立的完整验包证明，已交付的文件无法通过撤块或退款收回。请使用测试币和无敏感信息的测试数据。
