import { autoModel, candidates, keywordScores, languageModels, models, semanticMatch, semanticScores } from './match.js';
import { demandOpen, matchIssues } from './community.js';
import { sourceReport } from './catalog.js';
import { examine } from './content.js';
import { marketValue } from './market.js';
import { redact, sensitiveField, summarize } from './summary.js';
import { directTags, semanticTags, tagLibrary } from './tags.js';
import { modelMessage } from './connection.js';

const safe = text => redact(text).replaceAll('***', ' ').trim();
const describe = asset => candidates([], '', asset).text;
const ids = rows => rows.map(r => r.id);

async function related(items, subject, model, embed) {
  const text = describe(subject);
  if (!text || !items.length) return [];
  if (model) return semanticMatch(items, '', embed, { ...models[model], asset: subject });
  // 至少一个非数字命中词来自候选标题或标签，排除仅正文偶然重合的样本。
  return keywordScores(items, text).filter(({ item, hits, total }) => {
    const topic = describe({ title: item.title, tags: item.tags });
    return hits.length >= Math.min(2, total) && hits.some(w => /\p{L}/u.test(w) && topic.includes(w));
  }).map(({ item }) => ({ id: item.id }));
}

async function compare(state, input, subject, model, embed, report) {
  const { asset, terms, checks, query, targetId } = input;
  const open = state.demands.filter(d => demandOpen(state, d));
  const seller = asset.seller ?? state.did;
  const listing = { ...terms, seller, active: asset.active, fingerprint: asset.fingerprint };
  const eligible = d => !matchIssues(d, listing, state.chain, state.did).length;
  const others = open.filter(d => d.buyer !== state.did && d.deliveries.includes(terms.delivery) &&
    (!d.license || d.license === terms.license));
  const targeted = query || targetId;
  let reference;
  if (checks.has('value')) {
    const listings = state.listings.filter(l => l.seller !== state.did && l.fingerprint !== asset.fingerprint &&
      l.mode === terms.mode && l.delivery === terms.delivery && l.license === terms.license);
    const similar = await related(listings, subject, model, embed);
    reference = await related(others, subject, model, embed);
    report.value = marketValue(state, asset, terms, ids(similar), ids(reference));
    const references = new Set(ids(similar));
    report.references = listings.filter(l => references.has(l.id)).map(l => l.title);
  }
  if (!checks.has('match')) return;
  const byId = new Map(open.map(d => [d.id, d]));
  const language = Object.hasOwn(languageModels, input.llm);
  // 买家评估他人挂单时优先对照自己的需求。先筛交易条件，再按文本和向量排序。
  const own = asset.seller && asset.seller !== state.did ? open.filter(d => d.buyer === state.did) : [];
  const pool = targeted ? [] : (own.length ? own : others).filter(eligible);
  let ranked = [];
  if (!targeted) {
    ranked = reference && !own.length && pool.length === others.length
      ? reference : await related(pool, subject, model, embed);
  }
  const manual = query && candidates([terms], safe(query));
  if (targeted) {
    const d = query ? { title: manual.text } : byId.get(targetId);
    if (d && describe(d) && describe(subject)) {
      // 用户指定的目标即使低于广场推荐阈值，也显示实测结果。
      const scores = model && (query ? await semanticScores([subject], describe(d), embed)
        : await semanticScores([d], describe(subject), embed));
      ranked.push({ id: d.id, score: scores?.[0]?.score });
    } else if (query && !manual.text && safe(query)) ranked.push({ amountOnly: true });
  }
  const asMatch = r => {
    const d = byId.get(r.id);
    const [{ hits, total }] = keywordScores([subject], d ? describe(d) : manual.text, true);
    const issues = d ? matchIssues(d, listing, state.chain, state.did) : [];
    if (manual && !manual.items.length) issues.push(terms.price ? '不符合价格条件' : '待填写意向价格');
    return { ...r, hits, total, title: d?.title ?? query, budget: d?.budget, issues };
  };
  report.matches = ranked.slice(0, 5).map(asMatch);
  if (!targeted && !ranked.length && language) {
    // 字面零命中时让模型复核最多三项，失败不改变原有结果。
    report.alternatives = keywordScores(pool, describe(subject), true)
      .slice(0, 3).map(({ item }) => asMatch({ id: item.id }));
  }
}

// 基础报告先返回界面。模型串行复用现有的本机 Worker，失败时保留整份基础报告。
export async function assess(state, input, encode, onBasic, generate) {
  const { checks, asset, source = {} } = input;
  if (!checks.size) return {};
  const base = {};
  if (checks.has('provenance')) base.provenance = sourceReport(state, asset, input.catalog);
  if (checks.size === 1 && checks.has('provenance')) return base;
  const language = Object.hasOwn(languageModels, input.llm) &&
    ['value', 'quality', 'summary', 'match'].some(key => checks.has(key));
  let model = input.model;
  if (model === 'auto') {
    const target = checks.has('match') && input.targetId && state.demands.find(d => d.id === input.targetId);
    const query = checks.has('match') && (input.query || (target && describe(target)));
    model = !language && (checks.has('value') || checks.has('match')) &&
      (query ? autoModel(query, [asset]) : autoModel(describe(asset), state.demands));
    if (!state.vectorModels?.includes(model)) model = '';
  }
  const embedding = encode && Object.hasOwn(models, model) && [...checks].some(k => k !== 'safety' && k !== 'provenance');
  const vector = embedding && (texts => encode(model, texts, 'summary'));
  // 只有本人选择的文件或开放地址可读取。链接交付的密文只含地址，不能直接作为评估素材。
  const linked = asset.fingerprint?.startsWith('link-v1:');
  const readable = (!asset.seller || asset.seller === state.did) &&
    (source.remote || (!linked && (source.file || source.text != null)));
  let scan, failure;
  if (readable) {
    try {
      // 调用方已传入的内存文本可直接返回基础结果。取消后不得再读取文件、请求远端或推理。
      const basicOnly = input.signal?.aborted && !source.remote && !source.file;
      scan = await examine(state, basicOnly ? { ...input, signal:undefined } : input,
        !basicOnly && vector, !basicOnly && language, generate);
    } catch (e) {
      if (input.signal?.aborted && (source.file || source.remote)) throw e;
      failure = e.message || '未完成文件读取，请重试。';
      if (source.file || source.remote) base.readError = failure;
    }
  }
  if (scan && (source.file || source.remote)) base.coverage = scan.coverage;
  if (checks.has('quality')) base.quality = scan?.quality ?? {
    metrics: [], note: failure || source.note || '没有原始文件，无法核验内容质量。' };
  if (checks.has('safety')) base.safety = scan?.risk ? 'risk'
    : !scan || scan.coverage.missed ? 'unavailable' : scan.coverage.sampled ? 'sample' : 'clear';
  const content = scan?.content ?? '';
  const subject = { title: safe(asset.title), tags: (asset.tags ?? []).map(safe),
    summary: safe([asset.summary, content].filter(Boolean).join(' ')) };
  const summaryText = scan?.summary || asset.summary || '';
  async function run(selected, preview) {
    const report = { ...base };
    const embed = async (texts, task = 'search') => {
      report.model = selected;
      if (scan?.vector === null) throw new Error('向量计算未完成');
      if (scan?.vector && task === 'search') {
        // 同一份完整材料的向量用于说明一致性、候选检索和指定需求对照。
        const forms = [content, describe(subject), [subject.title, subject.tags.join(' '), subject.summary].filter(Boolean).join('。')];
        const rows = await encode(selected, texts.map(t => forms.includes(t) ? '全文' : t), task);
        return rows.map((row, i) => forms.includes(texts[i]) ? scan.vector : row);
      }
      return encode(selected, texts, task);
    };
    if (checks.has('quality') && selected && content && safe(describe(asset))) {
      const [row] = await semanticScores([{ title:content }], safe(describe(asset)), embed);
      report.alignment = row.score;
    }
    if (checks.has('value') || checks.has('match')) await compare(state, input, subject, selected, embed, report);
    if (checks.has('tags')) {
      const tags = tagLibrary(state).filter(({ name }) =>
        name.length <= 20 && safe(name) === name && !sensitiveField.test(name));
      const topic = describe(subject);
      const exact = directTags(tags, topic);
      const suggested = await semanticTags(tags, topic, selected, embed);
      report.tags = [...new Set([...exact, ...suggested])].slice(0, 5).map(t => t.name);
    }
    if (checks.has('summary')) {
      const source = { ...subject, text: summaryText };
      try {
        report.summary = await summarize(source, selected ? texts => embed(texts, 'summary') : undefined, scan?.vector);
      } catch (error) {
        if (preview?.summary) throw error;
        report.summary = '';
      }
    }
    return report;
  }

  const basic = await run('');
  if (input.signal?.aborted) return basic;
  if (embedding || language) onBasic?.(basic);
  let report = basic;
  if (embedding) {
    try {
      report = await run(model, basic);
      if (input.model === 'auto' && basic.matches?.length) {
        const found = new Set(report.matches.map(r => r.id));
        report.matches = [...report.matches, ...basic.matches.filter(r => !found.has(r.id))].slice(0, 5);
      }
    }
    catch { report = { ...basic, fallback: true }; }
  }
  if (!language || input.signal?.aborted) return report;
  if (failure || scan?.material?.failed || scan?.coverage.missed) {
    const reason = scan?.material?.failure || '请检查数据、网络和模型服务';
    return { ...report, llmError: '未完成大模型全量分析，已停止生成解读。' + reason + '。' };
  }
  if (embedding) onBasic?.(report);
  try {
    const { interpret } = await import('./llm.js');
    return await interpret(state, { ...input, material: scan?.material }, report, generate);
  } catch (error) {
    if (input.signal?.aborted) return report;
    return { ...report, llmError: '大模型不可用，已保留常规评估。' + modelMessage(error) + '。' };
  }
}
