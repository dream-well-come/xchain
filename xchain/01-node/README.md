# 从源码构建节点

构建入口为 [verify/build.sh](verify/build.sh)，节点源码为 [node](node/)。本版的网络和启用规则以 [xChain 共识说明](../02-consensus/) 为准。底座上游文档及示例描述的网络可能不同。

## 准备

需要支持 C++20 的工具链、CMake、Ninja、pkg-config、Python 3，以及可供链接的 Boost、GMP（含 gmpxx）、libevent 和 OpenSSL 开发库。Mac 需有 Xcode 命令行工具。脚本用一个已有的本地依赖目录，下面把它称为开发前缀。该目录下应当有 `include` 和 `lib`。请先准备依赖，再在隔离环境中使用。

## 构建

在完整仓库根目录执行。将第一行中的路径替换为本机实际目录。空的构建目录和本地节点数据均应放在源码树之外。

```bash
export XCHAIN_DEPS="/absolute/path/to/dev-prefix"
export XCHAIN_BUILD="$(mktemp -d)/build"
JOBS=4 bash 01-node/verify/build.sh
"$XCHAIN_BUILD/src/bitcoind" -version
```

脚本构建节点、命令行程序、交易工具和节点单元测试程序，关闭钱包、图形界面等组件。`verify/test_rng_darwin.c` 用于 macOS 测试辅助库。仅使用本地临时测试材料。构建后按 [本机演练说明](../05-testnet/) 检查网络。此源码快照不提供预编译程序或运行库。
