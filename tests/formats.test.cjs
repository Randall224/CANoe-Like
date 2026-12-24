'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const window = {};
require('node:vm').runInNewContext(require('node:fs').readFileSync(require('node:path').join(__dirname,'../parsers.js'),'utf8'),{window});
const parse = window.Parsers.parseTrace;
function rows(text, name) {
  return Array.from(parse(text,name).frames,f=>[Math.round(f.time*1e6),f.channel,f.id,f.extended,f.dir,f.dlc,...f.data]);
}
test('Vector style: D is also a CAN ID, symbol is not the ID, ignore physical trailer',()=>{
  assert.deepEqual(rows('base hex timestamps relative\n0.1 2 D Tx d 0\n0.001 1 123x ABC Rx d 1 FF Length = 123 BitCount = 50 ID = 291\n0.0 1 D Speed Rx d 1 00','a.asc'),[
    [100000,2,13,false,'Tx',0],[101000,1,291,true,'Rx',1,255],[101000,1,13,false,'Rx',1,0]]);
  assert.deepEqual(rows('base dec timestamps relative\n0.1 1 291 Rx d 1 10\n0.2 1 291x Tx d 0','x.trc'),[
    [100000,1,291,false,'Rx',1,10],[300000,1,291,true,'Tx',0]]);
});
test('PEAK offsets in ms, 1.0 through 1.3, 2.0, 2.1 and 3.0 DT with placeholders',()=>{
  for(const [v,cols,line,ch,dir] of [
    ['1.0','','1) 1200 0000000D 1 AA',1,''],
    ['1.1','','1) 1200.0 Rx 0000000D 1 AA',1,'Rx'],
    ['1.2','','1) 1200.000 2 Tx 0000000D 1 AA',2,'Tx'],
    ['1.3','','1) 1200.000 2 Rx 0000000D - 1 AA',2,'Rx'],
    ['2.0','N,O,T,I,d,l,D','1 1200.000 DT 0000000D Rx 1 AA',1,'Rx'],
    ['2.1','O,T,B,I,d,R,L,D','1200.000 DT 2 0000000D Tx - 1 AA',2,'Tx'],
    ['3.0','N,O,T,B,I,d,R,V,S,A,r,s,L,D','1 1200.000 DT 2 0000000D Tx - - - - - - 1 AA',2,'Tx']
  ]) assert.deepEqual(rows(';$FILEVERSION='+v+'\n'+(cols?';$COLUMNS='+cols+'\n':'')+line,'peak.asc'),[[1200000,ch,13,true,dir,1,170]],v);
});
test('TRC corrupted fields never fall back to channel 1 or a plausible timestamp',()=>{
  const h=';$FILEVERSION=2.1\n;$COLUMNS=N,O,T,B,I,d,L,D\n';
  const t=parse(h+'1 1.001 DT 2 0123 Rx 0\n2 2 DT ? 0123 Tx 0\n3 3x DT 1 0123 Rx 0\n4 4 DT 1 0123 Bad 0\n5 5 RR 1 0123 Rx 0','x.trc');
  assert.equal(t.frames.length,1);assert.equal(t.meta.skipped,3);assert.equal(t.meta.unsupported,1);
  assert.deepEqual(rows(h.replace('2.1','9.9')+'1 1 DT 2 0123 Rx 0','x.trc'),[]);
});
test('timestamped can-utils compact R/T and aligned data',()=>{
  assert.deepEqual(rows('(1.1) can0 00D# T\n(1.1) can1 0000000D#00FF R\n(1.100001) can1  TX - -  123   [2] 00 FE\n(1.2) can0 00000123 [0]','x.log'),[
    [1100000,1,13,false,'Tx',0],[1100000,2,13,true,'Rx',2,0,255],[1100001,2,291,false,'Tx',2,0,254],[1200000,1,291,true,'Rx',0]]);
  const t=parse('(1) can0 123#R4\n(2) can0 123##100\n(3) can0 123 [2] 00\n(4) can0 20000000#FF\ncan0 123#00\n(5) can0 123 [0] remote request\n0.1 1 123 Rx r 1','x.log');
  assert.equal(t.frames.length,0);assert.equal(t.meta.unsupported,4);
});
test('vcan-only logs use zero-based interfaces, mixed interfaces cannot alias silently',()=>{
  assert.deepEqual(rows('(1.1) vcan0 00D# T\n(1.1) vcan1 0000000D#00FF R','x.log'),[
    [1100000,1,13,false,'Tx',0],[1100000,2,13,true,'Rx',2,0,255]]);
  const m=parse('(1) vcan0 123#11\n(2) can0 123#22\n(3) can0 800#AA','x.log');
  assert.equal(m.frames.length,1);assert.equal(m.frames[0].data[0],34);
  assert.equal(m.meta.unsupported,1);assert.equal(m.meta.skipped,1);
  assert.equal(parse('base hex timestamps absolute\n 0.000000 Start of measurement','x.asc').meta.skipped,0);
});

test('convert six Classic directions with equal times, channel, ID type, DLC and direction intact',async()=>{
  const convert = window.Parsers.convertTrace;
  const asc = 'base hex timestamps relative\n0.1 1 00D Rx d 0\n0 2 00Dx Tx d 2 00 FF\n0.200001 2 123 Rx d 1 AB';
  const logs = {asc};
  for (const dst of ['log','trc']) logs[dst]=(await convert(asc,'a.asc',dst)).parts.join('');
  assert.match(logs.log,/\(0\.100000\) can1 0000000D#00FF T/);
  assert.match(logs.trc,/2 100\.000 DT 2 0000000D Tx - 2 00 FF/);
  for (const [src,text] of Object.entries(logs)) for (const dst of Object.keys(logs)) {
    if (src===dst) continue;
    const result=await convert(text,'a.'+src,dst);
    assert.deepEqual(rows(result.parts.join(''),'b.'+dst),[
      [100000,1,13,false,'Rx',0],[100000,2,13,true,'Tx',2,0,255],[300001,2,291,false,'Rx',1,171]]);
  }
});

test('conversion refuses partial data, missing direction, sub-microseconds, FD and remote frames',async()=>{
  const src='(1.000000) can0 123#FF\n';
  for (const row of ['unknown','(2) can1 123##011','(2) can1 123#R','(2.0000001) can1 123#']){
    await assert.rejects(window.Parsers.convertTrace(src+row,'a.log','asc'));
  }
  for (const row of ['2 1 123 d 0','2 1 123 Rx r 3','2 1 123 Rx d 2 01','2 1 123 Rx d 0 Flags = 1']){
    await assert.rejects(window.Parsers.convertTrace('1 1 123 Rx d 0\n'+row,'a.asc','trc'));
  }
});

const convert = async (text, target, options, name='in.trc') =>
  (await window.Parsers.convertTrace(text,name,target,null,options)).parts.join('');
const peak11 = ';$FILEVERSION=1.1\r\n;$STARTTIME=45500.125\r\n; PCAN-View\r\n'+
  '  1)   1059.9 Rx 0300 7 00 00 00 00 04 00 00\r\n2) 1059.9 Tx 0000000D 0\r\n3) 1298.9 Tx 0400 2 00 FF\r\n';
test('PEAK 1.1 automatic input and exact single-channel round trip via both formats',async()=>{
  const expected=[[1059900,1,768,false,'Rx',7,0,0,0,0,4,0,0],[1059900,1,13,true,'Tx',0],[1298900,1,1024,false,'Tx',2,0,255]];
  for (const dst of ['asc','log']) {
    const text=await convert(peak11,dst);
    assert.deepEqual(rows(text,'out.'+dst),expected);
    const back=await convert(text,'trc',{trcVersion:'1.1'},'x.'+dst);
    assert.match(back,/^;\$FILEVERSION=1\.1\r\n;\$STARTTIME=25569\r\n/);
    assert.match(back,/2\) 1059\.9 Tx 0000000D 0\r\n/);
    assert.deepEqual(rows(back,'out.trc'),expected);
  }
  assert.deepEqual(rows(await convert(peak11.slice(peak11.indexOf('  1)')),'asc'),'out.asc'),expected);
  for(const row of ['4) 2000.0 Rx 0300 2 RTR','4) 2000.0 Warng FFFFFFFF 4 00 00 00 04','4) 2000.0 Error 0008 4 00 19 08 08','4) 2.0 Rx 0300 2 FF','4) 2.0 2 Tx 0300 0','4) 2.0 Rx 0800 0',';$FILEVERSION=1.2'])
    await assert.rejects(convert(peak11+row,'asc'));
  for(const line of ['0.000001 1 123 Rx d 0','0.000100 2 123 Rx d 0'])
    await assert.rejects(convert(line,'trc',{trcVersion:'1.1'},'x.asc'),/2.1/);
});
test('PEAK legacy missing direction needs explicit approval, versions and optional columns',async()=>{
  const v10='1) 1841 0001 0';
  await assert.rejects(convert(v10,'asc'),/方向/);
  assert.deepEqual(rows(await convert(v10,'asc',{confirmRx:()=>true}),'x.asc'),[[1841000,1,1,false,'Rx',0]]);
  for(const [v,cols,row,ch] of [
    ['1.2','','1) 1.001 2 Tx 000D 0',2],['1.3','','1) 1.001 2 Tx 000D - 0',2],
    ['2.0','O,T,I,d,l,D','1.001 DT 000D Tx 0',1],
    ['2.1','O,T,B,I,d,L,D','1.001 DT 2 000D Tx 0',2],
    ['3.0','O,T,B,I,d,R,V,S,A,r,s,L,D','1.001 DT 2 00D Tx - - - - - - 0',2]
  ]) {
    const input=';$FILEVERSION='+v+'\n'+(cols?';$COLUMNS='+cols+'\n':'')+row;
    const asc=await convert(input,'asc');
    const expected=[[1001,ch,13,false,'Tx',0]];
    assert.deepEqual(rows(asc,'x.asc'),expected);
    assert.deepEqual(rows(await convert(asc,'trc',{trcVersion:v},'x.asc'),'x.trc'),expected);
    await assert.rejects(convert(input.replace('1.001','1.0011'),'log'));
  }
  for(const input of [';$FILEVERSION=9.0\n'+v10,';$FILEVERSION=2.1\n1 1 DT 1 000D Rx - 0',';$FILEVERSION=3.0\n;$COLUMNS=O,T,I,d,V,L,D\n1 DT 123 Tx 1 0',';$FILEVERSION=2.0\n;$COLUMNS=O,T,I,d,l,D\n1 FD 0123 Rx 0'])
    await assert.rejects(convert(input,'asc'));
});
test('TRC metadata hints, BOM, headerless 1.2/1.3 and v3 short IDs',async()=>{
  const result=await window.Parsers.convertTrace('\uFEFF'+peak11,'a.trc','trc');
  assert.match(result.notice,/通道 1.*日期/);
  assert.match(result.parts[0],/2\.1/);
  for(const row of ['1) 1.001 2 Tx 000D 0','1) 1.001 2 Tx 000D - 0'])
    assert.deepEqual(rows(await convert(row,'log'),'x.log'),[[1001,2,13,false,'Tx',0]]);
  const modern=';$FILEVERSION=3.0\n;$COLUMNS=O,T,I,d,l,D\n1.001 DT 00D Rx 0';
  assert.deepEqual(rows(await convert(modern,'asc'),'x.asc'),[[1001,1,13,false,'Rx',0]]);
  await assert.rejects(convert(modern.replace('DT','XL'),'asc'));
  await assert.rejects(convert(peak11+'1) 1.001 2 Tx 000D - 0','log'));
});
