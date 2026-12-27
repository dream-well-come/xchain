# Web3AI 左侧导航验收记录

2026 年 12 月 24 日 · 第三版 · Intel macOS · Chrome

[启动说明](README.md) · [版本来源](SOURCES.md) · [上一版测试记录](FIXES.md)

## 验收入口

| 左侧一级导航 | 页面 | 建议检查 |
| --- | --- | --- |
| 数据工具 | [数据提炼](http://127.0.0.1:4789/) | 切换发现、提炼记录、会话与提炼、连接与外发。搜索、资产体检和设置在页面上方。 |
| 数据工具 | [数据评估](http://127.0.0.1:4178/#assess) | 选择 [two-months.csv](samples/two-months.csv)，填入名称，切回市场后再回到评估页。 |
| 数据市场 | [数据广场](http://127.0.0.1:4178/) | 进入需求广场，选择一条需求发起评估，核对已选需求和返回入口。 |
| xChain | [节点状态](http://127.0.0.1:4178/chain.html) | 查看当前高度，切换自动刷新周期。 |

原「经验库」一级入口改为「数据工具」。原 MindPack 界面改名「数据提炼」，内部已保存的内容在「提炼记录」。保留原有存储路径、协议名和 MCP 配置键。评估从市场的页签中移出，挂单、需求和报价的相关快捷操作仍可直接发起评估。

桌面固定显示左栏。宽度不超过 840 像素时，点击左上角按钮打开左侧菜单，选择页面、点击遮罩或按 Esc 可关闭。评估与市场间的同页切换保留文件选择和草稿，离开时停止在途评估。草稿只存放在当前页面内存中，刷新、切换身份或跨应用跳转后需要重新选择文件。

[桌面导航](screenshots/rc2-desktop-mindpack.png) · [手机菜单](screenshots/rc2-mobile-drawer.png) · [数据评估](screenshots/rc2-desktop-assess.png) · [市场验收页](screenshots/review-market-1440.png)

## 本轮验证范围

| 测试 | 通过 / 执行 |
| --- | --- |
| [市场与评估](logs/nav/market.log) | 250 / 250 |
| [数据提炼](logs/nav/mindpack.log) | 8 / 8 |
| [启动配置](logs/nav/runtime.log) | 3 / 3 |
| [市场 Python 服务](logs/nav/rc2-python.log) | 46 / 46 |
| [Python SDK](logs/nav/sdk.log) | 80 / 80 |
| 合计 | 387 / 387 |

[数据提炼编译](logs/nav/compile.log)后，在预编译包目录分别运行[演示模式](logs/nav/stage-demo-ui.log)与[隔离链模式](logs/nav/stage-isolated-ui.log)。下列浏览器检查单独记录，不计入上表。

- [演示模式布局](logs/nav/stage-demo-layout.log)和[隔离链布局](logs/nav/stage-isolated-layout.log)各检查 7 个页面或子页面、16 档宽度，涵盖 320 至 1920 像素以及 840 / 841 分界。检查内容包括左栏位置、页面横向溢出、标题区和主要面板。
- 在 1440 和 390 像素宽度检查菜单展开与收起、当前页高亮、跨应用链接、评估直达和刷新、浏览器前进后退、文件与草稿恢复、提炼页内切换、设置弹窗和节点状态异常恢复。
- [评估](logs/nav/assessment.log)、[基础交易](logs/nav/basic.log)、[通知](logs/nav/notifications.log)、[隔离链交易](logs/nav/trade.log)、[提炼后直传](logs/nav/handoff.log)、[提炼后模拟云盘交付](logs/nav/handoff-cloud.log)均通过。云盘流程使用模拟存储。
- 本机隔离链[恢复了 3 条合成挂单和 2 条需求](logs/nav/prepare-review.log)。[桌面与手机验收](logs/nav/verify-review.log)逐条检查公开样本、下单前提示和需求列表，未创建订单。[带样例的布局复测](logs/nav/review-layout.log)通过。
- 测试过程中修复启动器与子进程接连收到退出信号时重复关闭数据库的问题。评估测试中，模拟推理不返回的场景改为核对计算状态、可发布及切换取消。

本轮沿用已编译的 xChain 节点，未重跑原生节点全量测试、2 GiB 传输和真实模型推理。相关历史结果见[前一版记录](FIXES.md)及[首次合包报告](REPORT.md)。本地隔离链使用临时身份和测试币，重启会重置测试订单。
