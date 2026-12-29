// 链与草稿始终使用最小单位的整数字符串。只在用户界面边界转换，避免浮点舍入。
const scale = 100_000_000n;
export const maxMoney = 21_000_000n * scale;
export const coinPattern = '(?:0|[1-9][0-9]{0,7})(?:[.][0-9]{1,8})?';
const decimal = new RegExp('^' + coinPattern + '$');

export function parseCoins(input) {
  if (typeof input !== 'string' || !decimal.test(input)) {
    throw Error('请输入大于零的测试币金额，最多 8 位小数');
  }
  const [whole, fraction = ''] = input.split('.');
  const units = BigInt(whole) * scale + BigInt(fraction.padEnd(8, '0'));
  if (!units) throw Error('测试币金额必须大于零');
  if (units > maxMoney) throw Error('金额不能超过 21000000 测试币');
  return String(units);
}

export function coins(value) {
  if (typeof value !== 'bigint' && !(typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value))) {
    throw Error('测试币金额无效');
  }
  const units = BigInt(value);
  if (units < 0n || units > maxMoney) throw Error('测试币金额超出范围');
  return formatUnits(units);
}

// 市场还需要展示旧挂单及计算后超出结算上限的总额，供用户核对。
function formatUnits(units) {
  const digits = String(units < 0n ? -units : units).padStart(9, '0');
  const fraction = digits.slice(-8).replace(/0+$/, '');
  return (units < 0n ? '-' : '') + digits.slice(0, -8) + (fraction ? '.' + fraction : '');
}

export const coinText = value => coins(value) + ' 测试币';
// The extension already includes spendable protocol income in the total.
export function walletBalanceText(chain) {
  if (!chain.team) return '协议余额 ' + coinText(chain.protocolBalance);
  if (!chain.walletAccount) return '升级钱包查看余额';
  if (chain.balanceIssue) return '余额待核对';
  if (chain.walletAvailable == null) return '余额同步中…';
  return '可用 ' + coinText(chain.walletAvailable);
}
export function marketCoins(value) {
  if (typeof value !== 'bigint' && !Number.isSafeInteger(value) &&
      !(typeof value === 'string' && /^-?[0-9]+$/.test(value))) throw Error('测试币金额无效');
  return formatUnits(BigInt(value));
}
