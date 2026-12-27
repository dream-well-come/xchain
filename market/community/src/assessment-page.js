import { marketCoins, parseCoins } from './coins.js';
import { setup, reportView, local } from './assessment-view.js';
import { action, esc, money, nameOf } from './ui.js';
import { demandOpen, responsesFor, identityIssue } from './community.js';
import { linkFile } from './delivery.js';
import { destination } from './model-settings.js';
import { fetchFile, readFile, openAssessment } from './source.js';
import { fileProgress } from './file-progress.js';
import { createStreamFingerprint, datasetFile, MAX_FILE_BYTES } from './fingerprint.js';
import { purchasedFileLookup } from './rights.js';
import { rightsView } from './rights-view.js';
import { languageModels, models } from './match.js';
import { assess } from './assessment.js';
import { splitTags, uniqueTags } from './tag-names.js';

export function mountAssessment(root, state, { model, catalog = [], focus, encode, cancel, publish, getConnection, settings }) {
  root.innerHTML = setup(state, model, focus);
  const find = selector => root.querySelector(selector);
  const form = find('form'), f = form.elements;
  const results = find('.results'), picker = find('.pick'), info = find('.file-info');
  const error = find('[role=alert]'), submit = find('.run button'), stop = find('[data-local=stop]');
  const fromResponse = focus?.listing && focus.demand;
  const demand = focus?.demand && state.demands.find(d => d.id === focus.demand && demandOpen(state, d));
  const ownDemand = demand && demand.buyer === state.did;
  const responses = ownDemand ? responsesFor(state, demand) : [];
  let listings = fromResponse ? responses.filter(l => l.id === focus.listing) : state.listings.filter(l => l.active !== false);
  if ((focus?.demand && !demand) || (focus?.listing && !listings.some(l => l.id === focus.listing))) {
    form.outerHTML = '<p class="notice" role="alert">需求、响应或挂单已失效，请返回重新选择。</p>';
    return;
  }
  let selected, file, source, request, report, stream, purchasedFile, version = 0;
  let analysis, restricted = false;
  if (f.model && Object.hasOwn(models, model)) f.model.value = model;
  if (f.llm && model !== 'user-llm' && Object.hasOwn(languageModels, model)) f.llm.value = model;
  if (demand) f.target.value = demand.id;
  if (fromResponse) f.kind.disabled = f.target.disabled = true;

  function listingAction(item, target) {
    if (restricted || identityIssue(state) || item.seller === state.did) return action('details', item.id, '查看数据详情', 'soft');
    if (target?.buyer === state.did) {
      const offers = target === demand ? responses : responsesFor(state, target);
      if (offers.includes(item)) return action('buy', item.id, '查看并交易', 'soft', target.id);
      return action('buy', item.id, '发起交易', 'soft') + '<small>该挂单未响应此需求，单独购买不会关闭需求。</small>';
    }
    return action('buy', item.id, '发起交易', 'soft');
  }

  function updateTarget() {
    const target = state.demands.find(d => d.id === f.target.value);
    find('.target-summary').textContent = target ? target.summary + ' · 预算 ' + money(target.budget) : '';
    if (selected?.seller) find('.publish').innerHTML = listingAction(selected, target);
    return target;
  }

  function invalidate() {
    version++;
    analysis?.abort();
    stop.hidden = true;
    cancel();
    report = null;
    error.textContent = '';
    const count = findAllChecks().length;
    const language = f.llm?.value && findAllChecks().some(key => ['quality','match','value','summary'].includes(key));
    const external = language && f.llm.value === 'user-llm';
    if (f.includeCells) {
      const available = language && selected && (!selected.seller || selected.seller === state.did) &&
        !['txt','md','log'].includes(source?.extension);
      find('.row-data').hidden = !available;
      if (!available) f.includeCells.checked = false;
    }
    if (f.llm) find('.llm-service').textContent = external
      ? '确认后将向 ' + (destination(getConnection?.()) || state.modelDestination || '所选服务') + ' 发送说明、相关需求、全表统计或分段发送规则脱敏后的全文。大文件可能产生大量请求和费用，规则可能遗漏隐私，请确认后再发送。'
      : !f.llm.value || f.llm.value === 'user-llm' ? '' : '本机测试服务将读取全表统计或分段处理脱敏全文，需自行启动所选模型。';
    submit.querySelector('span').textContent = external ? '发送并评估' : '开始评估';
    submit.disabled = !count || !selected;
    find('.target').hidden = !find('input[value=match]').checked;
    f.query.hidden = f.target.value !== 'manual';
    results.innerHTML = `<h3>评估结果</h3><p>${count ? '选择数据并开始评估，结果仅在本页显示。' : '已跳过全部评估，可直接交易。'}</p>`;
  }
  const findAllChecks = () => [...form.querySelectorAll('[name=checks]:checked')].map(c => c.value);
  const editable = () => selected && !selected.owner && !selected.seller;
  const canPublish = () => selected && !restricted && !identityIssue(state) && !selected.seller && (!editable() || state.canSaveAsset);

  function choose(item, raw, data, preserve = false, purchased) {
    if (f.includeCells) f.includeCells.checked = false;
    f.fullScan.checked = false;
    file = raw;
    source = data;
    const owned = data && state.assets.find(a => a.fingerprint === data.fingerprint);
    selected = owned || item;
    invalidate();
    const isListing = Boolean(item?.seller);
    if (!preserve || owned) {
      f.title.value = selected?.title ?? '';
      f.tags.value = selected?.tags?.join('、') ?? '';
      f.level.value = selected?.level ?? 'raw';
      f.description.value = selected?.summary ?? '';
    }
    f.title.readOnly = f.tags.readOnly = f.level.disabled = !editable();
    f.description.readOnly = isListing;
    for (const key of ['license', 'mode', 'delivery', 'price']) {
      f[key].disabled = isListing;
      if (!preserve) {
        f[key].value = key === 'price' && item?.price ? marketCoins(item.price) : item?.[key] ?? f[key].options?.[0]?.value ?? '';
      }
    }
    const rights = rightsView(state, purchased ?? selected?.fingerprint, selected?.seller);
    restricted = rights.blocked;
    const target = updateTarget();
    if (!isListing && !preserve && target?.license) f.license.value = target.license;
    const link = selected?.fingerprint?.startsWith('link-v1:');
    for (const opt of f.delivery.options) opt.disabled = link ? opt.value !== 'link' : opt.value === 'link';
    if (!isListing) {
      const allowed = target?.deliveries.find(v => v !== 'link');
      f.delivery.value = link ? 'link' : !preserve && allowed ? allowed : f.delivery.value === 'result' ? 'result' : 'key';
    }
    if (link && !isListing) f.delivery.disabled = true;
    const fp = selected?.fingerprint;
    const hint = selected?.owner === state.did || selected?.seller === state.did
      ? link ? '评估本人链接需访问原站。' : '评估时将核对本机副本，若没有副本将使用说明。'
      : '仅有元数据，可比较说明、价格与需求。';
    const earlier = fp && state.listings.find(l => l.fingerprint === fp);
    info.innerHTML = !fp ? '' : `<small title="${esc(fp)}">${file && !link ? esc(file.name) + ' · ' + file.size.toLocaleString() + ' 字节 · ' : ''}${esc(fp.slice(0, 18))}${fp.length > 18 ? '…' + esc(fp.slice(-6)) : ''}</small>
      ${isListing ? `<p>卖家 · ${nameOf(state, item.seller)}</p>` : ''}
      ${data?.note || !data ? `<p>${esc(data?.note || hint)}</p>` : ''}
      ${purchased && purchased !== fp ? '<p>按原交付方式复核，文件与已购原件字节相同。</p>' : ''}
      ${rights.html}
      ${owned ? '<p>已关联同指纹的个人资产。</p>' : ''}
      ${earlier && !isListing ? `<p>社区已有同指纹挂单 · ${action('details', earlier.id, esc(earlier.title))}</p>` : ''}`;
    if (!isListing) find('.publish').innerHTML = !item || restricted || identityIssue(state) ? ''
      : canPublish() ? local('publish', '去社区发布', 'soft') + '<small>可跳过评估，发布前需确认公开内容。</small>'
      : '<small>宿主未接入新资产保存，可评估或发布已有资产。</small>';
  }

  function linkSource(fingerprint, kind, url, prefix) {
    const note = (prefix ? '已读取开头部分，文件未完整下载，将仅交付链接。' : '仅交付地址，选择链接不会下载原件。') +
      '开始评估后将访问原站。指纹只核验地址，请勿在公开说明中填写链接。';
    return Object.defineProperty({ fingerprint, note }, 'remote', {
      value: { kind, url },
    });
  }

  async function useLink(preview = false) {
    request?.abort();
    choose();
    const task = request = new AbortController();
    try {
      const url = f.url.value.trim(), kind = f.kind.value;
      const { file: address, fingerprint } = await linkFile(url);
      const prefix = preview ? await openAssessment(kind, url, { signal:task.signal }) : null;
      if (task.signal.aborted) return;
      if (prefix?.file) return read(prefix.file, 'auto', false, true);
      choose({ fingerprint }, address, linkSource(fingerprint, kind, url, prefix));
      if (prefix) info.insertAdjacentHTML('beforeend', local('download', '下载为本地原件（最多 32 MiB）', 'link'));
    } catch (e) {
      if (!task.signal.aborted) error.textContent = e.message;
    }
  }

  async function read(localFile, kind = 'auto', append = false, fromURL = false) {
    const previous = append && file;
    if (previous && (!localFile.size || previous.size + localFile.size > MAX_FILE_BYTES)) {
      error.textContent = '请追加非空片段，快照合计不能超过 2 GiB。已保留上一次快照。';
      return;
    }
    request?.abort();
    choose(null, null, null, append);
    if (f.part) f.part.disabled = true;
    const task = request = new AbortController();
    info.textContent = '正在本机读取…';
    const meter = fileProgress(({ text, timing }) => {
      if (!task.signal.aborted) info.textContent = [text, timing].filter(Boolean).join(' · ');
    });
    try {
      if (!append) stream = kind === 'stream-v1' ? createStreamFingerprint() : null;
      const raw = kind === 'dataset-v1' ? await datasetFile(localFile, task.signal, meter)
        : previous ? new File([previous, localFile], previous.name, { type: previous.type })
        : localFile || await fetchFile(f.kind.value, f.url.value, task.signal);
      const data = await readFile(raw, kind, { signal: task.signal, stream, meter, part: previous ? localFile : null });
      if (fromURL) data.fromURL = true;
      meter.update('正在核对转售授权');
      purchasedFile ??= purchasedFileLookup(state);
      const purchased = await purchasedFile(raw, data.fingerprint, task.signal);
      if (task.signal.aborted) return;
      choose({ fingerprint: data.fingerprint }, raw, data, append, purchased);
      if (f.part) f.part.disabled = false;
    } catch (e) {
      if (!task.signal.aborted) {
        info.textContent = '';
        error.textContent = e.message;
      }
    }
  }

  function changeSource(listingId) {
    request?.abort();
    stream = null;
    const kind = f.kind.value;
    choose();
    if (kind === 'asset' || kind === 'listing') {
      const list = kind === 'asset' ? state.assets : listings;
      picker.innerHTML = list.length ? `<select name="record" aria-label="选择数据">${list.map((a, i) =>
        `<option value="${i}">${esc(a.title)}${a.price ? ' · ' + money(a.price) : ''}</option>`).join('')}</select>` : '<small>暂无记录，请选择其他来源。</small>';
      if (!list.length) return;
      if (listingId) f.record.value = String(list.findIndex(a => a.id === listingId));
      choose(list[f.record.value]);
    } else if (kind === 'file' || kind === 'folder') {
      picker.innerHTML = `<input type="file" name="files" aria-label="选择文件" multiple ${kind === 'folder' ? 'webkitdirectory' : ''}>
        <select name="member" aria-label="选择评估范围" hidden></select>
        <small>单选 ZIP 时自动识别 dataset-v1 整包，其他 ZIP 按普通文件处理。多选后可打包整个数据集或只选一份。单份或整包最多 2 GiB，整包计入 ZIP 头和相对路径。请为加密副本预留本机空间。支持 UTF-8 文本、CSV、TSV、JSON、JSONL 和 NDJSON。</small>`;
    } else if (kind === 'stream') {
      picker.innerHTML = `<label>起始文件<input type="file" name="files"></label>
        <label>追加片段<input type="file" name="part" disabled></label>
        <small>按选择顺序追加原始字节，不插入换行。每次追加更新指纹，重新选择起始文件会重置。仅交易当前快照，最多 2 GiB。</small>`;
    } else {
      picker.innerHTML = `<input name="url" aria-label="公开链接" placeholder="https://…" maxlength="2048" autocomplete="off">
        <div class="row">${local('link', '仅传链接', 'soft')}${local('fetch', '读取', 'outline')}</div>
        <small>「仅传链接」只加密交付地址，可跳过评估。「读取」预读前 2 MiB，若已读完整则可交付原件。<br>评估时会重新读取链接。需允许跨域且无重定向。${kind === 'repo' ? '支持 GitHub 文件页和 raw 链接。' : '登录页和分享预览页请先下载。'}CSV、TSV 首行须为表头。请勿附带私密凭据。</small>`;
    }
  }

  function input() {
    if (!selected) throw new Error('请先选择数据');
    if (!form.reportValidity()) throw new Error('请核对测试币价格，最多 8 位小数');
    const asset = { ...selected, summary: f.description.value.trim() };
    if (editable()) Object.assign(asset, { title: f.title.value.trim(), level: f.level.value,
      tags: splitTags(f.tags.value) });
    const terms = { price: f.price.value ? parseCoins(f.price.value) : '', license: f.license.value, mode: f.mode.value, delivery: f.delivery.value };
    const manual = f.target.value === 'manual';
    return { source, asset, terms, scope:f.fullScan.checked ? 'full' : 'auto', includeCells: Boolean(f.includeCells?.checked), checks: new Set(findAllChecks()), model: f.model?.value, llm: f.llm?.value,
      targetId: manual ? '' : f.target.value, query: manual ? f.query.value.trim() : '' };
  }

  form.onsubmit = async e => {
    e.preventDefault();
    e.stopPropagation();
    invalidate();
    const current = version;
    analysis = new AbortController();
    const display = (r, pending = false) => {
      if (current !== version) return;
      report = r;
      results.innerHTML = reportView(r, { pending, editable: editable(), canPublish: canPublish(),
        ownListing: !restricted && !identityIssue(state) && selected.seller === state.did && selected.id, targeted: Boolean(f.target.value) });
    };
    try {
      const args = input();
      const connection = args.llm === 'user-llm' ? getConnection?.() : null;
      if (args.llm === 'user-llm' && !connection) return settings();
      if (connection) args.modelLabel = connection.modelId;
      args.signal = analysis.signal;
      args.catalog = catalog;
      if (args.checks.has('match') && f.target.value === 'manual' && !args.query) throw new Error('请填写要比对的需求');
      submit.disabled = true;
      stop.hidden = false;
      args.progress = text => {
        if (current === version) results.querySelector('[data-progress]')?.replaceChildren(text);
      };
      results.innerHTML = '<h3>评估结果</h3><p data-progress>正在准备评估…</p>';
      if (!source && (args.asset.owner === state.did || args.asset.seller === state.did) &&
          [...args.checks].some(k => k !== 'provenance')) {
        try {
          const { checkedFile, readLocal, readSecret, sellerId } = await import('./vault.js');
          const id = sellerId(state.did, args.asset.fingerprint);
          const stored = await readLocal(id);
          if (stored && current === version) {
            args.progress('正在解密并核对本机副本…');
            const fp = args.asset.fingerprint;
            const raw = await checkedFile(stored, await readSecret(id, stored), fp, args.signal);
            if (fp.startsWith('link-v1:')) args.source = linkSource(fp, 'repo', await raw.text());
            else args.source = { fingerprint:fp, file:raw, extension:raw.name.split('.').at(-1).toLowerCase() };
          }
        } catch { args.source = { note:'本机副本无法核验，请重新选择原件。' }; }
        if (current !== version) return;
      }
      const started = performance.now();
      const result = await assess(state, args, (id, texts, task) => {
        if (current !== version) throw new Error('已取消');
        return encode(id, texts, task);
      }, basic => display(basic, true), connection?.generate);
      if (result.coverage) result.coverage.seconds = (performance.now() - started) / 1000;
      display(result);
    } catch (e) {
      if (current === version) {
        error.textContent = e.message;
        results.querySelector('[data-progress]')?.replaceChildren('未完成评估。');
      }
    } finally {
      if (current === version) {
        submit.disabled = false;
        stop.hidden = true;
      }
    }
  };

  form.oninput = e => {
    if (e.target === f.llm && f.includeCells) f.includeCells.checked = false;
    if (e.target === f.url) {
      request?.abort();
      choose();
    } else invalidate();
  };
  form.onchange = e => {
    switch (e.target.name) {
      case 'llm':
        if (f.llm.value === 'user-llm' && !getConnection?.()) {
          f.llm.value = '';
          invalidate();
          settings();
        }
        return;
      case 'target': return updateTarget();
      case 'kind': return changeSource();
      case 'record': return choose((f.kind.value === 'asset' ? state.assets : listings)[f.record.value]);
      case 'files': {
        const files = [...f.files.files];
        choose();
        request?.abort();
        if (f.kind.value === 'stream') {
          f.part.disabled = true;
          if (files.length) return read(files[0], 'stream-v1');
          break;
        }
        f.member.hidden = files.length < 2;
        f.member.innerHTML = `<option value="">请选择评估范围</option><option value="dataset">整个数据集（${files.length} 份）</option>` + files.map((a, i) =>
          `<option value="${i}">${esc(a.webkitRelativePath || a.name)}</option>`).join('');
        if (files.length === 1) return read(files[0]);
        break;
      }
      case 'member':
        request?.abort();
        if (f.member.value === 'dataset') return read([...f.files.files], 'dataset-v1');
        return f.member.value === '' ? choose() : read(f.files.files[f.member.value]);
      case 'part': {
        const part = f.part.files[0];
        f.part.value = '';
        if (part && file) return read(part, 'stream-v1', true);
        break;
      }
    }
  };
  form.onclick = e => {
    const button = e.target.closest('[data-local]');
    if (!button) return;
    const { local: key, target } = button.dataset;
    error.textContent = '';
    if (key === 'link') return useLink();
    if (key === 'fetch') return useLink(true);
    if (key === 'download') return read();
    if (key === 'stop') {
      invalidate();
      results.innerHTML = '<h3>评估结果</h3><p>已停止评估。已发给模型的内容无法撤回。</p>';
      return;
    }
    if (key === 'toggle') {
      const checked = findAllChecks().length === 0;
      for (const box of f.checks) box.checked = checked;
      return invalidate();
    }
    if (key === 'advice' || key === 'tags' || key === 'summary' || key === 'quality') {
      const field = key === 'tags' ? f.tags : f.description;
      let value = key === 'tags' ? uniqueTags([...splitTags(field.value), ...report.tags]).join('、') : report.summary;
      if (key === 'advice') {
        const draft = report.advice.draft;
        value = field.value.includes(draft) ? field.value : [field.value.trim(), draft].filter(Boolean).join('\n');
        if (value.length > 500) {
          error.textContent = '附入后超过 500 字，请先缩短说明';
          return;
        }
      }
      if (key === 'tags' && splitTags(value).length > 8) {
        error.textContent = '合并后超过 8 个标签，请手动选择需要的标签';
        return;
      }
      if (key === 'quality' || (key === 'summary' && results.querySelector('[data-local=quality]')?.disabled)) {
        const q = report.quality;
        const note = `卖家自测${report.coverage?.partial ? '（部分评估）' : ''} · ${q.format} ${q.count} ${q.unit}，${q.metrics.map(m => m.label + ' ' + m.value).join('，')}`;
        const original = key === 'summary' ? report.summary : field.value.trim();
        value = original.includes(note) ? original : [original, note].filter(Boolean).join('\n');
        if (value.length > 500) {
          error.textContent = '附入后超过 500 字，请先缩短说明';
          return;
        }
      }
      version++;
      submit.disabled = false;
      stop.hidden = true;
      analysis?.abort();
      cancel();
      results.querySelector('.row small').textContent = '已修改草稿，以下为修改前的结果';
      field.value = value;
      field.focus();
      button.textContent = '已填入';
      button.disabled = true;
      return;
    }
    if (key === 'publish' && canPublish()) {
      if (!stop.hidden) invalidate();
      try {
        const { asset, terms } = input();
        if (!asset.title) {
          f.title.focus();
          throw new Error('请先填写要公开的数据名称');
        }
        if (editable() && (asset.tags.length > 8 || asset.tags.some(t => t.length > 20))) {
          f.tags.focus();
          throw new Error('最多填写 8 个标签，每个限 20 字');
        }
        publish({ asset, terms, target, file, existing: Boolean(asset.owner) });
      } catch (e) { error.textContent = e.message; }
    }
  };

  const initial = focus?.listing || (ownDemand && (responses[0] || listings.find(l => l.seller !== state.did))?.id);
  f.kind.value = initial ? 'listing' : state.assets.length ? 'asset' : 'file';
  changeSource(initial);
  if (fromResponse) f.record.disabled = true;
  // 侧栏往返只移动当前表单，不序列化本机文件、模型配置或草稿。
  return {
    pause() {
      if (!stop.hidden) stop.click();
    },
    connectionChanged() {
      if (!f.llm || f.llm.value !== 'user-llm') return;
      if (!getConnection?.()) f.llm.value = '';
      if (f.includeCells) f.includeCells.checked = false;
      invalidate();
    },
    resume(next) {
      if (state.did !== next.did || identityIssue(next) !== identityIssue(state)) return false;
      const active = focus?.demand && next.demands.find(d => d.id === focus.demand && demandOpen(next, d));
      if (focus?.demand && !active) return false;
      const available = fromResponse ? responsesFor(next, active).filter(l => l.id === focus.listing)
        : next.listings.filter(l => l.active !== false);
      // 挂单已换版或目标报价失效时重新核对，不能复用旧交易条件。
      if (focus?.listing && !available.some(l => l.id === focus.listing)) return false;
      const kind = f.kind.value;
      const records = kind === 'asset' ? next.assets : kind === 'listing' ? available : null;
      const index = records?.findIndex(a => kind === 'asset' ? a.fingerprint === selected?.fingerprint
        : a.id === selected?.id && a.revision === selected?.revision);
      if (records && selected && index < 0) return false;
      state = next;
      listings = available;
      purchasedFile = null;
      if (records && f.record) {
        selected = records[index];
        f.record.innerHTML = records.map((a, i) =>
          `<option value="${i}">${esc(a.title)}${a.price ? ' · ' + money(a.price) : ''}</option>`).join('');
        f.record.value = String(index);
      } else if (records?.length) changeSource();
      const target = f.target.value;
      while (f.target.options.length > 2) f.target.remove(2);
      for (const d of next.demands.filter(d => demandOpen(next, d))) {
        f.target.add(new Option((d.buyer === next.did ? '我的 · ' : '') + d.title, d.id));
      }
      f.target.value = target;
      if (target && !f.target.value) {
        f.target.value = '';
        invalidate();
      }
      updateTarget();
      return true;
    },
    dispose() { analysis?.abort(); request?.abort(); version++; cancel(); },
  };
}
