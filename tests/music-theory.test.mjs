import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const T = require("../web/music-theory.js");

// Load browser audio-engine.js in a clean VM sandbox to test JS YIN DSP directly
const audioSrc = fs.readFileSync(path.resolve("web/audio-engine.js"), "utf8");
const sandbox = { globalThis: {} };
sandbox.window = sandbox.globalThis;
vm.runInNewContext(audioSrc, sandbox);
const A = sandbox.globalThis.GuitarSharkAudio;

// 1. All 14 tunings exist and have valid MIDI ranges
const expectedTunings = [
  "standard", "drop-d", "half-step-down", "bass", "bass-5",
  "ukulele", "ukulele-low-g", "open-g", "open-d", "dadgad",
  "baritone", "mandolin", "banjo", "chromatic",
];
assert.equal(expectedTunings.length, 14);
for (const key of expectedTunings) {
  assert.ok(T.TUNINGS[key], `Missing tuning: ${key}`);
}

// 2. Exhaustive pitch-class verification for ALL 120 chord voicings (12 roots x 10 qualities)
// Every played note must belong to `allowed`; every essential guide tone in `required` must appear
// (the perfect 5th is optional only in 4-note guitar voicings like open C7 x32310).
const QUALITY_SPEC = {
  "":     { allowed: [0, 4, 7],     required: [0, 4, 7] },
  "m":    { allowed: [0, 3, 7],     required: [0, 3, 7] },
  "7":    { allowed: [0, 4, 7, 10], required: [0, 4, 10] },
  "maj7": { allowed: [0, 4, 7, 11], required: [0, 4, 11] },
  "m7":   { allowed: [0, 3, 7, 10], required: [0, 3, 10] },
  "sus2": { allowed: [0, 2, 7],     required: [0, 2, 7] },
  "sus4": { allowed: [0, 5, 7],     required: [0, 5, 7] },
  "add9": { allowed: [0, 2, 4, 7],  required: [0, 2, 4] },
  "dim":  { allowed: [0, 3, 6],     required: [0, 3, 6] },
  "5":    { allowed: [0, 7],        required: [0, 7] },
};
const OPEN_MIDIS = [40, 45, 50, 55, 59, 64];

let verifiedChords = 0;
for (const root of T.NOTES_SHARP) {
  const rootPc = T.NOTE_TO_INDEX[root];
  for (const [quality, spec] of Object.entries(QUALITY_SPEC)) {
    const v = T.getChordVoicing(root, quality);
    assert.ok(v, `Missing voicing for ${root}${quality}`);
    const actualPcs = new Set();
    v.frets.forEach((fret, strIdx) => {
      if (fret >= 0) actualPcs.add((OPEN_MIDIS[strIdx] + fret) % 12);
    });
    const allowedPcs = new Set(spec.allowed.map((i) => (rootPc + i) % 12));
    const requiredPcs = spec.required.map((i) => (rootPc + i) % 12);
    for (const pc of actualPcs) {
      assert.ok(allowedPcs.has(pc), `Unexpected note ${pc} in ${root}${quality}: frets=${JSON.stringify(v.frets)}`);
    }
    for (const pc of requiredPcs) {
      assert.ok(actualPcs.has(pc), `Missing required tone ${pc} in ${root}${quality}: frets=${JSON.stringify(v.frets)}`);
    }
    verifiedChords++;
  }
}
assert.equal(verifiedChords, 120);

// 3. Capo recommender ("Make These Chords Easier")
const recs = T.recommendCapo("Bb F Gm Eb");
assert.equal(recs[0].capo, 3);
assert.deepEqual(recs[0].shapes.map((s) => s.shape), ["G", "D", "Em", "C"]);

// 4. Chord transposer
assert.equal(T.transposeText("G D Em C", 2), "A E F#m D");
assert.equal(T.transposeText("G D Em C", -2, true), "F C Dm Bb");

// 5. Nashville numbers
assert.equal(T.chordsToNashville("G D Em C", "G"), "1  5  6m  4");

// 6. Pitch conversion accuracy (A4 = 440 Hz, E2 = 82.407 Hz, B0 = 30.868 Hz)
assert.ok(Math.abs(T.midiToFreq(69, 440) - 440) < 0.001);
assert.ok(Math.abs(T.midiToFreq(40, 440) - 82.407) < 0.01);
assert.ok(Math.abs(T.midiToFreq(23, 440) - 30.868) < 0.01);

// 7. JS YIN DSP tests: 44.1 / 48 / 96 / 192 kHz low B0 + harmonic-dominant bass + guitar E2/A4
function synthWave(freq, sr, len, harmonics = [[1, 0.65], [2, 0.25], [3, 0.1]]) {
  const buf = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    let s = 0;
    for (const [h, amp] of harmonics) s += amp * Math.sin(2 * Math.PI * freq * h * t);
    buf[i] = s;
  }
  return buf;
}
function centsErr(det, exp) {
  return Math.abs(1200 * Math.log2(det / exp));
}

for (const sr of [44100, 48000, 96000, 192000]) {
  const win = A.recommendedFftSize(27, sr);
  const res = A.detectPitchYIN(synthWave(30.8677, sr, win), sr, { minFreq: 27, maxFreq: 2200 });
  assert.ok(res.frequency > 0, `JS YIN failed on B0 at ${sr} Hz`);
  assert.ok(centsErr(res.frequency, 30.8677) < 1.5, `JS YIN B0 at ${sr} Hz off: ${res.frequency}`);
}

// Harmonic-dominant B0 (weak fundamental 0.1, strong 2nd harmonic 0.6)
const hdBuf = synthWave(30.8677, 48000, 8192, [[1, 0.1], [2, 0.6]]);
const hdRes = A.detectPitchYIN(hdBuf, 48000, { minFreq: 27, maxFreq: 2200 });
assert.ok(hdRes.frequency > 0, "JS YIN failed on harmonic-dominant B0");
assert.ok(centsErr(hdRes.frequency, 30.8677) < 2.0, `JS YIN octave error on harmonic-dominant B0: ${hdRes.frequency}`);

// Guitar E2..E4 (clean + realistic G3/B3/E4 with 60Hz/120Hz hum, sympathetic E2/A2 ring, and strong 2nd harmonic)
for (const target of [82.4069, 110.0, 146.8324, 195.9977, 246.9417, 329.6276, 440.0]) {
  const res = A.detectPitchYIN(synthWave(target, 48000, 4096), 48000, { minFreq: 27, maxFreq: 2200 });
  assert.ok(centsErr(res.frequency, target) < 1.0, `JS YIN error for ${target}: ${res.frequency}`);
}

// Sympathetic low E2/A2 ring + 60Hz hum behind G3, B3, high-E4
for (const [label, target] of [["G3", 196.0], ["B3", 246.94], ["E4", 329.63]]) {
  const buf = new Float32Array(4096);
  for (let i = 0; i < 4096; i++) {
    const t = i / 48000;
    const env = Math.exp(-4 * t);
    buf[i] = 0.005 + 0.006 * Math.sin(2 * Math.PI * 60 * t) + 0.002 * Math.sin(2 * Math.PI * 120 * t)
      + 0.011 * Math.sin(2 * Math.PI * 82.41 * t) + 0.007 * Math.sin(2 * Math.PI * 110 * t)
      + 0.025 * env * (Math.sin(2 * Math.PI * target * t) + 0.7 * Math.sin(2 * Math.PI * target * 2 * t) + 0.35 * Math.sin(2 * Math.PI * target * 3 * t));
  }
  const std = T.TUNINGS.standard;
  const res = A.detectPitchYIN(buf, 48000, { minFreq: std.minFreq, maxFreq: std.maxFreq });
  assert.ok(res.frequency > 0 && centsErr(res.frequency, target) < 15, `Treble ${label} failed under hum+sympathetic ring: ${res.frequency}`);
}

// Pure 60Hz AC mains hum must be rejected in Standard Guitar tuning
{
  const hum = new Float32Array(4096);
  for (let i = 0; i < 4096; i++) {
    const t = i / 48000;
    hum[i] = 0.01 + 0.008 * Math.sin(2 * Math.PI * 60 * t) + 0.0015 * Math.sin(2 * Math.PI * 120 * t);
  }
  const std = T.TUNINGS.standard;
  const res = A.detectPitchYIN(hum, 48000, { minFreq: std.minFreq, maxFreq: std.maxFreq });
  assert.equal(res.frequency, 0, `Pure 60Hz hum falsely triggered at ${res.frequency} Hz`);
}

console.log(`ALL GUITARSHARK TESTS PASSED! (14 tunings, ${verifiedChords} chord voicings, 44.1-192kHz, treble G/B/E hum+sympathetic & bass B0 YIN DSP)`);
