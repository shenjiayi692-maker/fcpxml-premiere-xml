// Timeline converter: Final Cut Pro XML (.fcpxml) <-> Premiere Pro / FCP7 XML (xmeml).
// Converts the edit structure only: sequences, tracks, clips with their in/out points, gaps and
// media file links. Effects, transitions, titles, markers and speed changes are reported, not converted.
// Runs in the browser (and Node for tests); no DOM needed.

export class TimelineError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------- tiny XML reader ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unesc = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => (e[0] === '#'
  ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
  : ENT[e.toLowerCase()]));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function parseXml(xml) {
  const root = { name: '#root', attrs: {}, kids: [], text: '', parent: null };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>|<\?[\s\S]*?\?>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|(<)/g;
  const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      if (top.name !== m[2]) throw new TimelineError('xml', `The XML is damaged: </${m[2]}> does not match <${top.name}>.`);
      stack.pop();
    } else if (m[3] !== undefined) {
      const el = { name: m[3], attrs: {}, kids: [], text: '', parent: top };
      let a; attrRe.lastIndex = 0;
      while ((a = attrRe.exec(m[4])) !== null) el.attrs[a[1]] = unesc(a[2] !== undefined ? a[2] : a[3]);
      top.kids.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6] !== undefined) top.text += unesc(m[6]);
    else if (m[7] !== undefined) throw new TimelineError('xml', 'The XML is damaged (a stray "<").');
  }
  if (stack.length > 1) throw new TimelineError('xml', `The XML is incomplete: <${stack[stack.length - 1].name}> is never closed.`);
  return root;
}
const kids = (el, name) => (el ? el.kids.filter((k) => !name || k.name === name) : []);
const kid = (el, name) => (el ? el.kids.find((k) => k.name === name) : undefined);
const txt = (el, name) => { const k = kid(el, name); return k ? k.text.trim() : undefined; };
const num = (el, name, d = undefined) => { const t = txt(el, name); return t === undefined || t === '' || isNaN(+t) ? d : +t; };
function* walkEls(el, skip) { for (const k of el.kids) { yield k; if (!skip || !skip(k)) yield* walkEls(k, skip); } }

// ---------- rationals (FCPXML times like "1001/30000s") ----------
const gcd = (a, b) => { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a || 1; };
const R = (n, d = 1) => { if (d < 0) { n = -n; d = -d; } const g = gcd(n, d); return { n: n / g, d: d / g }; };
const radd = (a, b) => R(a.n * b.d + b.n * a.d, a.d * b.d);
const rsub = (a, b) => R(a.n * b.d - b.n * a.d, a.d * b.d);
const rmul = (a, k) => R(a.n * k, a.d);
const rstr = (a) => (a.n === 0 ? '0s' : a.d === 1 ? `${a.n}s` : `${a.n}/${a.d}s`);
function parseTime(s) {
  if (s === undefined || s === null || s === '') return undefined;
  const t = String(s).trim().replace(/s$/, '');
  if (t.includes('/')) { const [a, b] = t.split('/'); return +a / +b; }
  return +t;
}
function parseFrac(s) { // frameDuration "1001/30000s" -> {n, d}
  const t = String(s || '').trim().replace(/s$/, '');
  if (!t) return undefined;
  if (t.includes('/')) { const [a, b] = t.split('/').map(Number); return a > 0 && b > 0 ? R(a, b) : undefined; }
  const v = +t; return v > 0 ? R(Math.round(v * 1e6), 1e6) : undefined;
}

// ---------- frame rates ----------
// xmeml expresses a rate as timebase + ntsc flag; FCPXML as a frame duration.
function fdFromXmeml(rateEl) {
  const tb = num(rateEl, 'timebase', 25);
  const ntsc = (txt(rateEl, 'ntsc') || '').toUpperCase() === 'TRUE';
  return ntsc ? R(1001, tb * 1000) : R(1, tb);
}
function xmemlRate(fd) {
  const fps = fd.d / fd.n;
  const tb = Math.round(fps);
  return { timebase: tb, ntsc: Math.abs(fps - tb) > 0.001 };
}
const rateXml = (fd) => { const r = xmemlRate(fd); return `<rate><timebase>${r.timebase}</timebase><ntsc>${r.ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`; };
function tcString(frames, fd) {
  const tb = xmemlRate(fd).timebase;
  const f = frames % tb, s = Math.floor(frames / tb);
  const p = (v) => String(v).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(f)}`;
}

// ---------- paths ----------
const baseName = (url) => { let b = String(url || '').split(/[\\/]/).pop() || ''; try { b = decodeURIComponent(b); } catch (_) { /* keep */ } return b; };
// FCPXML uses file:///path; Premiere XML uses file://localhost/path (Windows drives as D%3a).
function toPathurl(src) {
  if (!src) return '';
  let p = src.replace(/^file:\/\/(localhost)?\//i, '');
  if (p === src) return src;
  p = p.replace(/^([A-Za-z]):/, '$1%3a');
  return 'file://localhost/' + p;
}
function toSrc(pathurl) {
  if (!pathurl) return '';
  let p = pathurl.replace(/^file:\/\/(localhost)?\//i, '');
  if (p === pathurl) return pathurl.startsWith('/') ? 'file://' + pathurl.split('/').map(encodeURIComponent).join('/') : pathurl;
  p = p.replace(/^([A-Za-z])%3a/i, '$1:');
  return 'file:///' + p;
}

const newSkipped = () => ({ transitions: 0, titles: 0, effects: 0, markers: 0, nested: 0, multicam: 0, speed: 0 });

// ======================================================================
// FCPXML -> model
// ======================================================================
function readFcpxml(doc) {
  const fx = kid(doc, 'fcpxml');
  if (!fx) throw new TimelineError('not-timeline', 'This is not a Final Cut Pro XML (.fcpxml) file.');
  const res = {};
  const resources = kid(fx, 'resources');
  for (const r of kids(resources)) if (r.attrs.id) res[r.attrs.id] = r;
  const skipped = newSkipped();
  const assets = {};
  const assetInfo = (id) => {
    if (assets[id]) return assets[id];
    const a = res[id];
    if (!a || a.name !== 'asset') return null;
    const src = a.attrs.src || kid(a, 'media-rep')?.attrs.src || '';
    const fmt = res[a.attrs.format];
    const info = {
      id, name: a.attrs.name || baseName(src), file: baseName(src) || a.attrs.name || id, url: src,
      start: parseTime(a.attrs.start) || 0, duration: parseTime(a.attrs.duration) || 0,
      hasVideo: a.attrs.hasVideo === '1', hasAudio: a.attrs.hasAudio === '1',
      channels: +(a.attrs.audioChannels || 2), width: fmt ? +fmt.attrs.width || 0 : 0, height: fmt ? +fmt.attrs.height || 0 : 0,
    };
    assets[id] = info; return info;
  };

  const projects = [...walkEls(fx, (k) => k.name === 'resources')].filter((k) => k.name === 'project');
  if (!projects.length) {
    throw new TimelineError('no-project', 'This FCPXML has no timeline (project) in it. In Final Cut Pro, select the project in the browser, then File > Export XML.');
  }
  const sequences = projects.map((p) => {
    const seq = kid(p, 'sequence');
    if (!seq) throw new TimelineError('no-project', 'A project in this FCPXML has no sequence.');
    const fmt = res[seq.attrs.format];
    const fd = parseFrac(fmt?.attrs.frameDuration) || R(1, 25);
    const items = [];
    let group = 0;
    const emit = (kind, asset, ts, te, srcAtTs, lane, win, name, channels, g) => {
      const a = Math.max(ts, win[0]), b = Math.min(te, win[1]);
      if (!(b - a > 1e-6)) return;
      items.push({ kind, asset: asset.id, name: name || asset.name, t0: a, t1: b, src: srcAtTs + (a - ts), lane, channels: channels || asset.channels, group: g });
    };
    // Process the story elements inside `parent`. map(localTime) gives timeline seconds.
    const walk = (parent, ctx, depth = 0) => {
      if (depth > 30) return;
      for (const c of parent.kids) {
        const n = c.name;
        if (n === 'marker' || n === 'chapter-marker') { skipped.markers++; continue; }
        if (n === 'filter-video' || n === 'filter-audio') { skipped.effects++; continue; }
        if (n === 'timeMap') { skipped.speed++; continue; }
        if (n === 'transition') { skipped.transitions++; continue; }
        if (!['asset-clip', 'clip', 'sync-clip', 'gap', 'spine', 'video', 'audio', 'ref-clip', 'mc-clip', 'title', 'audition'].includes(n)) continue;
        const anchored = c.attrs.lane !== undefined;
        const lane = ctx.lane + (parseInt(c.attrs.lane, 10) || 0);
        const base = anchored ? ctx.anchorWin : ctx.win;
        const off = parseTime(c.attrs.offset) || 0;
        const ts = ctx.map(off);
        const se = c.attrs.srcEnable;
        const enable = { v: ctx.enable.v && se !== 'audio', a: ctx.enable.a && se !== 'video' };
        if (n === 'audition') { const pick = c.kids.find((k) => k.name !== 'marker'); if (pick) walk({ kids: [Object.assign({}, pick, { attrs: Object.assign({}, pick.attrs, { offset: c.attrs.offset, lane: c.attrs.lane }) })] }, ctx, depth + 1); continue; }
        let dur = parseTime(c.attrs.duration);
        let s; // local time at the element's start
        if (n === 'spine') {
          const offs = kids(c).filter((k) => k.attrs.offset !== undefined).map((k) => parseTime(k.attrs.offset));
          s = offs.length ? Math.min(...offs) : 0;
          if (dur === undefined) dur = Math.max(0, ...kids(c).filter((k) => k.name !== 'transition' && k.attrs.lane === undefined).map((k) => (parseTime(k.attrs.offset) || 0) + (parseTime(k.attrs.duration) || 0) - s));
        } else if (n === 'asset-clip') {
          const as = assetInfo(c.attrs.ref);
          s = c.attrs.start !== undefined ? parseTime(c.attrs.start) : (as ? as.start : 0);
        } else if (n === 'video' || n === 'audio') {
          const as = assetInfo(c.attrs.ref);
          s = c.attrs.start !== undefined ? parseTime(c.attrs.start) : (as ? as.start : 0);
        } else if (n === 'ref-clip' || n === 'mc-clip') {
          const media = res[c.attrs.ref];
          const inner = kid(media, n === 'ref-clip' ? 'sequence' : 'multicam');
          s = c.attrs.start !== undefined ? parseTime(c.attrs.start) : (parseTime(inner?.attrs.tcStart) || 0);
        } else s = c.attrs.start !== undefined ? parseTime(c.attrs.start) : 0;
        if (dur === undefined) dur = 0;
        const te = ts + dur;
        const win = [Math.max(ts, base[0]), Math.min(te, base[1])];
        const map = (x) => ts + (x - s);
        const inner = { map, win, anchorWin: base, lane, enable };
        const anchorCtx = { map, win: base, anchorWin: base, lane, enable: ctx.enable };
        if (n === 'asset-clip') {
          const as = assetInfo(c.attrs.ref);
          if (as) {
            const g = ++group;
            if (as.hasVideo && enable.v) emit('video', as, ts, te, s - as.start, lane, base, c.attrs.name, 0, g);
            if (as.hasAudio && enable.a) emit('audio', as, ts, te, s - as.start, lane, base, c.attrs.name, as.channels, g);
            if (!as.hasVideo && !as.hasAudio) emit('video', as, ts, te, s - as.start, lane, base, c.attrs.name, 0, g);
          }
          walk(c, anchorCtx, depth + 1);
        } else if (n === 'video' || n === 'audio') {
          const as = assetInfo(c.attrs.ref);
          if (as && ((n === 'video' && enable.v) || (n === 'audio' && enable.a))) {
            const ch = c.attrs.srcCh ? c.attrs.srcCh.split(',').length : as.channels;
            emit(n, as, ts, te, s - as.start, lane, base, ctx.name, ch, ctx.group || ++group);
          } else if (!as && n === 'video') skipped.titles++; // generator (refers to an effect)
          walk(c, anchorCtx, depth + 1);
        } else if (n === 'title') {
          skipped.titles++;
          walk(c, anchorCtx, depth + 1);
        } else if (n === 'ref-clip') {
          const sq = kid(res[c.attrs.ref], 'sequence');
          const sp = kid(sq, 'spine');
          if (sp) walk(sp, Object.assign({}, inner, { anchorWin: win, name: undefined, group: undefined }), depth + 1);
          walk(c, anchorCtx, depth + 1);
        } else if (n === 'mc-clip') {
          skipped.multicam++;
          const mc = kid(res[c.attrs.ref], 'multicam');
          for (const src of kids(c, 'mc-source')) {
            const angle = kids(mc, 'mc-angle').find((a) => a.attrs.angleID === src.attrs.angleID);
            const e = src.attrs.srcEnable || 'all';
            if (angle) walk(angle, Object.assign({}, inner, { anchorWin: win, enable: { v: enable.v && e !== 'audio', a: enable.a && e !== 'video' } }), depth + 1);
          }
          walk(c, anchorCtx, depth + 1);
        } else {
          // clip / sync-clip / gap / spine: a container. Its media children share one link group.
          const named = n === 'clip' || n === 'sync-clip';
          walk(c, Object.assign(inner, { name: named ? c.attrs.name : ctx.name, group: named ? ++group : ctx.group }), depth + 1);
        }
      }
    };
    const spine = kid(seq, 'spine');
    const offs = kids(spine).filter((k) => k.attrs.offset !== undefined).map((k) => parseTime(k.attrs.offset));
    const origin = offs.length ? Math.min(...offs) : 0;
    if (spine) walk(spine, { map: (x) => x - origin, win: [-Infinity, Infinity], anchorWin: [-Infinity, Infinity], lane: 0, enable: { v: true, a: true } });
    const fps = fd.d / fd.n;
    const fr = (t) => Math.round(t * fps);
    const clips = items.map((it) => ({ ...it, start: fr(it.t0), end: fr(it.t1), in: fr(it.src) })).filter((c) => c.end > c.start);
    const tcStart = parseTime(seq.attrs.tcStart) || 0;
    return { name: p.attrs.name || 'Sequence', fd, width: +fmt?.attrs.width || 1920, height: +fmt?.attrs.height || 1080, tcStartFrames: fr(tcStart), clips, durationFrames: Math.max(fr(parseTime(seq.attrs.duration) || 0), ...clips.map((c) => c.end), 0) };
  });
  const media = {};
  for (const id of Object.keys(assets)) media[id] = assets[id];
  return { sequences, media, skipped };
}

// Put clips on tracks: lanes keep their order; clips that would overlap move to an extra track.
function assignTracks(clips, laneOrder) {
  const tracks = [];
  const lanes = [...new Set(clips.map((c) => c.lane))].sort(laneOrder);
  for (const lane of lanes) {
    const own = [];
    for (const c of clips.filter((x) => x.lane === lane).sort((a, b) => a.start - b.start)) {
      let t = own.find((tr) => tr.every((o) => o.end <= c.start || o.start >= c.end));
      if (!t) { t = []; own.push(t); }
      t.push(c);
    }
    tracks.push(...own);
  }
  return tracks.map((t) => t.sort((a, b) => a.start - b.start));
}

// ---------- model -> Premiere XML (xmeml v4) ----------
function writeXmeml(model) {
  let clipN = 0, fileN = 0;
  const fileIds = {}; const written = new Set();
  const fileXml = (m, fd) => {
    if (!fileIds[m.id]) fileIds[m.id] = `file-${++fileN}`;
    const id = fileIds[m.id];
    if (written.has(id)) return `<file id="${id}"/>`;
    written.add(id);
    const fps = fd.d / fd.n;
    const dur = Math.round(m.duration * fps);
    const tc = Math.round(m.start * fps);
    let x = `<file id="${id}"><name>${esc(m.file)}</name><pathurl>${esc(toPathurl(m.url))}</pathurl>${rateXml(fd)}<duration>${dur}</duration>`;
    x += `<timecode>${rateXml(fd)}<string>${tcString(tc, fd)}</string><frame>${tc}</frame><displayformat>NDF</displayformat></timecode><media>`;
    if (m.hasVideo) x += `<video><samplecharacteristics>${rateXml(fd)}${m.width ? `<width>${m.width}</width><height>${m.height}</height>` : ''}<pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></video>`;
    if (m.hasAudio) x += `<audio><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics><channelcount>${m.channels || 2}</channelcount></audio>`;
    return x + '</media></file>';
  };
  const seqXml = model.sequences.map((sq, si) => {
    const fd = sq.fd;
    const fps = fd.d / fd.n;
    const vTracks = assignTracks(sq.clips.filter((c) => c.kind === 'video'), (a, b) => (a < 0) - (b < 0) || Math.abs(a) - Math.abs(b));
    const aTracks = assignTracks(sq.clips.filter((c) => c.kind === 'audio'), (a, b) => (a === 0 ? -1 : b === 0 ? 1 : (a > 0) - (b > 0) || Math.abs(a) - Math.abs(b)));
    // Each clip gets ids up front so links can point at them. Stereo tracks become two Premiere "exploded" tracks.
    const place = new Map(); // clip -> [{id, mediatype, trackindex, clipindex}]
    vTracks.forEach((t, ti) => t.forEach((c, ci) => place.set(c, [{ id: `clipitem-${++clipN}`, mediatype: 'video', trackindex: ti + 1, clipindex: ci + 1 }])));
    const aLayout = []; let ati = 0;
    for (const t of aTracks) {
      const stereo = t.some((c) => c.channels >= 2);
      aLayout.push({ clips: t, stereo, first: ati + 1 });
      t.forEach((c, ci) => {
        const ps = [{ id: `clipitem-${++clipN}`, mediatype: 'audio', trackindex: ati + 1, clipindex: ci + 1, ch: 1 }];
        if (stereo && c.channels >= 2) ps.push({ id: `clipitem-${++clipN}`, mediatype: 'audio', trackindex: ati + 2, clipindex: ci + 1, ch: 2 });
        place.set(c, ps);
      });
      ati += stereo ? 2 : 1;
    }
    const groups = new Map();
    for (const c of sq.clips) { if (!groups.has(c.group)) groups.set(c.group, []); groups.get(c.group).push(c); }
    const linkXml = (c) => {
      const all = groups.get(c.group).flatMap((o) => place.get(o) || []);
      if (all.length < 2) return '';
      return all.map((p) => `<link><linkclipref>${p.id}</linkclipref><mediatype>${p.mediatype}</mediatype><trackindex>${p.trackindex}</trackindex><clipindex>${p.clipindex}</clipindex>${p.mediatype === 'audio' ? '<groupindex>1</groupindex>' : ''}</link>`).join('');
    };
    const itemXml = (c, p, stereo) => {
      const m = model.media[c.asset];
      const dur = Math.round(m.duration * fps) || c.in + (c.end - c.start);
      let x = `<clipitem id="${p.id}"${p.mediatype === 'audio' ? ` premiereChannelType="${stereo && c.channels >= 2 ? 'stereo' : 'mono'}"` : ''}>`;
      x += `<masterclipid>masterclip-${(fileIds[m.id] || `file-${fileN + 1}`).slice(5)}</masterclipid><name>${esc(c.name || m.name)}</name><enabled>TRUE</enabled><duration>${dur}</duration>${rateXml(fd)}`;
      x += `<start>${c.start}</start><end>${c.end}</end><in>${c.in}</in><out>${c.in + c.end - c.start}</out>`;
      x += fileXml(m, fd);
      if (p.mediatype === 'audio') x += `<sourcetrack><mediatype>audio</mediatype><trackindex>${p.ch}</trackindex></sourcetrack>`;
      return x + linkXml(c) + '</clipitem>';
    };
    let v = `<video><format><samplecharacteristics>${rateXml(fd)}<width>${sq.width}</width><height>${sq.height}</height><anamorphic>FALSE</anamorphic><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></format>`;
    if (!vTracks.length) v += '<track><enabled>TRUE</enabled><locked>FALSE</locked></track>';
    for (const t of vTracks) v += `<track>${t.map((c) => itemXml(c, place.get(c)[0], false)).join('')}<enabled>TRUE</enabled><locked>FALSE</locked></track>`;
    v += '</video>';
    let a = `<audio><numOutputChannels>2</numOutputChannels><format><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></format>`;
    for (const L of aLayout) {
      const n = L.stereo ? 2 : 1;
      for (let k = 0; k < n; k++) {
        const attrs = L.stereo ? ` premiereTrackType="Stereo" currentExplodedTrackIndex="${k}" totalExplodedTrackCount="2"` : ' premiereTrackType="Mono"';
        const items = L.clips.map((c) => { const p = place.get(c)[k]; return p ? itemXml(c, p, L.stereo) : ''; }).join('');
        a += `<track${attrs}>${items}<enabled>TRUE</enabled><locked>FALSE</locked><outputchannelindex>${k + 1}</outputchannelindex></track>`;
      }
    }
    a += '</audio>';
    return `<sequence id="sequence-${si + 1}"><name>${esc(sq.name)}</name><duration>${sq.durationFrames}</duration>${rateXml(fd)}` +
      `<timecode>${rateXml(fd)}<string>${tcString(sq.tcStartFrames, fd)}</string><frame>${sq.tcStartFrames}</frame><displayformat>NDF</displayformat></timecode>` +
      `<media>${v}${a}</media></sequence>`;
  });
  const body = seqXml.length === 1 ? seqXml[0] : `<project><name>${esc(model.sequences[0].name)}</name><children>${seqXml.join('')}</children></project>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4">${body}</xmeml>\n`;
}

// ======================================================================
// Premiere XML (xmeml) -> model -> FCPXML
// ======================================================================
function readXmeml(doc) {
  const root = kid(doc, 'xmeml');
  if (!root) throw new TimelineError('not-timeline', 'This is not a Premiere Pro / Final Cut Pro 7 XML file.');
  const skipped = newSkipped();
  const notInClip = (k) => k.name === 'clipitem' || k.name === 'transitionitem' || k.name === 'generatoritem';
  const seqEls = [...walkEls(root, notInClip)].filter((k) => k.name === 'sequence');
  if (!seqEls.length) throw new TimelineError('no-project', 'This XML has no sequence in it. In Premiere Pro, select the sequence, then File > Export > Final Cut Pro XML.');
  // A <file> is written in full once, then referred to by id.
  const files = {};
  for (const f of walkEls(root)) if (f.name === 'file' && f.attrs.id && f.kids.length && !files[f.attrs.id]) files[f.attrs.id] = f;
  const media = {};
  const mediaFor = (fileEl) => {
    const id = fileEl.attrs.id || `anon-${Object.keys(media).length}`;
    if (media[id]) return media[id];
    const f = files[id] || fileEl;
    const fd = fdFromXmeml(kid(f, 'rate'));
    const md = kid(f, 'media');
    const vs = kid(kid(md, 'video'), 'samplecharacteristics');
    const url = txt(f, 'pathurl') || '';
    const m = {
      id, name: txt(f, 'name') || baseName(url) || id, file: baseName(url) || txt(f, 'name') || id, url: toSrc(url),
      fd, durationFrames: num(f, 'duration'), tcFrame: num(kid(f, 'timecode'), 'frame', 0),
      hasVideo: !!kid(md, 'video'), hasAudio: !!kid(md, 'audio'), channels: num(kid(md, 'audio'), 'channelcount', 2),
      width: num(vs, 'width', 0), height: num(vs, 'height', 0), fileFd: kid(vs, 'rate') ? fdFromXmeml(kid(vs, 'rate')) : fd,
    };
    m.start = m.tcFrame * fd.n / fd.d;
    m.duration = m.durationFrames !== undefined ? m.durationFrames * fd.n / fd.d : 0;
    media[id] = m; return m;
  };
  const sequences = seqEls.map((seq) => {
    const fd = fdFromXmeml(kid(seq, 'rate'));
    const fps = fd.d / fd.n;
    const sc = kid(kid(kid(kid(seq, 'media'), 'video'), 'format'), 'samplecharacteristics');
    const clips = [];
    const byId = {};
    const readTrack = (track, kind, ordinal) => {
      // Transitions first: a clip that ends or starts inside one has end/start -1 and its in/out
      // include the transition handles; the edit point is the transition's cut point.
      const trans = kids(track, 'transitionitem').map((t) => {
        const ts = num(t, 'start', 0), te = num(t, 'end', 0);
        const ticks = num(t, 'cutPointTicks');
        const al = (txt(t, 'alignment') || 'center').toLowerCase();
        const cut = ticks !== undefined ? ts + Math.round(ticks / 254016000000 * fps) : al.startsWith('end') ? te : al.startsWith('start') ? ts : ts + Math.floor((te - ts) / 2);
        return { ts, te, cut };
      });
      for (const ci of kids(track)) {
        if (ci.name === 'transitionitem') { skipped.transitions++; continue; }
        if (ci.name === 'generatoritem') { skipped.titles++; continue; }
        if (ci.name !== 'clipitem') continue;
        if (kid(ci, 'sequence')) { skipped.nested++; continue; }
        const fileEl = kid(ci, 'file');
        if (!fileEl) { skipped.titles++; continue; }
        skipped.effects += kids(ci, 'filter').length;
        skipped.markers += kids(ci, 'marker').length;
        const cfd = kid(ci, 'rate') ? fdFromXmeml(kid(ci, 'rate')) : fd;
        const k = fps / (cfd.d / cfd.n); // clip frames -> sequence frames
        let start = num(ci, 'start', 0), end = num(ci, 'end', 0);
        let inF = num(ci, 'in', 0) * k, outF = num(ci, 'out', 0) * k;
        if (end < 0) {
          const t = trans.find((x) => x.ts >= start) || { cut: start + (outF - inF) };
          end = t.cut; outF = inF + (end - start);
        }
        if (start < 0) {
          const nominal = end - (outF - inF);
          const t = [...trans].reverse().find((x) => x.te <= end) || { cut: nominal };
          start = t.cut; inF += start - nominal;
        }
        if (end <= start) continue;
        const m = mediaFor(fileEl);
        if (!m.url) { skipped.titles++; continue; } // Premiere-made media (bars, black video, titles) has no file
        const c = {
          kind, asset: m.id, name: txt(ci, 'name') || m.name, start, end, inSec: inF / fps, ordinal, id: ci.attrs.id,
          links: kids(ci, 'link').map((l) => txt(l, 'linkclipref')).filter((x) => x && x !== ci.attrs.id),
        };
        clips.push(c); if (c.id) byId[c.id] = c;
      }
    };
    kids(kid(kid(seq, 'media'), 'video'), 'track').forEach((t, i) => readTrack(t, 'video', i));
    let aOrd = 0;
    for (const t of kids(kid(kid(seq, 'media'), 'audio'), 'track')) {
      if (+(t.attrs.currentExplodedTrackIndex || 0) > 0) continue; // right channel of a Premiere stereo track
      readTrack(t, 'audio', ++aOrd);
    }
    // Audio that belongs to a video clip (linked, or the same source and timing) becomes that clip's own audio.
    const same = (a, b) => a.asset === b.asset && a.start === b.start && a.end === b.end && Math.abs(a.inSec - b.inSec) < 1e-3;
    const videos = clips.filter((c) => c.kind === 'video');
    const keptAudio = [];
    const audios = clips.filter((c) => c.kind === 'audio');
    const linked = (a, b) => a.links.includes(b.id) || b.links.includes(a.id);
    for (const v of videos) if (audios.some((au) => linked(v, au) && same(v, au)) || audios.some((au) => same(v, au))) v.withAudio = true;
    for (const au of audios) {
      // the clip's own audio (any channel): linked to a video clip that already matched, or same source and timing
      if (videos.some((v) => v.withAudio && (same(v, au) || (linked(v, au) && v.asset === au.asset)))) continue;
      if (keptAudio.some((k) => same(k, au))) continue; // other channel of a stereo pair
      keptAudio.push(au);
    }
    const tcStartFrames = num(kid(seq, 'timecode'), 'frame', 0);
    return {
      name: txt(seq, 'name') || 'Sequence', fd, width: num(sc, 'width', 1920), height: num(sc, 'height', 1080), tcStartFrames,
      clips: [...videos, ...keptAudio], durationFrames: Math.max(num(seq, 'duration', 0), ...clips.map((c) => c.end), 0),
    };
  });
  return { sequences, media, skipped };
}

function writeFcpxml(model) {
  // resources: formats and assets
  const fmts = []; const fmtKey = {};
  let rid = 0;
  const fmtId = (fd, w, h) => {
    const k = `${fd.n}/${fd.d}:${w}x${h}`;
    if (!fmtKey[k]) { fmtKey[k] = `r${++rid}`; fmts.push(`<format id="${fmtKey[k]}" frameDuration="${rstr(fd)}" width="${w}" height="${h}"/>`); }
    return fmtKey[k];
  };
  const seqFmt = model.sequences.map((s) => fmtId(s.fd, s.width, s.height));
  const used = new Set(model.sequences.flatMap((s) => s.clips.map((c) => c.asset)));
  const assetId = {}; const assetXml = [];
  const exactTime = (sec, fd) => rmul(fd, Math.round(sec * fd.d / fd.n)); // seconds -> whole frames of fd
  for (const id of used) {
    const m = model.media[id];
    const s0 = model.sequences.find((s) => s.clips.some((c) => c.asset === id));
    const usedVideo = model.sequences.some((s) => s.clips.some((c) => c.asset === id && c.kind === 'video'));
    const usedAudio = model.sequences.some((s) => s.clips.some((c) => c.asset === id && (c.kind === 'audio' || c.withAudio)));
    const hasVideo = m.hasVideo || usedVideo, hasAudio = m.hasAudio || usedAudio;
    const fd = m.fd || s0.fd;
    const longest = Math.max(...model.sequences.flatMap((s) => s.clips.filter((c) => c.asset === id).map((c) => c.inSec + (c.end - c.start) * s.fd.n / s.fd.d)));
    const dur = exactTime(Math.max(m.duration || 0, longest), fd);
    const fmt = hasVideo ? fmtId(m.fileFd || fd, m.width || s0.width, m.height || s0.height) : null;
    const aid = `r${++rid}`;
    assetId[id] = aid;
    m.startR = exactTime(m.start || 0, fd);
    assetXml.push(`<asset id="${aid}" name="${esc(m.name.replace(/\.[^.]+$/, '') || m.name)}" src="${esc(m.url)}" start="${rstr(m.startR)}" duration="${rstr(dur)}" hasVideo="${hasVideo ? 1 : 0}"${fmt ? ` format="${fmt}"` : ''} hasAudio="${hasAudio ? 1 : 0}"${hasAudio ? ` audioSources="1" audioChannels="${m.channels || 2}" audioRate="48000"` : ''}/>`);
  }
  const projects = model.sequences.map((sq, si) => {
    const fd = sq.fd;
    const T = (frames) => rmul(fd, frames);
    const tc0 = T(sq.tcStartFrames);
    const clipStart = (c) => radd(model.media[c.asset].startR, exactTime(c.inSec, fd));
    const assetClip = (c, extra) => {
      const m = model.media[c.asset];
      let srcEnable = '';
      if (c.kind === 'audio' && m.hasVideo) srcEnable = ' srcEnable="audio"';
      if (c.kind === 'video' && !c.withAudio && m.hasAudio) srcEnable = ' srcEnable="video"';
      return `<asset-clip name="${esc(c.name)}" ref="${assetId[c.asset]}"${extra} duration="${rstr(T(c.end - c.start))}" start="${rstr(clipStart(c))}"${srcEnable} tcFormat="NDF"`;
    };
    const v1 = sq.clips.filter((c) => c.kind === 'video' && c.ordinal === 0).sort((a, b) => a.start - b.start);
    const others = sq.clips.filter((c) => !(c.kind === 'video' && c.ordinal === 0));
    const total = sq.durationFrames;
    // Build the primary storyline: V1 clips with gaps between them, up to the end of the sequence.
    const spine = []; let cur = 0;
    const pushGap = (from, to) => { if (to > from) spine.push({ gap: true, start: from, end: to, kids: [] }); };
    for (const c of v1) {
      if (c.start < cur) { others.push(Object.assign(c, { ordinal: 1 })); continue; } // overlap on V1: connect it instead
      pushGap(cur, c.start);
      spine.push({ clip: c, start: c.start, end: c.end, kids: [] });
      cur = c.end;
    }
    pushGap(cur, Math.max(total, cur, ...others.map((c) => c.start + 1)));
    if (!spine.length) spine.push({ gap: true, start: 0, end: Math.max(1, total), kids: [] });
    for (const c of others) {
      const parent = spine.find((p) => p.start <= c.start && c.start < p.end) || spine[spine.length - 1];
      parent.kids.push(c);
    }
    const parentLocal = (p) => (p.gap ? R(3600) : clipStart(p.clip));
    const kidXml = (p, c) => {
      const lane = c.kind === 'video' ? c.ordinal : -c.ordinal;
      const off = radd(parentLocal(p), T(c.start - p.start));
      return assetClip(c, ` lane="${lane}" offset="${rstr(off)}"`) + '/>';
    };
    const items = spine.map((p) => {
      const off = rstr(radd(tc0, T(p.start)));
      const inner = p.kids.sort((a, b) => a.start - b.start).map((c) => kidXml(p, c)).join('');
      if (p.gap) return `<gap name="Gap" offset="${off}" duration="${rstr(T(p.end - p.start))}" start="3600s"${inner ? `>${inner}</gap>` : '/>'}`;
      return assetClip(p.clip, ` offset="${off}"`) + (inner ? `>${inner}</asset-clip>` : '/>');
    }).join('');
    const seqDur = rstr(T(Math.max(...spine.map((p) => p.end))));
    return `<project name="${esc(sq.name)}"><sequence format="${seqFmt[si]}" duration="${seqDur}" tcStart="${rstr(tc0)}" tcFormat="NDF" audioLayout="stereo" audioRate="48k"><spine>${items}</spine></sequence></project>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.8"><resources>${fmts.join('')}${assetXml.join('')}</resources>` +
    `<event name="${esc(model.sequences[0].name)}">${projects.join('')}</event></fcpxml>\n`;
}

// ======================================================================
// public API
// ======================================================================
export function detect(text) {
  const head = text.slice(0, 4000);
  if (/<fcpxml[\s>]/.test(head)) return 'fcpxml';
  if (/<xmeml[\s>]/.test(head)) return 'xmeml';
  return null;
}

function summary(model) {
  const clips = model.sequences.flatMap((s) => s.clips);
  return {
    sequences: model.sequences.map((s) => ({ name: s.name, video: s.clips.filter((c) => c.kind === 'video').length, audio: s.clips.filter((c) => c.kind === 'audio').length, fps: +(s.fd.d / s.fd.n).toFixed(3), size: `${s.width}×${s.height}` })),
    media: new Set(clips.map((c) => c.asset)).size,
    skipped: model.skipped,
  };
}

// Nothing to convert: say what the file holds instead, and what to do about it.
// The code stays 'empty' plus the main cause, so the counter shows why people get stuck.
function emptyError(kind, skipped) {
  const n = (k, one, many) => (skipped[k] ? `${skipped[k]} ${skipped[k] === 1 ? one : many}` : '');
  const found = [n('nested', 'nested sequence', 'nested sequences'), n('multicam', 'multicam clip', 'multicam clips'), n('titles', 'title, graphic or clip without a media file', 'titles, graphics or clips without a media file')].filter(Boolean);
  let msg = (kind === 'fcpxml' ? 'The timeline in this file' : 'The sequence in this file') + ' has no clips that link to media files, so there is nothing to convert.';
  if (found.length) msg += ` It contains ${found.join(', ')}, which this tool does not convert.`;
  if (skipped.nested && kind === 'xmeml') msg += ' To convert a nested sequence, open it in Premiere Pro, export that sequence as Final Cut Pro XML, and drop that file here.';
  const cause = skipped.nested ? 'nested' : skipped.multicam ? 'multicam' : skipped.titles ? 'titles' : '';
  return new TimelineError(cause ? `empty:${cause}` : 'empty', msg);
}

export function convert(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const kind = detect(text);
  if (!kind) throw new TimelineError('not-timeline', 'This file is not a Final Cut Pro XML (.fcpxml) or Premiere Pro XML file.');
  const doc = parseXml(text);
  if (kind === 'fcpxml') {
    const model = readFcpxml(doc);
    if (!model.sequences.some((s) => s.clips.length)) throw emptyError('fcpxml', model.skipped);
    return { from: 'fcpxml', to: 'xmeml', xml: writeXmeml(model), ...summary(model) };
  }
  const model = readXmeml(doc);
  if (!model.sequences.some((s) => s.clips.length)) throw emptyError('xmeml', model.skipped);
  return { from: 'xmeml', to: 'fcpxml', xml: writeFcpxml(model), ...summary(model) };
}
