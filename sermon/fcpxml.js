#!/usr/bin/env node
/**
 * Write an FCPXML 1.9 timeline (imports into DaVinci Resolve: File > Import >
 * Timeline) that rebuilds an automatic cut from the raw files, so every
 * decision stays editable:
 *   V1  close-up camera, the whole segment
 *   V2  slide feed, only during slide shots
 *   V3  close-up camera again as the picture-in-picture, during slide shots
 *   A1  processed audio (the rendered WAV, starts at 0)
 *   A2  raw pulpit mic, muted, for redoing the audio in Fairlight
 * plus a marker at every cut with the reason.
 *
 * Usage: node sermon/fcpxml.js spec.json out.fcpxml
 * spec: { name, fps, start, duration, cam, slides, audio, raw_mic,
 *         shots: [[in, out], ...]  (seconds from the segment start),
 *         pip: { scale, x, y }  (x/y: FCPXML position units),
 *         markers: [{ t, label }] }
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [specPath, out] = process.argv.slice(2);
if (!specPath || !out) {
  console.error('usage: node sermon/fcpxml.js spec.json out.fcpxml');
  process.exit(1);
}
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const fps = spec.fps ?? 30;
const t = (s) => `${Math.round(s * fps)}/${fps}s`;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function probeDuration(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], {
    encoding: 'utf8',
  });
  return Number(r.stdout.trim());
}

const files = { cam: spec.cam, slides: spec.slides, audio: spec.audio, raw_mic: spec.raw_mic };
const assets = Object.entries(files)
  .filter(([, f]) => f)
  .map(([key, f], i) => {
    const video = key === 'cam' || key === 'slides';
    return {
      key,
      id: `r${i + 2}`,
      xml:
        `<asset id="r${i + 2}" name="${esc(basename(f))}" start="0s" duration="${t(probeDuration(f))}"` +
        ` hasVideo="${video ? 1 : 0}" hasAudio="1" format="r1" audioSources="1" audioChannels="${video ? 2 : 1}" audioRate="48000">` +
        `<media-rep kind="original-media" src="${esc(pathToFileURL(resolve(f)).href)}"/></asset>`,
    };
  });
const id = Object.fromEntries(assets.map((a) => [a.key, a.id]));

const { start, duration } = spec;
// Positions are offsets of the clip's centre from the frame centre, in percent of
// frame height (y up); crop is in percent. Defaults match the ffmpeg render:
// slide cropped above its toolbar, 79%, top-left at 40 px; inset 460 px wide,
// 32 px from the bottom-right corner.
const pip = spec.pip ?? { scale: 0.2396, x: 64.63, y: -35.05 };
const slide = spec.slide ?? { scale: 0.79, x: -14.95, y: 12.73, crop_bottom_pct: 15.5 };
const connected = [];
for (const [a, b] of spec.shots) {
  connected.push(
    `<asset-clip ref="${id.slides}" lane="1" offset="${t(start + a)}" start="${t(start + a)}" duration="${t(b - a)}" name="slides" audioRole="dialogue" enabled="1">` +
      `<adjust-crop mode="trim"><trim-rect left="0" right="0" top="0" bottom="${slide.crop_bottom_pct}"/></adjust-crop>` +
      `<adjust-transform position="${slide.x} ${slide.y}" scale="${slide.scale} ${slide.scale}"/><adjust-volume amount="-96dB"/></asset-clip>`,
    `<asset-clip ref="${id.cam}" lane="2" offset="${t(start + a)}" start="${t(start + a)}" duration="${t(b - a)}" name="speaker inset">` +
      `<adjust-transform position="${pip.x} ${pip.y}" scale="${pip.scale} ${pip.scale}"/><adjust-volume amount="-96dB"/></asset-clip>`
  );
}
if (id.audio) {
  connected.push(
    `<asset-clip ref="${id.audio}" lane="-1" offset="${t(start)}" start="0s" duration="${t(duration)}" name="processed audio" audioRole="dialogue"/>`
  );
}
if (id.raw_mic) {
  connected.push(
    `<asset-clip ref="${id.raw_mic}" lane="-2" offset="${t(start)}" start="${t(start)}" duration="${t(duration)}" name="raw pulpit mic (muted)" audioRole="dialogue"><adjust-volume amount="-96dB"/></asset-clip>`
  );
}
const markers = (spec.markers ?? []).map(
  (m) => `<marker start="${t(start + m.t)}" duration="${t(1 / fps)}" value="${esc(m.label)}"/>`
);

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="r1" name="FFVideoFormat1080p${fps}" frameDuration="1/${fps}s" width="1920" height="1080"/>
    ${assets.map((a) => a.xml).join('\n    ')}
  </resources>
  <library>
    <event name="${esc(spec.name)}">
      <project name="${esc(spec.name)}">
        <sequence format="r1" duration="${t(duration)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
            <asset-clip ref="${id.cam}" offset="0s" start="${t(start)}" duration="${t(duration)}" name="close-up">
              <adjust-volume amount="-96dB"/>
              ${[...connected, ...markers].join('\n              ')}
            </asset-clip>
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
// Connected clips' offsets are in the parent clip's source time (start..start+duration).
writeFileSync(out, xml);
console.log(`wrote ${out}: ${spec.shots.length} slide shots, ${markers.length} markers`);
