// Tests for the FCPXML <-> Premiere XML timeline converter (src/lib/timeline.js).
// Fixtures are written inline, modelled on real Final Cut Pro and Premiere Pro exports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { convert, parseXml, detect, TimelineError } from '../src/index.js';

const el = (root, name) => { const out = []; const w = (e) => { for (const k of e.kids) { if (k.name === name) out.push(k); w(k); } }; w(root); return out; };
const t = (e, name) => e.kids.find((k) => k.name === name)?.text.trim();

// Premiere XML clips per track: [{track, name, start, end, in}]
function xmemlClips(xml) {
  const doc = parseXml(xml);
  const out = [];
  for (const seq of el(doc, 'sequence')) {
    const media = seq.kids.find((k) => k.name === 'media');
    for (const kind of ['video', 'audio']) {
      const tracks = media.kids.find((k) => k.name === kind).kids.filter((k) => k.name === 'track');
      tracks.forEach((tr, i) => tr.kids.filter((k) => k.name === 'clipitem').forEach((c) => out.push({
        track: `${kind[0].toUpperCase()}${i + 1}`, name: t(c, 'name'), start: +t(c, 'start'), end: +t(c, 'end'), in: +t(c, 'in'),
      })));
    }
  }
  return out;
}

// Final Cut Pro project: one storyline, a gap with a connected title-less clip, a connected audio clip,
// a secondary storyline, a transition, a marker and a compound clip.
const FCPX = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE fcpxml><fcpxml version="1.10">
<resources>
  <format id="r1" name="FFVideoFormat1080p25" frameDuration="100/2500s" width="1920" height="1080"/>
  <asset id="r2" name="A001" start="3600s" duration="60s" hasVideo="1" format="r1" hasAudio="1" audioChannels="2"><media-rep kind="original-media" src="file:///Volumes/Shoot/A001.mov"/></asset>
  <asset id="r3" name="B002" src="file:///Volumes/Shoot/B%20002.mov" start="0s" duration="30s" hasVideo="1" format="r1" hasAudio="1" audioChannels="2"/>
  <asset id="r4" name="music" src="file:///Volumes/Shoot/music.wav" start="0s" duration="200s" hasVideo="0" hasAudio="1" audioChannels="2"/>
  <effect id="r5" name="Cross Dissolve" uid="x"/>
  <media id="r6" name="Compound"><sequence format="r1" duration="20s" tcStart="0s"><spine>
    <asset-clip ref="r3" offset="0s" name="B002 in compound" start="10s" duration="20s"/>
  </spine></sequence></media>
</resources>
<library><event name="Day 1"><project name="Edit &amp; Cut">
<sequence format="r1" duration="40s" tcStart="3600s" tcFormat="NDF">
<spine>
  <asset-clip ref="r2" offset="3600s" name="A001" start="3602s" duration="10s">
    <marker start="3603s" duration="1/25s" value="note"/>
    <asset-clip ref="r4" lane="-1" offset="3604s" name="music" start="5s" duration="12s"/>
  </asset-clip>
  <transition name="Cross Dissolve" offset="3609s" duration="1s"><filter-video ref="r5" name="Cross Dissolve"/></transition>
  <gap name="Gap" offset="3610s" start="3600s" duration="5s">
    <asset-clip ref="r3" lane="1" offset="3601s" name="B002" start="2s" duration="3s" srcEnable="video"/>
  </gap>
  <ref-clip ref="r6" offset="3615s" name="Compound" start="5s" duration="10s"/>
  <gap name="Gap" offset="3625s" start="3600s" duration="15s">
    <spine lane="1" offset="3602s">
      <asset-clip ref="r2" offset="0s" name="A001 b" start="3620s" duration="4s"/>
      <asset-clip ref="r3" offset="4s" name="B002 b" start="0s" duration="2s"/>
    </spine>
  </gap>
</spine></sequence></project></event></library></fcpxml>`;

test('detects the file type', () => {
  assert.equal(detect(FCPX), 'fcpxml');
  assert.equal(detect('<?xml version="1.0"?><!DOCTYPE xmeml><xmeml version="4"></xmeml>'), 'xmeml');
  assert.equal(detect('<html></html>'), null);
});

test('FCPXML -> Premiere XML keeps clip positions and in points', () => {
  const r = convert(FCPX);
  assert.equal(r.from, 'fcpxml');
  assert.equal(r.sequences.length, 1);
  assert.equal(r.sequences[0].name, 'Edit & Cut');
  assert.equal(r.sequences[0].fps, 25);
  assert.deepEqual(r.skipped, { transitions: 1, titles: 0, effects: 0, markers: 1, nested: 0, multicam: 0, speed: 0 });
  assert.match(r.xml, /<xmeml version="4"><sequence id="sequence-1"><name>Edit &amp; Cut<\/name>/);
  assert.match(r.xml, /<string>01:00:00:00<\/string><frame>90000<\/frame>/);
  assert.match(r.xml, /<pathurl>file:\/\/localhost\/Volumes\/Shoot\/A001\.mov<\/pathurl>/);
  const clips = xmemlClips(r.xml);
  const v = clips.filter((c) => c.track[0] === 'V').map(({ track, name, start, end, in: i }) => [track, name, start, end, i]);
  assert.deepEqual(v.sort(), [
    ['V1', 'A001', 0, 250, 50], // 2 s into a clip whose timecode starts at 3600 s
    ['V1', 'B002 in compound', 375, 625, 375], // compound clip shows its inner 5-15 s
    ['V2', 'A001 b', 675, 775, 500],
    ['V2', 'B002', 275, 350, 50],
    ['V2', 'B002 b', 775, 825, 0],
  ].sort());
  const a = clips.filter((c) => c.track[0] === 'A');
  // stereo clips are written as Premiere stereo tracks (two exploded tracks per stereo track)
  assert.ok(a.some((c) => c.name === 'music' && c.start === 50 && c.end === 350 && c.in === 125));
  assert.ok(a.some((c) => c.name === 'A001' && c.start === 0 && c.end === 250));
  assert.ok(!a.some((c) => c.name === 'B002'), 'srcEnable="video" drops the audio');
  assert.equal(a.length % 2, 0);
  assert.match(r.xml, /premiereTrackType="Stereo" currentExplodedTrackIndex="1"/);
});

test('Premiere XML -> FCPXML -> Premiere XML round trip keeps the edit', () => {
  const first = convert(FCPX).xml;
  const back = convert(first);
  assert.equal(back.from, 'xmeml');
  assert.match(back.xml, /<fcpxml version="1\.8">/);
  assert.match(back.xml, /<sequence format="r1" duration="[^"]+" tcStart="3600s"/);
  assert.match(back.xml, /<asset-clip name="A001" ref="r\d+" offset="3600s" duration="10s" start="3602s" tcFormat="NDF"/);
  assert.match(back.xml, /src="file:\/\/\/Volumes\/Shoot\/B%20002\.mov"/);
  const again = convert(back.xml).xml;
  const key = (c) => `${c.track[0]}|${c.name}|${c.start}|${c.end}|${c.in}`;
  assert.deepEqual([...new Set(xmemlClips(again).map(key))].sort(), [...new Set(xmemlClips(first).map(key))].sort());
});

// Premiere export: 29.97 fps, linked stereo audio on two tracks, a dissolve, and an audio-only clip.
const XMEML = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml><xmeml version="4"><sequence id="sequence-1">
<name>Promo</name><duration>600</duration><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate>
<timecode><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate><string>00:00:00:00</string><frame>0</frame></timecode>
<media><video><format><samplecharacteristics><width>3840</width><height>2160</height></samplecharacteristics></format>
<track>
  <clipitem id="clipitem-1"><name>C0001.MP4</name><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate><start>0</start><end>-1</end><in>30</in><out>230</out>
    <file id="file-1"><name>C0001.MP4</name><pathurl>file://localhost/D%3a/Shoot/C0001.MP4</pathurl><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate><duration>900</duration>
      <timecode><frame>0</frame></timecode><media><video><samplecharacteristics><width>3840</width><height>2160</height></samplecharacteristics></video><audio><channelcount>2</channelcount></audio></media></file>
    <link><linkclipref>clipitem-1</linkclipref></link><link><linkclipref>clipitem-3</linkclipref></link><link><linkclipref>clipitem-4</linkclipref></link>
    <filter><effect><name>Lumetri Color</name></effect></filter></clipitem>
  <transitionitem><start>180</start><end>210</end><alignment>center</alignment><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate><effect><name>Cross Dissolve</name></effect></transitionitem>
  <clipitem id="clipitem-2"><name>C0002.MP4</name><start>-1</start><end>400</end><in>0</in><out>220</out><file id="file-2"><name>C0002.MP4</name><pathurl>file://localhost/D%3a/Shoot/C0002.MP4</pathurl><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate><duration>600</duration><media><video/></media></file></clipitem>
  <clipitem id="clipitem-9"><name>Nest</name><start>400</start><end>500</end><in>0</in><out>100</out><sequence id="sequence-2"><name>Nest</name></sequence></clipitem>
</track>
<track><generatoritem id="g1"><name>Title</name><start>0</start><end>60</end></generatoritem></track>
</video><audio>
<track premiereTrackType="Stereo" currentExplodedTrackIndex="0" totalExplodedTrackCount="2">
  <clipitem id="clipitem-3"><name>C0001.MP4</name><start>0</start><end>195</end><in>30</in><out>225</out><file id="file-1"/><sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack></clipitem>
</track>
<track premiereTrackType="Stereo" currentExplodedTrackIndex="1" totalExplodedTrackCount="2">
  <clipitem id="clipitem-4"><name>C0001.MP4</name><start>0</start><end>195</end><in>30</in><out>225</out><file id="file-1"/><sourcetrack><mediatype>audio</mediatype><trackindex>2</trackindex></sourcetrack></clipitem>
</track>
<track>
  <clipitem id="clipitem-5"><name>VO.wav</name><start>60</start><end>360</end><in>0</in><out>300</out><file id="file-3"><name>VO.wav</name><pathurl>file://localhost/D%3a/Audio/VO.wav</pathurl><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate><duration>3000</duration><media><audio><channelcount>1</channelcount></audio></media></file><sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack></clipitem>
</track>
</audio></media></sequence></xmeml>`;

test('Premiere XML -> FCPXML: rate, cut points at transitions, linked audio, Windows paths', () => {
  const r = convert(XMEML);
  assert.equal(r.from, 'xmeml');
  assert.equal(r.sequences[0].fps, 29.97);
  assert.equal(r.sequences[0].size, '3840×2160');
  assert.deepEqual(r.skipped, { transitions: 1, titles: 1, effects: 1, markers: 0, nested: 1, multicam: 0, speed: 0 });
  const x = r.xml;
  assert.match(x, /<format id="r1" frameDuration="1001\/30000s" width="3840" height="2160"\/>/);
  assert.match(x, /src="file:\/\/\/D:\/Shoot\/C0001\.MP4"/);
  // clip 1 ends at the dissolve's cut point (frame 195); its audio is the clip's own audio
  assert.match(x, /<asset-clip name="C0001\.MP4" ref="r\d+" offset="0s" duration="13013\/2000s" start="1001\/1000s" tcFormat="NDF"/);
  // clip 2 starts at the cut point with its in point moved by the same amount
  assert.match(x, /<asset-clip name="C0002\.MP4" ref="r\d+" offset="13013\/2000s" duration="41041\/6000s" start="1001\/2000s" tcFormat="NDF"/);
  // the voice-over is connected below the storyline, timed in the parent clip's own time (in point 30 + 60 frames)
  assert.match(x, /<asset-clip name="VO\.wav" ref="r\d+" lane="-2" offset="3003\/1000s" duration="1001\/100s" start="0s" tcFormat="NDF"\/>/);
  assert.equal((x.match(/name="C0001\.MP4"/g) || []).length, 1, 'stereo channels are not duplicated');
});

test('clear errors for files that are not timelines', () => {
  assert.throws(() => convert('<html><body>hi</body></html>'), (e) => e instanceof TimelineError && e.code === 'not-timeline');
  assert.throws(() => convert('<fcpxml version="1.10"><resources/><event name="x"><asset-clip ref="r1"/></event></fcpxml>'), (e) => e.code === 'no-project');
  assert.throws(() => convert('<fcpxml version="1.10"><resources>'), (e) => e.code === 'xml');
});

test('an XML with only nested sequences or titles says so', () => {
  const seq = (inner) => `<?xml version="1.0"?><!DOCTYPE xmeml><xmeml version="4"><sequence><name>Main</name><rate><timebase>25</timebase><ntsc>FALSE</ntsc></rate><media><video><format><samplecharacteristics><width>1920</width><height>1080</height></samplecharacteristics></format><track>${inner}</track></video></media></sequence></xmeml>`;
  const nest = '<clipitem id="n1"><name>Nest</name><start>0</start><end>50</end><in>0</in><out>50</out><sequence id="s2"><name>Inner</name></sequence></clipitem>';
  assert.throws(() => convert(seq(nest + nest)), (e) => e instanceof TimelineError && e.code === 'empty:nested' && /2 nested sequences/.test(e.message) && /export that sequence/.test(e.message));
  assert.throws(() => convert(seq('<generatoritem id="g1"><name>Title</name><start>0</start><end>50</end></generatoritem>')), (e) => e.code === 'empty:titles' && /1 title, graphic or clip without a media file/.test(e.message) && !/nested/.test(e.message));
  assert.throws(() => convert(seq('')), (e) => e.code === 'empty' && /nothing to convert\.$/.test(e.message));
});
