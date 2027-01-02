// Guitar Shark Open-Source Desktop (Tauri v2 Rust Audio) & Offline PWA Controller
(function () {
  "use strict";

  const T = window.GuitarSharkTheory;
  const A = window.GuitarSharkAudio;
  const TAURI = window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__ : null;

  function playPluck(freq, durationSec = 1.5, gain = 0.28) {
    if (TAURI) {
      TAURI.core.invoke("play_pluck", { freq, durationSec, gain }).catch(() => {
        A.playPluck(freq, durationSec, gain);
      });
    } else {
      A.playPluck(freq, durationSec, gain);
    }
  }

  function playChord(frequencies, durationSec = 1.8) {
    if (TAURI) {
      TAURI.core.invoke("play_chord", { frequencies, durationSec }).catch(() => {
        A.playChord(frequencies, durationSec);
      });
    } else {
      A.playChord(frequencies, durationSec);
    }
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "class") node.className = v;
        else if (k === "html") node.innerHTML = v;
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
    }
    for (const ch of children.flat()) {
      if (ch === null || ch === undefined) continue;
      node.appendChild(typeof ch === "string" ? document.createTextNode(ch) : ch);
    }
    return node;
  }

  function toast(msg) {
    const t = document.getElementById("gs-toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._id);
    t._id = setTimeout(() => t.classList.remove("show"), 2000);
  }

  async function copy(text, label = "Copied!") {
    try {
      await navigator.clipboard.writeText(text);
      toast(label);
    } catch {
      const ta = el("textarea", {}, text);
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast(label);
    }
  }

  function renderChordSVG(name, frets) {
    const played = frets.filter((f) => f > 0);
    const minFret = played.length ? Math.min(...played) : 1;
    const maxFret = played.length ? Math.max(...played) : 4;
    const baseFret = maxFret <= 4 ? 1 : minFret;
    const w = 132, h = 152, left = 22, top = 30, strGap = 17.5, fretGap = 24;
    let svg = `<svg viewBox="0 0 ${w} ${h}" width="122" height="140">`;
    svg += `<text x="${w / 2}" y="16" text-anchor="middle" fill="#FFFFFF" font-size="14" font-weight="700" font-family="Inter,sans-serif">${name}</text>`;
    if (baseFret === 1) {
      svg += `<rect x="${left}" y="${top}" width="${strGap * 5}" height="4" fill="#F5F5F7" rx="1"/>`;
    } else {
      svg += `<text x="${left - 6}" y="${top + 16}" text-anchor="end" fill="#00BFA5" font-size="11" font-weight="700" font-family="monospace">${baseFret}fr</text>`;
    }
    for (let f = 0; f <= 4; f++) {
      const y = top + f * fretGap;
      svg += `<line x1="${left}" y1="${y}" x2="${left + strGap * 5}" y2="${y}" stroke="rgba(255,255,255,0.22)" stroke-width="${f === 0 ? 1.5 : 1}"/>`;
    }
    for (let s = 0; s < 6; s++) {
      const x = left + s * strGap;
      svg += `<line x1="${x}" y1="${top}" x2="${x}" y2="${top + fretGap * 4}" stroke="rgba(255,255,255,0.34)" stroke-width="${1.6 - s * 0.14}"/>`;
      const f = frets[s];
      if (f === -1) svg += `<text x="${x}" y="${top - 5}" text-anchor="middle" fill="#FF6B5B" font-size="11" font-weight="700">×</text>`;
      else if (f === 0) svg += `<circle cx="${x}" cy="${top - 8}" r="3.5" fill="none" stroke="#00BFA5" stroke-width="1.6"/>`;
      else {
        const rel = f - baseFret + 1;
        if (rel >= 1 && rel <= 4) svg += `<circle cx="${x}" cy="${top + (rel - 0.5) * fretGap}" r="6.5" fill="#0099CC" stroke="#19B5E8" stroke-width="1.2"/>`;
      }
    }
    svg += `</svg>`;
    return svg;
  }

  // Global toggle callbacks for Spacebar shortcut
  let activeTab = "tuner";
  let toggleTunerFn = null;
  let toggleMetroFn = null;

  // 1. PRO TUNER PANEL (Native Rust cpal in Tauri, Web Audio YIN in Browser)
  function buildTunerPanel(root) {
    let tuningId = localStorage.getItem("gs_tuning") || "standard";
    if (!T.TUNINGS[tuningId]) tuningId = "standard";
    let a4 = Number(localStorage.getItem("gs_a4")) || 440;
    let lockedIdx = null;
    let tunedSet = new Set();
    let running = false;
    let starting = false;
    let silentCount = 0;
    let unlistenNative = null;
    let unlistenError = null;
    let selectedDevice = "";

    const tuningKeys = [
      "standard", "drop-d", "half-step-down", "bass", "bass-5",
      "ukulele", "ukulele-low-g", "open-g", "open-d", "dadgad",
      "baritone", "mandolin", "banjo", "chromatic",
    ];

    const stage = el("div", { class: "tuner-stage" });
    const flatArr = el("span", { class: "arrow" }, "◀");
    const noteEl = el("div", { class: "note-big" }, "—");
    const sharpArr = el("span", { class: "arrow" }, "▶");
    const statusEl = el("div", { style: "color:var(--steel);font-size:0.94rem;margin-top:6px" }, "Press Start Tuner (or Space) and pluck one string");
    const needle = el("div", { class: "meter-needle", style: "left:50%" });
    const hzEl = el("span", {}, "--.- Hz");
    const centsEl = el("span", {}, "0 ¢");
    const rmsFill = el("div", { class: "rms-fill" });
    const stringsEl = el("div", { class: "strings" });
    const a4El = el("span", { style: "font-family:var(--mono);font-weight:700;min-width:86px;text-align:center" }, `A4 = ${a4} Hz`);

    stage.append(
      el("div", { class: "note-row" }, flatArr, noteEl, sharpArr),
      statusEl,
      el("div", { class: "meter" }, el("div", { class: "meter-center" }), needle),
      el("div", { class: "meter-ticks" }, el("span", {}, "-50¢ Flat"), el("span", {}, "0¢ In Tune"), el("span", {}, "+50¢ Sharp")),
      el("div", { class: "row", style: "justify-content:center;gap:18px;margin-top:10px;font-family:var(--mono);color:var(--steel);font-size:0.9rem" }, hzEl, centsEl),
      el("div", { class: "rms-track" }, rmsFill)
    );

    const startBtn = el("button", { type: "button", class: "btn btn-primary" }, "Start Tuner");
    const deviceSelect = el("select", { class: "select", style: "max-width:260px" }, el("option", { value: "" }, "System Default Microphone"));

    function setMicBadge(active) {
      const badge = document.getElementById("mic-live-pill");
      if (!badge) return;
      badge.style.display = active ? "inline-flex" : "none";
    }

    function handleReading(reading) {
      const rmsPct = Math.min(100, Math.round(Math.sqrt(Math.max(0, reading.rms || 0)) * 220));
      rmsFill.style.width = `${rmsPct}%`;

      if (!reading.frequency || reading.frequency <= 0) {
        silentCount += 1;
        if (silentCount >= 12) {
          noteEl.textContent = "—";
          hzEl.textContent = "--.- Hz";
          centsEl.textContent = "0 ¢";
          needle.style.left = "50%";
          stage.classList.remove("in-tune");
          flatArr.className = "arrow";
          sharpArr.className = "arrow";
          if (running) {
            statusEl.textContent = "Listening — pluck an open string";
            statusEl.style.color = "var(--steel)";
          }
          highlightStrings(null);
        } else if ((reading.rms || 0) < 0.003) {
          stage.classList.remove("in-tune");
          flatArr.className = "arrow";
          sharpArr.className = "arrow";
        }
        return;
      }
      silentCount = 0;

      const preset = T.TUNINGS[tuningId];
      const freq = reading.frequency;
      hzEl.textContent = `${freq.toFixed(1)} Hz`;

      let cents = 0;
      let label = "";
      let activeIdx = null;
      if (preset.strings.length) {
        if (lockedIdx !== null && preset.strings[lockedIdx]) {
          activeIdx = lockedIdx;
        } else {
          let best = Infinity;
          preset.strings.forEach((s, i) => {
            const d = Math.abs(1200 * Math.log2(freq / T.midiToFreq(s.midi, a4)));
            if (d < best) { best = d; activeIdx = i; }
          });
        }
        const st = preset.strings[activeIdx];
        label = preset.id === "standard" ? st.note : st.name;
        cents = 1200 * Math.log2(freq / T.midiToFreq(st.midi, a4));
      } else {
        const info = T.freqToNoteInfo(freq, a4, preset.preferFlats);
        if (!info) return;
        label = info.label;
        cents = info.cents;
      }

      noteEl.textContent = label;
      const rc = Math.round(cents);
      centsEl.textContent = `${rc > 0 ? "+" : ""}${rc} ¢`;
      needle.style.left = `${50 + Math.max(-50, Math.min(50, cents))}%`;

      const inTune = Math.abs(cents) <= 4;
      stage.classList.toggle("in-tune", inTune);
      flatArr.className = "arrow" + (cents < -4 ? " flat" : "");
      sharpArr.className = "arrow" + (cents > 4 ? " sharp" : "");
      statusEl.textContent = inTune ? "In tune!" : cents < 0 ? "Tune up (flat)" : "Tune down (sharp)";
      statusEl.style.color = inTune ? "var(--teal)" : cents < 0 ? "var(--amber)" : "var(--coral)";

      if (activeIdx !== null) {
        if (inTune) tunedSet.add(activeIdx);
        highlightStrings(activeIdx);
      }
    }

    const webTuner = new A.MicTuner(handleReading);

    function renderStrings() {
      stringsEl.innerHTML = "";
      const p = T.TUNINGS[tuningId];
      if (!p.strings.length) {
        stringsEl.append(el("span", { style: "color:var(--steel);font-size:0.86rem" }, "Chromatic mode — detects any pitch from 27 Hz (B0) to 2200 Hz."));
        return;
      }
      p.strings.forEach((st, idx) => {
        const f = T.midiToFreq(st.midi, a4);
        const disp = p.id === "standard" ? st.note : st.name;
        stringsEl.append(el("button", {
          type: "button",
          class: "str-btn" + (lockedIdx === idx ? " active" : "") + (tunedSet.has(idx) ? " tuned" : ""),
          title: `Hear ${disp} (${f.toFixed(1)} Hz) & toggle target lock`,
          onClick: () => {
            lockedIdx = lockedIdx === idx ? null : idx;
            playPluck(f, 1.5, 0.26);
            highlightStrings(lockedIdx);
          },
        }, el("strong", {}, disp), el("span", {}, `${f.toFixed(1)} Hz`)));
      });
    }

    function highlightStrings(activeIdx) {
      const btns = stringsEl.querySelectorAll(".str-btn");
      btns.forEach((b, i) => {
        b.classList.toggle("active", lockedIdx === i || activeIdx === i);
        b.classList.toggle("tuned", tunedSet.has(i));
      });
    }

    const pillsWrap = el("div", { class: "row", style: "margin-bottom:14px" });
    function renderTuningPills() {
      pillsWrap.innerHTML = "";
      tuningKeys.forEach((k) => {
        const p = T.TUNINGS[k];
        pillsWrap.append(el("button", {
          type: "button",
          class: "pill" + (k === tuningId ? " active" : ""),
          onClick: () => {
            tuningId = k;
            localStorage.setItem("gs_tuning", k);
            lockedIdx = null;
            tunedSet.clear();
            renderTuningPills();
            renderStrings();
            if (running) {
              if (TAURI) {
                TAURI.core.invoke("set_tuner_range", { minFreq: p.minFreq, maxFreq: p.maxFreq }).catch(() => {});
              } else {
                webTuner.setOptions({ minFreq: p.minFreq, maxFreq: p.maxFreq });
              }
            }
          },
        }, p.shortName));
      });
    }

    async function stopTuner() {
      running = false;
      silentCount = 0;
      setMicBadge(false);
      if (TAURI) {
        if (unlistenNative) { unlistenNative(); unlistenNative = null; }
        if (unlistenError) { unlistenError(); unlistenError = null; }
        await TAURI.core.invoke("stop_tuner").catch(() => {});
      } else {
        webTuner.stop();
      }
      rmsFill.style.width = "0%";
      noteEl.textContent = "—";
      hzEl.textContent = "--.- Hz";
      centsEl.textContent = "0 ¢";
      needle.style.left = "50%";
      stage.classList.remove("in-tune");
      flatArr.className = "arrow";
      sharpArr.className = "arrow";
      startBtn.textContent = "Start Tuner";
      startBtn.className = "btn btn-primary";
      statusEl.textContent = "Tuner stopped";
      statusEl.style.color = "var(--steel)";
    }

    async function startTuner() {
      if (starting || running) return;
      starting = true;
      startBtn.disabled = true;
      startBtn.textContent = "Starting...";
      const p = T.TUNINGS[tuningId];
      try {
        if (TAURI) {
          unlistenNative = await TAURI.event.listen("tuner:pitch", (ev) => handleReading(ev.payload));
          unlistenError = await TAURI.event.listen("tuner:error", async (ev) => {
            await stopTuner();
            const msg = String(ev.payload || "Audio input disconnected");
            statusEl.textContent = msg;
            statusEl.style.color = "var(--coral)";
            toast(msg);
          });
          await TAURI.core.invoke("start_tuner", {
            deviceName: selectedDevice || null,
            minFreq: p.minFreq,
            maxFreq: p.maxFreq,
          });
        } else {
          webTuner.setOptions({ minFreq: p.minFreq, maxFreq: p.maxFreq });
          await webTuner.start();
        }
        running = true;
        silentCount = 0;
        setMicBadge(true);
        startBtn.textContent = "Stop Tuner";
        startBtn.className = "btn btn-danger";
        statusEl.textContent = "Listening — pluck an open string";
        statusEl.style.color = "var(--steel)";
      } catch (err) {
        await stopTuner();
        statusEl.textContent = `Could not start microphone: ${err}`;
        statusEl.style.color = "var(--coral)";
      } finally {
        starting = false;
        startBtn.disabled = false;
      }
    }

    toggleTunerFn = () => (running ? stopTuner() : startTuner());
    startBtn.addEventListener("click", toggleTunerFn);

    const micBadge = document.getElementById("mic-live-pill");
    if (micBadge) {
      micBadge.addEventListener("click", () => { if (running) stopTuner(); });
    }

    deviceSelect.addEventListener("change", async (e) => {
      selectedDevice = e.target.value;
      if (running) {
        await stopTuner();
        await startTuner();
      }
    });

    if (TAURI) {
      document.getElementById("engine-badge").textContent = "Native Rust DSP · 100% Free";
      TAURI.core.invoke("list_audio_devices").then((devs) => {
        deviceSelect.innerHTML = "";
        deviceSelect.append(el("option", { value: "" }, "System Default Input"));
        (devs || []).forEach((d) => {
          deviceSelect.append(el("option", { value: d.id }, d.isDefault ? `${d.name} (Default)` : d.name));
        });
      }).catch(() => {});
    } else {
      deviceSelect.style.display = "none";
    }

    function setA4(val) {
      a4 = Math.max(415, Math.min(448, val));
      localStorage.setItem("gs_a4", String(a4));
      a4El.textContent = `A4 = ${a4} Hz`;
      renderStrings();
    }

    renderTuningPills();
    renderStrings();

    root.append(
      el("h1", {}, "Pro Instrument Tuner"),
      el("p", { class: "subtitle" }, TAURI ? "Real-time native Rust YIN DSP (27–2200 Hz) · Click any string for a reference tone." : "Browser Web Audio YIN DSP (27–2200 Hz) · Click any string for a reference tone."),
      el("div", { class: "card" },
        pillsWrap,
        stage,
        el("div", { class: "row-between", style: "margin-top:16px" },
          el("div", { class: "row" }, startBtn, deviceSelect),
          el("div", { class: "row" },
            el("button", { type: "button", class: "pill", onClick: () => setA4(a4 - 1) }, "−"),
            a4El,
            el("button", { type: "button", class: "pill", onClick: () => setA4(a4 + 1) }, "+"),
            el("button", { type: "button", class: "pill", onClick: () => setA4(432) }, "432"),
            el("button", { type: "button", class: "pill", onClick: () => setA4(440) }, "440")
          )
        ),
        stringsEl
      )
    );
  }

  // 2. METRONOME & SPEED TRAINER PANEL
  function buildMetronomePanel(root) {
    let bpm = Number(localStorage.getItem("gs_bpm")) || 90;
    let speedTrainer = false;
    let startBpm = 70, targetBpm = 115, stepBpm = 5, barsPerPhrase = 4;
    let sig = "4/4", subdivision = 1, sound = "woodblock";
    let taps = [];

    const bpmEl = el("div", { class: "bpm-big" }, String(bpm));
    const statusEl = el("div", { style: "color:var(--steel);font-size:0.88rem;margin-top:4px" }, "Steady Metronome");
    const dotsEl = el("div", { class: "beat-dots" });
    const beatsOf = (s) => Number(s.split("/")[0]) || 4;

    function renderDots(active = -1) {
      dotsEl.innerHTML = "";
      for (let i = 0; i < beatsOf(sig); i++) {
        dotsEl.append(el("div", { class: "beat-dot" + (i === 0 ? " accent" : "") + (i === active ? " lit" : "") }));
      }
    }

    let metroRunning = false;
    let unlistenBeat = null;

    function currentMetroConfig() {
      startBpm = Number(sIn.value) || 70;
      targetBpm = Number(tIn.value) || 115;
      stepBpm = Number(stIn.value) || 5;
      barsPerPhrase = Number(bIn.value) || 4;
      return {
        bpm,
        beatsPerBar: beatsOf(sig),
        subdivision,
        sound,
        speedTrainer,
        startBpm,
        targetBpm,
        stepBpm,
        barsPerPhrase,
      };
    }

    function onBeat({ beatIndex, bpm: live, barInPhrase, phrase }) {
      bpm = live;
      bpmEl.textContent = String(live);
      slider.value = String(live);
      renderDots(beatIndex);
      if (speedTrainer) statusEl.textContent = `Phrase ${phrase} · Bar ${barInPhrase}/${barsPerPhrase} · ${live} → ${targetBpm} BPM`;
    }

    const engine = new A.MetronomeEngine(onBeat);

    function syncMetroConfig() {
      const cfg = currentMetroConfig();
      if (TAURI) {
        if (metroRunning) TAURI.core.invoke("configure_metronome", { config: cfg }).catch(() => {});
      } else {
        engine.configure(cfg);
      }
    }

    const startBtn = el("button", { type: "button", class: "btn btn-primary" }, "Start Metronome");
    const slider = el("input", {
      type: "range", min: "30", max: "300", value: String(bpm),
      style: "width:100%;accent-color:var(--teal);margin:14px 0",
      onInput: (e) => {
        bpm = Number(e.target.value);
        localStorage.setItem("gs_bpm", String(bpm));
        bpmEl.textContent = String(bpm);
        syncMetroConfig();
      },
    });

    const sIn = el("input", { class: "input", type: "number", min: "30", max: "300", value: String(startBpm) });
    const tIn = el("input", { class: "input", type: "number", min: "30", max: "300", value: String(targetBpm) });
    const stIn = el("input", { class: "input", type: "number", min: "1", max: "25", value: String(stepBpm) });
    const bIn = el("input", { class: "input", type: "number", min: "1", max: "32", value: String(barsPerPhrase) });
    const trainerBox = el("div", { class: "grid-4", style: "margin-top:14px;display:none" },
      el("div", {}, el("label", { class: "label" }, "Start BPM"), sIn),
      el("div", {}, el("label", { class: "label" }, "Target BPM"), tIn),
      el("div", {}, el("label", { class: "label" }, "+BPM / Phrase"), stIn),
      el("div", {}, el("label", { class: "label" }, "Bars / Phrase"), bIn)
    );

    const steadyPill = el("button", { type: "button", class: "pill active" }, "Steady Metronome");
    const trainerPill = el("button", { type: "button", class: "pill" }, "Automatic Speed Trainer");
    function setMode(tr) {
      speedTrainer = tr;
      steadyPill.classList.toggle("active", !tr);
      trainerPill.classList.toggle("active", tr);
      trainerBox.style.display = tr ? "grid" : "none";
      if (!metroRunning) {
        startBtn.textContent = tr ? "Start Speed Trainer" : "Start Metronome";
        statusEl.textContent = tr ? `Speed Trainer: ${sIn.value} → ${tIn.value} BPM (+${stIn.value} every ${bIn.value} bars)` : "Steady Metronome";
      } else {
        syncMetroConfig();
      }
    }
    steadyPill.onclick = () => setMode(false);
    trainerPill.onclick = () => setMode(true);

    async function stopMetro() {
      metroRunning = false;
      if (TAURI) {
        if (unlistenBeat) { unlistenBeat(); unlistenBeat = null; }
        await TAURI.core.invoke("stop_metronome").catch(() => {});
      } else {
        engine.stop();
      }
      startBtn.textContent = speedTrainer ? "Start Speed Trainer" : "Start Metronome";
      startBtn.className = "btn btn-primary";
      renderDots(-1);
    }

    async function startMetro() {
      const cfg = currentMetroConfig();
      try {
        if (TAURI) {
          if (unlistenBeat) { unlistenBeat(); unlistenBeat = null; }
          unlistenBeat = await TAURI.event.listen("metronome:beat", (ev) => onBeat(ev.payload));
          await TAURI.core.invoke("start_metronome", { config: cfg });
        } else {
          engine.configure(cfg);
          await engine.start();
        }
        metroRunning = true;
        startBtn.textContent = "Stop";
        startBtn.className = "btn btn-danger";
      } catch (err) {
        await stopMetro();
        statusEl.textContent = `Could not start audio output: ${err}`;
        toast(`Audio output error: ${err}`);
      }
    }

    function toggleMetro() {
      if (metroRunning) stopMetro();
      else startMetro();
    }
    toggleMetroFn = toggleMetro;
    startBtn.onclick = toggleMetro;

    const tapBtn = el("button", {
      type: "button", class: "btn btn-secondary",
      onClick: () => {
        const now = performance.now();
        if (taps.length && now - taps[taps.length - 1] > 2200) taps = [];
        taps.push(now);
        if (taps.length > 6) taps.shift();
        if (taps.length >= 2) {
          let sum = 0;
          for (let i = 1; i < taps.length; i++) sum += taps[i] - taps[i - 1];
          bpm = Math.max(30, Math.min(300, Math.round(60000 / (sum / (taps.length - 1)))));
          bpmEl.textContent = String(bpm);
          slider.value = String(bpm);
          syncMetroConfig();
        }
      },
    }, "Tap Tempo");

    const sigRow = el("div", { class: "row" });
    const subRow = el("div", { class: "row" });
    const sndRow = el("div", { class: "row" });

    function renderMetroControls() {
      sigRow.innerHTML = "";
      ["2/4", "3/4", "4/4", "5/4", "6/8", "7/8", "9/8", "11/8"].forEach((s) => {
        sigRow.append(el("button", {
          type: "button",
          class: "pill" + (s === sig ? " active" : ""),
          onClick: () => { sig = s; syncMetroConfig(); renderMetroControls(); renderDots(-1); },
        }, s));
      });

      subRow.innerHTML = "";
      [[1, "Quarter"], [2, "Eighth"], [3, "Triplets"], [4, "Sixteenth"]].forEach(([val, lbl]) => {
        subRow.append(el("button", {
          type: "button",
          class: "pill" + (val === subdivision ? " active" : ""),
          onClick: () => { subdivision = val; syncMetroConfig(); renderMetroControls(); },
        }, lbl));
      });

      sndRow.innerHTML = "";
      [["woodblock", "Woodblock"], ["cowbell", "Cowbell"], ["click", "Digital Click"]].forEach(([val, lbl]) => {
        sndRow.append(el("button", {
          type: "button",
          class: "pill" + (val === sound ? " active" : ""),
          onClick: () => { sound = val; syncMetroConfig(); renderMetroControls(); },
        }, lbl));
      });
    }

    renderMetroControls();
    renderDots(-1);
    root.append(
      el("h1", {}, "Metronome & Speed Trainer"),
      el("p", { class: "subtitle" }, TAURI ? "Hardware sample-accurate native Rust audio clock with 8 time signatures, subdivisions, tap tempo, and automatic speed ramping." : "Sample-accurate Web Audio click clock with 8 time signatures, subdivisions, tap tempo, and automatic speed ramping."),
      el("div", { class: "card" },
        el("div", { class: "row", style: "justify-content:center;margin-bottom:14px" }, steadyPill, trainerPill),
        el("div", { style: "text-align:center" }, bpmEl, dotsEl, statusEl),
        slider,
        el("div", { class: "row", style: "justify-content:center;margin-bottom:16px" }, startBtn, tapBtn),
        el("div", { style: "display:flex;flex-direction:column;gap:14px" },
          el("div", {}, el("label", { class: "label" }, "Time Signature"), sigRow),
          el("div", {}, el("label", { class: "label" }, "Subdivision"), subRow),
          el("div", {}, el("label", { class: "label" }, "Sound"), sndRow)
        ),
        trainerBox
      )
    );
  }

  // 3. CAPO & TRANSPOSE PANEL
  function buildCapoPanel(root) {
    const capoInput = el("input", { class: "input", value: "Bb F Gm Eb" });
    const capoGrid = el("div", { class: "grid-2", style: "margin-top:14px" });
    const diagGrid = el("div", { class: "chord-grid", style: "margin-top:14px" });

    function renderCapo() {
      const recs = T.recommendCapo(capoInput.value);
      capoGrid.innerHTML = "";
      diagGrid.innerHTML = "";
      if (!recs.length) return;
      recs.slice(0, 4).forEach((r, idx) => {
        capoGrid.append(el("div", { class: "capo-box" + (idx === 0 ? " best" : "") },
          el("div", { class: "row-between" },
            el("strong", {}, r.capo === 0 ? "No Capo (Open)" : `Capo Fret ${r.capo}`),
            idx === 0 ? el("span", { class: "badge" }, "Easiest Shapes") : el("span", { style: "font-size:0.78rem;color:var(--steel)" }, `${r.easyCount}/${r.total} open`)
          ),
          el("div", { style: "font-family:var(--mono);font-size:1.15rem;font-weight:800;margin:8px 0 4px" }, r.shapes.map((s) => s.shape).join(" – ")),
          el("div", { style: "font-size:0.8rem;color:var(--steel);margin-bottom:8px" }, `Sounds as: ${r.shapes.map((s) => s.sounding).join(" – ")}`),
          el("button", { type: "button", class: "btn btn-secondary btn-sm", onClick: () => copy(`Capo ${r.capo}: ${r.shapes.map((s) => s.shape).join(" ")}`, "Capo shapes copied!") }, "Copy Shapes")
        ));
      });
      const seen = new Set();
      recs[0].shapes.forEach((s) => {
        if (seen.has(s.shape)) return;
        seen.add(s.shape);
        const p = T.parseChordSymbol(s.shape);
        const v = p && T.getChordVoicing(p.rootName, p.quality);
        if (v) diagGrid.append(el("div", { class: "chord-card", html: renderChordSVG(v.name, v.frets), onClick: () => playChord(T.voicingToFrequencies(v.frets)) }));
      });
    }
    capoInput.oninput = renderCapo;

    let shift = 0, flats = false;
    const trIn = el("textarea", { class: "textarea" }, "G  D  Em  C\nAm Em D   G");
    const trOut = el("pre", { class: "code-out", style: "min-height:110px;margin:0" });
    const shiftLbl = el("strong", { style: "font-family:var(--mono);min-width:110px;text-align:center" }, "0 semitones");
    function renderTrans() {
      shiftLbl.textContent = `${shift > 0 ? "+" : ""}${shift} semitone${Math.abs(shift) === 1 ? "" : "s"}`;
      trOut.textContent = T.transposeText(trIn.value, shift, flats);
    }
    trIn.oninput = renderTrans;

    root.append(
      el("h1", {}, "Capo Calculator & Transposer"),
      el("p", { class: "subtitle" }, "Turn awkward barre chords into comfortable open shapes, or transpose any progression to fit your voice."),
      el("div", { class: "card" },
        el("h2", {}, "Make These Chords Easier"),
        capoInput,
        el("div", { class: "row", style: "margin-top:8px" }, ...["Bb F Gm Eb","Eb Bb Cm Ab","F# B C# D#m","Ab Eb Fm Db"].map((p) => el("button", { type: "button", class: "pill", onClick: () => { capoInput.value = p; renderCapo(); } }, p))),
        capoGrid,
        diagGrid
      ),
      el("div", { class: "card" },
        el("h2", {}, "Chord Sheet Transposer"),
        el("div", { class: "row", style: "margin-bottom:12px" },
          el("button", { type: "button", class: "btn btn-secondary btn-sm", onClick: () => { shift = Math.max(-11, shift - 1); renderTrans(); } }, "−1"),
          shiftLbl,
          el("button", { type: "button", class: "btn btn-secondary btn-sm", onClick: () => { shift = Math.min(11, shift + 1); renderTrans(); } }, "+1"),
          el("button", { type: "button", class: "pill", onClick: () => { flats = !flats; renderTrans(); } }, "Toggle # / b"),
          el("button", { type: "button", class: "btn btn-primary btn-sm", onClick: () => copy(trOut.textContent, "Transposed chords copied!") }, "Copy")
        ),
        el("div", { class: "grid-2" }, trIn, trOut)
      )
    );
    renderCapo();
    renderTrans();
  }

  // 4. CHORD LIBRARY PANEL
  function buildChordsPanel(root) {
    let selRoot = "G";
    const qualities = ["", "m", "7", "maj7", "m7", "sus2", "sus4", "add9", "dim", "5"];
    const rootRow = el("div", { class: "row", style: "margin-bottom:14px" });
    const grid = el("div", { class: "chord-grid" });

    function render() {
      rootRow.innerHTML = "";
      T.NOTES_SHARP.forEach((n) => rootRow.append(el("button", { type: "button", class: "pill" + (n === selRoot ? " active" : ""), onClick: () => { selRoot = n; render(); } }, n)));
      grid.innerHTML = "";
      qualities.forEach((q) => {
        const v = T.getChordVoicing(selRoot, q);
        if (v) grid.append(el("div", { class: "chord-card", html: renderChordSVG(v.name, v.frets), onClick: () => playChord(T.voicingToFrequencies(v.frets)) }));
      });
    }
    root.append(el("h1", {}, "Chord Library"), el("p", { class: "subtitle" }, "120 playable chord diagrams across all 12 roots — click any diagram to hear it strummed."), el("div", { class: "card" }, rootRow, grid));
    render();
  }

  // 5. SCALE FRETBOARD PANEL
  function buildScalesPanel(root) {
    let selRoot = "A", selScale = "minor-pentatonic";
    const rRow = el("div", { class: "row", style: "margin-bottom:10px" });
    const sRow = el("div", { class: "row", style: "margin-bottom:12px" });
    const info = el("div", { style: "font-family:var(--mono);color:var(--teal);margin-bottom:10px" });
    const wrap = el("div", { style: "overflow-x:auto" });
    wrap.addEventListener("click", (e) => {
      const node = e.target && e.target.closest ? e.target.closest("[data-freq]") : null;
      if (!node) return;
      const freq = Number(node.getAttribute("data-freq"));
      if (Number.isFinite(freq) && freq > 0) playPluck(freq, 1.2, 0.24);
    });

    function render() {
      rRow.innerHTML = "";
      T.NOTES_SHARP.forEach((n) => rRow.append(el("button", { type: "button", class: "pill" + (n === selRoot ? " active" : ""), onClick: () => { selRoot = n; render(); } }, n)));
      sRow.innerHTML = "";
      Object.entries(T.SCALES).forEach(([k, v]) => sRow.append(el("button", { type: "button", class: "pill" + (k === selScale ? " active" : ""), onClick: () => { selScale = k; render(); } }, v.name)));

      const sc = T.SCALES[selScale];
      const rIdx = T.NOTE_TO_INDEX[selRoot];
      const pcs = new Set(sc.intervals.map((i) => (rIdx + i) % 12));
      info.textContent = `${selRoot} ${sc.name}: ${sc.intervals.map((i) => T.formatNote(rIdx + i)).join(" – ")}`;

      const openMidis = [64, 59, 55, 50, 45, 40];
      const frets = 15, w = 860, h = 210, left = 36, top = 26, fw = 52, sh = 30;
      let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;min-width:680px;height:auto">`;
      for (let f = 0; f <= frets; f++) {
        const x = left + f * fw;
        svg += `<line x1="${x}" y1="${top}" x2="${x}" y2="${top + sh * 5}" stroke="${f === 0 ? "#F5F5F7" : "rgba(255,255,255,0.22)"}" stroke-width="${f === 0 ? 4 : 1.2}"/>`;
        if (f > 0) svg += `<text x="${x - fw / 2}" y="${top + sh * 5 + 22}" text-anchor="middle" fill="#8A99AE" font-size="11" font-family="monospace">${f}</text>`;
      }
      for (let s = 0; s < 6; s++) {
        const y = top + s * sh;
        svg += `<line x1="${left}" y1="${y}" x2="${left + frets * fw}" y2="${y}" stroke="rgba(255,255,255,0.34)" stroke-width="${1 + s * 0.25}"/>`;
        for (let f = 0; f <= frets; f++) {
          const midi = openMidis[s] + f;
          const pc = midi % 12;
          if (!pcs.has(pc)) continue;
          const isRoot = pc === rIdx;
          const cx = f === 0 ? left - 15 : left + (f - 0.5) * fw;
          const freq = T.midiToFreq(midi, 440).toFixed(2);
          svg += `<g style="cursor:pointer" data-freq="${freq}">`;
          svg += `<circle cx="${cx}" cy="${y}" r="11" fill="${isRoot ? "#00BFA5" : "#0099CC"}" stroke="#fff" stroke-width="${isRoot ? 2 : 0.8}"/>`;
          svg += `<text x="${cx}" y="${y + 4}" text-anchor="middle" fill="#080F1A" font-size="10" font-weight="800">${T.formatNote(pc)}</text></g>`;
        }
      }
      svg += `</svg>`;
      wrap.innerHTML = svg;
    }
    root.append(el("h1", {}, "Scale Fretboard"), el("p", { class: "subtitle" }, "Teal circles mark root notes — click any fret to hear its exact pitch."), el("div", { class: "card" }, rRow, sRow, info, wrap));
    render();
  }

  // Navigation & Keyboard Shortcuts
  const tabs = ["tuner", "metronome", "capo", "chords", "scales"];
  function switchTab(name) {
    activeTab = name;
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${name}`));
  }

  document.addEventListener("DOMContentLoaded", () => {
    buildTunerPanel(document.getElementById("panel-tuner"));
    buildMetronomePanel(document.getElementById("panel-metronome"));
    buildCapoPanel(document.getElementById("panel-capo"));
    buildChordsPanel(document.getElementById("panel-chords"));
    buildScalesPanel(document.getElementById("panel-scales"));

    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    document.addEventListener("keydown", (e) => {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space") {
        e.preventDefault();
        if (activeTab === "tuner" && toggleTunerFn) toggleTunerFn();
        else if (activeTab === "metronome" && toggleMetroFn) toggleMetroFn();
      } else if (e.key >= "1" && e.key <= "5") {
        const idx = Number(e.key) - 1;
        if (tabs[idx]) switchTab(tabs[idx]);
      }
    });

    if (!TAURI && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  });
})();
