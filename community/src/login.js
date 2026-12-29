// 在任何第三方导航、页面渲染和系统状态检查之前移除片段。授权码仅使用一次，不进 Web Storage。
(() => {
  let token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (location.hash || location.search) history.replaceState(null,'','/login.html');
  const $ = id => document.getElementById(id);
  const roles = {buyer:'测试买家',seller:'测试卖家',refund:'退款测试买家'};
  function note(message,error=false) {
    $('message').textContent = message;
    $('message').classList.toggle('error',error);
  }
  function display(user) {
    $('current').hidden = !user;
    $('login').hidden = !!user;
    $('role').textContent = user ? roles[user.role] : '';
    $('did').textContent = user?.did ?? '';
    if (!user) $('token').focus();
  }
  async function call(path,input) {
    return fetch('/api/'+path,{
      cache:'no-store', credentials:'same-origin', redirect:'error', signal:AbortSignal.timeout(10000),
      ...(input && {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)}),
    });
  }
  async function login(value) {
    if ($('token').disabled) return;
    $('token').value = '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
      display(null);
      return note('请核对 43 位本机授权码。',true);
    }
    $('token').disabled = $('login').querySelector('button').disabled = true;
    note('正在核对团队身份…');
    try {
      const response = await call('login',{token:value});
      if (!response.ok) {
        display(null);
        return note(response.status === 401 ? '授权码无效，请核对本机账户文件。' : '登录失败，请核对当前服务和入口。',true);
      }
      const user = await response.json();
      const check = await call('session');
      if (!check.ok || (await check.json()).did !== user.did) {
        display(null);
        return note('无法维持当前身份，请允许本机站点保存 Cookie 并重新登录。',true);
      }
      try { sessionStorage.removeItem('demo-did'); } catch {}
      location.replace('/wallet.html');
    } catch {
      display(null);
      note('未能联系本机钱包，请检查团队服务后重试。',true);
    } finally {
      $('token').disabled = $('login').querySelector('button').disabled = false;
    }
  }
  window.addEventListener('DOMContentLoaded',async ()=>{
    $('login').onsubmit = e=>{e.preventDefault();login($('token').value.trim());};
    $('logout').onclick = async ()=>{
      $('logout').disabled = true;
      try {
        const r = await call('logout',{});
        if (!r.ok) throw Error();
        display(null);
        note('当前浏览器配置已退出。');
      } catch { note('退出未确认，请检查服务并重试。',true); }
      finally { $('logout').disabled = false; }
    };
    if (token != null) {
      const attempt = login(token);
      token = null;
      return attempt;
    }
    try {
      const response = await call('session');
      if (!response.ok && response.status !== 401) throw Error();
      display(response.ok ? await response.json() : null);
      note('');
    } catch {
      display(null);
      note('无法核对当前身份，请检查团队服务。',true);
    }
  });
  window.addEventListener('pageshow',e=>{if (e.persisted) location.reload();});
})();
