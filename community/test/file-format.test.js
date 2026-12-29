import test from 'node:test';
import assert from 'node:assert/strict';
import { datasetFile, fingerprintOf } from '../src/fingerprint.js';
import { downloadName, safeFileName, safeExtension, sourceExtension, verifiedDownload, prepareDownload } from '../src/file-format.js';
import { datasetMembers } from '../src/dataset-members.js';
import { prepareSource } from '../src/publish-source.js';
import { commitments, encryptOrder, openOrder } from '../src/rc2-package.js';
import { checkedFile } from '../src/vault.js';

const types = {
  docx:['word/document.xml','wordprocessingml.document'],
  pptx:['ppt/presentation.xml','presentationml.presentation'],
  xlsx:['xl/workbook.xml','spreadsheetml.sheet']
};
const member = (name, text = '<xml/>') => new File([text],name);

test('单件原名限于安全短名，篡改或剥离原名不能复用原签单，老包仍按标题下载', async () => {
  for (const name of ['../a.pdf','c:\\文件.csv','目录／a.csv','NUL.txt','a:b.pdf','a\u202e.exe.csv','a.pdf ',
    'CON.txt','.env','a\n.exe','a"b.txt','a<.csv','a'.repeat(256),'中'.repeat(86),null,[],{}])
    assert.equal(safeFileName(name),undefined);
  const raw = member('data.csv','id,amount\n1,19');
  const fileName = '门店.2026.CSV';
  Object.defineProperty(raw,'fileName',{value:fileName});
  const order = {context:'test-name', listing:{fingerprint:await fingerprintOf(raw)}};
  const {packet,details} = await encryptOrder(order,raw,'04'+'ab'.repeat(64),1);
  const {secret,...buyer} = details;
  assert.equal(buyer.fileName,fileName);
  const signed = await commitments(order.context,packet,buyer);
  assert(!JSON.stringify({packet,signed}).includes(fileName));
  for (const changed of ['不同.csv',undefined])
    assert.notEqual((await commitments(order.context,packet,{...buyer,fileName:changed})).packageHash,signed.packageHash);
  for (const changed of ['evil.exe','../file.csv',[],null])
    await assert.rejects(commitments(order.context,packet,{...buyer,fileName:changed}), /钥匙包内容无效/);
  for (const name of [fileName,undefined]) {
    const {file,saved} = await openOrder(order,packet,{...buyer,fileName:name},secret);
    assert.equal(file.name,'data.csv');
    assert(!JSON.stringify(file).includes(fileName));
    for (const f of [file,await checkedFile(packet,saved,order.listing.fingerprint)]) {
      const result = await prepareDownload(f,'旧单');
      assert.equal(result.name,name || '旧单.csv');
      assert.equal(result.blob,f);
    }
  }
});

test('受限和未知单件只包装下载副本，内部原件、警示、转售许可、改名和取消', async () => {
  for (const name of ['data.exe','data.xlsm','data.docx.js','data.sh','data.html','data.svg','data.unknown','未知']) {
    const raw = member('data.bin','inert test data ' + name);
    Object.defineProperty(raw,'fileName',{value:name});
    const {blob,warning,name:download} = await prepareDownload(raw,'标题');
    assert.match(download,/\.zip$/);
    assert.match(warning,/勿直接运行/);
    const members = await Array.fromAsync(datasetMembers(blob,undefined,true));
    assert.deepEqual(members.map(f=>f.name),['XCHAIN-PROTECTED-v1.txt','original.bin']);
    assert.ok((await members[0].text()).includes(name));
    assert.deepEqual(await members[1].arrayBuffer(),await raw.arrayBuffer());
    const fingerprint = await fingerprintOf(raw);
    const state = {did:'A',assets:[],canSaveAsset:true,trades:[{id:'T',amount:'10',seller:'B',buyer:'A',
      delivery:'key',fingerprint,license:'use',status:'confirmed',txId:'tx',height:1,index:0,delivered:true}]};
    for (const renamed of ['改名.zip','改名.bin']) {
      const input = {kind:'local',files:[new File([blob],renamed)]};
      assert.equal((await prepareSource(state,input)).blocked,true);
      state.trades[0].license = 'resell';
      assert.equal((await prepareSource(state,input)).blocked,false);
      state.trades[0].license = 'use';
    }
    await assert.rejects(prepareDownload(raw,'标题',AbortSignal.abort()),{name:'AbortError'});
  }
});

// 用项目自己的 ZIP32 STORE 写入合成清单。实际压缩的 Office 样本另用 Chrome 下载验证。
async function sample(ext, {mime = types[ext][1], more = [], xml, rels = true} = {}) {
  const main = types[ext][0];
  return datasetFile([member('[Content_Types].xml',xml ??
    "<Types><Override ContentType='application/vnd.openxmlformats-officedocument." + mime +
    ".main+xml' PartName='/" + main + "'/></Types>"), member(main),
    ...(rels ? [member('_rels/.rels')] : []), ...more.map(path=>member(path))]);
}

test('安全后缀不区分文件名大小写，与钱包短后缀格式相容', () => {
  for (const ext of ['csv','jsonl','geojson','pdf','pptx','docx','xlsx','zip','7z','wav','flac','heic',
    'jpg','mp4','webm','sqlite3','parquet','feather','npz','npy','hdf5','yaml','zst']) {
    assert.equal(sourceExtension('门店.2026.' + ext.toUpperCase()),ext);
    assert.match(ext,/^[a-z0-9]{1,8}$/);
  }
  for (const name of ['a.exe','a.bat','a.cmd','a.sh','a.html','a.svg','a.pdf.js','a.xlsm','a.docm','a.pptm',
    'a.docx.','a.xlsx ','a.js\u202epdf.csv','../data.pdf','x\\data.csv','csv','.docx','无后缀',null,['a.pdf']])
    assert.equal(sourceExtension(name),'bin');
  for (const value of [null, ['pdf'], {}, 'EXE', 'x.png', 'png\n']) assert.equal(safeExtension(value),'bin');
});

test('另存名仅使用挂单标题与受限后缀，规避路径、伪装、保留名和重复后缀', () => {
  assert.equal(downloadName('测试5.DOCX','data.docx'),'测试5.docx');
  assert.equal(downloadName('CON','data.csv'),'_CON.csv');
  assert.equal(downloadName('a/b.js','secret.pdf.exe'),'a_b_js.bin');
  assert.equal(downloadName('结果','原始隐私名.docx'),'结果.docx');
  assert.equal(downloadName('甲'.repeat(100),'data.csv'),'甲'.repeat(64) + '.csv');
});

test('历史 bin 凭据首开和重复下载恢复文档，原密文、四项承诺与备份后缀不变', async () => {
  for (const ext of Object.keys(types)) {
    const content = await sample(ext);
    const fingerprint = await fingerprintOf(content);
    const order = {context:'order-' + ext,listing:{fingerprint}};
    for (const suffix of [ext,'bin']) {
      const raw = new File([content], '不公开的名称.' + suffix.toUpperCase());
      const {packet,details} = await encryptOrder(order,raw,'04'+'35'.repeat(64),2);
      const {secret,...buyer} = details;
      assert.equal(buyer.ext,suffix);
      assert.doesNotMatch(JSON.stringify(buyer),/不公开/);
      const before = await commitments(order.context,packet,buyer);
      const {file,saved} = await openOrder(order,packet,buyer,secret);
      assert.equal(saved.ext,suffix);
      const second = await checkedFile(packet,{...buyer,...saved},fingerprint);
      for (const f of [file,second]) {
        assert.equal(f.name,'data.' + ext);
        assert.equal(await fingerprintOf(f),fingerprint);
      }
      assert.deepEqual(await commitments(order.context,packet,{...buyer,...saved}),before);
      for (const value of [null, ['csv'], 123, 'DOCX', 'tool.exe', 'abcdefghi']) {
        await assert.rejects(commitments(order.context,packet,{...buyer,ext:value}), /钥匙包内容无效/);
      }
    }
  }
});

test('普通 ZIP、冲突的类型、伪装文件、宏和损坏目录均不恢复 Office 后缀', async () => {
  const good = await sample('docx'), bytes = Buffer.from(await good.arrayBuffer());
  const dir = bytes.readUInt32LE(bytes.length - 6), altered = [];
  for (const index of [0, 14, 30, 30+bytes.readUInt16LE(26), dir, dir+8, dir+16, dir+42, bytes.length-6]) {
    const bad = Buffer.from(bytes);
    bad[index] ^= 1;
    altered.push(bad);
  }
  for (const content of [
    'ordinary payload',bytes.subarray(0,bytes.length - 1), ...altered,
    await datasetFile([member('note.txt')]),await sample('docx',{rels:false}),
    await sample('docx',{mime:types.pptx[1]}),await sample('docx',{more:[types.xlsx[0]]}),
    await sample('docx',{more:['word/vbaProject.bin']}),await sample('pptx',{more:['ppt/activeX/activeX1.xml']}),
    await sample('xlsx',{more:['xl/macrosheets/sheet1.xml']}),await sample('docx',{mime:'macroEnabled'}),
    await sample('docx',{xml:'<Types>'+' '.repeat(524288)+'</Types>'})
  ]) {
    for (const ext of ['docx','bin']) {
      const f = new File([content],'data.'+ext);
      const result = await verifiedDownload(f,ext);
      assert.equal(result.name,'data.bin');
      assert.deepEqual(await result.arrayBuffer(),await f.arrayBuffer());
    }
  }
  assert.equal((await verifiedDownload(new File([good],'data.pptx'),'pptx')).name,'data.bin');
  await assert.rejects(verifiedDownload(good,'bin',AbortSignal.abort()),{name:'AbortError'});
});

test('识别仅读取有限区段，保留 ZIP 注释，数据集整包优先保持 ZIP', async () => {
  const zip = await sample('docx');
  const bytes = Buffer.from(await zip.arrayBuffer());
  bytes.writeUInt16LE(4,bytes.length-2);
  const file = new File([bytes,'test'],'data.bin');
  file.arrayBuffer = () => assert.fail('不应一次读取文件');
  assert.equal((await verifiedDownload(file,'bin')).name,'data.docx');
  const order = {context:'set',listing:{fingerprint:await fingerprintOf(zip,'dataset-v1')}};
  const {packet,details} = await encryptOrder(order,new File([zip],'file.bin'),'04'+'35'.repeat(64),2);
  const result = await openOrder(order,packet,details,details.secret);
  assert.equal(result.file.name,'data.zip');
});
