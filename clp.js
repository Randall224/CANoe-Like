'use strict';
(() => {
  const PAGE = 512;
  const requireThat = (ok, message) => { if (!ok) throw Error(message); };
  const hex = n => n.toString(16).padStart(2, '0');
  const seconds = us => Math.floor(us / 1e6) + '.' + String(us % 1e6).padStart(6, '0');
  function check(job) {
    if (job.cancelled) throw Error('已取消');
  }
  // CLPAGE01: one descriptor per page, no resident per-frame time or order table.
  const ROW = 28, DESC = 56;
  function key(view, at) {
    return [Number(view.getBigUint64(at,true)), view.getUint32(at+8,true)];
  }
  const compare = (a,b) => a[0]-b[0] || a[1]-b[1];
  async function slice(file, at, length, job) {
    check(job);
    const bytes = new Uint8Array(await file.slice(at,at+length).arrayBuffer());
    check(job);
    requireThat(bytes.length === length, '文件被截断');
    return bytes;
  }
  async function verify(bytes, hash, job) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    check(job);
    requireThat(digest.every((v,i)=>v===hash[i]), '文件摘要不符');
  }
  async function single(file, job) {
    const header = await slice(file,0,16,job);
    requireThat(new TextDecoder().decode(header.slice(0,8))==='CLPAGE01','无法识别此单文件');
    const view = new DataView(header.buffer);
    const n = view.getUint32(8,true), count = view.getUint32(12,true);
    const offset = 48 + count*DESC;
    requireThat(n && count <= 8192 && count === Math.ceil(n/PAGE) &&
      file.size === offset + n*ROW, '文件长度或页数错误');
    const bytes = await slice(file,0,offset,job);
    requireThat(header.every((v,i)=>v===bytes[i]), '文件已变更');
    await verify(bytes.subarray(0,offset-32),bytes.subarray(offset-32),job);
    const directory = new DataView(bytes.buffer,16);
    const blocks = [];
    for (let i=0;i<count;i++) {
      const at = i*DESC;
      const first = key(directory,at), last = key(directory,at+12);
      requireThat([first,last].every(([t,s])=>t<2**52 && s>=1 && s<=n) &&
        (i*PAGE===n-1 ? !compare(first,last) : compare(first,last)<0) &&
        (!i || compare(blocks[i-1].last,first)<0), '目录时间顺序错误');
      blocks.push({first,last,hash:bytes.subarray(40+at,72+at)});
    }
    return {file,source:file.name,n,offset,blocks,verified:0};
  }
  async function singlePage(set,start,end,job) {
    const block = set.blocks[start/PAGE];
    const bytes = await slice(set.file,set.offset+start*ROW,(end-start)*ROW,job);
    await verify(bytes,block.hash,job);
    const v = new DataView(bytes.buffer), rows = [];
    let prev;
    for (let at=0;at<bytes.length;at+=ROW) {
      const pair = key(v,at), [us,seq] = pair;
      const id = v.getUint32(at+12,true), channel = bytes[at+16];
      const flags = bytes[at+17], dlc = bytes[at+18];
      const extended = !!(flags&1), rtr = !!(flags&2);
      const len = rtr ? 0 : dlc;
      requireThat((prev ? compare(prev,pair)<0 : !compare(block.first,pair)) &&
        seq>=1 && seq<=set.n && us<2**52 && (channel===1 || channel===2) &&
        flags<8 && id<(extended?2**29:2048) && dlc<=8 && !bytes[at+19] &&
        !bytes.subarray(at+20+len,at+ROW).some(Boolean), '页内帧格式或顺序错误');
      rows.push({us,seq,id,channel,extended,rtr,dlc,dir:flags&4?'Tx':'Rx',
        data:Array.from(bytes.subarray(at+20,at+20+len))});
      prev = pair;
    }
    requireThat(!compare(prev,block.last),'页尾与目录不符');
    if (!block.ok) { block.ok=true; set.verified++; }
    return {start,end,rows};
  }
  function page(set,index,job) {
    const start = Math.floor(index/PAGE)*PAGE;
    return singlePage(set,start,Math.min(set.n,start+PAGE),job);
  }
  // File identity, never filename, owns every block and cursor. Validate the
  // directory and first page off-screen before touching the active workspace.
  async function prepare(file,job) {
    requireThat(window.isSecureContext && window.crypto?.subtle, '当前环境不支持安全摘要校验');
    const set=await single(file,job);
    set.page=await page(set,0,job);
    check(job);
    return set;
  }
  function create(host) {
    const root=host.attachShadow({mode:'open'});
    root.append(document.getElementById('clpTemplate').content.cloneNode(true));
    const $=id=>root.getElementById(id);
    let current, previous, pending, playing=false, raf, anchor, origin;
    function status(text,error=false) {
      $('status').classList.toggle('error',error);
      $('status').textContent=text;
    }
    function coverage() {
      const s=current;
      $('coverage').textContent='逐页校验 '+s.verified+'/'+s.blocks.length+
        (s.verified===s.blocks.length ? ' · 各页已校验' : ' · 未读页未经验证');
    }
    function atTime(i) {
      const p=current.page;
      if (i<p.end) return p.rows[i-p.start].us;
      const b=current.blocks[p.end/PAGE];
      return (i===p.end ? b.first : b.last)[0];
    }
    async function locate(set,seq,job) {
      for (let i=0;i<set.n;i+=PAGE) {
        if (!(i%(PAGE*32))) status('按原序号查找 · '+i+' / '+set.n);
        const p=await page(set,i,job);
        check(job);
        const k=p.rows.findIndex(f=>f.seq===seq);
        if (k>=0) return p.start+k;
      }
      throw Error('找不到原序号');
    }
    // At most 16 future pages (8192 rows).
    // Its private queue belongs to a single play generation. Cancelled readers
    // finish their current file operation before another prefetch starts.
    const AHEAD = 16;
    let run;
    async function fill(r) {
      if (r.set.reading || r.cancelled || r.failed) return;
      r.set.reading = true;
      try {
        while (!r.cancelled && r.pages.length < AHEAD && r.next < r.set.n) {
          const index = r.next;
          const slot = {index};
          r.pages.push(slot);
          r.next += PAGE;
          try {
            const staged = await page(r.set, index, r);
            check(r);
            slot.ready = staged;
          } catch (error) {
            if (!r.cancelled && run === r && !pending && r.set.file) {
              pause();
              restore();
              status('预读失败 · '+error.message+(current.failed?'，已停播，仅保留已读页':'，保留原回放'),true);
              return;
            }
            slot.error = error;
          }
          if (r.wake) r.wake();
          if (slot.error) { r.failed = true; break; }
        }
      } finally {
        r.set.reading = false;
        // Coalesce rapid restarts: never queue a chain of abandoned readers.
        if (run && run !== r && run.set===r.set) fill(run);
      }
    }
    function pause() {
      if (run) {
        if (!pending && current.index < current.n - 1) status(current.source + ' · 已暂停');
        run.cancelled = true;
        run.pages.length = 0;
        if (run.wake) run.wake();
        run = null;
      }
      playing = false;
      cancelAnimationFrame(raf);
      $('play').textContent = '播放';
    }
    function restore() {
      if (previous) {
        current=previous;
        $('source').textContent=current.source;
        $('seq').value=current.page.rows[current.index-current.page.start].seq;
        previous=null;
        $('seek').max=current.n-1;
        $('seq').max=current.n;
        drawRows();
        show(current.index);
      } else {
        current.failed=true;
        coverage();
      }
      $('seek').value=current.index;
      $('controls').disabled=!!current.failed;
    }
    async function load(index, resume = false, auto = null) {
      if (pending) return;
      if (!auto) pause();
      const restoreSeek = !auto && root.activeElement === $('seek');
      const job = pending = {auto};
      const began = performance.now();
      const waiting = auto && !auto.pages[0]?.ready;
      $('controls').disabled = true;
      $('cancel').hidden = !!auto && !waiting;
      if (!auto) status('加载回放页…');
      if (waiting) status('缓冲中 · 等待校验下一页，回放时钟暂停');
      try {
        const set = current;
        if (typeof index==='object') index=await locate(set,index.seq,job);
        let staged;
        if (auto) {
          while (!auto.pages[0]?.ready && !auto.pages[0]?.error) {
            await new Promise(resolve => { auto.wake = resolve; });
            auto.wake = null;
            check(job);
            check(auto);
          }
          const slot = auto.pages.shift();
          if (slot.error) throw slot.error;
          requireThat(slot.index === index && auto === run && set === auto.set, '回放顺序不符');
          staged = slot.ready;
        } else staged = await page(set, index, job);
        check(job);
        requireThat(set===current, '数据源已切换');
        current.page = staged;
        $('seek').max = current.n - 1;
        $('seq').max = current.n;
        drawRows();
        show(index);
        if (auto) {
          // Keep the same clock across ready pages. Exclude actual waiting,
          // never skip a page to recover time after a stall.
          if (waiting) {
            anchor += performance.now() - began;
            auto.buffers++;
          }
          pace();
          fill(auto);
          raf = requestAnimationFrame(tick);
        } else {
          status(set.source + ' · 目录已校验 · ' + set.n + ' 帧');
          if (resume && !document.hidden) start();
        }
      } catch (e) {
        if (job!==pending) return;
        if (auto) pause();
        if (!job.cancelled) restore();
        status((job.cancelled && document.hidden ? '页面已隐藏，回放已暂停 · 请手动继续' : job.cancelled ? '已取消' : '加载失败 · ' + e.message) + (current?.failed ? '，已停播，仅保留已读页' : current ? '，保留原回放' : ''), true);
        $('seek').value = current?.index || 0;
      } finally {
        if (job!==pending) return;
        pending = null;
        $('controls').disabled = !current || !!current.failed;
        $('cancel').hidden = true;
        if (restoreSeek) $('seek').focus({preventScroll:true});
      }
    }
    function drawRows() {
      const {start, end, rows} = current.page;
      $('page').textContent = '时间顺位 ' + (start + 1) + '–' + end + ' / ' + current.n +
        ' · 同刻按原序号 · 预读不足时暂停计时';
      $('rows').innerHTML = rows.map((f,i) => {
        const seq = f.seq;
        const data = f.rtr ? 'RTR' : f.data.map(hex).join(' ').toUpperCase();
        return '<tr><td><button data-index="' + (start+i) + '">' + seq + '</button></td><td>' +
          seconds(f.us) + '</td><td>CAN' + f.channel + '</td><td>' + f.dir + '</td><td>' +
          f.id.toString(16).toUpperCase() + (f.extended ? 'x' : '') + '</td><td>' + f.dlc +
          '</td><td>' + data + '</td></tr>';
      }).join('');
    }
    // Only the visible page owns decoded points. Prefetched pages stay raw.
    let signals = [], selected = null, plotted, dbJob = 0;
    function database(text, name) {
      // The shared SYM reader permits unknown Type and defaults bad scale
      // tokens. Decline those ambiguous inputs for physical plots.
      if (/\.sym$/i.test(name)) {
        for (const line of text.split(/\r?\n/)) {
          if (/^\s*Type\s*=/i.test(line))
            requireThat(/^\s*Type\s*=\s*(Standard|Extended)\s*(?:\/\/.*)?$/i.test(line), '不支持此 SYM 帧类型');
          if (!/^\s*(?:Var|Sig)\s*=/i.test(line)) continue;
          for (const m of line.split('//')[0].matchAll(/\s\/[fo]:("[^"]*"|\S*)/ig)) {
            const number = m[1].replace(/^"|"$/g,'');
            requireThat(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(number) &&
              Number.isFinite(Number(number)), 'SYM 缩放参数无效');
          }
        }
      }
      const db = Parsers.parseDatabase(text, name);
      requireThat(!db.issues?.length, db.issues?.[0]);
      requireThat(db.signals.length > 0 && db.signals.length <= 5000, '需要 1–5000 个可识别信号');
      for (const m of db.messages) {
        requireThat(!m.fd && !m.frameFormatUnknown && m.dlc <= 8, '仅支持明确的 Classic CAN 帧格式');
        requireThat(!m.idRange && !m.unresolved && !m.unrecognizedLen &&
          (!m.variableRxLength || (db.format === 'sym' && !m.mux)),
          '需要单 ID、完整引用和可识别长度，仅非复用 SYM 支持可变接收长度');
        const names = new Set();
        for (const s of m.signals) {
          const key = s.key || s.name;
          requireThat(!names.has(key), '信号名称重复');
          names.add(key);
          requireThat(s.float || s.length <= 53, '暂不绘制超过 53 位的整数');
        }
      }
      return db;
    }

    $('dbFile').onchange = async e => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const job = ++dbJob;
      try {
        requireThat(/\.(dbc|sym)$/i.test(file.name) && file.size <= 2*1024*1024, '请选择 ≤ 2 MiB 的 DBC 或 SYM');
        const bytes = await file.arrayBuffer();
        if (job !== dbJob) return;
        let text;
        try { text = new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
        catch { text = new TextDecoder('gbk',{fatal:true}).decode(bytes); }
        const db = database(text, file.name);
        const options = db.signals.map((s,i) => new Option(
          Parsers.idText(s.messageId) + ' · ' + s.messageName + ' · ' + (s.label || s.name), i));
        $('signal').replaceChildren(new Option('请选择信号',''), ...options);
        signals = db.signals;
        $('signal').value = '0';
        $('dbInfo').textContent = file.name + ' · ' + signals.length + ' 个信号';
        chooseSignal();
      } catch (err) {
        if (job === dbJob) $('dbInfo').textContent = '未替换当前定义 · ' + err.message;
      }
    };
    function chooseSignal() {
      selected = signals[$('signal').value] || null;
      if (current) show(current.index);
    }
    $('signal').onchange = chooseSignal;
    function sample(f) {
      if (f.rtr) return null;
      if (!selected) return null;
      if (Parsers.frameKey(f) !== selected.messageId || !Parsers.signalActive(selected,f.data,false)) return null;
      const value = Parsers.decodeSignal(selected,f.data);
      return Number.isFinite(value) ? value : null;
    }
    function series(rows) {
      if (plotted?.rows === rows && plotted.signal === selected) return plotted;
      const values = rows.map(sample), valid = values.filter(v => v != null);
      const min = Math.min(0,...valid), max = Math.max(0,...valid);
      const scale = Math.max(-min,max) || 1;
      const ys = values.map(v => v == null ? null :
        148 - 136 * ((v/scale-min/scale)/((max/scale-min/scale) || 1)));
      return plotted = {rows,signal:selected,values,ys};
    }
    function x(f) {
      const rows = current.page.rows;
      return 10 + 1180 * (f.us - rows[0].us) / Math.max(1, rows[rows.length-1].us - rows[0].us);
    }
    function show(index) {
      const {start, rows} = current.page;
      current.index = index;
      coverage();
      const f = rows[index - start], seq = f.seq;
      $('pos').textContent = '#' + seq + ' · ' + seconds(f.us) + ' s';
      $('seek').value = index;
      const {values,ys} = series(rows), value = values[index-start];
      $('reading').textContent = !selected ? '请从顶栏导入 DBC / SYM，选择一个信号查看波形' : Parsers.idText(selected.messageId) +
        ' · CAN1 蓝 / CAN2 绿 · 当前页 · CAN' + f.channel +
        (value == null ? ' 无匹配采样' : ' ' + value + ' ' + (selected.unit || '')) +
        ' · ← → 选点，回车返回 Trace';
      $('rows').querySelector('[aria-current]')?.removeAttribute('aria-current');
      const tr = $('rows').children[index - start];
      tr.setAttribute('aria-current','true');
      // Row and table offsets may use different offset parents. Compare both
      // against the same viewport and keep the sticky header clear.
      const list = $('list'), box = list.getBoundingClientRect(), row = tr.getBoundingClientRect();
      const header = $('rows').parentElement.tHead.offsetHeight;
      if (row.top < box.top + header || row.bottom > box.bottom)
        list.scrollTop += row.top - box.top - (box.height + header - row.height) / 2;
      const c = $('plot').getContext('2d');
      c.clearRect(0,0,1200,160);
      for (const channel of [1,2]) {
        c.strokeStyle = c.fillStyle = channel === 1 ? '#1264af' : '#12845b';
        c.beginPath();
        let connected = false;
        for (let k=0; k<rows.length; k++) {
          const row = rows[k], y = ys[k];
          if (row.channel !== channel) continue;
          if (y == null) {
            // A short frame of this message breaks the trace. Other IDs do not.
            if (selected && !row.rtr && selected.messageDlc == null &&
                Parsers.frameKey(row) === selected.messageId) connected = false;
            continue;
          }
          if (connected) c.lineTo(x(row),y);
          else c.moveTo(x(row),y);
          connected = true;
          c.fillRect(x(row)-1,y-1,2,2);
        }
        c.stroke();
      }
      c.fillStyle = '#c45117';
      c.fillRect(x(f)-1,0,2,160);
      if (value != null) c.fillRect(x(f)-4,ys[index-start]-4,8,8);
    }
    function jump(i) {
      if (!current || current.failed || pending || i < 0 || i >= current.n) return;
      pause();
      if (i >= current.page.start && i < current.page.end) show(i);
      else load(i);
    }
    function pace() {
      const elapsed = performance.now() - run.began;
      const actual = elapsed > 0 ? (atTime(current.index) - run.first) / (1000 * elapsed) : 0;
      status(current.source + ' · ' + current.n + ' 帧 · 本段均速 ' + actual.toFixed(2) +
        '× · 缓冲 ' + run.buffers + ' 次');
    }
    function start() {
      if (document.hidden || !current || current.failed) return;
      playing = true;
      $('play').textContent = '暂停';
      anchor = performance.now();
      origin = atTime(current.index);
      run = {set:current, pages:[], next:current.page.end, first:origin, began:anchor, buffers:0};
      status(current.source + ' · 正在播放 · 目标 ' + $('rate').value + '×');
      fill(run);
      raf = requestAnimationFrame(tick);
    }
    function tick(now) {
      const {index, page, n} = current;
      const target = origin + (now - anchor) * 1000 * Number($('rate').value);
      let i = index;
      while (i + 1 < page.end && atTime(i+1) <= target) i++;
      if (i !== index) show(i);
      if (i === n - 1) { pace(); pause(); }
      else if (i + 1 === page.end && atTime(i+1) <= target) {
        // A complete further page is already due: mark overload, do not race
        // through the backlog or advance the cursor beyond the next row.
        const nextEnd = Math.min(n - 1, page.end + PAGE - 1);
        if (nextEnd > page.end && atTime(nextEnd) < target) {
          anchor = performance.now();
          origin = atTime(page.end);
          // An uncached page is counted by load(), even if also overdue.
          if (run.pages[0]?.ready) run.buffers++;
        }
        load(i + 1, false, run);
      }
      else raf = requestAnimationFrame(tick);
    }
    $('cancel').onclick = () => {
      if (pending) interrupt();
    };
    function visibility() {
      if (document.hidden && playing) {
        if (pending?.auto) pending.cancelled = true;
        pause();
        status('页面已隐藏，回放已暂停 · 请手动继续');
      }
    }
    $('play').onclick = () => {
      if (playing) pause();
      else if (current.index === current.n - 1) load(0,true);
      else start();
    };
    $('rate').onchange = () => { if (playing) { pause(); start(); } };
    $('seek').oninput = pause;
    $('seek').onchange = e => jump(+e.target.value);
    $('prev').onclick = () => jump(current.index - 1);
    $('next').onclick = () => jump(current.index + 1);
    $('go').onclick = () => {
      const seq = $('seq').valueAsNumber;
      if (!Number.isInteger(seq) || seq < 1 || seq > current.n) return status('原序号超出范围',true);
      load({seq});
    };
    $('rows').onclick = e => { if (e.target.dataset.index) jump(+e.target.dataset.index); };
    $('plot').onclick = e => {
      if (!current || current.failed || pending) return;
      const target = e.offsetX * 1200 / $('plot').clientWidth;
      const height = e.offsetY * 160 / $('plot').clientHeight;
      let best = Infinity, i;
      const {start,rows} = current.page, {ys} = series(rows);
      rows.forEach((f,k) => {
        if (ys[k] == null) return;
        const d = selected ? Math.hypot(x(f)-target,ys[k]-height) : Math.abs(x(f)-target);
        if (d < best || (d === best && start+k === current.index)) { best = d; i = k; }
      });
      if (i != null) jump(start+i);
    };
    $('plot').onkeydown = e => {
      if (!current || current.failed || pending) return;
      if (e.key === 'Enter') {
        pause();
        $('rows').querySelector('[aria-current] button').focus();
        return;
      }
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const {start,rows} = current.page, {ys} = series(rows);
      for (let k = current.index-start+step; k>=0 && k<rows.length; k+=step) {
        if (ys[k] != null) return jump(start+k);
      }
    };
    function interrupt() {
      dbJob++;
      if (pending) { pending.cancelled=true; status('已取消读页'); }
      pause();
      pending=null;
      $('cancel').hidden=true;
      $('controls').disabled=!current || !!current.failed;
      if (current) $('seek').value=current.index;
    }
    function commit(set) {
      interrupt();
      previous=current?.failed ? null : current;
      current=set;
      $('controls').disabled=false;
      $('seek').max=set.n-1;
      $('seq').max=set.n;
      $('seq').value='1';
      $('source').textContent=set.source;
      $('list').scrollTop=0;
      drawRows();
      show(0);
      status('目录已校验 · '+set.n+' 帧');
      $('play').focus();
    }
    function clear() {
      interrupt();
      current=previous=plotted=selected=null;
      signals=[];
      $('signal').replaceChildren(new Option('请选择信号',''));
      $('dbInfo').textContent='未载入数据库';
      $('rows').replaceChildren();
    }
    return {commit,interrupt,clear,visibility,loadDb() {
      if (pending || !current || current.failed) return;
      pause();
      $('dbFile').click();
    }};
  }
  window.ClpPlayback={prepare,create};
})();
