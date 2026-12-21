#!/usr/bin/env node
/**
 * Christ the King: broadcast audio chain for the pulpit mic.
 *
 * Applies sermon/audio-chain.json with plain ffmpeg filters (no plugins), so
 * the same command runs on this Mac or a cloud box:
 *   mono -> pre-gain to a fixed level -> high-pass -> [noise reduction] -> EQ
 *   -> de-esser -> compressor -> gain + true-peak limiter (-16 LUFS, -1.5 dBTP)
 *
 * The pre-gain step measures each recording first, so the compressor sees the
 * same level every week no matter how hot Andrew's mic was set.
 *
 * Usage:
 *   node sermon/audio.js IN OUT                       # whole file
 *   node sermon/audio.js IN OUT --start 3600 --duration 30
 *   node sermon/audio.js IN OUT --bypass              # raw, only loudness-matched (fair A/B)
 *   node sermon/audio.js IN OUT --config other.json
 *
 * OUT's extension picks the format (.wav = 24-bit, .mp3, .m4a ...).
 * Prints the input and output loudness so each run can be checked.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = {
    files: [],
    config: join(here, "audio-chain.json"),
    bypass: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--start") o.start = Number(argv[++i]);
    else if (a === "--duration") o.duration = Number(argv[++i]);
    else if (a === "--config") o.config = argv[++i];
    else if (a === "--bypass") o.bypass = true;
    else o.files.push(a);
  }
  if (o.files.length !== 2) {
    console.error(
      "usage: node sermon/audio.js IN OUT [--start s] [--duration s] [--bypass] [--config file]",
    );
    process.exit(2);
  }
  return o;
}

function inputArgs(o) {
  const a = [];
  if (o.start != null) a.push("-ss", String(o.start));
  if (o.duration != null) a.push("-t", String(o.duration));
  return [...a, "-i", o.files[0]];
}

/** loudnorm prints its JSON block into stderr among other log lines. */
function loudnormJson(err) {
  const start = err.lastIndexOf("{");
  return JSON.parse(err.slice(start, err.indexOf("}", start) + 1));
}

function ffmpeg(args) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", ...args], {
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  if (r.status !== 0)
    throw new Error(`ffmpeg failed:\n${r.stderr.slice(-2000)}`);
  return r.stderr;
}

/** Run a filter chain ending in loudnorm's measure mode; return its JSON. */
function measure(o, filter, c) {
  const ln = `loudnorm=I=${c.loudness.integrated_lufs}:TP=${c.loudness.true_peak_db}:LRA=${c.loudness.range_lu}:print_format=json`;
  const err = ffmpeg([
    ...inputArgs(o),
    "-af",
    filter ? `${filter},${ln}` : ln,
    "-f",
    "null",
    "-",
  ]);
  return loudnormJson(err);
}

export function chainFilter(c, preGainDb, quietAt) {
  const f = [`volume=${preGainDb.toFixed(2)}dB`, `highpass=f=${c.highpass_hz}`];
  // Noise reduction that runs continuously (no gating):
  //  rnn     RNNoise, a small speech denoising network, blended with the dry
  //          signal by `mix` (0 = off, 1 = fully denoised).
  //  profile spectral subtraction of a noise print learned from the quietest
  //          half second near the start (quietAt), held fixed: no tracking,
  //          so it can't pump or chop word tails.
  for (const nr of [c.noise_reduction].flat()) {
    if (nr?.type === "rnn")
      f.push(`arnndn=m='${join(here, nr.model)}':mix=${nr.mix}`);
    else if (nr?.type === "profile" && quietAt != null) {
      f.push(
        `asendcmd=c='${quietAt.toFixed(2)} afftdn@nr sample_noise start; ${(quietAt + 0.5).toFixed(2)} afftdn@nr sample_noise stop'`,
        `afftdn@nr=nr=${nr.reduction_db}:nf=-60:gs=${nr.gain_smooth ?? 8}`,
      );
    }
  }
  for (const b of c.eq || [])
    f.push(`equalizer=f=${b.hz}:t=q:w=${b.q}:g=${b.gain_db}`);
  // De-esser: a dynamic EQ that listens around the "s" band and cuts that band
  // only while it spikes, so the rest of the top end is left alone.
  const d = c.deesser;
  if (d) {
    f.push(
      `adynamicequalizer=dfrequency=${d.hz}:dqfactor=${d.q}:tfrequency=${d.hz}:tqfactor=${d.q}` +
        `:mode=cutabove:auto=adaptive:ratio=${d.ratio}:range=${d.max_cut_db}:attack=${d.attack_ms}:release=${d.release_ms}`,
    );
  }
  // Downward expander: turns the room down only in the pauses (the
  // compressor plus final gain would otherwise lift them), so words keep
  // their full top end. Slow release so it never clips word tails.
  const x = c.expander;
  if (x) {
    const lin = (db) => Math.pow(10, db / 20).toFixed(5);
    f.push(
      `agate=threshold=${lin(x.threshold_db)}:ratio=${x.ratio}:range=${lin(-x.max_cut_db)}` +
        `:attack=${x.attack_ms}:release=${x.release_ms}:knee=4:detection=rms`,
    );
  }
  const k = c.compressor;
  if (k) {
    const lin = (db) => Math.pow(10, db / 20).toFixed(5);
    f.push(
      `acompressor=threshold=${lin(k.threshold_db)}:ratio=${k.ratio}:attack=${k.attack_ms}:release=${k.release_ms}:makeup=${lin(k.makeup_db || 0)}`,
    );
  }
  return f.join(",");
}

/** Start (s) of the quietest half second in the first fifth of the input. */
function quietest(o) {
  const err = ffmpeg([
    ...inputArgs(o),
    "-af",
    "pan=mono|c0=c0,asetnsamples=4800,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level," +
      "ametadata=print:key=lavfi.astats.Overall.RMS_level",
    "-f",
    "null",
    "-",
  ]);
  const rms = [...err.matchAll(/RMS_level=(-?[0-9.]+|-inf)/g)].map((m) =>
    m[1] === "-inf" ? -200 : Number(m[1]),
  );
  const span = Math.max(5, Math.floor(rms.length / 5));
  let best = 0,
    bestSum = Infinity;
  for (let i = 0; i + 5 <= span; i++) {
    const sum = rms.slice(i, i + 5).reduce((a, b) => a + b, 0);
    if (sum < bestSum && rms.slice(i, i + 5).every((v) => v > -150)) {
      bestSum = sum;
      best = i;
    }
  }
  return best * 0.1;
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const c = JSON.parse(readFileSync(o.config, "utf8"));
  const mono = `pan=mono|c0=c${c.channel ?? 0}`;

  const raw = measure(o, mono, c);
  const preGain = c.pre_gain_target_lufs - Number(raw.input_i);
  const quietAt = [c.noise_reduction].flat().some((n) => n?.type === "profile")
    ? quietest(o)
    : null;
  const chain = o.bypass ? mono : `${mono},${chainFilter(c, preGain, quietAt)}`;

  // Measure the processed signal, gain it to the loudness target, then a
  // brickwall limiter holds the true-peak ceiling. This lands on both targets
  // without loudnorm's dynamic mode (which pumps on speech). The limiter runs
  // at 4x the sample rate so it also catches peaks that fall between samples,
  // with 0.5 dB held back. Limiting shaves a little loudness, so the gain is
  // corrected by measuring the limited result (up to 3 times, until within 0.1 LU).
  const m = measure(o, chain, c);
  const L = c.loudness;
  const limit = Math.pow(10, (L.true_peak_db - 0.5) / 20).toFixed(5);
  const finish = (g) =>
    `${chain},volume=${g.toFixed(2)}dB,aresample=192000,alimiter=limit=${limit}:attack=5:release=50:level=0,aresample=48000`;
  let gain = L.integrated_lufs - Number(m.input_i);
  for (let i = 0; i < 3; i++) {
    const miss =
      L.integrated_lufs - Number(measure(o, finish(gain), c).input_i);
    if (Math.abs(miss) < 0.1) break;
    gain += miss;
  }
  const out = o.files[1];
  const codec = out.endsWith(".wav") ? ["-c:a", "pcm_s24le"] : [];
  ffmpeg([
    "-y",
    ...inputArgs(o),
    "-af",
    finish(gain),
    "-ar",
    "48000",
    ...codec,
    out,
  ]);
  const done = measure({ files: [out] }, "", c);

  console.log(
    `${o.bypass ? "bypass" : "chain"}: in ${raw.input_i} LUFS / ${raw.input_tp} dBTP` +
      ` -> out ${done.input_i} LUFS / ${done.input_tp} dBTP (LRA ${done.input_lra})` +
      (o.bypass ? "" : `, pre-gain ${preGain.toFixed(1)} dB`),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
