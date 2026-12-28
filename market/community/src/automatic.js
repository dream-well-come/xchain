import { automaticOrder } from './transfer.js';
import { buyerId, sellerPacketId, hasLocal, removeLocal } from './vault.js';
import { fileProgress } from './file-progress.js';
import { session } from './transfer-dialog.js';

const received = '本机已收到密文和专属钥匙包，尚未付款。';
const wait = '等待对方上线，双方就绪后自动传输。';
const retryable = error => /连接已中断|传输连接已断开|连接超时|连接失败|网络已断开|信令无效或已过期|Failed to fetch/.test(error.message) ||
  error.name === 'TimeoutError';

// 正常收发不创建弹窗。暂停标记跨刷新/标签保留，拒签或回执不明时不反复请求钱包。
export function automaticTransfers(host, refresh, read = hasLocal) {
  let actor, pairing, cursor = 0;
  const jobs = new Map();
  function stop() {
    pairing = null;
    for (const job of jobs.values()) job.controller?.abort();
    jobs.clear();
  }
  function mark(job, stage, text) {
    if (jobs.get(job.id) !== job || job.stage === stage && job.text === text) return;
    Object.assign(job,{stage,text});
    refresh(job);
  }
  function paused(job, value) {
    try {
      if (value === true) localStorage.setItem(job.key,'1');
      if (value === false) localStorage.removeItem(job.key);
      return localStorage.getItem(job.key) === '1';
    } catch { return job.stage === 'paused'; }
  }
  function pause(id) {
    const job = jobs.get(id);
    if (!job || ['ready','sent'].includes(job.stage)) return;
    pairing?.delete(id);
    paused(job,true);
    job.controller?.abort();
    mark(job,'paused','已暂停。恢复后从已保存的断点继续。');
  }
  function resume(id) {
    const job = jobs.get(id);
    if (!job) return;
    paused(job,false);
    job.retryAt = job.failures = 0;
    mark(job,'waiting',wait);
  }

  async function local(job) {
    const {order} = job;
    const sending = order.role === (order.input ? 'buyer' : 'seller');
    if (!sending && !order.input && await read(buyerId(order.context))) return 'ready';
    if (sending && !await read(order.sourceId) &&
        (order.input || !await read(sellerPacketId(order.context)))) return 'missing';
    return 'waiting';
  }

  async function launch(job, service) {
    const {order} = job;
    const controller = job.controller = new AbortController();
    const {signal} = controller;
    let signed = false;
    async function run(lock) {
      if (lock === null) return mark(job,'waiting','另一标签页正在处理本单。');
      if (await local(job) !== 'waiting' || paused(job) || signal.aborted) return;
      mark(job,'running','双方已就绪，正在自动连接…');
      const link = session(service, host, order, signal, true);
      const meter = fileProgress(({text}) => {
        if (text && !signal.aborted) mark(job,'running',text);
      });
      const advance = async (action,fields) => {
        if (!['seal','verify','custodyKey'].includes(action)) throw Error('自动传输不能操作资金');
        if (action === 'seal') {
          await link.recheck();
          signed = true;
          paused(job,true);
          mark(job,'running','正在核对签单和托管凭证，请留意钱包签名请求。');
        }
        return link.chain(action,fields);
      };
      await link.run({ meter, advance:order.input ? undefined : advance,
        progress(offset,size) {
          if (!signal.aborted) meter.update(offset === size ? '正在核对密文和回执' : '正在传输密文',offset,size);
        } });
      if (order.input && order.role === 'buyer') await removeLocal(order.context).catch(() => {});
      signal.throwIfAborted();
      paused(job,false);
      if (order.input) mark(job,'sent','输入文件已传输，等待卖家准备结果。');
      else if (order.role === 'buyer') mark(job,'ready',received);
      else mark(job,'sent','已发送，等待买家确认锁款。');
    }
    try {
      if (globalThis.navigator?.locks) await navigator.locks.request(job.key,{ifAvailable:true},run);
      else await run();
    } catch (error) {
      if (signal.aborted) return;
      if (!signed && retryable(error) && ++job.failures <= 4) {
        job.retryAt = Date.now() + 2000 * 2 ** (job.failures - 1);
        mark(job,'waiting','连接中断，稍后自动重连并续传。');
      } else {
        paused(job,true);
        mark(job,'paused',(error.message || '自动传输未完成') + '。请核对后恢复。');
      }
    } finally { job.controller = null; }
  }

  // 每次仅处理有空位的批次。离线订单不会占用 WebRTC 连接或无限轮询信令。
  async function sync(state,service) {
    if (actor !== state.did) { stop(); actor = state.did; }
    const active = new Set();
    if (state.automaticTransfer) for (const t of state.trades) {
      const order = automaticOrder(state,t);
      if (!order) continue;
      const id = t.id, old = jobs.get(id);
      active.add(id);
      if (old?.order.context !== order.context) {
        old?.controller?.abort();
        jobs.set(id,{id,order,key:'ds-auto:' + actor + ':' + id + (order.input ? ':in' : ':out'),failures:0});
      }
    }
    for (const [id,job] of jobs) if (!active.has(id)) {
      job.controller?.abort();
      if (state.trades.some(t => t.id === id && (t.prepared || t.delivered || t.status !== 'ordered'))) paused(job,false);
      jobs.delete(id);
    }
    // 轮询仍要撤销失效订单，但不能让慢于轮询间隔的同一批配对永远失效。
    if (pairing) return;
    const queue = [...jobs.values()].filter(j => !j.controller && j.stage !== 'sent' && !(j.retryAt > Date.now()));
    if (!queue.length) return;
    const start = cursor % queue.length;
    const list = queue.slice(start).concat(queue.slice(0,start)).slice(0,64);
    cursor = queue.length > 64 ? start + list.length : 0;
    const batch = pairing = new Map(list.map(job => [job.id,job]));
    const valid = job => batch === pairing && batch.get(job.id) === job && jobs.get(job.id) === job;
    const ready = [];
    try {
      const stages = await Promise.all(list.map(job => local(job).catch(() => 'storage')));
      list.forEach((job,i) => {
        if (!valid(job)) return;
        const stage = stages[i];
        if (stage === 'ready') return mark(job,'ready',received);
        if (stage === 'storage') return mark(job,'paused','无法读取本机文件，请检查浏览器存储权限。');
        if (stage === 'missing') return mark(job,'missing','本机缺少文件，请在原设备打开社区或重新关联原件。');
        if (paused(job)) {
          if (job.stage !== 'paused') mark(job,'paused','传输已暂停，请核对订单后恢复。');
          return;
        }
        mark(job,'waiting',wait);
        ready.push(job.id);
      });
      if (!ready.length) return;
      const matched = await host.pair({actor,ready},AbortSignal.timeout(10000));
      let slots = (state.chain?.plugin ? 1 : 2) - [...jobs.values()].filter(j => j.controller).length;
      for (const id of matched) {
        if (slots <= 0) break;
        const job = batch.get(id);
        if (job?.stage === 'waiting' && valid(job) && !job.controller && ready.includes(id)) {
          slots--;
          launch(job,service);
        }
      }
    } catch {
      for (const id of ready) {
        const job = batch.get(id);
        if (job?.stage === 'waiting' && valid(job)) mark(job,'waiting','暂时无法配对，稍后自动重试。');
      }
    } finally {
      if (pairing === batch) pairing = null;
    }
  }
  return {sync,stop,pause,resume,get:id => jobs.get(id)};
}
