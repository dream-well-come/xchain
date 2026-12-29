// 默认验证 2 GiB，LARGE_MIB=64 快速回归。大一字节的拒绝测试始终使用完整上限。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createReadStream } = require('node:fs');
const { mkdtemp, open, rm, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { click, dialog, input, interruptFirstBlock, openCheckout, freePort } = require('./verify-rc2.cjs');

const limit = 2 ** 31;
const isolated = process.argv[2];
const bytes = Number(process.env.LARGE_MIB || 2048) * 2 ** 20;
const transferTimeout = Number(process.env.LARGE_TIMEOUT_MS || 1800000);
const title = '大文件传输验收';
const started = Date.now();
const log = (...parts) => console.log(Math.round((Date.now() - started) / 1000) + 's', ...parts);

async function sparse(path, size) {
  const file = await open(path, 'wx');
  try {
    await file.truncate(size);
    // 在不同位置保留不同的非零标记，检查块次序、跨块边界和末尾。
    for (let i = 0; i + 32 < size; i += 2 ** 20) {
      await file.write('PRIVATE-LARGE-' + i, Math.max(0, i - 8));
    }
    await file.write('end', size - 3);
    assert.equal((await file.stat()).size, size);
  } finally { await file.close(); }
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path, { highWaterMark: 2 ** 20 })) hash.update(data);
  return hash.digest('hex');
}

async function ready(p, target, timeout = 600000) {
  const error = p.locator('dialog[open] .source-error, dialog[open] .error:not(:empty)');
  await target.or(error).first().waitFor({ timeout });
  if (await error.isVisible()) throw new Error(await error.innerText());
}

async function verify() {
  assert.ok(Number.isInteger(bytes / 2 ** 20) && bytes > 0 && bytes <= limit, 'LARGE_MIB 必须是 1 至 2048 的整数');
  assert.ok(Number.isSafeInteger(transferTimeout) && transferTimeout > 0, 'LARGE_TIMEOUT_MS 必须是正整数');
  process.env.PORT = process.env.LARGE_TEST_PORT || await freePort();
  process.env.ICE_SERVERS = '[]';
  const { serveDemo } = await import('./demo/server.js');
  const { createDemo } = await import('./demo/adapter.js');
  const dir = await mkdtemp(join(tmpdir(), 'community-large-'));
  const source = join(dir, 'large.bin'), over = join(dir, 'oversize.bin');
  const origin = 'http://127.0.0.1:' + process.env.PORT;
  const contexts = [], errors = [];
  const demo = isolated ? await (await import('./rc2/server.mjs')).createHost({ isolated }) : createDemo();
  const server = serveDemo(demo);
  let progress, memory;
  try {
    await once(server, 'listening');
    await sparse(over, limit + 1);
    await sparse(source, bytes);
    // 临时独立配置目录避免无痕模式按内存限制站点配额。测试结束清理浏览器副本和下载。
    async function device(name) {
      const context = await chromium.launchPersistentContext(join(dir, name), {
        ...(process.env.CHROME_BIN ? { executablePath:process.env.CHROME_BIN } : { channel:'chrome' }),
        acceptDownloads: true, downloadsPath: join(dir, name + '-downloads'),
      });
      contexts.push(context);
      const p = context.pages()[0] || await context.newPage();
      p.setDefaultTimeout(30000);
      p.on('pageerror', e => errors.push(e.message));
      p.on('request', r => {
        if (r.url().includes('/api/') && /PRIVATE-LARGE-|large\.bin/.test(r.postData() || '')) errors.push('请求中出现文件内容或路径');
      });
      await p.goto(origin);
      await p.locator('.grid').waitFor();
      log(name, '站点存储配额', await p.evaluate(async () => (await navigator.storage.estimate()).quota));
      return p;
    }
    const seller = await device('seller'), buyer = await device('buyer');
    if (bytes > 32 * 2 ** 20) {
      await seller.evaluate(() => {
        const phases = window.filePhases = [];
        const observer = new MutationObserver(() => {
          const text = [...document.querySelectorAll('dialog [role=status], [data-auto-transfer]')].map(el => el.textContent).join(' ');
          for (const phase of ['正在校验原件指纹', '正在核对原件并加密本机副本', '正在保存本机加密副本',
            '正在准备本单密文', '正在保存本单密文', '正在传输密文']) {
            if (text.includes(phase) && !phases.includes(phase)) phases.push(phase);
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
    }
    const samples = [0, 0];
    memory = setInterval(() => {
      [seller,buyer].forEach((p,i) => p.evaluate(() => performance.memory?.usedJSHeapSize || 0)
        .then(value => { samples[i] = Math.max(samples[i], value); }).catch(() => {}));
    }, 3000);
    const buyerName = isolated ? '测试买家' : 'retail.lab';
    await buyer.locator('.switch select').selectOption({ label:buyerName });
    await buyer.locator('.account').getByText(buyerName).waitFor({ state:'attached' });
    await click(seller, '发布数据');
    const setup = dialog(seller);
    const files = setup.locator('[data-source-file]');
    await files.setInputFiles(over);
    await setup.locator('.source-error').filter({ hasText: /2\s*Gi?B/i }).waitFor();
    assert.ok(await setup.locator('footer .primary').isDisabled());
    log('已拒绝', limit + 1, '字节');

    await files.setInputFiles(source);
    const fingerprint = setup.locator('[data-source-hash]');
    const expected = await sha256(source);
    await ready(seller, fingerprint);
    assert.equal(await input(setup, 'fingerprint').inputValue(), 'sha256:' + expected);
    log('原件指纹通过', bytes, expected);
    await input(setup, 'title').fill(title);
    await input(setup, 'summary').fill('大文件隔离测试');
    await input(setup, 'price').fill('0.01');
    await click(dialog(seller), '确认发布');
    await ready(seller, seller.locator('.grid').getByText(title));
    log('挂单发布完成');
    if (isolated) {
      await buyer.evaluate(interruptFirstBlock);
      await click(seller, '我的交易');
    }
    await click(buyer, '刷新记录');
    await click(buyer.locator('.grid .card').filter({ hasText: title }), '发起交易');
    await dialog(buyer).locator('footer .primary').click();
    const active = p => p.locator('.trade').filter({ hasText: title });
    if (!isolated) {
      await click(active(buyer), '接收数据');
      await click(dialog(buyer), '开始接收');
      await click(seller, '我的交易');
      await click(active(seller), '发送数据');
      await click(dialog(seller), '连接并发送');
    }
    log(isolated ? '等待自动直传与首次断线重试' : '双方已启动 WebRTC 传输');
    const status = isolated ? active(buyer).locator('[data-auto-transfer]') : dialog(buyer).locator('.transfer-status');
    progress = setInterval(async () => {
      try { log(await status.innerText({ timeout: 3000 })); } catch {}
    }, 30000);
    const save = dialog(buyer).locator('a[download]');
    if (isolated) {
      await Promise.all([active(buyer).locator('[data-auto-transfer][data-stage=ready]').waitFor({ timeout:transferTimeout }),
        active(seller).getByText(/已发送/).first().waitFor({ timeout:transferTimeout })]);
      assert.deepEqual(await buyer.evaluate(() => window.offsets), [0,524288]);
      log('从 524288 字节继续，接收完成，重新打开页面后核对锁款');
      await buyer.reload();
      await click(buyer, '我的交易');
      await openCheckout(buyer, active(buyer), transferTimeout);
      await click(dialog(buyer), '确认锁款');
      await ready(buyer, dialog(buyer).getByText(/领取交易已确认/));
      await click(dialog(buyer), '返回交易');
      await click(active(buyer), '核验原件');
      await ready(buyer, save);
    } else {
      await Promise.all([ready(buyer, save, transferTimeout), ready(seller, dialog(seller).getByText(/买家已校验数据并签收/), transferTimeout)]);
    }
    clearInterval(progress);
    if (!isolated) {
      const timing = await dialog(seller).locator('[data-file-timing]').textContent();
      log('卖方用时', timing);
      assert.match(timing, /本机读写 .*加解密与校验 .*网络收发与等待/);
    }
    if (bytes > 32 * 2 ** 20) {
      const phases = await seller.evaluate(() => window.filePhases);
      log('卖方处理阶段', phases);
      assert.deepEqual(phases, ['正在校验原件指纹', '正在核对原件并加密本机副本', '正在保存本机加密副本',
        '正在准备本单密文', '正在保存本单密文', '正在传输密文']);
    }
    const service = isolated ? await demo.forRequest({}) : demo.forUser();
    const t = (await service.read()).trades[0];
    if (isolated) assert.equal(t.settlement, 'claimed');
    assert.ok(t.status === 'confirmed' && t.delivered && t.fingerprint === 'sha256:' + expected);
    log('签收完成，开始下载核对');
    const [download] = await Promise.all([buyer.waitForEvent('download'), save.click()]);
    const path = await download.path();
    assert.match(download.suggestedFilename(), /\.zip$/);
    assert.ok((await stat(path)).size > bytes);
    // 用独立实现流式解包，大文件不读入 JS 堆。zipfile 在读至末尾时还会复核 CRC。
    const unpacked = execFileSync(process.env.XCHAIN_PYTHON || 'python3', ['-IB', '-c', `
import hashlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.namelist() == ['XCHAIN-PROTECTED-v1.txt', 'original.bin']
    assert 'large.bin' in z.read('XCHAIN-PROTECTED-v1.txt').decode()
    assert z.getinfo('original.bin').file_size == int(sys.argv[2])
    h = hashlib.sha256()
    with z.open('original.bin') as member:
        for chunk in iter(lambda: member.read(2**20), b''):
            h.update(chunk)
    print(h.hexdigest())
`, path, String(bytes)], {encoding:'utf8'}).trim();
    assert.equal(unpacked, expected);
    assert.deepEqual(errors, []);
    log('下载大小和 SHA-256 核对通过', bytes, '字节');
    log('JS 堆采样最大值（卖家、买家，非进程内存）', samples);
  } finally {
    clearInterval(memory);
    clearInterval(progress);
    await Promise.allSettled(contexts.map(context => context.close()));
    server.close();
    demo.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
