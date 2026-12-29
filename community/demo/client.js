import { configureTools } from '../src/mindpack-entry.js';
import { configureRelay } from '../src/rtc.js';
import { configureModelOrigins } from '../src/connection.js';
import { configureDataOrigins } from '../src/source.js';
import { configureSeedWallet, pluginEntry, teamPluginOrigin, useWallet, showWallet, approve } from '../src/plugin-wallet.js';
import { catalog } from './catalog.js';
import { mountCommunity } from '../src/app.js';
import { saveLocalFile, hasLocal, sellerId } from '../src/vault.js';
import { fileFingerprint } from '../src/trade.js';
import { syncSellerOrders } from '../src/rc2-package.js';
import { transferDialog } from '../src/transfer-dialog.js';
import { marketRoute } from '../src/market-route.js';

const hosted = location.protocol === 'https:';
if (hosted) {
  try {
    const response = await fetch('/api/seed-config', {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw Error();
    const config = await response.json();
    configureSeedWallet(config);
    configureTools(config);
    configureRelay(config.relayOnly);
    configureModelOrigins(config.modelOrigins);
    configureDataOrigins(config.dataOrigins);
  } catch {
    const error = '本站配置暂不可用，请核对网址后刷新。';
    document.querySelector('#community').textContent = error;
    throw Error(error);
  }
}

const teamEntry = location.origin === 'http://127.0.0.1:4197';
// Probe the mode before sending a saved demo identity on the shared 4178 port.
let probe = teamPluginOrigin && !hosted;
let did = hosted || teamEntry || pluginEntry || probe ? null : sessionStorage.getItem('demo-did');
let teamDid;
export async function request(input, endpoint = '/api/community', signal) {
  const headers = did ? { 'X-Demo-Did': did } : {};
  const response = await fetch(endpoint, { redirect:'error', credentials:'same-origin', ...(input
    ? { method: 'POST', signal, keepalive:endpoint === '/api/chat' && input.type === 'close',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
    : { headers, signal }) });
  if (response.status === 401) {
    if (signal) throw Error('登录已过期，请重新连接钱包');
    if (pluginEntry) { showWallet(); throw Error('请先连接钱包并授权 DID'); }
    if (teamPluginOrigin) throw Error('请刷新并在团队版钱包中确认当前 DID');
    location.replace('/login.html');
    throw new Error('请重新登录');
  }
  const result = await response.json();
  if (response.status === 428 && pluginEntry && input && !input._approval &&
      ['/api/community','/api/transfer'].includes(endpoint)) {
    signal?.throwIfAborted();
    if (endpoint === '/api/transfer' && input.action === 'seal' && result.prompt?.params?.purpose !== 'order')
      throw Error('签单用途不匹配，已停止传输');
    const approval = await approve(result.prompt,input.actor,endpoint === '/api/transfer' ? input.action : undefined,input.tradeId);
    signal?.throwIfAborted();
    return request({...input,_approval:approval}, endpoint, signal);
  }
  if (!response.ok) throw new Error(result.error);
  return result;
}

// 仅报告有本机副本的公开挂单编号。断开或切换身份后自动过期。
let heartbeat, previous;
async function read(poll = false, signal = poll ? AbortSignal.timeout(8000) : undefined) {
  let state = await request(null,'/api/community',signal);
  if (probe) {
    if (!state.chain?.plugin && !state.chain?.team) {
      did = sessionStorage.getItem('demo-did');
      if (did && did !== state.did) state = await request(null,'/api/community',signal);
    }
    probe = false;
  }
  if (hosted || pluginEntry || state.chain?.plugin || (teamPluginOrigin && state.chain?.team)) {
    did = null;
    useWallet(state);
  }
  if ((teamEntry || teamDid) && (state.chain?.team !== true || state.chain.isolated !== false)) {
    throw new Error('当前社区未连接团队测试链，请核对本机服务');
  }
  if (state.chain?.team && !pluginEntry) {
    did = null;
    sessionStorage.removeItem('demo-did');
    if (teamDid && teamDid !== state.did) {
      location.reload();
      throw new Error('当前团队身份已切换');
    }
    teamDid = state.did;
  }
  if (state.chain) await syncSellerOrders(state).catch(() => {});
  const own = state.listings.filter(l => l.seller === state.did && l.active !== false &&
    fileFingerprint(l.fingerprint));
  const key = JSON.stringify([state.did, ...own.map(l => l.id)]);
  if (poll && key === previous) return state;
  previous = key;
  clearInterval(heartbeat);
  if (own.length && globalThis.RTCPeerConnection) {
    const ping = async () => {
      const ids = [];
      for (const l of own) if (await hasLocal(sellerId(state.did, l.fingerprint))) ids.push(l.id);
      if (ids.length) await request({ actor: state.did, ids }, '/api/presence');
    };
    ping().catch(() => {});
    heartbeat = setInterval(() => ping().catch(() => {}), 25000);
  }
  return state;
}

const host = {
  iceServers: signal => request(null, '/api/ice', signal),
  exchange: (data, signal) => request(data, '/api/signals', signal),
  advance: (data, signal) => request(data, '/api/transfer', signal),
  pair: (data, signal) => request(data, '/api/presence', signal),
  demo: true,
};
mountCommunity(document.querySelector('#community'), {
  read,
  poll: signal => read(true,signal),
  execute: request,
  connect: pluginEntry || teamPluginOrigin ? showWallet : undefined,
  readSample: listingId => request({ listingId }, '/api/sample'),
}, {
  workspace: marketRoute(document, window),
  receiveDraft: location.hash.startsWith('#handoff=') ? async state => {
    const { receiveMindPack } = await import('../src/handoff.js');
    return receiveMindPack(state);
  } : null,
  saveLocalFile, catalog,
  transfer: context => transferDialog(context, host),
  automaticHost: host,
  chatPost: (data, signal) => request(data,'/api/chat',signal),
  readSummarySource(fingerprint) {
    // 示例素材仅在浏览器内使用。实际由宿主的数据模块提供可摘录文本。
    return {
      'demo:c8420a65': '报告覆盖多个区域的连锁门店，按季度汇总销售额和订单数。门店按地区和业态分组。报告对比各区域门店的经营表现，列出品类对销售增长的贡献。附表列出各季度的同比与环比变化。文档目录位于第二页。报告结尾附有常见问题。',
      'demo:1fd488c0': '会员标签按消费频次与复购周期划分。记录仅保留分组统计，不含会员姓名和联系方式。品类偏好按最近一个季度的消费次数计算。适用于分析消费群体的复购规律。文件为表格格式。附录包含字段清单。',
      'demo:a7f391c2': '本表按月汇总华东六省便利店的销售情况。数据覆盖 2025 年 1 月至 12 月。字段包含门店编号、品类、月度销量和销售额。门店与品类编码已统一。说明文件附有字段示例。',
      'demo:bef8f3cd': '本语料包含约 12 万条餐饮门店点评。已清除空白、重复评论和无效链接。点评按门店类别和菜系分组，并标注正负情感。可按品类统计好评率与高频词。统计规则见附录。',
      'demo:90acb128': '商圈门店传感器记录每日进店人数。保留采集时间戳和门店编号。原始记录中的异常峰值尚未清洗。数据可用于分时客流统计。',
      'demo:ab5503fe': '按次提供单季度的门店经营数据。经营指标包含客单价、成交笔数和退货率。不同门店使用相同的季度口径。退款记录按发生日期归类。',
      'demo:cd1f5c51': '商品图片按品类和包装类型整理。图像样本附有对应的类别标签和包装标签。样本可用于训练商品识别模型。标签表中提供图片与类别的对应关系。',
    }[fingerprint];
  },
  switchDemoIdentity(value) {
    if (hosted || teamDid || pluginEntry) return;
    did = value;
    sessionStorage.setItem('demo-did', did);
  }
});
