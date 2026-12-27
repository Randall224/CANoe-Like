const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash, webcrypto} = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const window = {isSecureContext:true, crypto:webcrypto};
require('./language.cjs').run(fs.readFileSync(require.resolve('../clp.js'),'utf8'),
  {window, crypto:webcrypto, TextDecoder});
const {prepare} = window.ClpPlayback;
const hash = data => createHash('sha256').update(data).digest();

function fixture() {
  const dir = Buffer.alloc(16 + 2*56);
  dir.write('CLPAGE01');
  dir.writeUInt32LE(513,8);
  dir.writeUInt32LE(2,12);
  const rows = Buffer.alloc(513*28);
  for (let i=0; i<513; i++) {
    const at = i*28;
    rows.writeBigUInt64LE(BigInt(Math.min(511,i)),at);
    rows.writeUInt32LE(i+1,at+8);
    rows.writeUInt32LE(291,at+12);
    rows[at+16] = 1+i%2;
  }
  rows[511*28+17] = 7; // Extended Tx RTR with a low identifier.
  rows[511*28+18] = 6;
  for (let p=0; p<2; p++) {
    const at=16+p*56, start=p*512*28, end=(512+p)*28;
    rows.copy(dir,at,start,start+12);
    rows.copy(dir,at+12,end-28,end-16);
    hash(rows.subarray(start,end)).copy(dir,at+24);
  }
  return Buffer.concat([dir,hash(dir),rows]);
}
function file(bytes, reads=[]) {
  return {name:'same.clp',size:bytes.length,slice(a,b) {
    reads.push([a,b]);
    return new Blob([bytes.subarray(a,b)]);
  }};
}

test('CLP stages only directory and first page, preserving frame identity',async()=>{
  const reads=[];
  const a=await prepare(file(fixture(),reads),{});
  assert.deepEqual(reads,[[0,16],[0,160],[160,160+512*28]]);
  assert.equal(a.verified,1);
  assert.equal(a.page.rows[0].rtr,false);
  const last=a.page.rows.at(-1);
  assert.deepEqual([last.us,last.seq,last.channel,last.extended,last.id,last.rtr,last.dlc,last.data.length,last.dir],
    [511,512,2,true,291,true,6,0,'Tx']);
  assert.equal(a.blocks[1].first[0],last.us);
  assert.equal(a.blocks[1].first[1],513);
});
test('CLP rejects truncation, corrupted directory or first page and cancelled work',async()=>{
  await assert.rejects(prepare(file(fixture().subarray(0,-1)),{}),/文件长度/);
  for (const at of [20,200]) {
    const bytes=fixture();
    bytes[at]^=1;
    await assert.rejects(prepare(file(bytes),{}),/摘要/);
  }
  const job={}, reads=[];
  const pending=prepare(file(fixture(),reads),job);
  job.cancelled=true;
  await assert.rejects(pending,/取消/);
  assert.equal(reads.length,1);
});

test('CLP accepts PCAN Valid for all Data Lengths without padding short frames',async()=>{
  const elements={};
  const root={append(){},getElementById(id){
    return elements[id] ??= {setAttribute(k,v){this[k]=v;},replaceChildren(...options){this.options=options;}};
  }};
  const context={window:{},TextDecoder,Option:class{constructor(text){this.text=text;}},
    document:{getElementById(){return {content:{cloneNode(){}}};}}};
  require('./language.cjs').run(fs.readFileSync(require.resolve('../parsers.js'),'utf8'),context);
  const P=context.Parsers=context.window.Parsers;
  require('./language.cjs').run(fs.readFileSync(require.resolve('../clp.js'),'utf8'),context);
  context.window.ClpPlayback.create({attachShadow:()=>root});
  const sym='{RECEIVE}\n[Pair]\nID=123h\nVar=Inside unsigned 40,8\nVar=Outside unsigned 48,8\n';
  const load=async text=>{
    const file=Object.assign(new Blob([text]),{name:'pair.sym'});
    await elements.dbFile.onchange({target:{files:[file]}});
    return elements.dbInfo.textContent;
  };
  const db=P.parseDatabase(sym,'pair.sym');
  assert.equal(db.issues.length,0);
  assert.equal(db.messages[0].variableRxLength,true);
  assert.match(await load(sym),/2 个信号/);
  const data=[1,2,3,4,5,6,7,8];
  for(const n of [6,8,6]){
    const bytes=data.slice(0,n);
    assert.deepEqual(Array.from(db.signals,s=>P.signalActive(s,bytes,false) ?
      P.decodeSignal(s,bytes) : null),[6,n===6?NaN:7]);
  }
  const failure=await load(sym.replace('40,8','64,8'));
  assert.match(failure,/未替换/);
  const {L10n}=context;
  L10n.set('en');
  L10n.refreshNotice(elements.dbInfo);
  assert.match(elements.dbInfo.textContent,/Kept current definitions .*Pair:Invalid SYM/);
  L10n.set('zh-CN');
  L10n.refreshNotice(elements.dbInfo);
  assert.equal(elements.dbInfo.textContent,failure);
  assert.match(await load(sym.replace('ID=123h','ID=123h\nLen=oops')),/未替换/);
});
