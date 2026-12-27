import groups from './pinyin-data.js';

const syllables = [];
for (const [pinyin, chars] of Object.entries(groups)) {
  for (const char of chars) syllables[char.charCodeAt(0)] = pinyin;
}

// 常见地名和行业词的多音字，优先匹配相邻语境，不改变原标签。
function reading(text, i) {
  const char = text[i], prev = text[i - 1] || '', next = text[i + 1] || '';
  if (char === '行') {
    if (/[银銀同商]/.test(prev)) return 'hang';
    if (!/[旅出执執运運]/.test(prev) && /[业業情销銷长長规規]/.test(next)) return 'hang';
  }
  if (char === '重' && /[庆慶复複叠疊组組构構播]/.test(next)) return 'chong';
  if ((char === '乐' || char === '樂') && (/[音声聲器管民交弦]/.test(prev) || /[器谱譜队隊曲]/.test(next))) return 'yue';
  if ((char === '长' || char === '長') && /[生增成市省村校行部家队隊]/.test(prev)) return 'zhang';
  if ((char === '厦' || char === '廈') && /[门門]/.test(next)) return 'xia';
  if (char === '藏' && (prev === '西' || /[族语語药藥]/.test(next))) return 'zang';
  if ((char === '会' || char === '會') && /[计計]/.test(next)) return 'kuai';
  return syllables[text.charCodeAt(i)] || (/[a-z0-9]/.test(char) ? char : '');
}

export function pinyinKey(text) {
  text = text.normalize('NFKC').trim().toLowerCase().replaceAll('ü', 'v');
  let full = '', initials = '', letter = '#';
  for (let i = 0; i < text.length; i++) {
    const sound = reading(text, i);
    if (!sound) continue;
    if (i === 0 && /^[a-z]/.test(sound)) letter = sound[0].toUpperCase();
    full += sound;
    initials += sound[0];
  }
  return { full, initials, letter };
}
