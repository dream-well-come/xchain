# 身份变更与有效链读账

xChain-V1-rc2 · 2026-12-22 · 仅限隔离私链测试币。先读[通用协议精简版](overview.md)。[索引](../04-sdk-python/xchain/protocol/index.py)负责重建已经确认的事实，[身份客户端](../04-sdk-python/xchain/protocol/guard.py)负责签字前检查。

## 一、签字前和入块后分别怎么判

1. 身份编号仍是有效登记交易的编号。按手机、电脑、恢复卡三份公开指纹的角色顺序和等待设置共同计算完整身份锁。一把钥匙重复不触发全网去重。
2. 同锁重复登记只认当前有效链上第一笔有效登记。重复登记保留明细，不产生第二个身份。主动换回本人的退役锁、接用他人的退役锁或者使用他人当前有效的锁均不认可。退役只影响身份规则。原地址旧余额、后收款、原退款去向分别按原条件核实。
3. 首笔有效找回申请临时占用目标。以有效链和同块实际顺序判断先后。第二笔找回、别人登记、直接换钥都不能抢用该目标。即使节点已将这些请求写入区块，通用层仍不认可。未认可的申请不能靠等到期限或先申请者取消而补办完成。取消后可以重新申请。
4. 完成时再次查目标，第一申请者自己的暂时占用不算冲突。有效取消回到原锁，释放本次占用。只申请过、从未正式使用的目标不因取消而退役。释放不追认先前抢占。撤块则丢弃被撤分支的认定，按保留的有效顺序重算。
5. 先正式使用者的归属不变。若两套已存在的凭证实际落到同一套锁，双方的实际凭证、后方造成冲突的交易、先后归属分别留痕。旧凭证已花就不能继续作为有效输入。冲突不表示节点拒绝，通用层也不能冻结链上资金。
6. **逐个动作判断。** 双方只有在动作依赖争议锁、由程序自动执行、还要据此认定身份时，才因该冲突暂停。保留查账、人工核实，以及能独立核实原条件和实际权限的资金路径。紧急找回只可换到从未正式用过、也没有被他人占用的锁。资料不足单列待核。
7. 解除只限后方迁往从未启用的新锁、撤块移除冲突、尚未生效的找回及时取消。取消只释放该笔待定占用。先用方先离开不能消除后方冲突，后方换到另一套已用锁也不能消除旧冲突。还有其他后方共用时继续按争议锁核对。后方迁到新锁且不再共用后，原方恢复，先前冲突仍可查。禁止据此自动补发积压的签字请求。
8. 领取方和退款方的权限独立核对。退款方签字、约定退款地址收到款和退回后实际能花是三件事。换钥只迁本次凭证和选中的一笔资金，不改变旧订单约定。资金、钥匙和签名需要独立专家审查。

## 二、接入顺序和返回值

下面是调用顺序示意。输入来自本地节点和双方提供的公开条款。只给摘要无法还原条款。

```python
from xchain.protocol import ProtocolIndex

# 仅在从第一块逐块核实、完整覆盖相关交易及其来源时使用 complete=True。
index = ProtocolIndex(network="xctest2", complete=True)
index.register_descriptors(accounts=accounts, grants=grants, payments=payments)
for row in verified_blocks:
    index.connect_block(row["height"], row["block_hash"], row["transactions"],
                        row["previous_hash"], network=row["network"])

before = index.check_identity(did, target, "start")
actual = index.identity_status(did)
state = index.lock_status(target)
decision = index.check_action(did, original_account, automatic=True, identify=True)
proof = index.output_evidence(txid, vout)
```

| 接口或资料 | 怎么用 |
|---|---|
| `check_identity(did, target, phase)` | 登记传 `None` 和 `register`，其他传原身份编号与 `rotate/start/cancel/finish`。取消时也传申请时的目标。按预计下一块判断取消和完成时间。返回 `ok`、`conflict`、`pending`、`invalid`。只有 `ok` 表示该目标通过本次核对，仍需核对动作、签字和原资金。 |
| 常见原因 | `occupied` 在用，`retired-self` 本人退役，`retired-other` 他人退役，`reserved` 先申请者优先或此前的申请未获认可，`disputed` 仍有待处理的实际冲突，`wrong-height` 不在办理时段。 |
| `lock_status(account)` | `active` 使用中、`recovering` 找回待生效、`retired` 已退役、`conflict` 冲突待核。另有 `pending` 缺证据与 `unused` 完整历史中未使用。分别记录先正式使用者 `first`、仍有冲突的后方列表 `later`、首位待生效申请人 `waiting`。待生效期间如果已有抢占的实际凭证，可能同时显示冲突和首位申请人。 |
| `identity_status(did)` | `credential` 给出可追踪的实际凭证交易和输出号，`history` 含高度、区块标识、提交列表中从 0 起的位置、实际输出脚本、目标、是否认可及原因。找回时 `lock` 指原完整锁，`pending_target` 指待生效目标，等待中的实际脚本看历史。缺资料时不可借用已花旧凭证。 |
| `check_action(did, account, automatic=..., identify=...)` | 必须传动作真正依赖的完整锁。若同时自动执行并认定身份，遇争议锁或缺证据返回 `pause=True`。其他路径也必须核验自身授权。没有暂停不授予签字、付款、领取或退款权限。身份摘要的 `automatic` 只表示整体状态正常，不能当作全部动作开关。 |
| `lock_history`、`identity_history`、`conflicts`、`resolutions` | 分别查按完整锁十六进制编号保存的先用及退役记录、每个身份的实际凭证历史、当前有效历史里的冲突和解除。撤块前需要另存原分支记录。按实际凭证追溯的 `records` 可以用来查来源。核对作者还要读对应发布事件的 `accepted`。冲突期间不能自动归属的旧发布不会因冲突后来解除而获追认。 |

## 三、迟到资料、撤块和原资金

- 只读经过节点验证的有效分支，完整提交区块内的原生交易，按实际顺序传入。仅用交易接口 `connect(高度, 交易)` 仍能按旧方法读原字段，但没有区块标识，不能由此证明历史完整。两种输入方式不要混用。
- 完整模式始于高度 1，首块的前块标识为该链创世标识。每个高度都要输入，确实没有相关交易的高度传空列表。完整性是接入方对数据覆盖的声明，程序无法自行发现被省略的整笔交易。对外部删减样本使用默认的 `complete=False`。新连接和换网前核实网络、创世标识、有效链尖，换网另建实例。
- 重复区块、重复交易、跳高、前块不符、传入的网络不一致均拒绝。由接入方从本地保存的高度与区块标识和节点对照找到最后相同区块，调用 `rewind(共同高度, 共同区块标识)`，再重读后续区块。同块资金来源即使排在使用交易后也不重复计为可花。遇到凭证先被消费、后才出现来源而无法按实际顺序确认的，保留待核记录。
- 运行中可分别调用 `register_account(account)`、`register_grant(grant)`、`register_payment(payment)`，也可合并为 `register_descriptors(...)`。返回新增条款数，重复登记同一描述返回 0。补上有关缺项后重放已保存历史。相同条款下的两笔锁款按锁款交易编号分别核算。不同约定高度即使对应同一个截止高度和脚本，也按各自锁款记录核对。
- `missing` 以交易编号列出缺少的公开资料或原资金来源。缺原交易要回退到遗漏之前并重读，不能只添加条款就算查清。部分历史下的身份结果不得用于自动签字。读账过程遇到缺项应补齐并复查，不以本机不存在作为全网从未使用的证明。
- `output_evidence(txid, vout)` 提供网络、当前高度和区块标识、来源及花费所在块、已知花费交易、缺项。`spent` 表示已看到花费，`unspent` 需要完整覆盖且余额输出仍在，`unknown` 表示证据不足。它只说明读到的有效分支，不检查交易池，不证明签字权，不作为允许重新付款的单独依据。
- 当前是单个调用方串行维护的内存参考实现。回退和有关补读会重放保留的交易，不能代替长期数据库、扫描程序和备份。未核实新语义的旧客户端只作历史比对。

## 四、签字前核对

在[批量读账](../04-sdk-python/integration.md)后，确认节点和索引仍在同一网络、同一链尖。客户端必须指定核实过的创世块。下例中的账户、金额、条款与权限由接入方提供。

```python
from xchain.protocol.guard import IdentityClient, IdentityRefused

gate = IdentityClient(client, index)
# 仅作调用示意。须先取得用户对具体金额、条款和签字的确认。
try:
    tx = gate.register(account, coin, phone, fee, automatic=False)
except IdentityRefused as exc:
    print(exc.reason)
    raise
```

- `gate.transition(did, target, credential, balance, fee_coin, payer, fee, phase=..., automatic=..., signers=..., start=...)` 按原凭证核对目标。找回完成或取消时使用原申请的目标和区块高度。需要人工复核时不自动重发。
- `gate.publish(did, credential, fee_coin, phone, record, fee)` 在归属明确时构造记录交易。同一身份的并发操作需由接入方串行安排。
- 真实的自动操作须指定 `automatic=True`。人工路径仍执行身份锁和当前资金核对。签字前后链尖变化、资料不全、目标被占用时先停下并重新读账。
- 上述接口只返回构造好的交易。用户授权、节点预检、实际广播、有效链入块与撤块后的复查都是单独步骤。直接调用底层 `Account` 构造器不会自行扫描归属历史。

[合成用例](../04-sdk-python/tests/test_index_plus.py)覆盖重复登记、找回占用、冲突解除、缺项补读和分支重放。具体资金处理另见[付款核对](payment.md)。
