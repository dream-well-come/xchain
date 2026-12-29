import test from 'node:test';
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { setImmediate as frame } from 'node:timers/promises';
import { createHost } from '../rc2/server.mjs';
import { tradeNotices } from '../src/views.js';

test('到期与主动取消展示不同，备款和锁款后不显示未付款倒计时', () => {
  const notice = order => tradeNotices({unpaidUntil: 1790000000000, ...order}, {height: 100});
  assert.match(notice({status:'ordered'}), /未备款将于.*自动释放/);
  assert.match(notice({status:'failed',releasedAt:1790000000000}), /订单超时未付款，已自动释放/);
  assert.doesNotMatch(notice({status:'failed'}), /自动释放/);
  assert.doesNotMatch(notice({status:'ordered',fundingPending:true}), /自动释放/);
  for (const status of ['expired','pending','unknown','detached','locked','refundable','confirmed','refunded'])
    assert.doesNotMatch(notice({status}), /自动释放/);
  for (const unpaidUntil of [null,undefined,NaN,'<img>'])
    assert.doesNotMatch(notice({status:'ordered',unpaidUntil}), /自动释放|<img>/);
});

test('没有浏览器也会定时核对，不积压请求，失败后下一轮重试，关停后不再触发', async t => {
  const worker = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
  const calls = [];
  worker.stdin.on('data',line => calls.push(JSON.parse(line)));
  const timers = [];
  const set = t.mock.method(globalThis,'setInterval',(tick,ms) => {
    const task = { tick,ms,unref() { return this; } };
    timers.push(task);
    return task;
  });
  const clear = t.mock.method(globalThis,'clearInterval',task => { if (task) task.closed = true; });
  const spawn = t.mock.method(child,'spawn',() => worker);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    set.mock.restore();
    clear.mock.restore();
  });
  const respond = value => worker.stdout.write(JSON.stringify(value)+'\n');
  respond({ready:true});
  const host = await createHost({isolated:'/unused/offline-node'});
  t.after(() => host.close());
  const expiry = timers.find(x => x.ms === 60000);
  assert.ok(expiry);
  const pending = expiry.tick();
  await frame();
  assert.deepEqual(calls,[{op:'expireUnpaid'}]);
  await expiry.tick();
  assert.equal(calls.length,1);
  const log = t.mock.method(console,'error',()=>{});
  respond({error:'offline'});
  await pending;
  assert.equal(log.mock.callCount(),1);
  const next = expiry.tick();
  await frame();
  assert.equal(calls.length,2);
  respond({result:1});
  await next;
  host.close();
  assert.ok(expiry.closed);
  await expiry.tick();
  assert.equal(calls.length,2);
});
