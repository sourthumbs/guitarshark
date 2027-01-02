// Guitar Shark — Shared Web Audio Engine (Zero Dependencies)
// YIN Pitch Detection (27-2200 Hz, zero-phase HPF + Hann-windowed Goertzel harmonic verification)
// + Plucked String Synth + Lookahead Metronome/Speed Trainer

(function (global) {
  "use strict";

  let sharedAudioCtx = null;
  function getAudioCtx() {
    if (!sharedAudioCtx) {
      const AC = global.AudioContext || global.webkitAudioContext;
      sharedAudioCtx = new AC();
    }
    if (sharedAudioCtx.state === "suspended") {
      sharedAudioCtx.resume();
    }
    return sharedAudioCtx;
  }

  // Warm acoustic-style plucked string synthesis (filtered harmonics + natural decay)
  function playPluck(freq, durationSec = 1.6, gainLevel = 0.24, delaySec = 0) {
    if (!freq || freq < 24 || freq > 4200) return;
    const ctx = getAudioCtx();
    const now = ctx.currentTime + delaySec;

    const master = ctx.createGain();
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(Math.min(freq * 7, 5200), now);
    filter.frequency.exponentialRampToValueAtTime(Math.max(freq * 1.8, 320), now + durationSec);

    master.gain.setValueAtTime(0.0001, now);
    master.gain.linearRampToValueAtTime(gainLevel, now + 0.012);
    master.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    const osc1 = ctx.createOscillator();
    osc1.type = "triangle";
    osc1.frequency.setValueAtTime(freq, now);

    const osc2 = ctx.createOscillator();
    osc2.type = "sine";
    osc2.frequency.setValueAtTime(freq * 2, now);
    const osc2Gain = ctx.createGain();
    osc2Gain.gain.setValueAtTime(0.28, now);

    osc1.connect(filter);
    osc2.connect(osc2Gain);
    osc2Gain.connect(filter);
    filter.connect(master);
    master.connect(ctx.destination);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + durationSec + 0.05);
    osc2.stop(now + durationSec + 0.05);
  }

  function playChord(frequencies, durationSec = 1.8) {
    frequencies.forEach((f, idx) => {
      playPluck(f, durationSec, 0.16, idx * 0.038);
    });
  }

  function recommendedFftSize(minFreq, sampleRate) {
    const needed = Math.ceil((2.5 * Math.max(8000, sampleRate || 48000)) / Math.max(24, minFreq || 27));
    let p = 2048;
    while (p < needed && p < 32768) p *= 2;
    return Math.min(32768, Math.max(4096, p));
  }

  // Hann-windowed Goertzel single-frequency power detector (zero external deps, O(N))
  function goertzelPower(buf, len, sr, freq) {
    if (freq <= 0 || freq >= sr * 0.48) return 0;
    const omega = (2 * Math.PI * freq) / sr;
    const coeff = 2 * Math.cos(omega);
    let s1 = 0;
    let s2 = 0;
    const invN = (2 * Math.PI) / (len - 1);
    for (let i = 0; i < len; i++) {
      const w = 0.5 - 0.5 * Math.cos(invN * i);
      const s0 = buf[i] * w + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const p = s1 * s1 + s2 * s2 - coeff * s1 * s2;
    return p > 0 ? p : 0;
  }

  // Zero-phase 2nd-order Butterworth high-pass filter (forward + reverse pass = zero pitch skew)
  function zeroPhaseHighPass(input, sr, cutoffHz) {
    const n = input.length;
    const w0 = (2 * Math.PI * cutoffHz) / sr;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / Math.SQRT2;
    const a0 = 1 + alpha;
    const b0 = ((1 + cosW0) / 2) / a0;
    const b1 = -(1 + cosW0) / a0;
    const b2 = b0;
    const a1 = (-2 * cosW0) / a0;
    const a2 = (1 - alpha) / a0;

    const fwd = new Float32Array(n);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < n; i++) {
      const x0 = input[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      fwd[i] = y0;
      x2 = x1; x1 = x0;
      y2 = y1; y1 = y0;
    }
    const out = new Float32Array(n);
    x1 = 0; x2 = 0; y1 = 0; y2 = 0;
    for (let i = n - 1; i >= 0; i--) {
      const x0 = fwd[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      out[i] = y0;
      x2 = x1; x1 = x0;
      y2 = y1; y1 = y0;
    }
    return out;
  }

  // YIN Pitch Detection with DC removal, high-SR decimation, zero-phase HPF,
  // Goertzel harmonic verification (immune to sympathetic E2/A2 ring & 50/60/120Hz hum on G/B/high-E),
  // and parabolic sub-sample interpolation.
  function detectPitchYIN(buffer, sampleRate, opts = {}) {
    const candidateMax = opts.candidateMax ?? 0.45;
    const minFreq = opts.minFreq ?? 27;
    const maxFreq = opts.maxFreq ?? 2200;
    const rmsFloor = opts.rmsFloor ?? 0.0016;

    const len = buffer.length;
    if (len < 512 || !sampleRate || sampleRate <= 0) {
      return { frequency: 0, confidence: 0, rms: 0 };
    }

    // 1. Remove DC offset & compute input RMS
    let mean = 0;
    for (let i = 0; i < len; i++) mean += buffer[i];
    mean /= len;

    let sumSq = 0;
    let peak = 0;
    const dcFree = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const v = buffer[i] - mean;
      dcFree[i] = v;
      sumSq += v * v;
      const av = Math.abs(v);
      if (av > peak) peak = av;
    }
    const rms = Math.sqrt(sumSq / len);
    if (rms < rmsFloor || peak < 1e-5) {
      return { frequency: 0, confidence: 0, rms };
    }

    // 2. Boxcar anti-alias + integer decimation for 88.2/96/192 kHz studio interfaces
    const decim = sampleRate > 64000 ? Math.max(2, Math.round(sampleRate / 48000)) : 1;
    let work = dcFree;
    let effSr = sampleRate;
    if (decim > 1) {
      const outLen = Math.floor(len / decim);
      work = new Float32Array(outLen);
      const inv = 1 / decim;
      for (let i = 0; i < outLen; i++) {
        let s = 0;
        const base = i * decim;
        for (let k = 0; k < decim; k++) s += dcFree[base + k];
        work[i] = s * inv;
      }
      effSr = sampleRate / decim;
    }

    // 3. Zero-phase high-pass filter below minFreq for non-sub-bass tunings
    //    (suppresses 50/60Hz AC hum & laptop fan rumble without phase/pitch distortion)
    if (minFreq >= 45) {
      const hpCutoff = Math.min(minFreq * 0.88, effSr * 0.2);
      work = zeroPhaseHighPass(work, effSr, hpCutoff);
    }

    const n = work.length;
    const half = Math.floor(n / 2);
    const minTau = Math.max(2, Math.floor(effSr / maxFreq));
    const maxTau = Math.min(half - 1, Math.ceil(effSr / minFreq));
    if (maxTau <= minTau || half < 4) return { frequency: 0, confidence: 0, rms };

    // Post-filter RMS check rejects pure sub-band rumble/hum
    let fSumSq = 0;
    let workPeak = 0;
    for (let i = 0; i < n; i++) {
      const v = work[i];
      fSumSq += v * v;
      const av = Math.abs(v);
      if (av > workPeak) workPeak = av;
    }
    const filtRms = Math.sqrt(fSumSq / n);
    if (filtRms < rmsFloor * 0.7 || workPeak < 1e-5) {
      return { frequency: 0, confidence: 0, rms };
    }

    const invPeak = 1 / workPeak;
    const norm = new Float32Array(n);
    for (let i = 0; i < n; i++) norm[i] = work[i] * invPeak;

    // 4. YIN squared difference & cumulative mean normalized difference (CMNDF)
    const diff = new Float32Array(maxTau + 1);
    for (let tau = 1; tau <= maxTau; tau++) {
      let sum = 0;
      for (let i = 0; i < half; i++) {
        const d = norm[i] - norm[i + tau];
        sum += d * d;
      }
      diff[tau] = sum;
    }

    const cmndf = new Float32Array(maxTau + 1);
    cmndf[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= maxTau; tau++) {
      running += diff[tau];
      cmndf[tau] = running > 0 ? (diff[tau] * tau) / running : 1;
    }

    // 5. Collect true interior local minima dips below candidateMax
    const dips = [];
    for (let tau = minTau + 1; tau < maxTau; tau++) {
      if (cmndf[tau] <= candidateMax && cmndf[tau] <= cmndf[tau - 1] && cmndf[tau] < cmndf[tau + 1]) {
        dips.push({ tau, val: cmndf[tau], freq: effSr / tau });
      }
    }
    if (dips.length === 0) {
      return { frequency: 0, confidence: 0, rms };
    }

    // 6. Full-buffer Hann-windowed Goertzel harmonic verification
    const gCache = new Map();
    const gPow = (f) => {
      const key = Math.round(f * 10);
      if (!gCache.has(key)) gCache.set(key, goertzelPower(norm, n, effSr, f));
      return gCache.get(key);
    };
    const minSepHz = (2.6 * effSr) / n;
    const offBinPower = (f) => {
      const delta = Math.max(minSepHz, f * 0.16);
      const hi = gPow(f + delta);
      const lo = f - delta > 12 ? gPow(f - delta) : hi;
      return 0.5 * (hi + lo);
    };
    const harmonicPower = (f) => {
      const p1 = gPow(f);
      const p2 = gPow(f * 2);
      const p3 = gPow(f * 3);
      return { p1, p2, p3, total: p1 + p2 + p3 };
    };

    let chosen = null;
    for (const dip of dips) {
      const hp = harmonicPower(dip.freq);
      dip.hp = hp;

      const offP = offBinPower(dip.freq);
      const tonal = hp.total / (offP + 1e-9);
      if (dip.val > 0.12 && tonal < 3.0) continue;

      if (!chosen) {
        chosen = dip;
        continue;
      }

      const ratio = dip.tau / chosen.tau;
      const nearestInt = Math.round(ratio);
      const isSubharmonic = nearestInt >= 2 && nearestInt <= 4 && Math.abs(ratio - nearestInt) < 0.08;

      if (isSubharmonic) {
        const cmndfMuchCleaner = dip.val < chosen.val * 0.55 && (chosen.val - dip.val) > 0.015;
        if (!cmndfMuchCleaner) continue;

        const highTotal = chosen.hp.total || 1e-12;
        if (nearestInt === 2) {
          const oddPow = hp.p1 + hp.p3;
          const oddShare = oddPow / highTotal;
          const fLowPeak = hp.p1 / (offBinPower(dip.freq) + 1e-9);
          const h3Peak = hp.p3 / (offBinPower(dip.freq * 3) + 1e-9);
          // Verify fLow is a genuine local spectral peak (not leakage from a nearby sympathetic string like 82.4Hz leaking into 73.5Hz)
          const fLowIsPeak = hp.p1 >= gPow(dip.freq * 1.10) && hp.p1 >= gPow(Math.max(12, dip.freq * 0.90));
          const hasRealOddTone = oddShare > 0.02 && ((fLowPeak > 4.0 && fLowIsPeak) || h3Peak > 4.0);
          const ultraCleanLimit = (minFreq < 45 && dip.freq < 75) ? 0.08 : 0.035;
          if ((dip.val < ultraCleanLimit && hasRealOddTone) || (oddShare > 0.30 && hasRealOddTone)) {
            chosen = dip;
          }
        } else {
          // 3x or 4x subharmonic (prevents sympathetic E2/A2 ring from stealing G3, B3, E4)
          const p2Low = gPow(dip.freq * 2);
          let lowUnique = hp.p1 + p2Low;
          for (let m = 3; m < nearestInt; m++) lowUnique += gPow(dip.freq * m);
          if (lowUnique > highTotal * 0.55 && p2Low > highTotal * 0.15) {
            chosen = dip;
          }
        }
      } else if (dip.val < chosen.val * 0.72 && hp.total > chosen.hp.total * 1.25) {
        chosen = dip;
      }
    }

    if (!chosen) return { frequency: 0, confidence: 0, rms };

    const tauEstimate = chosen.tau;
    let betterTau = tauEstimate;
    if (tauEstimate > 1 && tauEstimate < maxTau) {
      const s0 = cmndf[tauEstimate - 1];
      const s1 = cmndf[tauEstimate];
      const s2 = cmndf[tauEstimate + 1];
      const denom = 2 * s1 - s2 - s0;
      if (Math.abs(denom) > 1e-10) {
        betterTau = tauEstimate + (s2 - s0) / (2 * denom);
      }
    }

    const frequency = effSr / betterTau;
    const confidence = Math.max(0, Math.min(1, 1 - cmndf[tauEstimate]));
    if (frequency < minFreq || frequency > maxFreq || confidence < 0.55) {
      return { frequency: 0, confidence: 0, rms };
    }

    // Final tonal & band-edge hum guard (rejects pure white noise or out-of-band 50/60Hz mains hum)
    const offPower = offBinPower(frequency);
    const tonalRatio = chosen.hp.total / (offPower + 1e-9);
    if (confidence < 0.85 && tonalRatio < 4.5) {
      return { frequency: 0, confidence: 0, rms };
    }
    if (chosen.hp.p1 < offPower * 0.5 && chosen.hp.p2 < offPower * 2.0) {
      return { frequency: 0, confidence: 0, rms };
    }
    if (minFreq >= 45 && frequency < minFreq * 1.18) {
      const belowBand = gPow(Math.max(15, frequency * 0.88));
      if (belowBand > chosen.hp.p1 * 1.1) {
        return { frequency: 0, confidence: 0, rms };
      }
    }

    return { frequency, confidence, rms };
  }

  class MicTuner {
    constructor(onReading, opts = {}) {
      this.onReading = onReading;
      this.opts = opts;
      this.running = false;
      this.stream = null;
      this.source = null;
      this.lowpass = null;
      this.analyser = null;
      this.rafId = null;
      this.medianBuf = [];
      this.emaFreq = 0;
      this.silentFrames = 0;
      this.jumpCandidate = 0;
      this.jumpCount = 0;
    }

    resetSmoother() {
      this.medianBuf = [];
      this.emaFreq = 0;
      this.silentFrames = 0;
      this.jumpCandidate = 0;
      this.jumpCount = 0;
    }

    setOptions(opts) {
      this.opts = Object.assign({}, this.opts, opts);
      this.resetSmoother();
      if (this.analyser) {
        const ctx = getAudioCtx();
        const wantSize = recommendedFftSize(this.opts.minFreq || 50, ctx.sampleRate);
        if (this.analyser.fftSize !== wantSize) {
          this.analyser.fftSize = wantSize;
          this.buffer = new Float32Array(wantSize);
        }
        if (this.lowpass) {
          const maxF = this.opts.maxFreq || 2200;
          this.lowpass.frequency.setValueAtTime(Math.min(ctx.sampleRate * 0.42, Math.max(2400, maxF * 4)), ctx.currentTime);
        }
      }
    }

    async start() {
      if (this.running) return;
      const ctx = getAudioCtx();
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      this.source = ctx.createMediaStreamSource(this.stream);
      this.lowpass = ctx.createBiquadFilter();
      this.lowpass.type = "lowpass";
      const maxF = this.opts.maxFreq || 2200;
      this.lowpass.frequency.setValueAtTime(Math.min(ctx.sampleRate * 0.42, Math.max(2400, maxF * 4)), ctx.currentTime);
      this.lowpass.Q.setValueAtTime(0.707, ctx.currentTime);

      this.analyser = ctx.createAnalyser();
      const fftSize = recommendedFftSize(this.opts.minFreq || 50, ctx.sampleRate);
      this.analyser.fftSize = fftSize;
      this.analyser.smoothingTimeConstant = 0;
      this.source.connect(this.lowpass);
      this.lowpass.connect(this.analyser);
      this.buffer = new Float32Array(fftSize);
      this.running = true;
      this.resetSmoother();

      let lastAnalyzeTs = 0;
      const loop = (ts) => {
        if (!this.running) return;
        // Throttle YIN analysis to ~20 Hz (50ms) to keep mobile & bass CPU cool
        if (ts - lastAnalyzeTs >= 50) {
          lastAnalyzeTs = ts;
          this.analyser.getFloatTimeDomainData(this.buffer);
          const res = detectPitchYIN(this.buffer, ctx.sampleRate, this.opts);
          if (res.frequency > 0) {
            this.silentFrames = 0;
            // Instant string-switch detection: if pitch jumps >5% (new string plucked),
            // flush stale median buffer quickly so switching D -> G -> B -> E is immediate
            if (this.emaFreq > 0 && Math.abs(res.frequency - this.emaFreq) / this.emaFreq > 0.05) {
              if (res.confidence >= 0.86) {
                this.medianBuf = [res.frequency];
                this.emaFreq = res.frequency;
                this.jumpCandidate = 0;
                this.jumpCount = 0;
              } else {
                if (this.jumpCandidate > 0 && Math.abs(res.frequency - this.jumpCandidate) / this.jumpCandidate <= 0.05) {
                  this.jumpCount += 1;
                } else {
                  this.jumpCandidate = res.frequency;
                  this.jumpCount = 1;
                }
                if (this.jumpCount >= 2) {
                  this.medianBuf = [res.frequency];
                  this.emaFreq = res.frequency;
                  this.jumpCandidate = 0;
                  this.jumpCount = 0;
                }
              }
            } else {
              this.jumpCandidate = 0;
              this.jumpCount = 0;
              this.medianBuf.push(res.frequency);
              if (this.medianBuf.length > 5) this.medianBuf.shift();
              const sorted = this.medianBuf.slice().sort((a, b) => a - b);
              const med = sorted[Math.floor(sorted.length / 2)];
              if (this.emaFreq === 0) {
                this.emaFreq = med;
              } else {
                const deltaRatio = Math.abs(med - this.emaFreq) / this.emaFreq;
                const alpha = deltaRatio < 0.004 ? 0.18 : 0.38;
                this.emaFreq = alpha * med + (1 - alpha) * this.emaFreq;
              }
            }
            if (this.emaFreq > 0) {
              this.onReading({
                frequency: this.emaFreq,
                confidence: res.confidence,
                rms: res.rms,
              });
            }
          } else {
            this.silentFrames += 1;
            if (this.silentFrames >= 6) this.resetSmoother();
            this.onReading({ frequency: 0, confidence: 0, rms: res.rms });
          }
        }
        this.rafId = requestAnimationFrame(loop);
      };
      this.rafId = requestAnimationFrame(loop);
    }

    stop() {
      this.running = false;
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.rafId = null;
      if (this.source) {
        try { this.source.disconnect(); } catch (_) {}
        this.source = null;
      }
      if (this.lowpass) {
        try { this.lowpass.disconnect(); } catch (_) {}
        this.lowpass = null;
      }
      if (this.stream) {
        this.stream.getTracks().forEach((t) => t.stop());
        this.stream = null;
      }
      this.analyser = null;
    }
  }

  class MetronomeEngine {
    constructor(onBeat) {
      this.onBeat = onBeat;
      this.running = false;
      this.bpm = 90;
      this.beatsPerBar = 4;
      this.subdivision = 1; // 1=quarter, 2=eighth, 3=triplet, 4=sixteenth
      this.sound = "woodblock";
      this.speedTrainer = false;
      this.startBpm = 70;
      this.targetBpm = 110;
      this.stepBpm = 5;
      this.barsPerPhrase = 4;

      this.currentStep = 0;
      this.barCount = 0;
      this.phraseCount = 1;
      this.nextNoteTime = 0;
      this.timerId = null;
    }

    configure(cfg) {
      Object.assign(this, cfg);
      this.bpm = Math.max(30, Math.min(300, Number(this.bpm) || 90));
      this.startBpm = Math.max(30, Math.min(300, Number(this.startBpm) || 70));
      this.targetBpm = Math.max(30, Math.min(300, Number(this.targetBpm) || 110));
      this.stepBpm = Math.max(0, Math.min(30, Number(this.stepBpm) || 0));
      this.barsPerPhrase = Math.max(1, Math.min(32, Number(this.barsPerPhrase) || 4));
    }

    scheduleClick(time, isDownbeat, isMainBeat) {
      const ctx = getAudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      let freq = 880;
      if (this.sound === "woodblock") {
        osc.type = "triangle";
        freq = isDownbeat ? 1150 : isMainBeat ? 820 : 620;
      } else if (this.sound === "cowbell") {
        osc.type = "square";
        freq = isDownbeat ? 780 : isMainBeat ? 540 : 420;
      } else {
        osc.type = "sine";
        freq = isDownbeat ? 1320 : isMainBeat ? 960 : 680;
      }

      const vol = isDownbeat ? 0.34 : isMainBeat ? 0.22 : 0.11;
      osc.frequency.setValueAtTime(freq, time);
      gain.gain.setValueAtTime(0.0001, time);
      gain.gain.linearRampToValueAtTime(vol, time + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.045);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(time);
      osc.stop(time + 0.055);
    }

    async start() {
      if (this.running) return;
      const ctx = getAudioCtx();
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      this.running = true;
      if (this.speedTrainer) {
        this.bpm = this.startBpm;
      }
      this.currentStep = 0;
      this.barCount = 0;
      this.phraseCount = 1;
      this.nextNoteTime = ctx.currentTime + 0.04;

      const scheduleAhead = 0.12;
      const tick = () => {
        if (!this.running) return;
        const now = ctx.currentTime;
        while (this.nextNoteTime < now + scheduleAhead) {
          const stepsPerBar = this.beatsPerBar * this.subdivision;
          const stepInBar = this.currentStep % stepsPerBar;
          const isMainBeat = stepInBar % this.subdivision === 0;
          const beatIndex = Math.floor(stepInBar / this.subdivision);
          const isDownbeat = stepInBar === 0;

          if (isDownbeat && this.currentStep > 0) {
            this.barCount += 1;
            if (this.speedTrainer && this.barCount >= this.barsPerPhrase) {
              this.barCount = 0;
              this.phraseCount += 1;
              if (this.stepBpm > 0 && this.bpm < this.targetBpm) {
                this.bpm = Math.min(this.targetBpm, this.bpm + this.stepBpm);
              }
            }
          }

          this.scheduleClick(this.nextNoteTime, isDownbeat, isMainBeat);

          const snapBeat = beatIndex;
          const snapMain = isMainBeat;
          const snapBpm = this.bpm;
          const snapBar = this.barCount + 1;
          const snapPhrase = this.phraseCount;
          const delayMs = Math.max(0, (this.nextNoteTime - now) * 1000);
          setTimeout(() => {
            if (this.running && snapMain) {
              this.onBeat({
                beatIndex: snapBeat,
                bpm: snapBpm,
                barInPhrase: snapBar,
                phrase: snapPhrase,
              });
            }
          }, delayMs);

          const secPerSub = 60 / this.bpm / this.subdivision;
          this.nextNoteTime += secPerSub;
          this.currentStep += 1;
        }
        this.timerId = setTimeout(tick, 25);
      };
      tick();
    }

    stop() {
      this.running = false;
      if (this.timerId) clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  global.GuitarSharkAudio = {
    playPluck,
    playChord,
    recommendedFftSize,
    detectPitchYIN,
    MicTuner,
    MetronomeEngine,
  };
})(typeof window !== "undefined" ? window : globalThis);
