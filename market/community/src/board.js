import { createHash, randomUUID } from 'node:crypto';

const sampleHash = text => createHash('sha256').update(text).digest('hex');

// 链下需求与报价。仅向经过社区业务校验的服务层提供写入接口。
export function createBoard(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS demands (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS samples (hash TEXT PRIMARY KEY, content TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS offers (
      demandId TEXT REFERENCES demands(id), listingId TEXT NOT NULL, seller TEXT NOT NULL,
      PRIMARY KEY (demandId, listingId)
    )`);
  const demands = db.prepare('SELECT id,body FROM demands ORDER BY rowid DESC');
  const offers = db.prepare('SELECT demandId,listingId,seller FROM offers ORDER BY rowid DESC');
  const add = db.prepare('INSERT INTO demands VALUES (?, ?)');
  const edit = db.prepare(`UPDATE demands SET body=json_set(?, '$.publishedAt', json_extract(body,'$.publishedAt'))
    WHERE id=? AND json_extract(body,'$.buyer')=? AND coalesce(json_extract(body,'$.revision'),0)=?
    AND json_extract(body,'$.expiresAt')>? AND NOT EXISTS (SELECT 1 FROM offers WHERE demandId=demands.id)`);
  const offer = db.prepare(`INSERT INTO offers SELECT id, ?, ? FROM demands
    WHERE id=? AND coalesce(json_extract(body,'$.revision'),0)=? ON CONFLICT DO NOTHING`);
  return {
    // 正文留在社区库，只有有效挂单可按其摘要读取。
    saveSample(text) {
      const hash = sampleHash(text);
      db.prepare('INSERT OR IGNORE INTO samples VALUES (?, ?)').run(hash, text);
      return hash;
    },
    sample(hash) {
      const text = db.prepare('SELECT content FROM samples WHERE hash=?').get(hash)?.content;
      if (text == null || sampleHash(text) !== hash) throw new Error('样本缺失或与挂单摘要不符');
      return text;
    },
    read() {
      return {
        demands: demands.all().map(row => ({ ...JSON.parse(row.body), id: row.id })),
        offers: offers.all(),
      };
    },
    editDemand({ type, demandId, demandRevision, ...data }) {
      const body = JSON.stringify({ ...data, revision:demandRevision + 1 });
      if (!edit.run(body, demandId, data.buyer, demandRevision, Date.now()).changes) {
        throw new Error('需求已修改、截止或收到响应，请刷新核对');
      }
    },
    post({ type, ...data }) {
      if (type === 'demand') add.run(randomUUID(), JSON.stringify({ ...data, publishedAt: Date.now() }));
      else if (type === 'offer') {
        if (!offer.run(data.listingId, data.seller, data.demandId, data.demandRevision ?? 0).changes) {
          throw new Error('需求已修改或已提交过该挂单，请刷新核对');
        }
      } else throw new Error('不支持的需求操作');
    },
  };
}
