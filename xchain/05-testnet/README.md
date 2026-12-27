# 本机隔离演练

本目录仅面向 `xctest2`。网络参数见 [network.json](network.json)。`seed-list.txt` 仅含回环地址。使用新的独立空目录、测试币和临时测试钥匙。不要导入日常钱包或连接正式网络。

以下操作在完整仓库根目录、同一个终端会话里进行。先参照[节点构建](../01-node/)准备好 `XCHAIN_BUILD`。不要传入旧节点数据目录。

```bash
python3 -B 05-testnet/testnet.py genesis
```

### 启动一个独立节点

确认环境已与外网隔离且默认演练端口未被占用。以下启动命令不提供外部同伴地址。节点仅用于本机演练，区块高度不会自动增长。

```bash
DATA="$(mktemp -d)"
BIN="$XCHAIN_BUILD/src"
python3 -B 05-testnet/testnet.py start --bin "$BIN" --data "$DATA" &
python3 -B 05-testnet/testnet.py ready --bin "$BIN" --data "$DATA"
python3 -B 05-testnet/testnet.py status --bin "$BIN" --data "$DATA"
```

确认网络、起点和当前规则后可停止该节点。

```bash
python3 -B 05-testnet/testnet.py stop --bin "$BIN" --data "$DATA"
```

若未就绪，先检查本次节点的启动日志和磁盘空间。不要靠重复启动同一目录处理超时。隔离节点和团队共用节点的网络与接入权限各自独立，本仓库不提供远程接入信息。
