# MindPack 与第三方工具的数据市场交接

简化版已包含 [MindPack 源码](../../mindpack/)。在数据市场标题旁点击 **MindPack** 可打开独立工具。普通跳转不会传送原件或发布数据。市场「发布数据」只提供本地文件或文件夹、开放链接两种来源。要上架提炼成果，请从 MindPack 主动发起交接。

## 团队链 HTTPS 社区与自建工具

社区只接收数据集**草稿**。账户身份来自社区当前会话，卖家在社区预览并确认，钱包独立核对和签名。工具不需要钱包服务、SSH、数据库口令或社区 Cookie。接入该接口不会新增交易方式，也不会改变现有抽样、传输、评价和结算流程。

### 配置社区与本机 MindPack

在社区服务器的启动环境中设置站点来源。以下为示例域名，请换成实际站点。

```sh
export WEB3AI_PUBLIC_ORIGIN=https://market.example.org
```

社区从同源 `GET /api/seed-config` 读取接入规则。开发者可按默认规则自行接入，无需向站长登记。

| 服务器环境变量 `WEB3AI_TOOL_ORIGINS` | 交接规则 |
| --- | --- |
| 未设置 | 本机 MindPack 可直接交接草稿。其他独立 HTTPS 工具每次均需用户核对完整来源并点击「仅本次接收」。 |
| 显式设置，例如 `http://127.0.0.1:4789,https://data.example.org` | 仅允许列出的工具直接交接草稿。其他来源无法申请临时接收。 |
| 显式设置为空字符串 | 关闭所有工具交接，包括本机 MindPack。 |

工具和社区分别部署。每个 HTTPS 来源仅含小写域名，不带路径、端口、通配符、用户信息或末尾斜杠。交接由工具主动打开独立社区窗口，双方需保留跨来源 `window.opener` 直到握手。无需开放跨域 API，也不要向互联网暴露 MindPack 本机服务。

使用 MindPack 的种子用户在**自己的电脑**上安装 Node.js 22 和工具依赖，在项目根目录运行下列命令。不要同时设置旧的 `WEB3AI_MARKET_PORT`。

```sh
npm --prefix mindpack ci
npm --prefix mindpack run build
WEB3AI_PUBLIC_ORIGIN=https://market.example.org node mindpack/dist/cli.js serve --port 4789
```

浏览器打开 [本机 MindPack](http://127.0.0.1:4789/)，在「连接与外发 → 上架到社区」核对唯一显示的目标域名。仅勾选已审核、授权脱敏分享的经验。服务在本机再次检查授权，清除来源会话标识和来源文件哈希。请自行复核标题、正文、轨迹、文件名、公开摘要和样本是否留有敏感信息。

### 开发第三方工具

将[无依赖 ES 模块](integration/tool-handoff.mjs)随工具站点发布，在自己的页面设置一个 `id="share"` 的按钮。从用户点击事件调用，避免被浏览器拦截。社区地址使用工具自身受信任的固定配置，不从外部请求或地址栏动态拼接。

```js
import { handoffDataset } from './tool-handoff.mjs';

document.querySelector('#share').addEventListener('click', async () => {
  try {
    const receipt = await handoffDataset('https://market.example.org', {
      asset: { title: '示例数据集', summary: '已人工核对的合成数据', tags: ['示例'], level: 'processed' },
      members: [new File(['name,value\nexample,1'], 'data.csv')],
      listDraft: { price: '1000000', license: 'use' },
    });
    console.log(receipt.status, receipt.listingId ?? receipt.txId);
  } catch (error) {
    console.warn(error.message);
  }
});
```

- 提供 `members` 或提供单个 `file` 和 `asset.fingerprint`。文件名是包内相对路径，不能带本机绝对路径。已有整包须符合 `dataset-v1`。社区在浏览器中复查目录、内容和指纹，按已有规则核对授权。
- `price` 是最小单位的正整数字符串。可传 `sampleRate` 以沿用社区抽样预览流程，省略时默认不展示样本。外部工具不能传入样本文本代替社区抽样，用户确认公开的样本所有人均可读取。
- 浏览器使用 `#handoff=<nonce>&tool=<URL 编码的工具来源>`。省略 `tool` 时只尝试配对本机 MindPack。片段只能声明期望的来源。接收页清除片段和窗口引用，按站点配置决定是否先询问用户。用户应将弹窗中的完整来源与原工具地址栏逐字核对，取消或超时不会向工具发送握手。每次同意仅对这次交接有效。社区仅向指定来源的原窗口传递一次性端口，工具核对社区窗口、站点、随机值及端口后才发送草稿。60 秒内未握手、回执超时或窗口关闭时，先查挂单状态再重试。
- 草稿原件通过浏览器一次性消息通道交给社区页面，协议不通过 HTTP 上传原件。**接收方网页代码可以读取明文**，因此双方都应只信任经核对的来源。确认发布后，原件副本在当前浏览器本地加密保存。公开字段、公开样本和成交交付按下文规则处理。工具仅收到处理状态和可能的公开挂单或交易编号。交接通道不发送 DID、钱包资料或交易批准权限。公开挂单或交易编号可用于查阅相应公开记录及其发布者。

## 本机市场启动

优先按[仓库启动说明](../../README.md)启动。若工具已经运行，可直接进入下一步。需要单独启动工具时，先确认简化版市场运行在 `http://127.0.0.1:4179`，再使用 Node.js 22.13.1 或更新版本及 npm，在仓库根目录执行以下命令。

```sh
npm --prefix mindpack ci
npm --prefix mindpack run build
WEB3AI_MARKET_PORT=4179 node mindpack/dist/cli.js serve --port 4788
```

单独运行时默认使用 `~/.mindpack`。需要隔离本机资料时，启动前将 `MINDPACK_HOME` 设为独立的绝对目录。旧版[适配补丁](mindpack/mindpack-165b838.patch)保留作历史记录，本分支无需另行克隆或应用补丁。

[简化版 MindPack](http://127.0.0.1:4788/) 只向[本机简化版市场](http://127.0.0.1:4179/)交接。请使用 `127.0.0.1`，避免用 `localhost` 或更换端口。其他兼容配对见[导航与验收](../../NAVIGATION.md)。端口配对无法判断本机运行的程序是否可信，请先核对启动的服务。

## 上架一份或多份经验

1. 在同一浏览器配置中打开市场和 MindPack，确认市场使用的卖家身份。用演示身份时只选用测试资料。
2. 在「连接与外发 → 上架到社区」选择已审核、允许脱敏分享的经验。勾选多条会合为一包。分开销售时可逐份发布并填写相同的公开合集标签，方便买家筛选。
3. 核对正文、技能和轨迹中有权分享的内容，再点击「交接已选经验」。允许浏览器打开社区窗口。社区接收原件后显示草稿，供卖家核对标题、摘要、授权、价格和指纹。确认发布前可取消。
4. 建议点击「下载本次原件 ZIP」保存精确副本。更换设备、浏览器、主机名或端口，或清除站点数据后，可能需要重新关联原件。相同指纹可复用已登记资产，新挂单可另设标题。
5. 如需展示样本，勾选「从原数据抽样展示」并核对预览。默认关闭。可抽样原件上限为 32 MiB，样本上限为 2 MiB。样本可被所有人读取。
6. 点击确认后，社区核对指纹，写入当前浏览器的加密副本，再登记资产和提交挂单。RC2 普通挂单由卖家在链下签名。请保留社区页面以维持在线心跳。买家付款前只能查看公开材料。

## 两条原件交付路径

- **实时直传**沿用 WebRTC。买家创建订单，双方保持社区在线，RC2 自动配对并传输密文，卖家按钱包提示核对签单。同一浏览器已有原件副本时无需重新选文件。
- **错时交付**仅对 RC2 的 `delivery=key` 且指纹为 `dataset-v1` 的订单开放。买家在「传输选项 → 云盘密文」登记本机公钥后可离开。卖家收到提醒，在「传输选项 → 云盘密文」下载本单 `.dsenc`，自行上传到可供买家下载的存储，填写 HTTPS 分享地址并签单。请勿上传原件。买家收到提醒后用原浏览器再次选择「云盘密文」，下载并选回文件。核验长度、密文摘要和专属包后，买家才可确认锁款。卖家可以离线，节点、社区和独立领款服务须可用。锁款前若丢失接收设备，可取消重下。分享地址失效时，卖家可用原设备重发同一密文的新地址，买家将收到新提醒。重复提交完全相同的密封包不会重复提醒。相同地址重新加密也会生成新的密封包。
- 两条路径都沿用逐单加密、签单和托管。买家确认备款时，成交条款摘要随备款交易上链。若需等待备款确认，确认后在原订单点「继续锁款」。买家在结清后解密、核对原件指纹并签收，然后才能评价。密文下载地址与专属包用 P-256 协商的密钥加密，明文地址不写入挂单、订单快照或链上记录。实现见 [cloud.js](src/cloud.js) 和 [cloud.py](rc2/cloud.py)。`.dsenc` 是社区格式。当前未验证 MindPack X25519 封包的互读，也未自动登录网盘或提供文件托管。仅售卖网址仍使用原有 `link-v1`。

## 已有客户端如何交接

社区保持 HTTP 同源检查和宿主会话。MindPack 的同源接口 `POST /api/xchain/community/pack` 接收所选经验编号数组 `{ids}`，在服务端复核授权，调用原有的外发泛化脱敏，移除源会话编号和源文件哈希，按白名单以 multipart 返回成员。临时导出目录用后清理。大包还受本机磁盘、内存和浏览器配额限制。传输上限为含目录的 2 GiB，超大合集建议拆分。

1. 在配对的 MindPack 来源（简化版为 `http://127.0.0.1:4788`）的用户点击事件里产生随机 32 位小写十六进制串 `nonce`，打开 `社区地址/#handoff=<nonce>`。仅向用户核对过的可信社区发送。nonce 只用于一次交接，不能作为登录凭据。
2. [接收页](src/handoff.js)清除片段，向指定来源的原窗口发送 `{type:"ds-ready/1",nonce}` 并转交一个 MessagePort。发送方检查来源、窗口引用、消息类型、nonce 和端口数量，移除监听器。仅在该端口发一次草稿，接收等待上限为 60 秒。该方式适用于浏览器和能打开本机网页的客户端，无需向第三方授予代签权限。
3. 已拥有 ZIP 时，直接传以下结构化克隆对象。没有 ZIP 时用 `members: File[]` 代替 `file`，每个 File 的 name 为合法相对路径，此时可省略预期指纹。社区调用同一份 datasetFile 确定性打包。传单个 ZIP 时必须提供精确预期指纹，格式、CRC 或指纹不符会拒绝。

```js
port.postMessage({
  nonce, file,
  asset: { fingerprint, title: '排障经验', summary: '脱敏工作流与技能', tags: ['MindPack'] },
  listDraft: { title: '排障经验单份', price: '1000000', mode: 'bundle', delivery: 'key', license: 'use' },
  sampleRate: 10
})
```

`listDraft` 和 `sampleRate` 可省略。`listDraft.price` 使用最小单位的正整数字符串。上例的 `1000000` 在市场显示为 0.01 测试币，换算规则见 [coins.js](src/coins.js)。指定比例时由社区从原件生成预览，外部样本文本不会自动发布。身份从当前社区会话取得。普通发布的社区回执为 `{status:"saved", listingId}`。为兼容旧版 MindPack，交接端口将其转为 `{status:"confirmed", listingId}`，表示社区已保存挂单，无链上交易号。导入或复用已有的有效链上挂单时，端口返回 `{status:"confirmed", txId}`。其他结果按 `status` 处理。未收到结果时先查社区，避免重复提交。

原始数据传 `asset.level = "raw"`，已整理经验传 `"processed"`。省略等级时复用已登记等级，新资产默认已整理。若提供的等级与已有资产冲突，交接会停止。

已有合规链上挂单时，可把原交易号放入 `listDraft.importTxId`，一并传入精确指纹和原条款。社区显示「确认导入」，只核验原记录。也可单独按 [community/1 规范](rc2/RECORD.md)向已认证的社区提交导入。只有文件摘要的历史 DATA 无法证明授权、价格和挂单内容，不能直接成为在售记录。

## 复测

在仓库根目录完成 MindPack 编译，按 [RC2 环境说明](rc2/README.md)准备 SDK、隔离链节点、Chrome 与 Playwright。脚本默认从 `.runtime/` 加载节点与 Python 环境，也可指定 `XCHAIN_BIN`、`XCHAIN_PYTHON`、`XCHAIN_OPENSSL_LIB` 和 `WALLET_QA_CHROME`。确保本机 4496 和 4497 空闲，已在其他端口运行的服务可保持开启。

```sh
node scripts/qa/run-handoff.mjs
```

[复测脚本](../../scripts/qa/run-handoff.mjs)在临时副本中使用示例经验、独立浏览器上下文和隔离链，分别执行 WebRTC 直传与本地模拟云盘交付。脚本核对锁款、领款、评价与两份 ZIP 的指纹，并将结果写入 `logs/qa/handoff/summary.tsv`。
