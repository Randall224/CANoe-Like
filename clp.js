'use strict';
(() => {
  const PAGE = 512;
  const requireThat = (ok, key) => { if (!ok) throw L10n.error(() => L10n.t(key)); };
  const hex = n => n.toString(16).padStart(2, '0');
  const seconds = us => Math.floor(us / 1e6) + '.' + String(us % 1e6).padStart(6, '0');
  function check(job) {
    if (job.cancelled) throw L10n.error(() => L10n.t('canceled'));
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
    requireThat(bytes.length === length, 'truncated_file');
    return bytes;
  }
  async function verify(bytes, hash, job) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    check(job);
    requireThat(digest.every((v,i)=>v===hash[i]), 'checksum_mismatch');
  }
  async function single(file, job) {
    const header = await slice(file,0,16,job);
    requireThat(new TextDecoder().decode(header.slice(0,8))==='CLPAGE01','unrecognized_single_file');
    const view = new DataView(header.buffer);
    const n = view.getUint32(8,true), count = view.getUint32(12,true);
    const offset = 48 + count*DESC;
    requireThat(n && count <= 8192 && count === Math.ceil(n/PAGE) &&
      file.size === offset + n*ROW, 'invalid_size_or_page_count');
    const bytes = await slice(file,0,offset,job);
    requireThat(header.every((v,i)=>v===bytes[i]), 'file_changed');
    await verify(bytes.subarray(0,offset-32),bytes.subarray(offset-32),job);
    const directory = new DataView(bytes.buffer,16);
    const blocks = [];
    for (let i=0;i<count;i++) {
      const at = i*DESC;
      const first = key(directory,at), last = key(directory,at+12);
      requireThat([first,last].every(([t,s])=>t<2**52 && s>=1 && s<=n) &&
        (i*PAGE===n-1 ? !compare(first,last) : compare(first,last)<0) &&
        (!i || compare(blocks[i-1].last,first)<0), 'index_out_of_order');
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
        !bytes.subarray(at+20+len,at+ROW).some(Boolean), 'invalid_frame_or_page_order');
      rows.push({us,seq,id,channel,extended,rtr,dlc,dir:flags&4?'Tx':'Rx',
        data:Array.from(bytes.subarray(at+20,at+20+len))});
      prev = pair;
    }
    requireThat(!compare(prev,block.last),'last_frame_differs_from_index');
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
    requireThat(window.isSecureContext && window.crypto?.subtle, 'secure_digest_unavailable');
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
    let statusLabel;
    function status(label,error=false) {
      statusLabel = label;
      $('status').classList.toggle('error',error);
      $('status').textContent=label();
    }
    function coverage() {
      const s=current;
      $('coverage').textContent=(L10n.t('pages_checked') + " ")+s.verified+'/'+s.blocks.length+
        (s.verified===s.blocks.length ? (" " + L10n.t('all_pages_verified')) : (" " + L10n.t('unread_pages_unverified')));
    }
    function atTime(i) {
      const p=current.page;
      if (i<p.end) return p.rows[i-p.start].us;
      const b=current.blocks[p.end/PAGE];
      return (i===p.end ? b.first : b.last)[0];
    }
    async function locate(set,seq,job) {
      for (let i=0;i<set.n;i+=PAGE) {
        if (!(i%(PAGE*32))) status(() => (L10n.t('find_original') + " ")+i+' / '+set.n);
        const p=await page(set,i,job);
        check(job);
        const k=p.rows.findIndex(f=>f.seq===seq);
        if (k>=0) return p.start+k;
      }
      throw L10n.error(() => L10n.t('original_sequence_not_found'));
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
              status(() => (L10n.t('prefetch_failed') + " ")+L10n.errorText(error)+(current.failed?L10n.t('stopped_only_read_pages_retained'):L10n.t('current_playback_retained')),true);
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
        if (!pending && current.index < current.n - 1) status(() => current.source + (" " + L10n.t('paused')));
        run.cancelled = true;
        run.pages.length = 0;
        if (run.wake) run.wake();
        run = null;
      }
      playing = false;
      cancelAnimationFrame(raf);
      $('play').textContent = L10n.t('play');
      $('play').setAttribute('aria-pressed', 'false');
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
      if (!auto) status(() => L10n.t('loading_page'));
      if (waiting) status(() => L10n.t('buffering_clock_paused_for_page_verification'));
      try {
        const set = current;
        const hit=typeof index==='object' && index.point;
        if (hit) index=hit.order;
        else if (typeof index==='object') index=await locate(set,index.seq,job);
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
          requireThat(slot.index === index && auto === run && set === auto.set, 'incorrect_playback_order');
          staged = slot.ready;
        } else staged = await page(set, index, job);
        check(job);
        requireThat(set===current, 'source_changed');
        if (hit) requireThat(staged.rows[index-staged.start].seq===hit.seq, 'sample_sequence_mismatch');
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
          status(() => set.source + (" " + L10n.t('index_verified') + " ") + set.n + (" " + L10n.t('frames')));
          if (resume && !document.hidden) start();
        }
      } catch (e) {
        if (job!==pending) return;
        if (auto) pause();
        if (!job.cancelled) restore();
        status(() => (job.cancelled && document.hidden ? L10n.t('page_hidden_playback_paused_resume_manually') : job.cancelled ? L10n.t('canceled') : (L10n.t('load_failed') + " ") + L10n.errorText(e)) + (current?.failed ? L10n.t('stopped_only_read_pages_retained') : current ? L10n.t('current_playback_retained') : ''), true);
        $('seek').value = current?.index || 0;
      } finally {
        if (job!==pending) return;
        pending = null;
        $('controls').disabled = !current || !!current.failed;
        $('cancel').hidden = true;
        if (restoreSeek) $('seek').focus({preventScroll:true});
      }
    }
    function pageLabel() {
      const {start, end, rows} = current.page;
      $('page').textContent = (L10n.t('time_rank') + " ") + (start + 1) + '–' + end + ' / ' + current.n +
        (" " + L10n.t('sequence_breaks_ties_clock_pauses_for'));
    }
    function drawRows() {
      const {start, rows} = current.page;
      pageLabel();
      $('rows').innerHTML = rows.map((f,i) => {
        const seq = f.seq;
        const data = f.rtr ? 'RTR' : f.data.map(hex).join(' ').toUpperCase();
        return '<tr><td><button data-index="' + (start+i) + '">' + seq + '</button></td><td>' +
          seconds(f.us) + '</td><td>CAN' + f.channel + '</td><td>' + f.dir + '</td><td>' +
          f.id.toString(16).toUpperCase() + (f.extended ? 'x' : '') + '</td><td>' + f.dlc +
          '</td><td>' + data + '</td></tr>';
      }).join('');
    }
    // Playback prefetch stays raw. Graphics owns a separate bounded cache.
    let signals = [], selected = null, plotted, dbJob = 0;
    function database(text, name) {
      // The shared SYM reader permits unknown Type and defaults bad scale
      // tokens. Decline those ambiguous inputs for physical plots.
      if (/\.sym$/i.test(name)) {
        for (const line of text.split(/\r?\n/)) {
          if (/^\s*Type\s*=/i.test(line))
            requireThat(/^\s*Type\s*=\s*(Standard|Extended)\s*(?:\/\/.*)?$/i.test(line), 'unsupported_sym_frame_type');
          if (!/^\s*(?:Var|Sig)\s*=/i.test(line)) continue;
          for (const m of line.split('//')[0].matchAll(/\s\/[fo]:("[^"]*"|\S*)/ig)) {
            const number = m[1].replace(/^"|"$/g,'');
            requireThat(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(number) &&
              Number.isFinite(Number(number)), 'invalid_sym_scaling');
          }
        }
      }
      const db = Parsers.parseDatabase(text, name);
      if (db.issues?.length) throw L10n.error(() => db.issues[0]);
      requireThat(db.signals.length > 0 && db.signals.length <= 5000, 'expected_1_5_000_recognized_signals');
      for (const m of db.messages) {
        requireThat(!m.fd && !m.frameFormatUnknown && m.dlc <= 8, 'an_explicit_classic_can_format_is');
        requireThat(!m.idRange && !m.unresolved && !m.unrecognizedLen &&
          (!m.variableRxLength || (db.format === 'sym' && !m.mux)),
          'requires_one_id_resolved_references_and');
        const names = new Set();
        for (const s of m.signals) {
          const key = s.key || s.name;
          requireThat(!names.has(key), 'duplicate_signal_name');
          names.add(key);
          requireThat(s.float || s.length <= 53, 'integers_over_53_bits_cannot_be');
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
        requireThat(/\.(dbc|sym)$/i.test(file.name) && file.size <= 2*1024*1024, 'choose_a_dbc_or_sym_up');
        const bytes = await file.arrayBuffer();
        if (job !== dbJob) return;
        let text;
        try { text = new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
        catch { text = new TextDecoder('gbk',{fatal:true}).decode(bytes); }
        const db = database(text, file.name);
        const options = db.signals.map((s,i) => new Option(
          Parsers.idText(s.messageId) + ' · ' + s.messageName + ' · ' + (s.label || s.name), i));
        $('signal').replaceChildren(new Option(L10n.t('choose_a_signal'),''), ...options);
        const dbName = file.name;
        signals = db.signals;
        $('signal').value = '0';
        L10n.notice($('dbInfo'), () => dbName + ' · ' + signals.length + ' ' + L10n.t('signals'));
        chooseSignal();
      } catch (err) {
        if (job === dbJob) L10n.notice($('dbInfo'), () => L10n.t('kept_current_definitions') + ' ' + L10n.errorText(err));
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
    // Only the selected signal is retained here, never a second raw history.
    // The rolling interval touches at most five 512-row pages.
    const SIDE = 2 * PAGE, SECOND = 1000000;
    let graph = null, readers = 0;
    function project(p) {
      return p.rows.map((f,k) => ({
        us:f.us, seq:f.seq, channel:f.channel, order:p.start+k, value:sample(f),
        breaks:!f.rtr && selected.messageDlc == null && Parsers.frameKey(f) === selected.messageId
      }));
    }
    function forgetGraph() {
      if (graph?.job) graph.job.cancelled = true;
      graph?.cache.clear();
      graph = null;
      plotted = null;
    }
    // One read per view. A second slot lets the latest source progress while
    // a superseded File.slice settles. Further requests coalesce.
    async function neighbor(g,b) {
      if (g.job) return;
      g.waiting = readers >= 2;
      if (g.waiting) return;
      const job = g.job = {block:b};
      readers++;
      try {
        const p = await page(g.source,b*PAGE,job);
        if (graph === g && !job.cancelled) g.cache.set(b,project(p));
      } catch (e) {
        if (graph === g && !job.cancelled) g.cache.set(b,null);
      } finally {
        readers--;
        g.job = null;
        if ((graph === g || graph?.waiting) && current && !current.failed) {
          coverage();
          paint();
        }
      }
    }
    function paint() {
      const c = $('plot').getContext('2d');
      c.clearRect(0,0,1200,160);
      const label = $('spanInfo');
      if (!selected) {
        forgetGraph();
        label.textContent = '';
        return;
      }
      if (graph?.source !== current || graph.signal !== selected) {
        forgetGraph();
        graph = {source:current,signal:selected,cache:new Map()};
      }
      const g=graph, {index,blocks}=current, mid=Math.floor(index/PAGE);
      const now=atTime(index), lo=Math.max(blocks[0].first[0],now-SECOND);
      const hi=Math.min(blocks[blocks.length-1].last[0],now+SECOND);
      const needed = [mid];
      for (let d=1;d<=2;d++) {
        if (blocks[mid-d]?.last[0]>=lo) needed.push(mid-d);
        if (blocks[mid+d]?.first[0]<=hi) needed.push(mid+d);
      }
      for (const b of g.cache.keys()) if (!needed.includes(b)) g.cache.delete(b);
      if (g.job && (!needed.includes(g.job.block) || g.job.block===mid)) g.job.cancelled=true;
      if (!g.cache.get(mid)) g.cache.set(mid,project(current.page));
      const missing=needed.find(b=>!g.cache.has(b));
      if (missing!=null) neighbor(g,missing);

      // Only draw the contiguous verified span. Never bridge an unloaded page.
      let first=mid,last=mid;
      while (g.cache.get(first-1)) first--;
      while (g.cache.get(last+1)) last++;
      const points=[];
      let limited=false, min=0, max=0;
      for (let b=first;b<=last;b++) {
        for (const pt of g.cache.get(b)) {
          if (pt.us<lo || pt.us>hi) continue;
          if (Math.abs(pt.order-index)>SIDE) { limited=true; continue; }
          points.push(pt);
          if (pt.value!=null) {
            min=Math.min(min,pt.value);
            max=Math.max(max,pt.value);
          }
        }
      }
      // The first omitted record may be exactly one page outside the cache.
      if (first===mid-2 && blocks[first-1]?.last[0]>=lo ||
          last===mid+2 && blocks[last+1]?.first[0]<=hi) limited=true;
      const failed=needed.some(b=>g.cache.get(b)===null);
      const note=failed?L10n.t('adjacent_page_failed_verification_partial_graph'):missing!=null?L10n.t('loading_adjacent_pages'):'';
      label.classList.toggle('error',failed || limited);
      const left=limited ? points[0].us : lo;
      const right=limited ? points[points.length-1].us : hi;
      label.textContent = seconds(left)+' – '+seconds(right)+(" " + L10n.t('s_time_rank') + " ")+(points[0].order+1)+
        '–'+(points[points.length-1].order+1)+(limited?(" " + L10n.t('density_limit_nearest_1_024_frames')):'')+
        (note?' · '+note:'');
      const scale=Math.max(-min,max)||1;
      const x=us=>right===left ? 600 : 10+1180*(us-left)/(right-left);
      for (const pt of points) {
        pt.x=x(pt.us);
        pt.y=pt.value==null ? null :
          148-136*((pt.value/scale-min/scale)/((max/scale-min/scale)||1));
      }
      plotted=points;
      for (const channel of [1,2]) {
        c.strokeStyle = c.fillStyle = channel === 1 ? '#1264af' : '#12845b';
        c.beginPath();
        let connected=false;
        for (const pt of points) {
          if (pt.channel!==channel) continue;
          if (pt.y==null) {
            if (pt.breaks) connected=false;
            continue;
          }
          if (connected) c.lineTo(pt.x,pt.y);
          else c.moveTo(pt.x,pt.y);
          connected=true;
          c.fillRect(pt.x-1,pt.y-1,2,2);
        }
        c.stroke();
      }
      const focus=points[index-points[0].order];
      c.fillStyle='#c45117';
      c.fillRect(focus.x-1,0,2,160);
      if (focus.y!=null) c.fillRect(focus.x-4,focus.y-4,8,8);
    }
    function show(index) {
      const {start, rows} = current.page;
      current.index = index;
      coverage();
      const f = rows[index - start], seq = f.seq;
      $('pos').textContent = '#' + seq + ' · ' + seconds(f.us) + ' s';
      $('seek').value = index;
      const value = sample(f);
      $('reading').textContent = !selected ? L10n.t('import_dbc_sym_above_and_select') : Parsers.idText(selected.messageId) +
        (" " + L10n.t('can1_blue_can2_green_1_s')) + f.channel +
        (value == null ? (" " + L10n.t('no_matching_sample')) : ' ' + value + ' ' + (selected.unit || '')) +
        (" " + L10n.t('select_enter_for_trace'));
      $('rows').querySelector('[aria-current]')?.removeAttribute('aria-current');
      const tr = $('rows').children[index - start];
      tr.setAttribute('aria-current','true');
      // Row and table offsets may use different offset parents. Compare both
      // against the same viewport and keep the sticky header clear.
      const list = $('list'), box = list.getBoundingClientRect(), row = tr.getBoundingClientRect();
      const header = $('rows').parentElement.tHead.offsetHeight;
      if (row.top < box.top + header || row.bottom > box.bottom)
        list.scrollTop += row.top - box.top - (box.height + header - row.height) / 2;
      paint();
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
      const buffers = run.buffers;
      status(() => current.source + ' · ' + current.n + (" " + L10n.t('frames_average') + " ") + actual.toFixed(2) +
        (L10n.t('buffering') + " ") + buffers + (" " + L10n.t('times')));
    }
    function start() {
      if (document.hidden || !current || current.failed) return;
      playing = true;
      $('play').textContent = L10n.t('pause');
      $('play').setAttribute('aria-pressed', 'true');
      anchor = performance.now();
      origin = atTime(current.index);
      run = {set:current, pages:[], next:current.page.end, first:origin, began:anchor, buffers:0};
      status(() => current.source + (" " + L10n.t('playing_target') + " ") + $('rate').value + '×');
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
        status(() => L10n.t('page_hidden_playback_paused_resume_manually'));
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
      if (!Number.isInteger(seq) || seq < 1 || seq > current.n) return status(() => L10n.t('sequence_out_of_range'),true);
      load({seq});
    };
    $('rows').onclick = e => { if (e.target.dataset.index) jump(+e.target.dataset.index); };
    // Order is only a seek hint within this source. The verified row must
    // have the same immutable sequence number, even at a timestamp tie.
    function selectPoint(point) {
      if (graph?.source!==current) return;
      const {start,end,rows}=current.page;
      if (point.order<start || point.order>=end) load({point});
      else if (rows[point.order-start].seq===point.seq) jump(point.order);
    }
    $('plot').onclick = e => {
      if (!current || current.failed || pending) return;
      const target = e.offsetX * 1200 / $('plot').clientWidth;
      const height = e.offsetY * 160 / $('plot').clientHeight;
      let best = Infinity, hit;
      for (const pt of plotted || []) {
        if (pt.y==null) continue;
        const d = Math.hypot(pt.x-target,pt.y-height);
        if (d < best || (d === best && pt.order === current.index)) { best=d; hit=pt; }
      }
      if (hit) selectPoint(hit);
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
      if (!plotted) return;
      for (let k=current.index-plotted[0].order+step; k>=0 && k<plotted.length; k+=step) {
        if (plotted[k].y!=null) return selectPoint(plotted[k]);
      }
    };
    function interrupt() {
      dbJob++;
      if (pending) { pending.cancelled=true; status(() => L10n.t('page_read_canceled')); }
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
      status(() => (L10n.t('index_verified_2') + " ")+set.n+(" " + L10n.t('frames')));
      $('play').focus();
    }
    function clear() {
      interrupt();
      forgetGraph();
      current=previous=selected=statusLabel=null;
      signals=[];
      $('signal').replaceChildren(new Option(L10n.t('choose_a_signal'),''));
      L10n.notice($('dbInfo'), () => L10n.t('no_database'));
      $('rows').replaceChildren();
    }
    if (root.querySelectorAll) {
      L10n.bind(root);
      L10n.onChange(() => {
        // Refresh retained placeholders even after clear(), when there is
        // no current set; reopening CLP must not show the old language.
        if ($('signal').options[0]) $('signal').options[0].text = L10n.t('choose_a_signal');
        L10n.refreshNotice($('dbInfo'));
        if (!current) return;
        $('play').textContent = playing ? L10n.t('pause') : L10n.t('play');
        if (statusLabel) $('status').textContent=statusLabel();
        pageLabel();
        show(current.index);
      });
    }
    return {commit,interrupt,clear,visibility,loadDb() {
      if (pending || !current || current.failed) return;
      pause();
      $('dbFile').click();
    }};
  }
  window.ClpPlayback={prepare,create};
})();
