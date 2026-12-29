# 复编和检查交易交付证明

在本目录执行以下命令。已验证的环境为 Node.js 22.24.0、npm 10.9.9。依赖版本及包的完整性摘要见 `package-lock.json`。保留 npm 当前平台的可选依赖，esbuild 使用其中的二进制文件。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
npm run build
npm test
```

- `npm run verify` 只读检查 `../../market/community/proof/` 中的七个发布文件。仅检查时无需安装依赖。
- `npm run build` 用 Noir 分别编译两个电路，将 ABI 和字节码打包进浏览器 Worker，从锁定的 npm 包中提取三个 WASM 文件。输出位于本目录的 `dist/`。七个文件逐一与 `verify.mjs` 内的 SHA-256 比对，任何不符都会导致命令失败。构建不会写入发布目录。
- `npm test` 包含一次完整构建。在内存中生成合成数据，使用 WebCrypto 比对全零、全 0xff 和随机 AES-GCM 输入，再检查密钥、IV、明文、附加认证数据、密文或标签不匹配时能否拒绝。两套电路分别真实生成并验证 UltraHonk 证明，检查公开输入顺序及更换订单后的拒绝行为。两次证明串行运行，可能需要数分钟。无需钱包、节点或订单文件。
- 本地中间文件为 `key.json`、`full.json`、`.bb-crs/` 和 `dist/`。不提交依赖、缓存及中间文件。安装依赖后，构建与测试均使用本地参数。

## 公共参数

默认从发布目录读取已随项目提供的 BN254 公共参数。需要从独立目录复编时，将 `CRS_DIR` 指向包含 `g1.dat` 和 `g2.dat` 的目录。构建开始时会校验两者，浏览器也会在加载时再次校验。若没有本地副本，可按锁定版本 `@aztec/bb.js` 的上游来源单独获取。G1 只取前 524289 个点，每点 64 字节。G2 共 128 字节。

```sh
export CRS_DIR="$(mktemp -d)"
curl --fail --show-error --range 0-33554495 --max-filesize 33554496 https://crs.aztec.network/g1.dat -o "$CRS_DIR/g1.dat"
curl --fail --show-error --max-filesize 128 https://crs.aztec.network/g2.dat -o "$CRS_DIR/g2.dat"
npm run build
```

## 验证范围

- `key` 验证私有因子及秘密的 SHA-256 承诺，以及按指定订单上下文通过 HKDF-SHA-256 派生的密钥承诺。验证方需从实际订单重建公开输入。上下文编码为 UTF-8，长度限 1 到 758 字节。该电路不检查文件内容。
- `full` 仅覆盖旧格式中**恰好 16 字节**的明文。它还检查明文 SHA-256、12 字节 IV、16 字节密文和 16 字节 AES-256-GCM 标签。附加认证数据为 `sha256:` 加小写十六进制明文摘要。该验证范围不能推广到任意大小的文件或分块包，也不判断内容是否满足业务需求。
- 两个 Noir 项目各自保留一份 `src/link.nr`，构建强制检查两份源码逐字节一致。浏览器入口为 `browser.mjs`，公开输入编码见 `io.mjs`，同源参数读取及指纹见 `crs.mjs`。如变更电路或依赖，请重新审查产物变化、兼容性与指纹，避免把未验证的变更直接部署到发布目录。
