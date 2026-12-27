import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, localProfile } from '../src/profile.js';

const profile = (extension, text) => localProfile({ extension, text, name: '私有文件', fingerprint: 'sha256:private' });

test('CSV 和 TSV 只给出非敏感列概况，字段顺序、引号和缺失数正确', () => {
  for (const [ext, separator] of [['csv', ','], ['tsv', '\t']]) {
    const rows = [
      ['\uFEFF月份', '销售额', '姓名', '手机号', '备注', 'user_id', 'API_Key', 'address', '门店'],
      ['2025-01', '0', '张某', '13812345678', '证件', 'u1', 'KEY', '路口', '"不公开,\n样本"'],
      ['2025-02', '123456', '', '', '', 'u2'],
      ['2025-03', '缺失'],
    ];
    const report = profile(ext, rows.map(r => r.join(separator)).join('\r\n'));
    assert.deepEqual(report, {
      format: ext.toUpperCase(), fields: ['月份', '销售额', '备注', '门店'], count: 3,
      types: ['日期', '混合', '文本', '文本'], missing: [0, 0, 2, 2],
      coverage: '月份列覆盖2025年3个月',
    });
  }
});

test('按年汇总业务月份，同月只计一次，不发送日期原值或将非法月份算作覆盖', () => {
  const safe = profile('csv', '统计月份\n2024-12\n2025/01\n2025-01\n2025-03');
  assert.equal(safe.coverage, '统计月份列覆盖2024年1个月、2025年2个月');
  assert.doesNotMatch(JSON.stringify(safe), /2024-|2025[-/]/);
  for (const text of ['月份\n2025-02\n2025-13', '出生年月\n2025-03', '月份\n2025-02\n未知']) {
    assert.equal(profile('csv', text).coverage, undefined);
  }
});

test('稀疏 JSON 字段计入之前各行的缺失，复杂对象与长整数都不取原值', () => {
  const rows = ['{"有货":false,"日期":null,"邮箱":"example@mail.com","明细":{"隐私":"某某"}}',
    '{"有货":true,"首单":10000000000000000012,"日期":"2025-12-10","明细":["隐私"]}',
    '{"日期":"2025-12-11","首单":" "}', '{"后加":"某个值","toString":0}'];
  for (const ext of ['JSON', 'JSONL', 'NDJSON']) {
    assert.deepEqual(profile(ext, ext === 'JSON' ? '[' + rows.join() + ']' : rows.join('\n')), {
      format: ext, fields: ['有货', '日期', '明细', '首单', '后加', 'toString'], count: 4,
      types: ['布尔', '日期', '嵌套', '数值', '文本', '数值'], missing: [2, 2, 2, 3, 3, 3],
    });
  }
});

test('不截断后续列，拒绝无有效内容、异常结构或敏感表头', () => {
  const fields = Array.from({ length: 20 }, (_, i) => '测量' + i);
  assert.deepEqual(profile('csv', fields.join() + '\n' + fields.join()).fields, fields);
  assert.equal(localProfile(), null);
  for (const [ext, text] of [
    ['zip', '私密内容'], ['csv', '字段'], ['tsv', 'a\ta\n1\t2'], ['csv', 'a,b\n"非法'],
    ['csv', '私钥,电话,住址,手机号,身份证,账户,卡号,用户ID,https://example.org,abc@mail.com,/tmp/a.txt,did:demo:a\n1,2'],
    ['json', '{}'], ['jsonl', '{"字段":"秘密"}\nnull'], ['ndjson', '{}'], ['json', '[1,2]'],
    ['txt', ' '], ['txt', '13812345678'], ['md', 'https://example.org/private'],
  ]) assert.equal(profile(ext, text), null);
});

test('文本完整脱敏，不截取首中尾，敏感信息不被切成残留片段', () => {
  const text = '开头' + '甲'.repeat(500) + '中间 13812345678 test@example.org \n' +
    '-----BEGIN PRIVATE KEY-----\n' + '隐私'.repeat(500) + '\n-----END PRIVATE KEY-----' +
    '乙'.repeat(500) + '末尾';
  for (const ext of ['txt', 'md', 'log']) {
    const { excerpt } = profile(ext, text);
    assert.equal(excerpt.match(/甲/g).length, 500);
    assert.equal(excerpt.match(/乙/g).length, 500);
    assert.match(excerpt, /^开头.*中间.*末尾$/);
    assert.doesNotMatch(excerpt, /隐私|138|test|example|KEY/);
  }
});

test('元数据清理地址、身份、指纹、口令，保留业务描述', () => {
  const text = [
    '按月汇总', 'https://example.org/path?a=abc', 'DID:demo:alex', 'file:///Users/x/a.csv',
    'sha256:' + 'a'.repeat(64), 'stream-v1:private', 'dataset-v1:private', 'C:\\Users\\x\\b.csv',
    '/Users/x/c.txt', '0x' + 'f'.repeat(40), '密码：abc', 'Authorization: Bearer xyz',
    '18012345678', 'm@example.com', 'host.example.com/private', '订单数与销售额',
  ];
  assert.equal(cleanText(text.join('\n')), '按月汇总 订单数与销售额');
  assert.equal(cleanText('甲乙丙丁', 2), '甲乙');
  assert.equal(cleanText('2025/02/12 销售记录'), '2025/02/12 销售记录');
  assert.equal(cleanText(null), '');
});

test('带中文提示、全角符号和空格的个人资料被清除，保留日期和销售金额', () => {
  const text = '姓名是王某某，账号为123456789，联系地址：上海市南路，银行卡号：1234567890123456，' +
    '2025/02/12 销售额为 123,456.78 元；“身份证号码”＝１１０１０５１９４９１２３１００２Ｘ。' +
    '联系人 张某,电话:010-87654321;住址-北京西路;月销售 800 单';
  for (const safe of [cleanText(text), profile('txt', text).excerpt]) {
    assert.doesNotMatch(safe, /姓名|账号|银行卡号|王某某|张某|123456789|上海|北京|87654321|110105|身份证/);
    assert.match(safe, /2025\/02\/12 销售额为 123,456\.78 元/);
    assert.match(safe, /月销售 800 单/);
  }
  assert.equal(profile('log', '姓名是王某某，账号为123456789，联系地址：上海市南路，银行卡号：1234567890123456'), null);
});

test('无标签身份证、卡号及常见分组不进入本机提示，也不将日期和日常数值连成卡号', () => {
  for (const number of ['11010519491231002X', '110105 19491231 002x', '110105-491231-002',
    '1234 5678 9012 3456', '1234-5678-9012-3456-789', '1234 567890 12345',
    '１２３４５６７８９０１２３４５６', '1234567890\u200b123456789']) {
    assert.equal(cleanText('销售 ' + number + ' 趋势'), '销售 趋势', number);
  }
  const facts = '20250101 20250102 2025-12-31 2025/12/31 每月销售额 123456789.20 元 20251231120000';
  assert.equal(cleanText(facts), facts);
  assert.equal(cleanText('账号是123456789，销售额为888', 4), '销售额为');
  assert.equal(cleanText('a'.repeat(17) + '3'.repeat(18) + 'b'.repeat(29)), '');
  assert.equal(cleanText('不能反向截取', -1), '');
});
