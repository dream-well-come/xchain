import { exportPurchase } from './wallet-recovery.js';
import { downloadResend } from './resend.js';
import { submitBackup } from './backup-dialog.js';
import { render, browseRows, showNotices, statusOf, settlementHint, automaticButtons } from './views.js';
import { automaticTransfers } from './automatic.js';
import { chatUI } from './chat-ui.js';
import { createNotifications } from './notifications.js';
import { isConfirmed } from './trade.js';
import { dialog } from './dialogs.js';
import { marketCoins, parseCoins } from './coins.js';
import { action, esc, coinHint, walletIdentity } from './ui.js';
import { available, directTags, recentTags, semanticTags, tagLibrary } from './tags.js';
import { tagKey, splitTags, uniqueTags } from './tag-names.js';
import { autoMatch, languageModels, models, semanticMatch, candidates } from './match.js';
import { configureModel, destination } from './model-settings.js';
import { checkQuote, demandOpen, fits, fitsAsset, identityIssue, localFeedback } from './community.js';
import { mountSourcePicker, reviewSource, applyReview } from './publish-source.js';
import { fileProgress } from './file-progress.js';
import { updateSample, showSample } from './sample-view.js';

export function mountCommunity(root, service, { switchDemoIdentity, matcher, readSummarySource, saveLocalFile, transfer, automaticHost, chatPost, receiveDraft, catalog = [], ai = true, workspace } = {}) {
  root.classList.add('ds');
  root.innerHTML = '<div class="page"></div><dialog aria-labelledby="dialog-title"></dialog><output role="status"></output>';
  const page = root.querySelector('.page');
  const modal = root.querySelector('dialog');
  const toast = root.querySelector('output');
  const demo = Boolean(switchDemoIdentity);
  const filters = { tab: workspace?.startTab() ?? 'plaza', owner: 'all', selected: [], query: '', model: ai ? 'auto' : null };
  if (!['plaza', 'demands', 'assess', 'trades'].includes(filters.tab)) filters.tab = 'plaza';
  workspace?.show(filters.tab);
  const parents = [];
  const notifications = createNotifications();
  let counts, latest, polling = false;
  let state, timer, encoder, busy = false, draftVersion = 0, searchVersion = 0;
  let assessment, searchRequest, connection, pendingRoute, tagVersion = 0;
  const chat = chatPost && chatUI(root,chatPost,message);
  const automatic = automaticHost && automaticTransfers(automaticHost,job => {
    for (const el of page.querySelectorAll('[data-auto-transfer]')) {
      if (el.dataset.autoTransfer !== job.id) continue;
      if (el.dataset.stage !== job.stage) el.closest('.trade').querySelector('[data-auto-buttons]').innerHTML = automaticButtons(job);
      el.dataset.stage = job.stage;
      el.textContent = job.text;
    }
  });
  function syncPeers(snapshot) {
    chat?.sync(snapshot);
    automatic?.sync(snapshot,service).catch(() => message('未能自动传输，请在交易中核对订单。'));
  }
  function disconnect() {
    chat?.sync(null);
    automatic?.stop();
  }

  function settings() {
    if (!ai || modal.open) return;
    configureModel(modal, connection, value => {
      connection = value;
      const selector = page.querySelector('.workspace [name=llm]');
      if (selector) {
        selector.value = value ? 'user-llm' : '';
        selector.dispatchEvent(new Event('input', { bubbles: true }));
        if (!value && filters.model === 'user-llm') filters.model = 'auto';
        const back = filters.focus?.back;
        if (back?.model === 'user-llm') resetSearchMode(back, value ? 'user-llm' : 'auto');
      } else {
        setSearchMode(value ? 'user-llm' : 'auto');
      }
      message(value ? '已选用 ' + value.modelId + '，仅本页有效' : '已清除大模型配置');
    });
  }

  // 更换服务时清除旧结果和资产引用。完整资产说明仅在选取资产后发送。
  function resetSearchMode(target, model) {
    Object.assign(target, { model, asset: null, notice: '', ranking: null, scores: null, explanations: null, page: 0 });
  }

  function setSearchMode(model) {
    searchVersion++;
    searchRequest?.abort();
    encoder?.cancel();
    resetSearchMode(filters, model);
    reorder();
  }

  async function encode(model, texts, task) {
    if (!encoder) {
      const { createEncoder } = await import('./ai.js');
      encoder ??= createEncoder();
    }
    return encoder(model, texts, task);
  }

  function message(text) {
    clearTimeout(timer);
    toast.textContent = text;
    timer = setTimeout(() => { toast.textContent = ''; }, 4200);
  }

  let expiryTimer;
  function paint(opened = false) {
    page.innerHTML = render(state, filters, demo, Boolean(matcher));
    chat?.sync(state);
    if (opened) counts = notifications(state, { trades: filters.tab === 'trades' });
    showNotices(page, filters.tab, counts);
    scheduleExpiry();
  }

  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    if (!['plaza', 'demands'].includes(filters.tab)) return;
    const now = Date.now();
    const demand = filters.tab === 'demands';
    const rows = demand ? state.demands : state.listings;
    let delay = Infinity;
    for (const item of rows) {
      const until = demand ? item.expiresAt : item.promotedUntil;
      if (until > now) delay = Math.min(delay, until - now);
    }
    if (Number.isFinite(delay)) expiryTimer = setTimeout(() => {
      if (busy || !page.isConnected) return;
      counts = notifications(latest);
      refreshRows();
      showNotices(page, filters.tab, counts);
      if (modal.open) refreshDialog();
    }, Math.min(delay, 2147483647));
  }

  // 到期自动移除优先展示，保留用户尚未提交的搜索词。
  function reorder() {
    const input = page.querySelector('[name=q]');
    if (!input || busy || !['plaza', 'demands'].includes(filters.tab)) return;
    const focused = document.activeElement === input;
    paint();
    const next = page.querySelector('[name=q]');
    next.value = input.value;
    if (focused) {
      next.focus({ preventScroll: true });
      next.setSelectionRange(input.selectionStart, input.selectionEnd);
    }
  }

  function filterTags(selected) {
    const added = selected.filter(t => !filters.selected.includes(t));
    if (added.length) recentTags(state.did, added.reverse());
    filters.selected = selected;
    filters.page = 0;
    paint();
  }

  async function moreTags(button) {
    const { openTags } = await import('./tag-picker.js');
    if (!modal.open && page.contains(button)) openTags(modal, browseRows(state, filters), filters, state.did, encode, filterTags);
  }

  async function suggestTags(form, synonym) {
    const { elements: f } = form;
    const tags = splitTags(f.tags.value);
    const original = synonym && tags.at(-1);
    const title = f.title?.value || form.draft?.asset.title || '';
    const out = form.querySelector('.suggestions');
    const version = ++tagVersion;
    const model = filters.model;
    const current = () => version === tagVersion && modal.open && modal.contains(out);
    const show = (names, status = '') => {
      if (!current()) return;
      const choices = names.filter(name => !tags.some(t => tagKey(t) === tagKey(name)));
      const label = original ? '点击替换「' + original + '」' : '点击添加';
      out.innerHTML = (choices.length ? '<small>' + esc(label) + '</small>' +
        choices.map(t => action(synonym ? 'replace-tag' : 'add-tag', t, esc(t), 'soft')).join('') : '') +
        (status || !choices.length ? '<small class="tag-status">' + esc(status || '暂无新建议，可自行填写。') + '</small>' : '');
    };
    if (synonym && !original) return show([], '请先输入标签，将为最后一个标签查找近义词。');
    out.textContent = '正在本机匹配…';
    try {
      if (synonym) {
        const choices = tagLibrary(state).filter(t => !tags.some(name => tagKey(name) === t.key));
        const ranked = await semanticTags(choices, original, model, texts => encode(model, texts, 'search'));
        return show(ranked.map(t => t.name));
      }
      // 标签只匹配用户当前填写的公开字段，无需挂载数据评估或读取原件。
      const { redact, sensitiveField } = await import('./summary.js');
      if (!current()) return;
      const library = tagLibrary(state).filter(({ name }) =>
        name.length <= 20 && redact(name) === name && !sensitiveField.test(name));
      const topic = redact([title, f.summary.value].join(' ')).replaceAll('***', ' ');
      const names = directTags(library, topic).map(t => t.name).slice(0, 5);
      if (!Object.hasOwn(models, model)) return show(names);
      show(names, '正在本机补充语义建议…');
      try {
        const more = await semanticTags(library, topic, model, texts => encode(model, texts, 'search'));
        show([...new Set([...names, ...more.map(t => t.name)])].slice(0, 5));
      } catch { show(names, '模型不可用，已保留关键词建议。'); }
    } catch { show([], '推荐不可用，可手动填写。'); }
  }

  function acceptTag(form, name, replace) {
    const field = form.elements.tags;
    const tags = splitTags(field.value);
    if (replace) tags.pop();
    const next = uniqueTags([...tags, name]);
    const out = form.querySelector('.suggestions');
    if (next.length > 8) {
      out.textContent = '最多填写 8 个标签。';
      return;
    }
    field.value = next.join('、');
    tagVersion++;
    out.querySelector('.tag-status')?.remove();
    if (replace) out.replaceChildren();
    else {
      out.querySelectorAll('button').forEach(b => { if (b.dataset.id === name) b.remove(); });
      if (!out.querySelector('button')) out.replaceChildren();
    }
  }

  function showPublish(draft) {
    const issue = identityIssue(state);
    if (issue) return message(issue);
    modal.innerHTML = dialog(state, 'list', '', '', filters.model, draft);
    const form = modal.querySelector('form');
    for (const [key, value] of Object.entries(draft.terms)) {
      form.elements[key].value = key === 'price' && value ? marketCoins(value) : value;
    }
    form.draft = { ...draft, checkedDid: state.did };
    const backup = form.querySelector('[data-backup-zip]');
    if (backup) {
      const url = URL.createObjectURL(draft.file);
      backup.href = url;
      modal.addEventListener('close', () => URL.revokeObjectURL(url), { once: true });
    }
    modal.showModal();
    if (draft.sampleRate) {
      form.elements.sampleRate.value = draft.sampleRate;
      form.querySelector('[data-sample]').checked = true;
      updateSample(form.elements.sampleRate, state.did);
    }
  }

  function disposeAssessment() {
    assessment?.dispose();
    assessment = null;
  }

  function navigate(tab, replace = false) {
    disposeAssessment();
    if (!['plaza', 'demands', 'assess', 'trades'].includes(tab)) tab = 'plaza';
    workspace?.show(tab, replace);
    filters.owner = 'all';
    filters.sort = 'default';
    searchVersion++;
    searchRequest?.abort();
    encoder?.cancel();
    Object.assign(filters, { tab, selected: [], page: 0, query: '', ranking: null, scores: null, explanations: null, asset: null, notice: '', focus: null });
  }

  async function search(query, asset = null, owner) {
    // 先显示普通匹配，增强任务不会占用交易或导航的锁。
    const { model } = filters;
    if (model === 'user-llm' && !connection) return settings();
    const current = ++searchVersion;
    searchRequest?.abort();
    encoder?.cancel();
    // 切换发布者保留未提交的搜索词，退出资产匹配时清除资产标题。
    const refresh = owner && !filters.asset ? reorder : paint;
    if (owner) filters.owner = owner;
    if (asset) filters.owner = 'others';
    Object.assign(filters, { query, asset, page: 0, ranking: null, scores: null, explanations: null, notice: '' });
    refresh();
    if (!model || !query) return;
    if (owner && (model === 'custom' || Object.hasOwn(languageModels, model))) {
      filters.notice = '已按关键词筛选，重新提交搜索可匹配当前范围。';
      page.querySelector('.search-status').textContent = filters.notice;
      return;
    }
    filters.notice = '已显示关键词结果，正在匹配…';
    page.querySelector('.search-status').textContent = filters.notice;
    try {
      let items = available(state, filters.tab, filters.owner);
      if (asset && filters.tab === 'demands') items = items.filter(d => fitsAsset(d, asset));
      let ids, scores = null, explanations, reviewed, info = '';
      if (Object.hasOwn(languageModels, model)) {
        const task = searchRequest = new AbortController();
        const { rankMarket } = await import('./llm.js');
        if (current !== searchVersion) return;
        ({ ids, explanations, reviewed } = await rankMarket(items, query, asset, filters.tab, model, task.signal,
          model === 'user-llm' ? connection.generate : undefined));
      } else if (model === 'auto') {
        const { model: chosen, ranked } = await autoMatch(items, query, asset, encode, state.vectorModels ?? []);
        ids = ranked.map(r => r.id);
        scores = new Map(ranked.map(r => [r.id, r.score]));
        info = chosen ? '自动匹配 · 关键词与 ' + models[chosen].label : '自动匹配 · 关键词与金额筛选';
      } else if (model === 'custom') {
        const { items: eligible, text } = candidates(items, query, asset);
        const records = eligible.map(({ id, title, summary, tags, price, budget }) =>
          ({ id, title, summary, tags: [...(tags ?? [])], price, budget }));
        const allowed = new Set(eligible.map(i => i.id));
        ids = text ? (await matcher(records, query)).filter(id => allowed.has(id)) : [...allowed];
      } else {
        const ranked = await semanticMatch(items, query, texts => encode(model, texts, 'search'), { ...models[model], asset });
        scores = new Map(ranked.map(r => [r.id, r.score]));
        ids = ranked.map(r => r.id);
      }
      if (current !== searchVersion) return;
      filters.ranking = new Map(ids.map((id, i) => [id, i]));
      filters.scores = scores;
      filters.explanations = explanations;
      filters.notice = explanations ? '已用大模型比较前 ' + reviewed + ' 个候选。仅依据公开说明，请核实关键条件。' : info;
    } catch {
      if (current !== searchVersion) return;
      if (model === 'auto') filters.notice = '自动匹配 · 语义模型不可用，本次采用关键词结果。';
      else if (model === 'user-llm') filters.notice = '大模型请求失败或回复无效，已保留关键词结果。可在大模型设置中测试连接。';
      else {
        filters.model = '';
        filters.notice = '增强匹配不可用，已切换到关键词搜索。';
      }
    }
    refresh();
  }

  function selectedAsset() {
    const key = modal.querySelector('[name=fingerprint]').value;
    return state.assets.find(a => a.owner === state.did && a.fingerprint === key);
  }

  function resetDraft() {
    draftVersion++;
    modal.querySelector('.summary-status').textContent = '';
    modal.querySelector('.draft').hidden = true;
    modal.querySelector('.draft p').textContent = '';
  }

  async function generateSummary() {
    const { file, asset } = modal.querySelector('form').draft;
    const select = modal.querySelector('.model');
    const model = select?.value;
    const source = modal.querySelector('.source');
    const status = modal.querySelector('.summary-status');
    resetDraft();
    const current = draftVersion;
    const stale = () => current !== draftVersion || !modal.open || !modal.contains(status);
    status.textContent = '正在本机提取摘要…';
    try {
      if (!source.value.trim() && !asset.fingerprint.startsWith('link-v1:')) {
        const text = /[.](txt|md|csv|tsv|json|jsonl|ndjson|log)$/i.test(file.name)
          ? (await file.slice(0, 48000).text()).slice(0, 12000)
          : await readSummarySource?.(asset.fingerprint);
        if (stale()) return;
        source.value = text ?? '';
      }
      const { summarize } = await import('./summary.js');
      if (stale()) return;
      const input = { title: modal.querySelector('[name=title]').value, tags: splitTags(modal.querySelector('[name=tags]').value), text: source.value };
      let draft = await summarize(input);
      let label = '基础摘录';
      if (model) {
        try {
          draft = await summarize(input, texts => encode(model, texts, 'summary'));
          label = models[model].label;
        } catch {
          if (stale()) return;
          select.value = '';
          label = 'AI 不可用，已改用基础摘录';
        }
      }
      if (stale()) return;
      modal.querySelector('.draft p').textContent = draft;
      modal.querySelector('.draft').hidden = false;
      status.textContent = '摘要草稿 · ' + label;
    } catch {
      if (!stale()) status.textContent = '无法生成草稿，请补充素材或手动填写公开摘要。';
    }
  }

  function viewState(snapshot) {
    const canChat = Boolean(chat && Array.isArray(snapshot.chatInvites) && !snapshot.chain?.guest && !identityIssue(snapshot));
    return { ...snapshot, canChat, automatic: snapshot.automaticTransfer && snapshot.chain && automatic,
      workspace: Boolean(workspace?.embedded), canTransfer: Boolean(transfer), get modelDestination() { return destination(connection); } };
  }

  // 待确认的挂单只记交易号和目标需求。确认后恢复响应草稿，始终由卖家点击提交。
  let targets = new Map();
  function saveTargets() {
    try { sessionStorage.setItem('ds:targets:' + state.did, JSON.stringify([...targets])); } catch {}
  }

  // 保留原生选择器的键盘和读屏行为，用可换行文字展示当前选项。
  function showOffer(select) {
    select.previousElementSibling.textContent = select.selectedOptions[0]?.textContent ?? '';
  }

  function continueOffer(target, listing) {
    const demand = state.demands.find(d => d.id === target);
    if (!demand || !demandOpen(state, demand) || !listing || listing.seller !== state.did || !fits(demand, listing, state.chain, state.did)) {
      return message('暂不能响应这条需求，请核对当前需求和挂单条件。');
    }
    openDialog('respond', demand.id);
    const select = modal.querySelector('[name=listingId]');
    if (!select || ![...select.options].some(o => o.value === listing.id)) {
      modal.close();
      return message('挂单已发布，请在需求广场核对响应。');
    }
    select.value = listing.id;
    showOffer(select);
  }

  function resumeOffer() {
    if (!targets.size || identityIssue(state) || filters.tab !== 'plaza' || modal.open || document.hidden ||
        page.querySelector('[name=q]')?.value || page.querySelector('input:focus,select:focus')) return;
    for (const [txId, target] of targets) {
      const listing = state.listings.find(l => l.id === txId && l.seller === state.did);
      if (!listing && state.demands.some(d => d.id === target && demandOpen(state, d))) continue;
      targets.delete(txId);
      saveTargets();
      if (listing) return continueOffer(target, listing);
    }
  }

  // 只读窗口随快照更新。表单草稿、传输连接拥有各自的生命周期。
  function refreshDialog() {
    const form = modal.firstElementChild;
    const id = form?.dataset.waitFor;
    if (id) {
      const trade = state.trades.find(t => t.id === id);
      const label = form.querySelector('.transfer-status');
      if (form.updateFunding) {
        form.updateFunding(trade);
        if (!trade || trade.status === 'ordered') return;
      }
      if (!label || !trade) return;
      if (isConfirmed(trade)) {
        const payload = trade.delivery === 'link' ? '链接' : trade.delivery === 'result' ? '结果' : '原件';
        label.textContent = '领取交易已确认，货款已结清。请返回交易核验' + payload + '。';
      } else if (trade.status !== 'ordered') {
        const hint = settlementHint(trade, state.chain);
        label.textContent = statusOf(trade) + '。' + (hint || '请返回交易查看') + '。';
      } else if (trade.resultFingerprint) label.textContent = '结果已准备，请返回交易继续。';
    }
    if (!form?.live) return;
    const { type, key, markup } = form.live;
    if (type === 'trade' && !state.trades.some(t => t.id === key)) return modal.close();
    const next = dialog(state, type, key);
    if (next === markup) return;
    const top = modal.scrollTop;
    modal.innerHTML = next;
    // 新块到达时保留本机核验进度和结果，订单状态与其他操作仍按新快照显示。
    for (const old of form.querySelectorAll('[data-action=inspectCopy],[data-action=refundTicket],[data-action=resendCipher],[data-action=savePurchase],[data-action=saveCipher]')) {
      const current = modal.querySelector('[data-action=' + old.dataset.action + ']');
      if (!current) continue;
      current.nextElementSibling.replaceWith(old.nextElementSibling);
      current.replaceWith(old);
    }
    modal.firstElementChild.live = { type, key, markup: next };
    modal.scrollTop = top;
    markViewed(type, key);
  }

  // 自动更新不重建搜索区，不重复调用模型，不把新到的消息标记为已读。
  function refreshRows() {
    const main = page.querySelector('main');
    if (!main) return;
    const fresh = document.createElement('template');
    fresh.innerHTML = render(state, filters, demo, Boolean(matcher));
    const content = fresh.content.querySelector('main');
    const balance = page.querySelector('[data-wallet-connect]');
    const updated = fresh.content.querySelector('[data-wallet-connect]');
    if (balance && updated && balance.innerHTML !== updated.innerHTML) balance.replaceChildren(...updated.childNodes);
    const inbox = page.querySelector('[data-chat-inbox]');
    const nextInbox = fresh.content.querySelector('[data-chat-inbox]');
    if (inbox && !nextInbox) inbox.remove();
    if (!inbox && nextInbox) {
      page.querySelector('[data-action=refresh]')?.before(nextInbox);
      chat?.sync(state);
    }
    if (filters.tab === 'assess') return;
    const hero = main.querySelector('.hero');
    const focus = document.activeElement;
    if (hero) {
      const marker = content.querySelector('.hero');
      const nodes = [...content.children];
      for (const el of [...main.children]) if (el !== hero) el.remove();
      hero.before(...nodes.slice(0, nodes.indexOf(marker)));
      hero.after(...nodes.slice(nodes.indexOf(marker) + 1));
    } else main.replaceChildren(...content.children);
    if (focus?.name === 'sort' && !focus.isConnected) main.querySelector('[name=sort]')?.focus({ preventScroll: true });
    if (filters.ranking && filters.query) {
      const hint = page.querySelector('.search-status');
      if (hint) hint.textContent = '已更新社区记录，重新提交可匹配新增内容。';
    }
    scheduleExpiry();
  }

  let pollTimer, failures = 0, version = 0;
  const listeners = new AbortController();
  workspace?.listen(switchSection, { signal: listeners.signal });
  function schedulePoll() {
    if (!service.poll) return;
    clearTimeout(pollTimer);
    if (!page.isConnected) return listeners.abort();
    if ((document.hidden && !state?.automatic && !state?.canChat) || !navigator.onLine) return;
    const waiting = targets.size || state?.pendingRecords?.length || modal.querySelector('[data-wait-for]') ||
      state?.trades.some(t => (t.seller === state.did || t.buyer === state.did) &&
        (['pending', 'locked', 'claimPending', 'refundPending'].includes(t.status) ||
        (state.automatic && t.status === 'ordered' && !t.prepared && !t.cloudStatus && !t.fundingPending)));
    // 团队链直连协商时，信令请求也会逐次查链。让后台刷新让出队列，仍定期核对身份和订单。
    const delay = failures ? Math.min(60000, 3000 * 2 ** failures) :
      state?.chain?.team && automatic?.connecting ? 10000 :
      waiting ? 2500 : ['trades', 'demands'].includes(filters.tab) ? 5000 : 10000;
    pollTimer = setTimeout(checkNotices, delay);
  }

  async function checkNotices() {
    clearTimeout(pollTimer);
    if (polling) return;
    const start = version;
    const background = () => document.hidden || (modal.open && !modal.firstElementChild?.live && !modal.querySelector('[data-wait-for]'));
    const ready = () => start === version && page.isConnected && navigator.onLine && !busy &&
      (!background() || state?.automatic || state?.canChat);
    if (!ready()) return schedulePoll();
    if (!page.querySelector('main')) return load();
    polling = true;
    try {
      const settling = modal.querySelector('[data-wait-for]');
      const next = await service.poll(state?.chain?.team && (automatic?.pending || settling) ? AbortSignal.timeout(20000) : undefined);
      if (!ready()) return;
      if (next.did !== state.did) {
        disconnect();
        if (modal.open) modal.close();
        return load();
      }
      const snapshot = viewState(next);
      syncPeers(snapshot);
      if (background()) { failures = 0; return; }
      const changed = JSON.stringify(latest) !== JSON.stringify(next);
      latest = next;
      state = snapshot;
      counts = notifications(next);
      if (changed) {
        const height = page.querySelector('.session small');
        if (height && next.chain) height.textContent = (next.chain.isolated ? '隔离测试链' : next.chain.team ? '团队测试链' : 'xctest2') + ' #' + next.chain.height;
        refreshRows();
      }
      showNotices(page, filters.tab, counts);
      if (modal.open) refreshDialog();
      else resumeOffer();
      failures = 0;
    } catch {
      if (ready() && ++failures === 2) message('暂时无法同步，保留上次记录，稍后自动重试。');
    } finally {
      polling = false;
      schedulePoll();
    }
  }

  if (service.poll) {
    const options = { signal: listeners.signal };
    document.addEventListener('visibilitychange', checkNotices, options);
    window.addEventListener('focus', checkNotices, options);
    window.addEventListener('online', checkNotices, options);
    window.addEventListener('offline',disconnect,options);
    window.addEventListener('pagehide',disconnect,options);
    window.addEventListener('pageshow',e => { if (e.persisted) checkNotices(); },options);
    listeners.signal.addEventListener('abort',disconnect);
  }

  async function retryRecord(txId) {
    busy = true;
    try {
      await service.execute({ type: 'retryRecord', actor: state.did, txId });
      message('已重新提交，等待确认。');
      await load();
    } catch (error) {
      message(error.message);
    } finally {
      busy = false;
    }
  }
  async function load() {
    version++;
    searchVersion++;
    searchRequest?.abort();
    parents.length = 0;
    filters.notice = '';
    busy = true;
    page.inert = true;
    try {
      const next = await service.read();
      if (state && state.did !== next.did) {
        navigate(filters.tab);
        connection = null;
        if (filters.model === 'user-llm') filters.model = 'auto';
      }
      if (state?.did !== next.did) {
        targets = new Map();
        try { targets = new Map(JSON.parse(sessionStorage.getItem('ds:targets:' + next.did) || '[]')); } catch {}
      }
      latest = next;
      state = viewState(next);
      syncPeers(state);
      failures = 0;
      const retained = assessment?.resume(state) && page.querySelector('.assessment');
      if (!retained) disposeAssessment();
      paint(true);
      if (filters.tab === 'assess') {
        const slot = page.querySelector('.assessment');
        if (retained) slot.replaceWith(retained);
        else {
          const { mountAssessment } = await import('./assessment-page.js');
          assessment = mountAssessment(slot, state, {
            model: filters.model, catalog, focus: filters.focus, encode, cancel: () => encoder?.cancel(), publish: showPublish,
            getConnection: () => connection, settings,
          });
        }
      }
      if (receiveDraft) {
        const receive = receiveDraft;
        receiveDraft = null;
        const progress = document.createElement('p');
        progress.className = 'notice';
        progress.textContent = '正在本机接收并核对工具草稿…';
        page.prepend(progress);
        try {
          const draft = await receive(state);
          progress.remove();
          showPublish(draft);
        } catch (error) {
          progress.textContent = error.message;
        }
      }
      resumeOffer();
    } catch (error) {
      failures++;
      disposeAssessment();
      page.innerHTML = `<div class="empty">加载失败，${esc(error.message)} <button data-action="refresh" class="link">重新加载</button></div>`;
    } finally {
      page.inert = false;
      busy = false;
      schedulePoll();
      if (pendingRoute) {
        const next = pendingRoute;
        pendingRoute = null;
        queueMicrotask(() => switchSection(...next));
      }
    }
  }

  async function execute(form) {
    if (state.chain?.guest && service.connect) {
      // Keep the selected file or one-time MindPack message port in this document.
      // Review and submit again as the newly authorized DID.
      return service.connect(async () => {
        await load();
        if (!modal.contains(form)) return;
        const notice = form.querySelector('.error');
        if (state.chain?.guest) {
          notice.textContent = '暂未同步登录身份，草稿已保留。请核对钱包连接。';
          return;
        }
        const identity = form.querySelector('.wallet-identity');
        if (identity) identity.outerHTML = walletIdentity(state);
        const owner = form.querySelector('[data-handoff-owner]');
        if (owner) owner.textContent = state.did;
        if (form.dataset.type === 'list' && form.draft?.file) {
          const previous = form.draft;
          const submit = form.querySelector('footer .primary');
          submit.disabled = true;
          notice.textContent = '正在核对当前身份的发布授权…';
          try {
            const checked = await reviewSource(state, previous);
            if (!modal.contains(form) || form.draft !== previous) return;
            applyReview(form, checked);
            if (checked.blocked) {
              notice.textContent = '此身份没有转售许可，请核对上游授权。';
              return;
            }
          } catch (error) {
            notice.textContent = error.message;
            return;
          }
        }
        notice.textContent = '已连接钱包。请核对内容并再次确认提交。';
      });
    }
    const data = new FormData(form);
    const input = { ...Object.fromEntries(data), type: form.dataset.type, actor: state.did };
    const listing = input.type === 'list' || input.type === 'editListing';
    const editing = input.type === 'editListing' || input.type === 'editDemand';
    for (const key of ['listingRevision', 'demandRevision']) if (data.has(key)) input[key] = Number(data.get(key));
    if (input.type === 'demand' || input.type === 'editDemand') {
      input.tags = splitTags(input.tags);
      input.deliveries = data.getAll('deliveries');
      // 日期控件仅显示到分钟。只改其他字段时保留原截止时间的秒和毫秒。
      const deadline = form.elements.expiresAt;
      input.expiresAt = editing && deadline.value === deadline.defaultValue
        ? Number(deadline.dataset.original) : Date.parse(input.expiresAt);
    }
    if (listing) {
      input.listingTags = splitTags(input.tags);
      delete input.tags;
    }
    if (input.type === 'promote') input.durationMs = Number(input.durationMs);
    if (input.type === 'review') {
      input.score = Number(input.score);
      if (input.productScore) input.productScore = Number(input.productScore);
      else delete input.productScore;
    }
    busy = true;
    const error = form.querySelector('.error');
    error.textContent = '';
    const pending = document.createElement('p');
    pending.setAttribute('role', 'status');
    const meter = fileProgress(({ text, timing }) => {
      pending.textContent = [text, timing].filter(Boolean).join(' · ');
    });
    form.inert = true;
    try {
      // 只有用户填写的金额需要换算。下单、响应和推广携带的是已确认的整数报价。
      for (const field of form.querySelectorAll('[data-coin-input]')) {
        if (field.required || input[field.name] !== '') input[field.name] = parseCoins(input[field.name]);
      }
      const draft = form.draft;
      if (input.type === 'list') {
        const source = draft?.file || (draft?.existing && selectedAsset());
        if (!source || draft.asset.fingerprint !== input.fingerprint || draft.checkedDid !== state.did || draft.blocked) {
          throw new Error('请先选择数据来源并核对发布授权');
        }
      }
      if (draft?.importTxId) input.importTxId = draft.importTxId;
      if (draft?.file || form.elements.buyerFile?.files.length) {
        pending.textContent = '正在本机核对文件指纹，请保持页面打开…';
        error.before(pending);
      }
      if (input.type === 'offer') {
        // 只提交打开弹窗时展示的价格和版本，后端再与最新内容核对。
        const option = form.elements.listingId.selectedOptions[0];
        if (!option) throw new Error('挂单已失效，请返回重新选择。');
        input.price = option.dataset.price;
        if (Number(option.dataset.revision)) input.listingRevision = Number(option.dataset.revision);
      }
      let saveInput;
      if (input.type === 'buy' && form.elements.buyerFile) {
        const { prepareInput } = await import('./delivery.js');
        input.buyerFile = form.elements.buyerFile?.files[0];
        saveInput = await prepareInput(input, state.listings.find(l => l.id === input.listingId), meter);
        if (saveInput) meter.update('正在提交订单');
      }
      if (listing) {
        const original = Number(form.elements.sampleRate.defaultValue);
        if (input.sampleRate == null) {
          if (original) input.sample = null;
        } else if (Number(input.sampleRate) !== original) {
          const preview = form.publicPreview;
          if (!preview || preview.fingerprint !== input.fingerprint || preview.sample.rate !== Number(input.sampleRate)) {
            throw new Error('请先在本机生成并核对本次公开样本');
          }
          input.sample = preview.sample;
        }
        delete input.sampleRate;
        checkQuote(state.chain, input.price);
      }
      const target = draft?.target || form.dataset.demand;
      const known = target && new Set(state.listings.map(l => l.id));
      if (target) {
        const demand = state.demands.find(d => d.id === target);
        if (!demand || !demandOpen(state, demand) || !fits(demand, { seller: state.did, ...input }, state.chain, state.did)) {
          throw new Error('当前条件无法响应目标需求，请核对期限、预算、费用、授权和交付方式，或返回单独发布。');
        }
      }
      if (draft?.file) {
        if (draft.handoff && (await service.read()).did !== input.actor) throw new Error('发布身份已变化，请重新交接');
        const { fingerprint } = draft.asset;
        const { title, tags, level } = draft.fromPicker
          ? { title: input.title, tags: input.listingTags, level: form.querySelector('[data-source-level]').value }
          : draft.asset;
        const metadata = { type: 'asset', actor: state.did, fingerprint, title, tags, level, summary: input.summary };
        pending.textContent = '正在核对原件并保存本机加密副本，请保持页面打开…';
        await saveLocalFile?.(draft.file, fingerprint, state.did, undefined, undefined, meter);
        meter.update(draft.importTxId ? '正在核对已上链挂单' : '正在提交挂单');
        if (!draft.existing) {
          await service.execute(metadata);
          draft.existing = true;
          if (draft.fromPicker) form.querySelector('[data-source-level]').disabled = true;
        }
      }
      const receipt = await service.execute(input);
      draft?.handoff?.finish(receipt);
      const feedback = receipt.status === 'saved' && localFeedback(state, input.type);
      const notices = {
        ordered: state.automatic ? '订单已创建，双方在线后自动传输。请在「我的交易」核验后再付款。' : '订单已创建，请双方在「我的交易」连接并传输文件。',
        delivered: demo ? '已模拟交付，未传输真实数据' : '交付已确认',
        saved: feedback ? feedback + '已由社区保存 · 链下记录 ' + receipt.recordId.slice(0, 10) + '…' :
          editing ? '修改已保存' : listing ? '挂单已发布' : input.type === 'offer' ? '已提交响应，等待买家确认' : '需求已发布',
        withdrawn: '挂单已撤销',
        pending: input.type === 'promote' ? '推广付款待确认，请稍后刷新核对' : '已提交，等待链上确认',
        promoted: '推广已生效，符合条件的挂单在综合排序中优先展示',
        approvalRequired: '等待主人在手机上再签',
        confirmed: state.chain ? 'xctest2 测试链已确认' : demo ? '本地演示已记录，未发送真实交易' : '已确认',
      };
      if (saveInput && receipt.status === 'ordered') {
        pending.textContent = '订单已创建，正在本机加密保存附件。文件尚未发送。';
        try { await saveInput(receipt.orderId); }
        catch { notices.ordered = '订单已创建，附件未能保存。发送时请重新选择同一文件。'; }
      }
      parents.length = 0;
      modal.close();
      message(notices[receipt.status] || '请刷新核对交易状态');
      if (editing || input.type === 'withdraw') Object.assign(filters, { ranking: null, scores: null, explanations: null });
      if (receipt.status === 'promoted' && (!filters.sort || filters.sort === 'default')) filters.page = 0;
      if (input.type === 'buy') navigate('trades', true);
      if (input.type === 'list') {
        navigate('plaza', true);
        if (target && receipt.status === 'pending' && receipt.txId) {
          targets.set(receipt.txId, target);
          saveTargets();
        }
      }
      if (input.type === 'demand') navigate('demands');
      await load();
      if (target && ['saved','confirmed'].includes(receipt.status) && !modal.open) {
        const added = state.listings.filter(l => (receipt.listingId ? l.id === receipt.listingId : l.id === receipt.txId || !known.has(l.id)) &&
          l.seller === input.actor && l.fingerprint === input.fingerprint &&
          l.summary === input.summary.trim() && l.active !== false && l.sample?.rate === input.sample?.rate &&
          ['price', 'delivery', 'mode', 'license'].every(k => l[k] === input[k]));
        continueOffer(target, added.length === 1 && added[0]);
      }
    } catch (e) {
      error.textContent = e.message;
    } finally {
      pending.remove();
      form.inert = false;
      busy = false;
    }
  }

  function openDialog(type, id, demand, button) {
    if (modal.open) parents.push({ form: modal.firstElementChild, top: modal.scrollTop, button });
    const markup = dialog(state, type, id, demand, filters.model);
    modal.innerHTML = markup;
    if (type === 'list') {
      if (demand) modal.firstElementChild.dataset.demand = demand;
      if (modal.querySelector('[data-source-picker]')) {
        mountSourcePicker(modal.firstElementChild, () => state, resetDraft);
      }
    }
    if (['details', 'trade', 'reputation'].includes(type) ||
        (type === 'respond' && state.demands.some(d => d.id === id && d.buyer === state.did))) {
      modal.firstElementChild.live = { type, key: id, markup };
    }
    if (!modal.open) modal.showModal();
    else modal.querySelector('.close').focus();
    modal.scrollTop = 0;
    markViewed(type, id);
  }

  function markViewed(type, id) {
    if ((type === 'respond' && counts.byDemand.has(id)) || (type === 'trade' && counts.unreadOrders.has(id))) {
      counts = notifications(latest, type === 'respond' ? { demandId: id } : { tradeId: id });
      showNotices(page, filters.tab, counts);
    }
  }

  function dismiss() {
    modal.firstElementChild?.cancelBackup?.();
    const parent = parents.pop();
    if (!parent) return modal.close();
    modal.replaceChildren(parent.form);
    parent.button.focus({ preventScroll: true });
    modal.scrollTop = parent.top;
    refreshDialog();
  }

  async function returnFromAssessment() {
    const { back, listing, demand, scroll, modalScroll } = filters.focus;
    navigate(back.tab, true);
    Object.assign(filters, back);
    if (filters.model === 'user-llm' && !connection) resetSearchMode(filters, 'auto');
    await load();
    window.scrollTo(0, scroll);
    if (listing && demand && page.querySelector('.grid')) {
      openDialog('respond', demand);
      modal.scrollTop = modalScroll;
    }
  }

  function switchSection(section, history) {
    if (!page.isConnected) return listeners.abort();
    if (busy) {
      pendingRoute = [section, history];
      return;
    }
    if (history && modal.open && modal.firstElementChild?.live) modal.close();
    if (modal.open) return workspace.show(filters.tab, true);
    if (section === 'market' && history && filters.focus?.back) return returnFromAssessment();
    const tab = section === 'market' ? 'plaza' : section;
    if (tab !== filters.tab) {
      navigate(tab, history);
      return load();
    }
  }

  modal.onclose = () => {
    if (!modal.open) {
      modal.querySelector('form')?.draft?.handoff?.finish({ status:'cancelled' });
      parents.length = 0;
      modal.replaceChildren();
      if (!busy && service.poll) schedulePoll();
    }
  };
  modal.oncancel = e => {
    e.preventDefault();
    if (!busy) dismiss();
  };
  root.onclick = e => {
    const button = e.target.closest('button[data-action]');
    if (!button || busy) return;
    const { action, id, demand } = button.dataset;
    switch (action) {
      case 'model-settings': return settings();
      case 'close': return dismiss();
      case 'refresh': return load();
      case 'retryRecord': return retryRecord(id);
      case 'sample':
        openDialog(action, id, demand, button);
        return showSample(modal.querySelector('.sample-preview'), service, state.listings.find(l => l.id === id));
      case 'tab':
        if (id === 'assess' && filters.tab === id) return;
        navigate(id);
        return load();
      case 'assessment-back': return returnFromAssessment();
      case 'assess-listing':
      case 'assess-demand':
      case 'assess-data': {
        const back = filters.tab === 'assess' ? { tab: 'demands' } : { ...filters };
        const focus = { back, scroll: window.scrollY, modalScroll: modal.scrollTop,
          listing: action === 'assess-listing' ? id : null, demand: action === 'assess-demand' ? id : demand };
        modal.close();
        navigate('assess');
        filters.focus = focus;
        return load().then(() => window.scrollTo(0, 0));
      }
      case 'savePurchase':
      case 'saveCipher':
      case 'resendCipher':
      case 'inspectCopy':
      case 'refundTicket': {
        button.disabled = true;
        const status = button.nextElementSibling;
        const inspectCopy = action === 'inspectCopy';
        const controller = new AbortController();
        const cancel = () => controller.abort();
        modal.addEventListener('close', cancel, { once: true });
        const resend = action === 'resendCipher';
        const saving = action === 'savePurchase' || action === 'saveCipher';
        status.textContent = saving ? '正在核对本单密文…' : resend ? '正在核对并重建原单密文…' : inspectCopy ? '正在本机解密并核对指纹…' : '正在核对原锁款…';
        const operation = saving ? exportPurchase(service,state,button,controller.signal)
          : resend ? downloadResend(service, state, button, controller.signal)
          : transfer({ state, id, refundTicket: !inspectCopy, inspectCopy, signal: controller.signal });
        return operation.then(text => { status.textContent = text; }, error => { status.textContent = error.message; })
          .finally(() => {
            button.disabled = false;
            modal.removeEventListener('close', cancel);
          });
      }
      case 'auto-pause': return automatic?.pause(id);
      case 'auto-resume': automatic?.resume(id); return checkNotices();
      case 'batch-transfer':
      case 'transfer': return transfer({ modal, service, state, id, batch: action === 'batch-transfer', reload: load });
      case 'owner':
        if (id === filters.owner) return;
        return search(filters.asset ? '' : filters.query, null, id);
      case 'category': return filterTags(!id ? [] : filters.selected.includes(id)
        ? filters.selected.filter(t => t !== id) : [...filters.selected, id]);
      case 'more-tags': return moreTags(button);
      case 'page':
        filters.page = Number(id);
        paint();
        return page.querySelector('.bar').scrollIntoView({ block: 'start' });
      case 'suggest':
      case 'synonym': return suggestTags(button.form, action === 'synonym');
      case 'add-tag':
      case 'replace-tag': return acceptTag(button.form, id, action === 'replace-tag');
      case 'clear': navigate(filters.tab); return paint();
      case 'clear-query': return search('');
      case 'example':
        if (filters.model !== 'user-llm') return search(id);
        page.querySelector('[name=q]').value = id;
        return page.querySelector('[name=q]').focus();
      case 'match-selected': {
        const asset = selectedAsset();
        modal.close();
        filters.selected = [];
        return search(asset.title, asset);
      }
      case 'summarize': return generateSummary();
      case 'apply':
        modal.querySelector('[name=summary]').value = modal.querySelector('.draft p').textContent;
        modal.querySelector('.suggestions').replaceChildren();
        tagVersion++;
        modal.querySelector('details').open = false;
        modal.querySelector('[name=summary]').focus();
        return;
      default: return openDialog(action, id, demand, button);
    }
  };

  root.oninput = e => {
    if (e.target.nextElementSibling?.matches('[data-coins]')) {
      e.target.nextElementSibling.textContent = coinHint(e.target.value);
    }
    if (e.target.name === 'sampleRate') return updateSample(e.target, state.did);
    if (modal.contains(e.target) && ['tags', 'title', 'summary'].includes(e.target.name)) {
      tagVersion++;
      modal.querySelector('.suggestions').replaceChildren();
    }
    if (e.target.matches('.source')) resetDraft();
    if (e.target.name === 'q') {
      searchVersion++;
      searchRequest?.abort();
      filters.notice = '';
      page.querySelector('.search-status').textContent = '';
    }
  };

  root.onchange = e => {
    if (e.target.matches('.offer-picker select')) return showOffer(e.target);
    if (e.target.name === 'sort') {
      filters.sort = e.target.value;
      filters.page = 0;
      reorder();
      page.querySelector('[name=sort]').focus({ preventScroll: true });
      return;
    }
    if (e.target.matches('[data-sample]')) updateSample(e.target, state.did);
    if (e.target.matches('.model')) {
      if (modal.contains(e.target)) {
        resetDraft();
        encoder?.cancel();
        return;
      }
      if (e.target.value === 'user-llm') {
        if (!connection) {
          e.target.value = filters.model;
          return settings();
        }
        return setSearchMode('user-llm');
      }
      filters.model = e.target.value;
      const query = page.querySelector('[name=q]').value.trim();
      return search(query, query === filters.query ? filters.asset : null);
    }
    if (e.target.closest('.switch')) {
      disconnect();
      connection = null;
      if (filters.model === 'user-llm') filters.model = 'auto';
      switchDemoIdentity(e.target.value);
      navigate(filters.tab);
      load();
    }
  };

  root.onsubmit = e => {
    e.preventDefault();
    if (busy) return;
    if (modal.contains(e.target)) {
      if (e.target.matches('.transfer, .model-config')) return;
      if (['backupExport','backupImport'].includes(e.target.dataset.type)) return submitBackup(e.target, state, service, modal, checkNotices);
      if (e.target.dataset.type === 'asset-match') return modal.querySelector('[data-action=match-selected]').click();
      return execute(e.target);
    }
    const query = e.target.elements.q.value.trim();
    return search(query, filters.model !== 'user-llm' && query === filters.query ? filters.asset : null);
  };
  return load();
}
