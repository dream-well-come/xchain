// Explicit test-only client. No RPC, mining, wallet keys or server configuration.
// WEB3AI_HOME=... node scripts/qa/team-trade.mjs --team   (4197)
// WEB3AI_HOME=... node scripts/qa/team-trade.mjs --rehearse   (4198, isolated only)
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { fingerprintOf } from '../../market/community/src/fingerprint.js';
import { orderOf, ephemeral, wrapKey, sealSale } from '../../market/community/src/transfer.js';
import { encryptOrder, openOrder, commitments } from '../../market/community/src/rc2-package.js';
import { hex, binary, seal, unseal, digest } from '../../market/community/src/vault.js';
import { isConfirmed, isRefunded } from '../../market/community/src/trade.js';
import { canReview } from '../../market/community/src/reputation.js';

const mode = process.argv[2];
const live = mode === '--team';
const origin = 'http://127.0.0.1:' + (live ? 4197 : 4198);
const roles = ['seller', 'buyer', 'refund'];
const buyers = ['refund', 'buyer'];
const price = '1000000', fee = '50000';
const review = '团队链合成样例逐字节核对通过', reply = '合成样例交付验收完成';
const word = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const log = info => console.log(JSON.stringify({time:new Date().toISOString(), mode, ...info}));
class Halt extends Error {}
class Again extends Error {}
const check = (ok, reason) => { if (!ok) throw new Halt(reason); };
const encode = o => Buffer.from(JSON.stringify(o));
const decode = buf => JSON.parse(Buffer.from(buf).toString('utf8'));
let db, journal, save, filename, source, tokens;
const cookies = {};

// 同一工作目录只运行一份验收。进程中断时 SQLite 自动释放互斥锁。
// 崩溃恢复资料与对账记录分开。验包后立即从恢复资料丢弃卖家的领取秘密。
function storage() {
  process.umask(0o077);
  const home = process.env.WEB3AI_HOME;
  check(['--team','--rehearse'].includes(mode) && process.argv.length === 3 &&
        home && isAbsolute(home) && statSync(home).isDirectory(), '请指定独立 WEB3AI_HOME 和 --team 或 --rehearse');
  tokens = decode(readFileSync(join(home, 'access.json')));
  check(roles.every(k=>typeof tokens[k]==='string' && tokens[k].length >= 16) &&
        new Set(roles.map(k=>tokens[k])).size === roles.length, '需要三份独立测试授权');
  const prefix = join(home, live ? 'team-trade' : 'rehearsal-trade');
  filename = prefix + '-receipt.json';
  db = new DatabaseSync(prefix + '.lock.db');
  try { db.exec('BEGIN EXCLUSIVE'); } catch { throw new Halt('同一份验收正在运行'); }
  const keyPath = prefix + '.key', path = prefix + '.bin';
  const write = (file, data) => {
    const tmp = file + '.' + randomBytes(8).toString('hex');
    writeFileSync(tmp,data,{mode:0o600,flag:'wx',flush:true});
    renameSync(tmp,file);
  };
  check(existsSync(path) || !existsSync(filename), '缺少原验收恢复资料，停止新建订单');
  if (!existsSync(keyPath)) {
    check(!existsSync(path), '缺少原验收恢复密钥');
    writeFileSync(keyPath,randomBytes(32),{mode:0o600,flag:'wx',flush:true});
  }
  const key = readFileSync(keyPath);
  if (existsSync(path)) {
    const bytes = readFileSync(path);
    const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
    cipher.setAuthTag(bytes.subarray(12,28));
    journal = decode(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]));
    check(journal.mode === mode && journal.version === 1, '验收资料版本或网络不符');
  } else journal = {version:1,mode,run:randomBytes(16).toString('hex'),dids:{},orders:{},feedback:{}};
  let last;
  save = () => {
    const snapshot = encode(journal);
    if (last?.equals(snapshot)) return;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(snapshot),cipher.final()]);
    write(path, Buffer.concat([iv, cipher.getAuthTag(), data]));
    const {version,mode,run,fingerprint,listing,orders,feedback,balanceCheck,completedAt} = journal;
    const safe = {};
    for (const [role,row] of Object.entries(orders)) {
      const {id,status,funding,termsHash,lock,lockHeight,firstRefund,settlement,height,accepted,
             packageDigest,verified,rejectedModified,receiptVerified,refundCannotOpen,bytes} = row;
      safe[role] = {id,status,funding,termsHash,lock,lockHeight,firstRefund,settlement,height,accepted,
                   packageDigest,verified,rejectedModified,receiptVerified,refundCannotOpen,bytes};
    }
    write(filename, JSON.stringify({version,mode,run,network:'xctest2',price,fundingFee:fee,
      lockFee:fee,settleFee:fee,commission:'0',fingerprint,listing,orders:safe,feedback,balanceCheck,completedAt},null,2)+'\n');
    last = snapshot;
  };
  save();
}

async function api(role, path, data, reject) {
  const login = path === '/api/login';
  if (!login && !cookies[role]) await api(role,'/api/login',{token:tokens[role]});
  const headers = {Origin:origin};
  if (!login) headers.Cookie = cookies[role];
  if (data) headers['Content-Type'] = 'application/json';
  let response, text;
  try {
    response = await fetch(origin+path,{method:data?'POST':'GET',headers,redirect:'error',
      signal:AbortSignal.timeout(60000),body:data && JSON.stringify(data)});
    text = await response.text();
  } catch { throw new Again('回环连接暂不可用，先重读原交易状态'); }
  if (login && response.ok) {
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    check(cookie && cookie.includes('='), '缺少登录回执');
    const session = JSON.parse(text);
    check(session.role === role && word(session.did) &&
          (!journal.dids[role] || journal.dids[role]===session.did), '登录身份与本次验收不符');
    journal.dids[role] = session.did;
    cookies[role] = cookie;
    return;
  }
  let result;
  try { result = JSON.parse(text); } catch { result = null; }
  if (!response.ok || !result || result.error) {
    const message = String(result?.error ?? '');
    if (reject && response.status===400 && reject.test(message)) return;
    if (!login && ([401,403].includes(response.status) || /身份验证|重新登录/.test(message))) {
      delete cookies[role];
      throw new Again('会话已失效，正在重建原身份会话');
    }
    if (response.status >= 500 || /链尖|交易池|备款已提交|请同步后核对|请求未确认|RC2 服务不可用/.test(message))
      throw new Again('节点或链状态暂未稳定，先核对原记录');
    throw new Halt(role + ' 请求失败 ' + path + ' ' + (data?.action || data?.type || '') + ' HTTP ' + response.status);
  }
  check(!reject, '本应拒绝的请求被接受');
  return result;
}

async function read(role) {
  const state = await api(role,'/api/community');
  const c = state.chain;
  check(c && (live ? c.team===true && c.isolated!==true : c.isolated===true) &&
        c.offchainListings===true && c.identityStatus==='active' && word(state.did) &&
        (!journal.dids[role] || journal.dids[role]===state.did), '身份、接入模式或链状态不符');
  check([c.lockFee,c.fundingFee,c.settleFee].every(n=>n===fee) && c.commission==='0', '费用策略不符');
  check(Number.isSafeInteger(c.height) && c.height>0, '节点高度无效');
  journal.dids[role] = state.did;
  return state;
}
const submit = (role,type,fields) => api(role,'/api/community',{actor:journal.dids[role],type,...fields});
const step = (role,tradeId) => (action,fields={},reject) =>
  api(role,'/api/transfer',{actor:journal.dids[role],tradeId,action,...fields},reject);

async function wallet(role) {
  const w = await api(role,'/api/wallet');
  check(w.mode==='team' && w.did===journal.dids[role] && BigInt(w.available)===BigInt(w.ordinary)+BigInt(w.market),
        '钱包身份或普通币与社区余额加总不符');
  return w;
}

async function prepare() {
  for (const role of roles) await read(role);
  check(new Set(Object.values(journal.dids)).size===3,'三方身份必须相互独立');
  if (!journal.startHeight) {
    let opening;
    for (const role of roles) {
      const w = await wallet(role);
      const budget = {seller:50000n, buyer:1200000n, refund:1150000n}[role];
      check(BigInt(w.available)>=budget && !w.unresolved?.length,'测试账户余额不足或存在待核对的交易');
      check(!(await read(role)).pendingRecords?.length, '测试身份已有未确认评价或发布，请先核对');
      opening = w.height;
    }
    journal.startHeight = opening;
  }
  source = new File(['Web3AI xctest2 synthetic acceptance file\n' + journal.run + '\n' +
    Array.from({length:32},(_,i)=>[i,i*i,i%3].join(',')).join('\n')], 'r9-test.csv');
  const fingerprint = await fingerprintOf(source);
  check(!journal.fingerprint || journal.fingerprint===fingerprint,'原件与验收资料不符');
  journal.fingerprint = fingerprint;
  save();
  const state = await read('seller');
  const original = state.listings.filter(l=>l.seller===state.did && l.fingerprint===fingerprint);
  check(original.length<=1 && (!journal.listing || original[0]?.id===journal.listing), '同一验收挂单不唯一或已失效');
  if (!original.length) {
    const title = '团队链验收样例 ' + journal.run.slice(0,8), summary = '合成数字样本，仅供测试币交付和到期退款核对';
    await submit('seller','asset',{title,summary,level:'raw',fingerprint,tags:['测试']});
    const listed = await submit('seller','list',{title,summary,fingerprint,delivery:'key',price,
      mode:'bundle',license:'use'});
    check(listed.status==='saved' && word(listed.listingId) && !listed.txId, '免费挂单未生效');
    journal.listing = listed.listingId;
    log({event:'signed listing',listing:journal.listing});
  } else journal.listing = original[0].id;
  save();
}

async function deliver(role, state, row) {
  const order = orderOf(state,row.id), scope = order.context;
  const customer = step(role,row.id), seller = step('seller',row.id);
  if (!row.packet) {
    const receiver = await ephemeral(), sender = await ephemeral();
    const draw = crypto.getRandomValues(new Uint32Array(1))[0];
    const {packet,details} = await encryptOrder(order,source,receiver.publicKey,draw);
    const {factor,ext,secretHash,secret} = details;
    const context = scope + packet.digest;
    const wrapped = await seal(await wrapKey(sender.privateKey,receiver.publicKey,context),context,
                               encode({factor,ext,secretHash}));
    const received = decode(await unseal(await wrapKey(receiver.privateKey,sender.publicKey,context),context,wrapped));
    check(received.factor===factor && received.secretHash===secretHash && !('secret' in received),'买家专属包核验失败');
    row.details = {...received,receiver:receiver.publicKey,draw,sample:''};
    row.packet = {...packet,cipher:hex(packet.cipher)};
    row.pendingSecret = secret;
    row.packageDigest = packet.digest;
    row.bytes = source.size;
    row.fields = await commitments(scope,packet,row.details);
    save();
  }
  const packet = {...row.packet,cipher:binary(row.packet.cipher)};
  check(await digest(packet.cipher)===row.packageDigest,'传输的密文摘要不符');
  if (row.pendingSecret) {
    await sealSale(order,{packet,details:{...row.details,secret:row.pendingSecret}},seller);
    delete row.pendingSecret;
    save();
  }
  if (!row.rejectedModified) {
    const hash = row.fields.packageHash;
    await customer('verify',{...row.fields,packageHash:(hash[0]==='0'?'1':'0') + hash.slice(1)}, /专属钥匙包/);
    row.rejectedModified = true;
  }
  check((await customer('verify',row.fields)).verified===true,'未通过原包签单及托管回执核验');
  row.verified = true;
  save();
}

async function advance(role) {
  const state = await read(role);
  const row = journal.orders[role] ??= {};
  const listing = state.listings.find(l=>l.id===journal.listing);
  check(listing && listing.seller===journal.dids.seller && listing.offchain===true &&
        listing.fingerprint===journal.fingerprint && listing.price===price && listing.license==='use' &&
        listing.mode==='bundle' && listing.delivery==='key', '成交前挂单核对失败');
  const trades = state.trades.filter(t=>t.listingId===listing.id && t.buyer===state.did);
  check(trades.length<=1,'存在多笔同一验收订单，停止付款');
  const [trade] = trades;
  if (!trade) {
    check(!row.id,'原订单在当前社区不可用，停止重建');
    const result = await submit(role,'buy',{listingId:listing.id,price});
    check(result.status==='ordered' && /^[a-f0-9]{32}$/.test(result.orderId),'下单回执异常');
    row.id = result.orderId;
    save();
    return advance(role);
  }
  check((!row.id || trade.id===row.id) && trade.seller===journal.dids.seller && trade.network==='xctest2' &&
    trade.amount===price && trade.commission==='0' && trade.sellerNet===price &&
    [trade.fundingFee,trade.lockFee,trade.settleFee].every(n=>n===fee),'原订单身份、网络或金额发生变化');
  row.id = trade.id;
  const customer = step(role,row.id);
  if (row.status!==trade.status || row.lockHeight!==trade.lockHeight)
    log({role,id:row.id,status:trade.status,at:state.chain.height,lockHeight:trade.lockHeight,firstRefund:trade.firstRefund});
  row.status = trade.status;
  if (word(trade.termsTxId)) {
    check(!row.funding || row.funding===trade.termsTxId,'原存证交易发生变化');
    row.funding = trade.termsTxId;
  }
  if (word(trade.termsHash)) {
    check(!row.termsHash || row.termsHash===trade.termsHash, '成交摘要已变化');
    row.termsHash = trade.termsHash;
  }
  if (word(trade.lockTxId)) row.lock = trade.lockTxId;
  if (trade.lockHeight) Object.assign(row,{lockHeight:trade.lockHeight,firstRefund:trade.firstRefund});
  save();
  if (['ordered','expired'].includes(trade.status)) {
    if (!row.verified) await deliver(role,state,row);
    if (trade.fundingPending && row.waitAt===state.chain.height) return;
    check(row.verified && !row.pendingSecret && !trade.disclosureRisk,'未验包或已有揭示记录，停止锁款');
    const record = decode(readFileSync(filename));
    check(record.orders[role]?.id===row.id && record.listing===journal.listing, '本机验收单尚未落盘');
    const result = await customer('lock',row.fields);
    check(word(result.txId) && ['fundingPending','pending'].includes(result.status),'锁款回执异常');
    if (result.status==='fundingPending') {
      check(!row.funding || row.funding===result.txId,'重复备款');
      row.funding = result.txId;
      row.waitAt = state.chain.height;
    } else row.lock = result.txId;
    log({role,at:state.chain.height,submitted:result.status,txId:result.txId});
    save();
    return;
  }
  if (['pending','claimPending','refundPending'].includes(trade.status)) return;
  if (['locked','refundable'].includes(trade.status) && role==='refund' && !row.receiptVerified) {
    const ticket = await customer('refundTicket');
    check(ticket.lockTxId===row.lock && row.firstRefund===row.lockHeight+37,'原签退凭据核对失败');
    row.receiptVerified = true;
    save();
  }
  if (trade.status==='locked') return;
  if (trade.status==='refundable') {
    check(role==='refund' && state.chain.height+1>=row.firstRefund && !trade.disclosureRisk,'未到约定签退高度或存在交付风险');
    const result = await customer('refund');
    check(result.status==='refundPending' && word(result.txId),'未收到原单签退回执');
    log({role,at:state.chain.height,submitted:result.status,txId:result.txId});
    return;
  }
  if (trade.status==='unknown' || trade.status==='detached') throw new Again('原单状态待核，冻结新付款');
  check(word(row.funding) && word(row.termsHash) && word(row.lock) &&
        (role==='buyer'?isConfirmed(trade):isRefunded(trade)), '结算分支、交易号或确认高度异常');
  Object.assign(row,{settlement:trade.txId,height:trade.height});
  if (role==='refund') {
    check(!trade.delivered && !canReview(trade) && !trade.disclosureRisk,'退款单不应开包或评价');
    if (!row.refundCannotOpen) await customer('open',{},/尚未核实有效领取/);
    row.refundCannotOpen = true;
  } else {
    if (!row.accepted) {
      const {secret} = await customer('open');
      const {file} = await openOrder(orderOf(state,row.id),{...row.packet,cipher:binary(row.packet.cipher)},row.details,secret);
      check(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(await source.arrayBuffer())), '解密后的文件内容不符');
      if (!trade.delivered) check((await customer('accept',{digest:row.packageDigest})).delivered,'签收失败');
      row.accepted = true;
      save();
      log({role,event:'verified and accepted',bytes:file.size,height:row.height,txId:row.settlement});
    }
    await feedback(row);
  }
  save();
}

async function feedback(order) {
  const f = journal.feedback;
  if (f.confirmed) return;
  const state = await read('buyer');
  const r = state.reviews.find(v=>v.tradeId===order.id && v.author===state.did);
  if (r) {
    check(r.text===review && r.score===5 && (!f.reviewId || f.reviewId===r.id),'评价内容或交易不符');
    f.reviewId = r.id;
    if (r.reply!=null) {
      check(r.reply===reply,'回复内容不符');
      f.confirmed = true;
      log({event:'feedback confirmed',reviewId:r.id,replyId:f.replyId});
      save();
      return;
    }
  }
  const [role,type,fields] = r ? ['seller','reply',{reviewId:r.id,text:reply}]
    : ['buyer','review',{tradeId:order.id,score:5,text:review}];
  const actor = role==='seller' ? await read(role) : state;
  if (role==='seller' && actor.reviews.some(v=>v.id===r.id && v.reply!=null)) return;
  const key = type+'Id';
  const pending = actor.pendingRecords?.filter(p=>p.type===type) || [];
  if (pending.length) {
    check(f[type+'Requested'] && pending.length===1 && (!f[key] || pending[0].txId===f[key]),
          '存在未识别的待确认记录，暂停重新签字');
    f[key] = pending[0].txId;
    save();
    if (pending[0].status==='pending') return;
    await submit(role,'retryRecord',{txId:f[key]});
    return;
  }
  check(!f[key],'原评价或回复不可核实，暂停重新签字');
  f[type+'Requested'] = true;
  save();
  const result = await submit(role,type,fields);
  check(word(result.txId) && ['pending','confirmed'].includes(result.status),'未收到评价或回复交易编号');
  f[key] = result.txId;
  save();
  log({role,submitted:type,txId:result.txId});
}

async function reconcile() {
  const {orders:{buyer:b,refund:r}, feedback:f} = journal;
  check(b.packageDigest!==r.packageDigest && b.funding!==r.funding && b.lock!==r.lock,'两笔订单未完全隔离');
  const results = {};
  for (const [role,payments] of Object.entries({
    refund:[[r.funding,-50000],[r.lock,-1100000],[r.settlement,1000000]],
    buyer:[[b.funding,-50000],[b.lock,-1100000],[f.reviewId,-50000]],
    seller:[[b.settlement,1000000],[f.replyId,-50000]]
  })) {
    const w = await wallet(role);
    let net = 0n;
    for (const [id,delta] of payments) {
      check(word(id), '缺少验收交易号，请核对原链上记录');
      const item = w.history.find(e=>e.txId===id);
      check(item && item.confirmations>0 && BigInt(item.amount)===BigInt(delta),'链上交易与钱包净额不符');
      net += BigInt(item.amount);
    }
    results[role] = {net:String(net),height:w.height,available:w.available,reserved:w.reserved};
  }
  journal.balanceCheck = results;
  journal.completedAt = new Date().toISOString();
  save();
  log({event:'complete',orders:2,transactions:8,balances:results});
}

async function main() {
  storage();
  if (journal.completedAt) return log({event:'already complete',completedAt:journal.completedAt});
  let ready = false, previous = '', pauses = 0;
  for (;;) {
    try {
      if (!ready) { await prepare(); ready = true; }
      // 先分别投递两单的备款，无需等待第一笔的领取或到期。
      const progress = await Promise.allSettled(buyers.map(advance));
      const failures = progress.filter(p=>p.status==='rejected').map(p=>p.reason);
      if (failures.length) throw failures.find(e=>!(e instanceof Again)) || failures[0];
      const {buyer,refund} = journal.orders;
      if (refund.refundCannotOpen && buyer.accepted && journal.feedback.confirmed) {
        await reconcile();
        return;
      }
      const height = (await read('seller')).chain.height;
      const now = [height,buyer.status,refund.status].join('/');
      if (now!==previous) log({height,buyer:buyer.status,refund:refund.status,firstRefund:refund.firstRefund});
      previous = now;
      pauses = 0;
    } catch (error) {
      if (!(error instanceof Again) || ++pauses>90) throw error;
      if (pauses===1 || pauses%10===0) log({event:'waiting',reason:error.message,pauses});
    }
    await wait(live ? 7000 : 500);
  }
}

try { await main(); }
catch (error) {
  const location = /team-trade\.mjs:(\d+)/.exec(error.stack || '')?.[1];
  log({event:'stopped',location,reason:error instanceof Halt || error instanceof Again
    ? error.message : '本地验收未通过，已保留原交易进度'});
  process.exitCode = 1;
} finally { db?.close(); }
