// Standalone Chrome page module. Import directly on an origin enabled by the
// team extension. Never put a wallet password, private key or RPC URL here.
const extensionId = 'bpapooifejpapdoniekijamckafeijom';
const network = 'xctest2';
const maxMoney = 21_000_000 * 100_000_000;
const fee = 50_000;

function check(ok, code = 'MISMATCH', message = '钱包返回的数据与请求不符') {
  if (!ok) throw Object.assign(new Error(message), {code});
}
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const hex = (s, bytes) => typeof s === 'string' && s.length === bytes * 2 && /^[0-9a-f]+$/.test(s);
const hash = s => hex(s, 32) && s !== '0'.repeat(64);
const publicKey = s => hex(s, 1313) && s.startsWith('01');
const bytes = s => Uint8Array.from(s.match(/../g), pair => parseInt(pair, 16));
const encode = b => Array.from(b, n => n.toString(16).padStart(2, '0')).join('');
const sha256 = async b => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
function fields(value, names) {
  const keys = names.split(' ');
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}

function page() {
  const win = globalThis.window;
  check(win && win === win.top && win.isSecureContext && win.origin === win.location.origin &&
    (win.location.protocol === 'https:' || win.origin === 'http://127.0.0.1:4178'),
    'ORIGIN', '请从获准的 HTTPS 网站或本机社区顶层页面连接钱包');
  return win;
}

async function send(action, params) {
  const runtime = page().chrome?.runtime;
  check(typeof runtime?.sendMessage === 'function', 'UNAVAILABLE', '请确认已加载团队钱包并允许此网站连接');
  const id = crypto.randomUUID().replaceAll('-', '');
  let timer, envelope;
  try {
    // A timeout or a closed channel is an unknown outcome. Never replay.
    envelope = await Promise.race([
      runtime.sendMessage(extensionId, {v:1, id, network, action, params}),
      new Promise(resolve => { timer = setTimeout(resolve, 185_000); })
    ]);
  } catch {
    check(false, 'UNAVAILABLE', '无法取得钱包回执，请核对原操作和网站权限');
  } finally {
    clearTimeout(timer);
  }
  check(envelope, 'UNAVAILABLE', '钱包未返回回执，请先核对原操作');
  check(envelope.v === 1 && envelope.id === id && typeof envelope.ok === 'boolean');
  if (!envelope.ok) {
    const error = envelope.error;
    check(typeof error?.code === 'string' && /^[A-Z_]{1,32}$/.test(error.code) &&
      typeof error.message === 'string');
    check(false, error.code, error.message);
  }
  return envelope;
}

function chain(s) {
  check(s.network === network && integer(s.height, 2073, Number.MAX_SAFE_INTEGER) && hash(s.tip),
    'NETWORK', '钱包网络或区块信息不符');
}

// Validate CashAddr and recover the P2SH32 digest for checking output 0.
function protocolDigest(address) {
  check(typeof address === 'string' && /^xctesttwo:[a-z0-9]{61}$/.test(address));
  const data = Array.from(address.slice(10), c => 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'.indexOf(c));
  check(!data.includes(-1) && !(data[52] & 1) && ((data[0] << 3) | (data[1] >> 2)) === 11);
  const generators = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
  let sum = 1n;
  for (const n of [...Array.from('xctesttwo', c => c.charCodeAt(0) & 31), 0, ...data]) {
    const high = Number(sum >> 35n);
    sum = ((sum & 0x07ffffffffn) << 5n) ^ BigInt(n);
    generators.forEach((g, i) => { if (high & (1 << i)) sum ^= g; });
  }
  check(sum === 1n);
  const payload = data.slice(0, 53).reduce((n, digit) => (n << 5n) | BigInt(digit), 0n);
  return (payload >> 1n).toString(16).slice(-64);
}

async function connected(envelope) {
  const s = envelope.result;
  fields(s, 'account address did network status publicKey refundPublicKey height tip walletFunding');
  chain(s);
  check(s.status === 'active' && hash(s.did), 'IDENTITY', '请先在团队钱包确认 DID 已登记并生效');
  check(s.walletFunding === true && publicKey(s.publicKey) && publicKey(s.refundPublicKey));
  fields(s.account, 'keys delay');
  const {keys, delay} = s.account;
  check(Array.isArray(keys) && keys.length === 3 && keys.every(hash) && new Set(keys).size === 3 &&
    integer(delay, 720, 5040));
  check(keys[0] === encode(await sha256(bytes(s.publicKey))) &&
    !keys.includes(encode(await sha256(bytes(s.refundPublicKey)))));
  const destination = protocolDigest(s.address);
  // walletFunding also exists in older builds. Only the connect envelope
  // advertises the 2.2.4 aggregate balance and order funding capability.
  const walletOrderFunding = Object.hasOwn(envelope, 'walletOrderFunding') &&
    envelope.walletOrderFunding === true;
  const snapshot = Object.freeze({...s, walletOrderFunding,
    account:Object.freeze({keys:Object.freeze([...keys]), delay})});
  return {snapshot, destination};
}

// Structural checks only. The host must independently verify the transaction,
// prevouts, signatures, change and fees against the original order and node.
async function signedOrder(result, destination, amount, termsHash) {
  fields(result, 'raw txid');
  const {raw, txid} = result;
  check(hash(txid) && typeof raw === 'string' && integer(raw.length / 2, 3888, 100_000) &&
    hex(raw, raw.length / 2) && raw.startsWith('02000000'));
  const tx = bytes(raw);
  const view = new DataView(tx.buffer);
  check(integer(tx[4], 1, 26));
  let cursor = 5;
  for (let i = 0; i < tx[4]; i++) {
    cursor += 36;
    check(tx[cursor] === 0xfd && cursor + 3 <= tx.length);
    const size = view.getUint16(cursor + 1, true);
    check(size >= 3740 && cursor + 3 + size + 4 <= tx.length);
    cursor += 3 + size + 4;
  }
  const count = tx[cursor++];
  check((count === 2 || count === 3) && cursor + 44 <= tx.length &&
    view.getBigUint64(cursor, true) === BigInt(amount) &&
    raw.startsWith('23aa20' + destination + '87', (cursor + 8) * 2));
  cursor += 44;
  if (count === 3) {
    const size = tx[cursor + 8];
    check(size === 35 || size === 37);
    cursor += 9 + size;
  }
  check(raw.slice(cursor * 2) === '00000000000000002a6a285843414901200000' + termsHash + '00000000');
  check(encode((await sha256(await sha256(tx))).reverse()) === txid);
  return {raw, txid};
}

export function createTeamWallet() {
  check(!arguments.length, 'INVALID', '钱包编号和网络固定，无需配置参数');
  page();
  let identity, busy = false;
  async function run(fn) {
    check(!busy, 'BUSY', '请先完成当前钱包操作');
    busy = true;
    try { return await fn(); }
    finally { busy = false; }
  }
  function requireConnection(funding) {
    check(identity, 'DENIED', '请先点击连接钱包');
    if (funding) check(identity.snapshot.walletOrderFunding, 'UNSUPPORTED', '请加载支持订单备款的团队钱包');
    return identity.snapshot;
  }
  return Object.freeze({
    async connect() {
      check(!arguments.length, 'INVALID', '连接不接受参数');
      const win = page();
      check(win.document.visibilityState === 'visible' && win.document.hasFocus() &&
        win.navigator.userActivation?.isActive === true, 'DENIED', '请在当前页面点击连接钱包');
      return run(async () => {
        identity = undefined;
        identity = await connected(await send('connect', {}));
        return identity.snapshot;
      });
    },
    async balance() {
      check(!arguments.length, 'INVALID', '只可查询当前授权钱包的可用余额');
      const s = requireConnection(true);
      return run(async () => {
        const {result} = await send('walletBalance', {});
        fields(result, 'address did network available height tip');
        chain(result);
        check(result.address === s.address && result.did === s.did &&
          integer(result.available, 0, maxMoney));
        return result;
      });
    },
    async signLogin(digest) {
      check(arguments.length === 1 && hash(digest), 'INVALID', '登录挑战须为非零的 32 字节小写十六进制摘要');
      const s = requireConnection(false);
      return run(async () => {
        const {result} = await send('signMessage', {purpose:'session', digest});
        fields(result, 'publicKey signature');
        check(result.publicKey === s.publicKey && hex(result.signature, 2420));
        return result;
      });
    },
    // amount is the server's integer funding quote, including lock and
    // settlement fees. The wallet charges the funding fee separately.
    async fundOrder(amount, termsHash) {
      check(arguments.length === 2 && integer(amount, 2 * fee + 1, maxMoney - fee) && hash(termsHash),
        'INVALID', '请核对备款最小单位整数金额和订单摘要');
      requireConnection(true);
      return run(async () => {
        const {result} = await send('fundOrder', {amount, termsHash});
        return signedOrder(result, identity.destination, amount, termsHash);
      });
    }
  });
}
