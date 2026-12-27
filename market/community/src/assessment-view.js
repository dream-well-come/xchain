import { action, esc, money, amountField, icon, options, llmOptions, vectorOptions } from './ui.js';
import { AUTO_BYTES } from './source.js';
import { licenses, modes, deliveries, demandOpen } from './community.js';
import { languageModels, models } from './match.js';

const methods = { quality: '质量评估', safety: '敏感检查', value: '市场价值', match: '需求匹配', tags: '标签整理', summary: '摘要生成', provenance: '来源核对' };
const sources = { asset: '我的资产', file: '直接选择文件', folder: '本地文件夹', stream: '流式数据快照', cloud: '网盘开放链接', repo: '开放仓库链接', listing: '社区挂单' };
const field = (label, name, values) => `<label>${label}<select name="${name}">${options(values)}</select></label>`;
const local = (key, text, style = 'link') => `<button type="button" class="${style}" data-local="${key}">${text}</button>`;

function setup(state, model, focus) {
  const open = state.demands.filter(d => demandOpen(state, d));
  const back = focus?.listing && focus.demand ? '返回响应列表' : focus?.back?.tab === 'demands' ? '返回需求广场' : '返回数据广场';
  return `<div class="row assess-head">${state.workspace ? '' : '<h1>数据评估</h1>'}<small>仅供交易参考</small>
    ${focus?.back ? action('assessment-back', '', back, 'outline') : ''}</div>
    <form class="workspace" autocomplete="off">
      <section class="card setup">
        <h3>选择数据</h3>
        ${field('数据来源', 'kind', sources)}
        <div class="pick"></div>
        <div class="file-info" role="status"></div>
        <div class="pair-fields">
          <label>数据名称<input name="title" maxlength="80" placeholder="例如 华东门店销售明细"></label>
          ${field('数据类型', 'level', { raw: '原始数据', processed: '已整理' })}
        </div>
        <label>标签<input name="tags" maxlength="180" placeholder="用逗号分隔，最多 8 个"></label>
        <label>数据说明<textarea name="description" maxlength="500" placeholder="补充时间、范围、字段等，也可从评估结果填入摘要"></textarea></label>
        <h3>交易条件</h3>
        <div class="fields">${field('授权用途', 'license', licenses)}${field('交易方式', 'mode', state.chain ? { bundle: modes.bundle } : modes)}
          ${field('交付方式', 'delivery', deliveries)}
          ${amountField('price', '意向价格', '', '发布时可填')}</div>
        ${state.chain ? `<small>最低成交额 ${money(state.chain.minimum,state.chain)}。${state.chain.offchainListings ?
          '评估和发布挂单均无需上链，挂单签名后立即生效。' : '评估无需上链，发布挂单需支付链上手续费 ' + money(state.chain.lockFee) + '。'}</small>` : ''}
        <div class="publish"></div>
      </section>
      <div class="workbench">
        <section class="card setup">
          <div class="row"><h3>评估项目</h3>${local('toggle', '全选 / 清空')}</div>
          <div class="methods">${Object.entries(methods).map(([key, label], i) =>
            `<label><input type="checkbox" name="checks" value="${key}" ${i < 4 || key === 'provenance' ? 'checked' : ''}>${label}</label>`).join('')}</div>
          <div class="target">
            ${field('对照需求', 'target', { '': '自动匹配社区需求', manual: '自己填写需求', ...Object.fromEntries(open.map(d => [d.id, (d.buyer === state.did ? '我的 · ' : '') + d.title])) })}
            <p class="target-summary"></p>
            <input name="query" aria-label="需求描述" maxlength="500" hidden placeholder="用文字描述需要的数据">
          </div>
          ${model === null ? '' : `<div class="llm-settings">
            <div class="row"><label for="assessment-llm">大模型解读（可选）</label>${action('model-settings', '', '大模型设置')}</div>
            <select id="assessment-llm" name="llm"><option value="">关闭</option>${llmOptions('', state.testModels)}</select>
            <small>评估本人资产会尝试读取本浏览器的加密副本，链接资产会访问原站。评估他人挂单只能分析公开说明。</small>
            <div class="row-data" hidden>
              <label><input type="checkbox" name="includeCells"> 另将表格内容逐行发送给模型</label>
              <small>默认只发送全表统计。勾选后将分批发送非敏感列的脱敏值，跳过嵌套对象。可能泄露业务数据并增加费用。</small>
            </div>
            <small class="llm-service" role="status"></small>
          </div>`}
          <div class="row-data">
            <label><input type="checkbox" name="fullScan"> 基础规则也始终全量评估</label>
            <small>默认单个文件或整包超过 ${AUTO_BYTES / 1048576} MiB 时抽样。启用 AI 分析时始终全量，长文本与逐行解读可能需要大量调用。</small>
          </div>
          <div class="row run">
            ${model === null ? '<small>基础规则</small>' : `<label>检索与统计<select name="model">${vectorOptions(model, state.vectorModels)}</select></label>`}
            <button class="primary">${icon('assess')}<span>开始评估</span></button>
          </div>
          <button type="button" class="outline" data-local="stop" hidden>停止评估</button>
          <div class="error" role="alert"></div>
        </section>
        <section class="card results" aria-live="polite"></section>
      </div>
    </form>`;
}

const metric = (label, value, detail = '') => `<div><small>${esc(label)}</small><strong>${esc(value)}</strong><small>${esc(detail)}</small></div>`;
const price = (label, stat) => metric(label, stat.count ? money(stat.median) : '暂无样本',
  stat.count ? stat.count + ' 条' + (stat.max !== stat.min ? ` · ${money(stat.min)} 至 ${money(stat.max)}` : '') : '');
const safety = {
  risk: '发现疑似联系方式、证件号或凭据。请先核对并脱敏。',
  clear: '未命中常见敏感信息规则，仍需人工核对。',
  sample: '样本未命中常见敏感信息规则，其他内容仍需核对。',
  unavailable: '没有可读取的原文，未检查敏感信息。',
};

// 把相邻的双字片段拼回可读短语。
function evidence(m) {
  if (m.amountOnly) return '仅比较价格';
  const words = [];
  for (const w of m.hits ?? []) {
    if (words.length && /^\p{Script=Han}{2}$/u.test(w) && words.at(-1).endsWith(w[0])) words[words.length - 1] += w[1];
    else words.push(w);
  }
  const score = (m.score != null ? '语义相似度 ' + m.score.toFixed(3) + ' · ' : '') + '需求关键词覆盖 ' + m.hits.length + '/' + m.total;
  return score + (words.length ? ' · ' + esc(words.slice(0, 5).join('、')) : '');
}

function sourcesView({ matches, listings, declarations, evidence, size }) {
  return `<div class="provenance"><b>来源核对</b>
    ${matches.map(item => `<p>${item.exact ? '公开文件指纹一致' : '仅名称相似，文件未核实'} ·
      <a class="link" target="_blank" rel="noopener noreferrer" href="${esc(item.url)}">${esc(item.title)} ↗</a>
      · ${esc(item.license)}</p>`).join('') || `<p>${size ? '本机公开目录未命中' : '尚未接入公开目录'}。</p>`}
    <p>其他卖家的同指纹挂单 ${listings} 条 · 来源声明 ${declarations} 条</p>
    ${evidence ? `<p>卖家提供的证据 · ${esc(evidence)}</p>` : ''}
    <small>仅检查本机目录与社区记录。未检索全网，登记顺序、名称或文件一致均不能证明所有权。</small></div>`;
}

function adviceView(a, canPublish) {
  const lines = [['用途与限制', a.value], ['质量与核验', a.quality], ['摘要建议', a.summary]];
  return `<div class="model-reason"><div class="row"><b>大模型解读</b><small>${esc(a.modelLabel || languageModels[a.model])}</small></div>
    <small>${esc(a.scope)} · 仅供参考，请复核</small>
    ${a.timings?.length ? `<p class="note">${esc(a.timings.join(' · '))}</p>` : ''}
    ${a.fields.length ? `<p>分析字段${a.fieldCount > a.fields.length ? '（共 ' + a.fieldCount + ' 个，列出前 ' + a.fields.length + ' 个）' : ''} · ${a.fields.map(esc).join('、')}</p>` : ''}
    ${a.measured ? `<p>本机实测 · ${esc(a.measured)}</p>` : ''}
    ${lines.map(([label, text]) => text ? `<p><b>${label}</b>　${esc(text)}</p>` : '').join('')}
    ${canPublish && a.draft ? `<details><summary>查看可附入的卖家自评</summary>
      <p>${esc(a.draft)}</p><small>请核对隐私与内容。附入后可编辑，确认发布后买家可见。</small>
      ${local('advice', '附入数据说明', 'outline')}</details>` : ''}</div>`;
}

function coverageView(r) {
  const c = r.coverage;
  if (!c) return r.readError ? '<p class="notice">未完成文件评估 · ' + esc(r.readError) + '</p>' : '';
  const source = c.remote ? '开放链接' : '本地文件';
  const detail = [];
  if (c.missed) detail.push('已分析 ' + c.count + ' 份，另有 ' + c.missed + ' 份为空或格式不支持。');
  if (c.windows) detail.push(c.windows + ' 份按开头、中间两处及结尾抽样。');
  if (c.sampled > c.windows) detail.push((c.sampled - c.windows) + ' 份只统计开头的完整记录。');
  if (c.sampled) detail.push('样本可能有偏差，勾选全量评估可核对整份数据。');
  const amount = c.bytes.toLocaleString() + (c.partial && c.total ? ' / ' + c.total.toLocaleString() : '');
  const time = c.seconds == null ? '' : ' · 耗时 ' + c.seconds.toFixed(2) + ' 秒';
  return `<p class="${c.partial ? 'notice' : 'note'}">${source} · ${c.partial ? '部分评估' : r.llmError || r.fallback ? '规则完整评估' : '完整评估'} · ${amount} 字节${time} ${detail.join('')}</p>`;
}

function reportView(r, { pending, editable, canPublish, ownListing, targeted }) {
  const label = pending ? '基础结果 · AI 计算中' : r.fallback ? '向量 AI 不可用 · 已用基础规则'
    : r.advice ? (r.llmError ? '仅完成资料解读' : '已完成大模型解读') : models[r.model]?.label ?? '基础规则';
  const q = r.quality, v = r.value;
  const matches = r.matches ? `<div><b>需求匹配</b>${r.matches.map(m =>
    `<div class="match-row"><div>${esc(m.title)}
    ${m.budget ? `<small>　预算 ${money(m.budget)}</small>` : ''}
    <p>${evidence(m)}</p>
    ${m.analysis ? `<div class="model-reason"><b>内容匹配 · ${esc(m.analysis.fit)}${m.issues.length ? '　交易条件不符' : ''}</b>
      <p>${esc(m.analysis.reason)}</p>${m.analysis.gap ? `<p>需核对 · ${esc(m.analysis.gap)}</p>` : ''}</div>` : ''}</div>
    ${m.issues.length ? `<small class="error">${m.issues.join('、')}</small>` : m.id && canPublish
      ? `<button type="button" class="soft" data-local="publish" data-target="${esc(m.id)}">发布后响应</button>`
      : m.id && ownListing ? action('offer', ownListing, '响应需求', 'soft', m.id) : ''}</div>`).join('') ||
    '<p>暂无匹配结果。可补充数据说明或指定一条需求。</p>'}
    <small>${targeted ? '' : '自动匹配最多显示 5 条。'}相似度不代表成交概率，预算和交付方式须另行核对。</small></div>` : '';
  return `<div class="row"><h3>评估结果</h3><small>${label}</small></div>
    ${pending ? '<p class="note" data-progress></p>' : ''}
    ${coverageView(r)}
    ${r.llmError ? `<div class="notice">${esc(r.llmError)}</div>` : ''}
    ${r.advice ? adviceView(r.advice, canPublish) : ''}
    ${targeted ? matches : ''}
    ${r.provenance ? sourcesView(r.provenance) : ''}
    ${q ? `<div><b>内容质量</b>${q.count ? `<small>　${esc(q.format)} · ${q.count} ${esc(q.unit)}</small>` : ''}
      <div class="metrics">${q.metrics.map(m => metric(m.label, m.value, m.detail)).join('')}</div>
      ${q.members?.map((m,i) => `<details><summary>成员 ${i+1}${m.sampled ? '（抽样）' : ''} · ${esc(m.format)} · ${m.count} ${esc(m.unit)}</summary>
        <div class="metrics">${m.metrics.map(v => metric(v.label, v.value, v.detail)).join('')}</div>
        ${m.note ? esc(m.note) : ''}</details>`).join('') || ''}
      ${q.note ? `<p>${esc(q.note)}</p>` : ''}
      ${r.alignment != null ? `<p>说明与文件内容的语义相似度 ${r.alignment.toFixed(3)}，仅反映主题一致性。</p>` : ''}
      ${q.metrics.length && canPublish && !r.coverage?.partial ? local('quality', '将质量指标附入说明') : ''}</div>` : ''}
    ${r.safety ? `<div class="${r.safety === 'risk' ? 'notice' : 'note'}">敏感检查${r.coverage?.sampled && r.safety === 'risk' ? '（仅限样本）' : ''} · ${safety[r.safety]}</div>` : ''}
    ${v ? `<div><b>市场参考</b><small>　中位数</small>
      <div class="metrics">${price('已确认成交', v.sales)}${price('在售报价', v.asks)}${price('需求预算', v.budgets)}</div>
      <p>成交与报价限相同授权、计费和交付方式。预算参考相同交付方式和相容的用途许可，不能当成交价。</p>
      ${r.references.length ? `<small>参考挂单 · ${r.references.slice(0, 4).map(esc).join('、')}</small>` : ''}</div>` : ''}
    ${targeted ? '' : matches}
    ${r.tags ? `<div><b>建议标签</b><p>${r.tags.map(esc).join('、') || '没有匹配的社区标签。'}</p>${editable && r.tags.length ? local('tags', '填入标签') : ''}</div>` : ''}
    ${r.summary != null ? `<div><b>摘要草稿</b><p>${esc(r.summary) || '没有可安全摘录的文字。'}</p>${canPublish && r.summary ? local('summary', '填入数据说明') : ''}</div>` : ''}`;
}

export { setup, reportView, local };
