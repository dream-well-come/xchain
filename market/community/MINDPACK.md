# MindPack 与 DataSovereign 社区本地对接

社区源码包附带 [MindPack 适配补丁](mindpack/mindpack-165b838.patch)和 [MindPack 的 MIT 许可证](mindpack/LICENSE)。补丁适用于[接入数据市场和区块链分支](https://github.com/chocolateJL/mindpack/tree/接入数据市场和区块链)的 [165b838](https://github.com/chocolateJL/mindpack/commit/165b8388117e04ec29b676864f500c740f4de903) 提交。该提交提供经验库存取与脱敏导出，未包含 `src/xchain`、链上 Bridge、上架代理与 `.mpenc`。本次适配沿用原有导出功能。只需手动选择文件时，可直接使用社区，无需安装 MindPack。

## 安装 MindPack 适配补丁

使用 Git、Node.js 22.13.1 或更新版及 npm。在社区源码包根目录运行以下命令，将 MindPack 安装在与 `community/` 并列的新目录 `mindpack/`。已有应用过此补丁的本地联调副本时，跳过克隆和补丁步骤。已有自定义市场代码时，按下文的交接格式合并。

```sh
git clone https://github.com/chocolateJL/mindpack.git mindpack &&
  git -C mindpack checkout --detach 165b8388117e04ec29b676864f500c740f4de903 &&
  git -C mindpack apply --check ../community/mindpack/mindpack-165b838.patch &&
  git -C mindpack apply ../community/mindpack/mindpack-165b838.patch
```

应用成功后，在社区源码包根目录编译 MindPack。

```sh
npm --prefix mindpack ci && npm --prefix mindpack run build
```

## 本机使用

1. 在社区源码包根目录运行 `node community/demo/server.js` 启动轻量演示，使用端口 4173。要测试 RC2，按 [RC2 环境说明](rc2/README.md)配置后运行 `PORT=4178 node community/rc2/server.mjs --isolated "$BIN"`。请勿将测试用演示身份用于真实资料。
2. 在社区源码包根目录另开终端，运行 `node mindpack/dist/cli.js serve --port 4789`，打开 [本机 MindPack](http://127.0.0.1:4789/)。交接只接受该地址，使用 `localhost` 或其他端口会导致来源检查失败。
3. 在「连接与外发 → 上架到社区」选择已审核、授权脱敏分享的经验。单选生成一份，勾选多条生成合集。希望分开销售时逐份发布并使用同一公开合集标签。广场按该标签筛选。RC2 按包结算，不支持链上按次计费。
4. 确认本机的 4173 或 4178 正在运行可信的社区服务。点击「交接已选经验」。新页面显示卖家身份、标题、摘要、授权、价格、指纹和下载 ZIP 入口。确认发布前可取消。保留精确 ZIP，便于更换设备后重新关联。新挂单可单独改标题，复用已登记资产。相同指纹不能覆盖资产元数据。
5. 如要公开内容，勾选「从原数据抽样展示」并核对预览。默认关闭。原件最多 32 MiB 可抽样，样本最多 2 MiB。整包优先读 Markdown 等正文行，其次取 JSON 非空行，只有不可读内容时才展示十六进制。样本可被所有人读取。完整脱敏包包括技能和轨迹，请自行核对有权分享的内容。也可在「数据评估」直接选择备份 ZIP 再评估。
6. 点击确认后，社区核对指纹，写入当前浏览器的加密副本，再登记资产和提交挂单。RC2 普通挂单由卖家在链下签名，社区保存后立即可见，无需出块或挂单费。保留社区页面即可维持在线心跳。清除站点数据、更换浏览器、主机名或端口后可能需要重新关联原件。买家只能在付款前查看公开材料，不会自动得到整包。

## 两条原件交付路径

- **实时直传**沿用 WebRTC。买家下单并开始接收，卖家选择「连接并发送」。同一浏览器已有原件副本时无需重新选文件。
- **错时交付**仅对 RC2 的 `delivery=key` 且指纹为 `dataset-v1` 的订单开放。买家在「接收数据 → 云盘密文」登记本机公钥后可离开。卖家收到提醒，在「发送数据 → 云盘密文」下载本单 `.dsenc`，自行上传到可供买家下载的存储，填写 HTTPS 分享地址并签单。请勿上传原件。买家收到提醒后用原浏览器再次选择「云盘密文」，下载并选回文件。核验长度、密文摘要和专属包后，买家才可确认锁款。卖家可以离线，节点、社区和独立领款服务须可用。锁款前若丢失接收设备，可取消重下。分享地址失效时，卖家可用原设备重发同一密文的新地址，买家将收到新提醒。重复提交完全相同的密封包不会重复提醒。相同地址重新加密也会生成新的密封包。
- 两条路径都沿用逐单加密、签单和托管。买家确认锁款时，成交条款摘要随备款交易上链。若需等待备款确认，确认后在原订单点「继续锁款」。买家在结清后解密、核对原件指纹并签收，然后才能评价。密文下载地址与专属包用 P-256 协商的密钥加密，明文地址不写入挂单、订单快照或链上记录。实现见 [cloud.js](src/cloud.js) 和 [cloud.py](rc2/cloud.py)。`.dsenc` 是社区格式。当前未验证 MindPack X25519 封包的互读，也未自动登录网盘或提供文件托管。仅售卖网址仍使用原有 `link-v1`。

## 已有客户端如何交接

社区保持 HTTP 同源检查和宿主会话。补丁只增加 MindPack 自己的同源 `POST /api/xchain/community/pack`，接收所选经验编号数组 `{ids}`，在服务端复核授权，调用原有的外发泛化脱敏，移除源会话编号和源文件哈希，按白名单以 multipart 返回成员。临时导出目录用后清理。大包还受本机磁盘、内存和浏览器配额限制。传输上限为含目录的 2 GiB，超大合集建议拆分。

1. 在 `http://127.0.0.1:4789` 的用户点击事件里产生随机 32 位小写十六进制串 `nonce`，打开 `社区地址/#handoff=<nonce>`。仅向用户选择的本机可信社区发送。nonce 只用于一次交接，不能作为登录凭据。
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

`listDraft` 和 `sampleRate` 可省略。指定比例时由社区从原件生成预览，外部样本文本不会自动发布。身份从当前社区会话取得。普通发布的社区回执为 `{status:"saved", listingId}`。为兼容旧版 MindPack，交接端口将其转为 `{status:"confirmed", listingId}`，表示社区已保存挂单，无链上交易号。导入或复用已有的有效链上挂单时，端口返回 `{status:"confirmed", txId}`。其他结果按 `status` 处理。未收到结果时先查社区，避免重复提交。

原始数据传 `asset.level = "raw"`，已整理经验传 `"processed"`。省略等级时复用已登记等级，新资产默认已整理。若提供的等级与已有资产冲突，交接会停止。

已有合规链上挂单时，可把原交易号放入 `listDraft.importTxId`，一并传入精确指纹和原条款。社区显示「确认导入」，只核验原记录。也可单独按 [community/1 规范](rc2/RECORD.md)向已认证的社区提交导入。只有文件摘要的历史 DATA 无法证明授权、价格和挂单内容，不能直接成为在售记录。

## 复测

在社区源码包根目录按 [RC2 环境说明](rc2/README.md)配置 SDK、节点路径、Chrome 与 Playwright。完成上述编译，停止刚才启动的演示和 MindPack，保证 4178 和 4789 空闲。以下脚本使用临时经验库、分支自带的示例、隔离链和独立浏览器上下文。错时测试通过本地文件模拟云盘存取。

```sh
node community/verify-mindpack.cjs "$BIN" ./mindpack
node community/verify-mindpack.cjs "$BIN" ./mindpack --cloud
```
