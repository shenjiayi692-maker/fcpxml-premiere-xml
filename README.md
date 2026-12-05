# fcpxml-premiere-xml

Convert a **Final Cut Pro `.fcpxml` timeline to Premiere Pro XML** (Final Cut Pro 7 "xmeml"), and a **Premiere Pro XML export back to `.fcpxml`**.

Pure JavaScript, one file, no dependencies, no DOM: it runs in the browser, in a Web Worker and in Node 18+.

**Don't want to write code?** Use the free web version, which runs this library in your browser (files are never uploaded):

- [FCPXML to Premiere XML](https://openolder.com/fcpxml-to-xml/?utm_source=github)
- [Premiere XML to FCPXML](https://openolder.com/xml-to-fcpxml/?utm_source=github)

## Why

Premiere Pro can't import `.fcpxml`, and Final Cut Pro X and later can't import the FCP7 XML that Premiere exports. The two formats describe the same edit differently: FCPXML has a primary storyline with connected clips, secondary storylines and compound clips, and expresses time as rational seconds (`1001/30000s`); xmeml has numbered tracks and frame counts.

## What is converted

| | |
|---|---|
| **Kept** | Sequences (several per file), frame rate (incl. 23.976 / 29.97 / 59.94), frame size, start timecode, video and audio tracks, every clip's position with its in and out points, gaps, connected clips and secondary storylines (placed on tracks), compound clips (flattened and trimmed), multicam clips (active angles), `srcEnable` audio/video splits, linked audio, stereo audio (written as Premiere stereo tracks), media paths (`file:///` ⇄ `file://localhost/`, Windows drive letters). |
| **Counted, not converted** | Transitions (cut at the transition's edit point), effects, titles and generators, markers, nested sequences, speed changes. |

FCPXML output is version 1.8 (Final Cut Pro 10.4.1+, DaVinci Resolve). Input accepts FCPXML 1.x including `media-rep` (1.9+). For `.fcpxmld` bundles, read the `Info.fcpxml` inside.

## Use

```js
import { convert, detect } from 'fcpxml-premiere-xml';

const text = await file.text();       // an .fcpxml or a Premiere/FCP7 .xml
detect(text);                          // 'fcpxml' | 'xmeml' | null
const r = convert(text);               // direction is detected automatically
r.from;      // 'fcpxml' or 'xmeml'
r.to;        // the other one
r.xml;       // the converted document (string)
r.sequences; // [{ name, video, audio, fps, size }]
r.media;     // number of linked media files
r.skipped;   // { transitions, titles, effects, markers, nested, multicam, speed }
```

Errors are thrown as `TimelineError` with a `code`: `not-timeline`, `no-project` (an FCPXML with clips but no project), `empty`, `xml` (malformed XML).

## How it was checked

- Unit tests (`npm test`) with inline fixtures modelled on real exports.
- Round trips (FCPXML → xmeml → FCPXML → xmeml, and xmeml → FCPXML → xmeml) on the real Final Cut Pro and Premiere Pro sample exports shipped with [OpenTimelineIO](https://github.com/AcademySoftwareFoundation/OpenTimelineIO)'s FCP adapters, comparing every clip's track type, position, duration and source in point.
- Converted files imported in Premiere Pro.

Time placement follows Apple's FCPXML DTD: offsets of the primary storyline start at the sequence's `tcStart`, and a connected clip's offset is expressed in its parent's local time (the parent's `start`).

## Licence

MIT. Made for [OpenOlder](https://openolder.com/?utm_source=github), free browser tools for video project files.
