import test from 'node:test';
import assert from 'node:assert/strict';
import { pinyinKey } from '../src/pinyin.js';

test('中文标签支持全拼、首字母和字母分组', () => {
  assert.deepEqual(pinyinKey('华东零售'), { full: 'huadonglingshou', initials: 'hdls', letter: 'H' });
  assert.deepEqual(pinyinKey('旅行业务'), { full: 'lvxingyewu', initials: 'lxyw', letter: 'L' });
  assert.deepEqual(pinyinKey('女装'), { full: 'nvzhuang', initials: 'nz', letter: 'N' });
  assert.equal(pinyinKey('地理信息').full, 'dilixinxi');
  assert.equal(pinyinKey('图像文本').full, 'tuxiangwenben');
});

test('地名、行业及多音字按常见组合取读音', () => {
  assert.deepEqual(pinyinKey('重庆银行'), { full: 'chongqingyinhang', initials: 'cqyh', letter: 'C' });
  assert.equal(pinyinKey('银行行业').full, 'yinhanghangye');
  assert.equal(pinyinKey('音乐行业').full, 'yinyuehangye');
  assert.equal(pinyinKey('娱乐出行').full, 'yulechuxing');
  assert.equal(pinyinKey('厦门会计').full, 'xiamenkuaiji');
  assert.equal(pinyinKey('长沙增长').full, 'changshazengzhang');
  assert.equal(pinyinKey('西藏').full, 'xizang');
});

test('中英混排支持全角、数字和分隔符，非字母开头归到 #', () => {
  assert.deepEqual(pinyinKey(' ＡＩ-销售2026 '), { full: 'aixiaoshou2026', initials: 'aixs2026', letter: 'A' });
  assert.deepEqual(pinyinKey('3D 数据'), { full: '3dshuju', initials: '3dsj', letter: '#' });
  assert.deepEqual(pinyinKey('💡'), { full: '', initials: '', letter: '#' });
  assert.deepEqual(pinyinKey(''), { full: '', initials: '', letter: '#' });
});
