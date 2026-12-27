# xChain 钱包团队版 Python SDK

适用于 RC2 团队测试链 `xctest2`。使用 Chrome 插件或仅构建前端，无需安装这个 SDK。开发钱包后端或运行交易交叉验证时，请安装下方团队版。仅使用测试币和临时测试钱包。

[下载 Python 安装包](https://raw.githubusercontent.com/cokechen1108-source/xchain-wallet/main/sdk/packages/xchain_sdk_python-1.0.0rc2-py3-none-any.whl) · [源码](xchain/) · [团队读账模块](xchain/team.py) · [校验文件](SHA256SUMS) · [钱包完整验证](../docs/开发与验证.md)

### 如何确认拿对了版本

多个安装包都标为 `1.0.0rc2`。钱包服务需要从 `xchain.team` 导入 `TeamReader`、`GENESIS` 和 `CHECKPOINT`。请用完整的 SHA-256 区分同名文件。

```text
9a914cea11ce60469f3587c975258839d93d78cf2118d6abd96aba68d61113c7
```

钱包原有的 `v1.2.0` 标签保留原始内容。若旧源码里没有 `sdk/`，可单独下载安装包，或使用包含本目录的仓库版本。

## 1. 安装并检查导入

下面以 macOS 或 Linux 上的 Python 3.11 为例。在仓库根目录使用新的虚拟环境。只下载了安装包时，把第一行路径换成安装包的实际绝对路径。先执行下面整段，摘要不符会停止安装。

```sh
export XCHAIN_SDK_WHEEL="$PWD/sdk/packages/xchain_sdk_python-1.0.0rc2-py3-none-any.whl"
export XCHAIN_PYTHON="$PWD/.venv/bin/python"
(
  set -eu
  python3.11 -IB - "$XCHAIN_SDK_WHEEL" <<'PY'
from hashlib import sha256
from pathlib import Path
import sys
if sha256(Path(sys.argv[1]).read_bytes()).hexdigest() != "9a914cea11ce60469f3587c975258839d93d78cf2118d6abd96aba68d61113c7":
    raise SystemExit("SDK 文件校验失败，请重新下载")
print("SHA-256 OK")
PY
  python3.11 -m venv .venv
  "$XCHAIN_PYTHON" -IB -m pip install --no-index --no-deps "$XCHAIN_SDK_WHEEL"
  "$XCHAIN_PYTHON" -IB -c 'from xchain.team import TeamReader, GENESIS, CHECKPOINT; print(TeamReader.__module__)'
)
```

看到 `SHA-256 OK` 和 `xchain.team` 表示文件校验及导入成功。这两步不需要运行节点。

## 2. 运行 SDK 测试

签名与验签测试需要与操作系统和 CPU 匹配的 OpenSSL 3.5 或更新版本。若无法自动找到动态库，请将 `XCHAIN_OPENSSL_LIB` 设置为可信 `libcrypto` 文件的绝对路径。macOS 使用 `libcrypto.3.dylib`，Linux 通常使用 `libcrypto.so.3`。安装包不含原生库。

在包含本目录的仓库根目录执行，测试使用临时数据和模拟节点。

```sh
"$XCHAIN_PYTHON" -IB -m unittest discover -s sdk/tests
```

要验证钱包后端，再安装钱包的 Python 依赖并运行离线接口测试。首次安装这些依赖需要访问软件包源。

```sh
"$XCHAIN_PYTHON" -IB -m pip install -r backend/requirements.txt httpx==0.29.0
"$XCHAIN_PYTHON" -IB -m pip check
"$XCHAIN_PYTHON" -IB backend/tests/test_api.py
```

## 3. 在应用中使用

下面的示例只读取 SDK 自带的公开网络参数，不连接节点。请使用上一步设置的 Python 环境。

```python
from xchain import get_network
from xchain.team import GENESIS, CHECKPOINT

network = get_network("xctest2")
print(network.name, network.prefix)
print(GENESIS, CHECKPOINT)
```

`TeamReader` 只读，供本机跟随节点核对网络与团队历史。运行真实服务还需要独立同步的跟随节点、完整交易索引和已获授权的团队接入条件。公开 SDK 不提供节点访问权限、认证文件或用户密钥。请勿把节点认证信息放进浏览器或提交到仓库。启动参数见[服务边界](../docs/开发与验证.md#服务边界)。

## 4. 从源码重建

在装好 `setuptools` 和 `wheel` 的构建环境里执行。脚本会在新目录中构建，保留仓库原始安装包。

```sh
out="$(mktemp -d)/build"
bash sdk/build-wheel.sh "$out"
cmp "$out/xchain_sdk_python-1.0.0rc2-py3-none-any.whl" "$XCHAIN_SDK_WHEEL"
```

本次复现使用 Python 3.9.6、setuptools 58.0.4 和 wheel 0.37.0。其他打包工具版本可能改变元数据和文件摘要。`cmp` 返回 0 表示逐字节一致。

## 常见问题

- **提示找不到 xchain.team**。用 `"$XCHAIN_PYTHON" -IB -m pip show xchain-sdk-python` 确认安装位置。在一个全新的虚拟环境安装已核验的本地文件，避免同版本旧包被判定为已安装。
- **提示无法加载 libcrypto**。检查进程架构、库版本和动态库路径。不要把 `openssl` 命令行程序或安装目录当作库文件。
- **离线测试通过但无法读账**。确认跟随节点已同步到同一团队链。不要把个人演练链和团队测试链的数据写进同一个账本。

本目录基于 [xChain RC2](https://github.com/cokechen1108-source/xchain/tree/d6642aa87381c775d3226ee3a56fcdad9eaa52be) 的团队版本，保留[原项目权利说明](https://github.com/cokechen1108-source/xchain/blob/d6642aa87381c775d3226ee3a56fcdad9eaa52be/NOTICE.md)。本次公开供查看和下载，未对自研代码另行授予商业使用或再发布许可。第三方原有许可不变。
