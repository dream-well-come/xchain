export function fixtures(now = Date.now()) {
  const identities = [
    ['alex', 'Alex Chen'], ['lin', 'lin.wang'], ['zhou', 'data.zhou'], ['lab', 'retail.lab'],
    ['city', 'city.analyst'], ['liu', 'm.liu'], ['nlp', 'nlp.team'], ['agent', '零售分析 AI'],
  ].map(([id, name]) => ({ did: 'did:demo:' + id, name }));
  const [alex, lin, zhou, lab, city, liu, nlp, agent] = identities.map(i => i.did);
  identities[7].ownerDid = lab;

  const asset = (owner, fingerprint, title, summary, tags, level = 'processed') =>
    ({ owner, fingerprint, title, summary, tags, level });
  const assets = [
    asset(lin, 'demo:a7f391c2', '2025 华东便利店销售明细', '覆盖华东六省便利店，按月、门店和品类汇总销量与销售额，已统一字段。', ['零售', '华东']),
    asset(zhou, 'demo:bef8f3cd', '餐饮门店点评语料', '约 12 万条餐饮点评，已去噪并标注情感。可按品类统计好评率与高频词。', ['文本', '餐饮']),
    asset(city, 'demo:90acb128', '商圈客流原始记录', '门店传感器采集的客流记录，保留时间戳和门店编号，未清洗异常值。', ['客流', '商圈'], 'raw'),
    asset(alex, 'demo:c8420a65', '连锁品牌分析报告', '按区域对比门店经营趋势，拆解各品类的销售贡献，附季度变化图表。', ['报告', '连锁']),
    asset(liu, 'demo:ab5503fe', '季度经营流式数据', '按次提供单个季度的门店经营记录，含客单价、成交笔数和退货率。', ['流式', '经营']),
    asset(zhou, 'demo:cd1f5c51', '电商商品图像样本', '已分类的商品图像，含品类与包装标签，可用于训练商品识别模型。', ['图像', '零售']),
    asset(alex, 'demo:1fd488c0', '会员消费标签包', '按消费频次、品类偏好及复购周期整理的匿名会员标签。', ['会员', '零售']),
  ];
  const listings = [
    ['1240', 'use', 'bundle', 'key'], ['620', 'use', 'perUse', 'result'],
    ['465', 'use', 'bundle', 'key'], ['775', 'use', 'bundle', 'key'],
    ['78', 'resell', 'perUse', 'key'], ['1080', 'train', 'bundle', 'key'],
  ].map(([price, license, mode, delivery], i) => {
    const { owner: seller, fingerprint, title, summary, tags, level } = assets[i];
    return { id: 'l' + (i + 1), seller, fingerprint, title, summary, tags: [...tags], level, price, license, mode, delivery };
  });

  const trades = [], reviews = [];
  function sale(number, buyer, score, text, { author = buyer, reply } = {}) {
    const { id: listingId, seller, price: amount } = listings[number - 1];
    const n = trades.length + 1;
    const id = 't' + n;
    trades.push({ id, listingId, buyer, seller, amount, status: 'confirmed', txId: 'demo-tx-' + n,
      height: 12000 + n, index: 0, delivered: true });
    reviews.push({ id: 'r' + n, tradeId: id, author, score, text, ...(reply && { reply }) });
  }
  sale(1, lab, 5, '门店和品类字段完整。');
  sale(1, nlp, 4, '月份覆盖齐全，需要自行补充区域编码。');
  sale(2, lab, 5, '情感分布统计清楚。');
  sale(2, agent, 4, '按品类汇总便于对比。');
  sale(2, lab, 5, '第二次查询的口径一致。');
  sale(3, lab, 4, '原始时间戳保留完整。');
  sale(3, nlp, 5, '可以直接关联门店编号。');
  sale(4, agent, 4, '门店对比一目了然。');
  sale(5, agent, 5, '按季度取数很方便。');
  sale(5, nlp, 5, '字段口径稳定。');
  sale(6, city, 5, '图像分类符合说明。');
  sale(4, nlp, 5, '报告清晰，授权明确。', { reply: '感谢反馈，欢迎再次交流。' });
  sale(2, alex, 5, '统计维度说明详细。', { author: zhou });

  const statements = [{ id: 's1', fingerprint: assets[0].fingerprint, author: lin,
    text: '本数据来自合作门店的月度汇总，已移除会员标识。' }];
  const demand = (id, buyer, title, summary, budget, days, deliveries, tags) =>
    ({ id, buyer, title, summary, budget, expiresAt: now + days * 86400000, deliveries, tags });
  const demands = [
    demand('d1', lab, '华东便利店全年销售数据', '需要 2025 全年按门店和品类拆分的月度销售额。', '1500', 7, ['key'], ['零售', '华东']),
    demand('d2', nlp, '餐饮点评情感分析', '希望按菜系和门店类型统计正负面评价占比。', '800', 5, ['result'], ['文本', '餐饮']),
    demand('d3', liu, '商圈客流原始数据', '用于分析客流高峰时段，需保留时间戳与门店编号。', '500', 3, ['key'], ['客流', '商圈']),
    demand('d4', lab, '连锁品牌分析报告', '需要对比门店表现、品类结构和季度趋势，供内部复盘。', '1200', 10, ['key', 'result'], ['报告', '连锁']),
  ];
  for (const rows of [listings, demands]) rows.forEach((row, i) => { row.publishedAt = now - (i + 1) * 3600000; });
  return { identities, assets, listings, trades: trades.reverse(), reviews, statements, demands, offers: [] };
}
