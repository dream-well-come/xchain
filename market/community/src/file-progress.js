// 只在当前页面累计文件处理用时。网络计时包含对端处理和回执等待，不表示链路速率。
const labels = { io: '本机读写', crypto: '加解密与校验', network: '网络收发与等待' };
const seconds = ms => ms < 100 ? '不足 0.1 秒' : (ms / 1000).toFixed(1) + ' 秒';

export function fileProgress(render, now = () => performance.now()) {
  const times = {};
  let phase = '', done = 0, total = 0, last = -Infinity;
  function report(force = false, active, elapsed = 0) {
    if (!force && now() - last < 200) return;
    last = now();
    const percent = total ? Math.floor(100 * done / total) : null;
    const text = phase && phase + (percent == null ? '…' : ' · ' + percent + '%');
    const timing = Object.entries(labels).filter(([key]) => key in times || key === active)
      .map(([key, name]) => name + ' ' + seconds((times[key] || 0) + (key === active ? elapsed : 0))).join(' · ');
    render({ phase, text, percent, timing });
  }
  return {
    update(label, offset = 0, size = 0) {
      const changed = phase !== label;
      phase = label;
      done = offset;
      total = size;
      report(changed || done === total);
    },
    reset() {
      for (const key of Object.keys(times)) delete times[key];
      phase = '';
      done = total = 0;
      report(true);
    },
    async measure(category, operation) {
      const start = now();
      // 单次 IndexedDB 写入、等待对端准备等没有可读的字节进度。
      const timer = setInterval(() => report(true, category, now() - start), 1000);
      try { return await operation(); }
      finally {
        clearInterval(timer);
        times[category] = (times[category] || 0) + now() - start;
        report();
      }
    },
  };
}

export function measure(meter, category, operation) {
  return meter ? meter.measure(category, operation) : operation();
}

export function transferProgress(bar, status, timing) {
  timing.title = '仅统计本次文件处理。网络用时包含等待对端准备密文和确认写入的时间。';
  const meter = fileProgress(({ text, percent, timing: summary }) => {
    if (text) {
      status.textContent = text;
      bar.hidden = percent == null;
      if (percent != null) bar.value = percent;
    }
    timing.textContent = summary;
    timing.hidden = !summary;
  });
  return {
    ...meter,
    reset() {
      meter.reset();
      status.textContent = '';
      bar.hidden = true;
      bar.value = 0;
    },
  };
}
