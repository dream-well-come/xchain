import { esc, nameOf } from './ui.js';
import { createChatHistory } from './chat-history.js';
import { openChat, declineChat } from './chat-wire.js';

const labels = {waiting:'等待接受',connecting:'连接中',open:'已连接',closed:'已断开'};
const warning = '双方同意后加密直传，直连可能向对方显示网络地址。';
const badge = n => n ? '<span data-chat-unread class="notice-count">' + n + '</span>' : '';

export function chatUI(root,post,notify) {
  const history = createChatHistory(), rooms = new Map();
  const modal = root.querySelector('dialog'), panel = document.createElement('dialog');
  const dock = document.createElement('div');
  panel.setAttribute('aria-labelledby','chat-title');
  panel.className = 'chat';
  dock.className = 'chat-dock';
  const find = selector => panel.querySelector(selector);
  const retention = history.days * 86400000;
  const note = '双方各自在本机加密保存 ' + history.days + ' 天。请勿发送密钥或密码。';
  let state, actor, current, inviteKey;

  // 原生交易弹窗会使页面其余部分不可交互。私聊放在当前可交互层，独立于订单表单。
  function place() {
    const host = modal.open ? modal : root;
    if (panel.open && panel.parentNode !== host) host.append(panel);
    const invites = actor ? state.chatInvites.length : 0;
    const unread = [...rooms.values()].reduce((sum,r) => sum + r.unread,0);
    const total = invites + unread;
    const entry = root.querySelector('[data-chat-inbox]');
    if (entry) {
      entry.querySelector('.notice-count')?.remove();
      entry.setAttribute('aria-label',total ? '私聊，待处理 ' + total : '私聊与邀请');
      entry.insertAdjacentHTML('beforeend',badge(total));
    }
    const list = find('[data-chat-list]');
    if (list) list.innerHTML = '会话' + badge(total);
    if (panel.open && panel.hidden) {
      const label = rooms.size > 1 ? rooms.size + ' 个会话' : current?.phase === 'closed' ? '已断开' : '返回私聊';
      dock.innerHTML = '<button type="button" data-chat-restore>' + label +
        (unread ? ' · ' + unread + ' 条新消息' : '') + (invites ? ' · ' + invites + ' 个邀请' : '') + '</button>' +
        (current ? '<button type="button" data-chat-leave>退出</button>' : '');
    } else if (!panel.open && modal.open && invites) {
      dock.innerHTML = '<button type="button" data-chat-incoming>私聊邀请 · ' + invites + '</button>';
    } else return dock.remove();
    if (dock.parentNode !== host) host.append(dock);
  }
  const observer = new MutationObserver(place);
  observer.observe(modal,{childList:true,attributeFilter:['open']});

  function purge() {
    const cutoff = Date.now() - retention;
    for (const view of [panel,...[...rooms.values()].map(r => r.form)]) {
      for (const el of view.querySelectorAll('[data-at]')) if (+el.dataset.at <= cutoff) el.remove();
    }
    history.purge().catch(() => {});
  }
  const timer = setInterval(() => {
    if (root.isConnected) return purge();
    clearInterval(timer);
    observer.disconnect();
    document.removeEventListener('keydown',escape,true);
    exitAll();
  },60000);

  function closeRoom(r) {
    rooms.delete(r.peer);
    r.wire?.close();
    r.form.replaceChildren();
  }
  function exitAll() {
    for (const r of rooms.values()) closeRoom(r);
    current = undefined;
    if (panel.open) panel.close();
    panel.replaceChildren();
    panel.remove();
    place();
  }
  function minimize() {
    if (!rooms.size) return exitAll();
    panel.hidden = true;
    place();
  }
  function exit() {
    if (!current) return minimize();
    closeRoom(current);
    if (rooms.size) return inbox();
    exitAll();
  }
  function escape(event) {
    if (event.key !== 'Escape' || event.isComposing || !root.isConnected || !panel.open || panel.hidden) return;
    if (document.querySelector('dialog:modal') && !modal.open) return;
    event.preventDefault();
    event.stopPropagation();
    exit();
  }
  document.addEventListener('keydown',escape,true);

  function sheet(title,body,room) {
    const form = document.createElement('form');
    form.autocomplete = 'off';
    form.innerHTML = '<div class="row"><h2 id="chat-title">' + title + '</h2>' +
      (room ? '<button type="button" data-chat-list class="link">会话</button>' : '') +
      (room || rooms.size ? '<button type="button" data-chat-minimize class="link">收起</button>' : '') +
      '<button type="button" data-chat-exit class="outline">' + (room ? '退出' : '关闭') +
      '</button></div>' + body + '<div role="alert" class="error"></div>';
    return form;
  }
  function display(r,form = r.form) {
    current = r;
    if (r) {
      r.unread = 0;
      panel.dataset.chatRoom = r.peer;
      panel.dataset.state = r.phase;
    } else {
      delete panel.dataset.chatRoom;
      delete panel.dataset.state;
    }
    panel.replaceChildren(form);
    if (!panel.isConnected) (modal.open ? modal : root).append(panel);
    panel.hidden = false;
    if (!panel.open) panel.show();
    panel.scrollTop = 0;
    place();
    const log = find('[data-chat-log]');
    if (log) log.scrollTop = log.scrollHeight;
    find('[data-chat-input]')?.focus({preventScroll:true});
  }
  function updateList() {
    const calls = find('[data-current-chats]');
    if (calls) calls.innerHTML = [...rooms.values()].map(r =>
      '<button type="button" data-chat-switch="' + esc(r.peer) + '"><span>' + nameOf(state,r.peer) +
      '</span><small>' + labels[r.phase] + '</small>' + badge(r.unread) + '</button>').join('');
    const box = find('[data-invites]');
    if (box) box.innerHTML = state.chatInvites.map(({peer,id}) =>
      '<div class="note"><b>' + nameOf(state,peer) + '</b> 邀请你私聊<small dir="ltr">' + esc(peer) +
      '</small><footer><button type="button" class="link" data-chat-decline="' + esc(id) +
      '">拒绝</button><button type="button" class="soft" data-chat-accept="' + esc(id) + '">接受</button></footer></div>'
    ).join('') || '<small>暂无新邀请</small>';
    place();
  }
  function handled(id) {
    if (!id || !state) return;
    state = {...state,chatInvites:state.chatInvites.filter(i => i.id !== id)};
    updateList();
  }
  async function inbox() {
    const form = sheet('私聊','<small>' + warning + '</small><section data-invites></section>' +
      (rooms.size ? '<div class="row"><b>当前会话</b><button type="button" class="link" data-chat-exit-all>全部退出</button></div><section data-current-chats></section>' : '') +
      '<b>最近联系</b><small>' + note + '</small><section data-contacts></section>');
    display(null,form);
    updateList();
    const box = find('[data-contacts]');
    try {
      const contacts = await history.contacts(actor);
      if (!box.isConnected) return;
      box.innerHTML = contacts.filter(c => !rooms.has(c.peer)).map(({peer,at}) =>
        '<button type="button" data-at="' + at + '" data-chat-contact="' + esc(peer) +
        '"><span>' + nameOf(state,peer) + '</span><small>' + new Date(at).toLocaleString() + '</small></button>'
      ).join('') || '<p>在数据广场、需求广场或交易记录中点击「私聊」即可发起邀请。</p>';
    } catch (e) { box.textContent = e.message; }
  }

  // 每个对端单独持有连接、输入草稿及记录视图。切换时只替换可见表单。
  async function room(peer,connect,inviteId) {
    const old = rooms.get(peer);
    // 对方重登后的新邀请可能先于旧连接的下一次心跳到达。
    const replacement = inviteId && old?.wire?.id && old.wire.id !== inviteId;
    if (old && (!connect || (old.phase !== 'closed' && !replacement))) return display(old);
    if (old) closeRoom(old);
    const form = sheet('与 ' + nameOf(state,peer) + ' 私聊',
      '<small dir="ltr">DID ' + esc(peer) + '</small><p role="status">读取本机记录…</p>' +
      '<section data-chat-log role="log" aria-label="聊天记录"></section>' +
      '<small>' + warning + note + '</small>' +
      '<textarea data-chat-input maxlength="2000" rows="2" spellcheck="false" aria-label="聊天内容" placeholder="输入文字，按 Enter 发送" disabled></textarea>' +
      '<footer><button type="button" class="link" data-clear hidden>清除本机记录</button>' +
      '<button type="button" class="soft" data-call hidden>发起私聊</button>' +
      '<button type="submit" class="primary" data-chat-send disabled>发送</button></footer>',true);
    const me = actor, r = {peer,form,phase:'connecting',unread:0};
    rooms.set(peer,r);
    display(r);
    const get = sel => form.querySelector(sel), alive = () => rooms.get(peer) === r;
    const log = get('[data-chat-log]'), input = get('[data-chat-input]'), send = get('[data-chat-send]');
    const call = get('[data-call]'), clear = get('[data-clear]'), error = get('.error');
    function append({at,text,outgoing}) {
      if (at <= Date.now() - retention) return;
      const item = document.createElement('div');
      item.className = outgoing ? 'mine' : 'theirs';
      item.dataset.at = at;
      const meta = document.createElement('small'), body = document.createElement('p');
      meta.textContent = (outgoing ? '我' : '对方') + ' · ' + new Date(at).toLocaleString();
      body.dir = 'auto';
      body.textContent = text;
      item.append(meta,body);
      log.append(item);
    }
    function update(stage,label) {
      if (!alive()) return;
      r.phase = stage;
      input.disabled = send.disabled = stage !== 'open';
      call.hidden = clear.hidden = stage !== 'closed';
      get('[role=status]').textContent = label || {waiting:'已邀请，等待对方接受（60 秒）',connecting:'正在建立加密连接…',open:'已连接 · 端到端加密'}[stage];
      if (current === r) {
        panel.dataset.state = stage;
        if (!panel.hidden && stage === 'open') input.focus({preventScroll:true});
      }
      updateList();
    }
    async function save(text,id,outgoing) {
      const saved = await history.save(me,peer,{id,text,outgoing});
      if (!alive()) return;
      append(saved);
      if (!outgoing && (current !== r || panel.hidden)) { r.unread++; updateList(); }
      log.scrollTop = log.scrollHeight;
    }
    call.onclick = () => room(peer,true);
    clear.onclick = async () => {
      if (!confirm('清除本浏览器与该联系人的聊天记录？对方的副本不受影响。')) return;
      try { await history.clear(me,peer); log.replaceChildren(); }
      catch (e) { error.textContent = e.message; }
    };
    try {
      const messages = await history.load(me,peer);
      if (!alive()) return;
      for (const msg of messages) append(msg);
      log.scrollTop = log.scrollHeight;
    } catch (e) { return update('closed',e.message); }
    if (!connect) return update('closed','本机历史记录');
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!send.disabled) send.click();
      }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      event.stopPropagation();
      if (send.disabled || !input.value.trim()) return;
      const text = input.value;
      send.disabled = true;
      error.textContent = '';
      try {
        const id = await r.wire.send(text);
        if (input.value === text) input.value = '';
        try { await save(text,id,true); }
        catch { error.textContent = '对方已收到，本机记录保存失败。'; }
      } catch (e) { error.textContent = e.message; }
      finally { if (!input.disabled) send.disabled = false; }
    };
    r.wire = openChat({actor:me,peer,inviteId,post,onState:stage => {
      if (stage === 'open') handled(inviteId);
      update(stage);
    },onMessage:(text,id) => save(text,id,false),onClose:reason => update('closed',reason)});
  }
  panel.oncancel = e => { e.preventDefault(); exit(); };
  root.addEventListener('click',async e => {
    const button = e.target.closest('button');
    if (!actor || button?.disabled) return;
    const data = button?.dataset ?? {};
    if (panel.open && !panel.hidden && !e.composedPath().includes(panel) &&
        !button?.matches('[data-chat-peer],[data-chat-inbox]')) minimize();
    if ('chatRestore' in data) return current ? display(current) : inbox();
    if ('chatExitAll' in data) return exitAll();
    if ('chatLeave' in data || 'chatExit' in data) return exit();
    if ('chatMinimize' in data) return minimize();
    if ('chatList' in data || 'chatInbox' in data || 'chatIncoming' in data) return inbox();
    if (data.chatSwitch && rooms.has(data.chatSwitch)) return display(rooms.get(data.chatSwitch));
    if (data.chatPeer) return room(data.chatPeer,true,state.chatInvites.find(i => i.peer === data.chatPeer)?.id);
    if (data.chatContact) return room(data.chatContact,false);
    if (!data.chatAccept && !data.chatDecline) return;
    const invite = state.chatInvites.find(i => i.id === (data.chatAccept || data.chatDecline));
    if (!invite) return;
    if (data.chatAccept) return room(invite.peer,true,invite.id);
    button.disabled = true;
    try {
      await declineChat({actor,peer:invite.peer,inviteId:invite.id,post});
      if (button.isConnected) handled(invite.id);
    } catch (e) { if (button.isConnected) find('.error').textContent = e.message; }
  });
  function sync(snapshot) {
    const next = snapshot?.canChat ? snapshot.did : null;
    if (actor !== next) {
      actor = null;
      exitAll();
      purge();
      actor = next;
      inviteKey = '';
    }
    state = snapshot;
    if (!actor) return;
    const key = state.chatInvites.map(i => i.id).join();
    if (key && key !== inviteKey && !panel.open) notify('收到私聊邀请，请打开私聊查看。');
    if (key !== inviteKey) updateList();
    else place();
    inviteKey = key;
  }
  return {sync,exit:exitAll};
}
