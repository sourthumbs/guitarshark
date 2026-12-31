# Guitar Shark

**Free, lightweight, multiplatform guitar tuner and musician practice toolkit.**

No subscriptions. No accounts. No Electron bloat. No ads or tracking. All audio processing happens 100% locally on your device.

[![CI](https://github.com/sourthumbs/guitarshark/actions/workflows/ci.yml/badge.svg)](https://github.com/sourthumbs/guitarshark/actions/workflows/ci.yml)
[![Release](https://github.com/sourthumbs/guitarshark/actions/workflows/release.yml/badge.svg)](https://github.com/sourthumbs/guitarshark/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-00BFA5.svg)](LICENSE)

---

## Why Guitar Shark?

Too many guitar tuners lock basic tools behind weekly subscriptions or ship a 200 MB Electron browser just to read a microphone. Guitar Shark is built for musicians who want an instant, accurate, distraction-free toolkit on every platform:

- **Studio-Grade Pitch Detection (Pure-Rust YIN DSP):**
  - Adaptive YIN autocorrelation window (4096–32768 samples with anti-aliased decimation for 96/192 kHz interfaces) + parabolic sub-sample interpolation
  - Full **27 Hz – 2,200 Hz** detection range — locks onto 5-string bass low **B0 (30.87 Hz)** through mandolin, violin, and high harmonics, with sub-harmonic verification to resist octave jumps on harmonic-dominant bass strings
  - 5-frame median filter + adaptive EMA needle smoothing to keep the display steady without feeling sluggish
  - Native low-latency audio capture via Rust `cpal` (**CoreAudio** on macOS, **WASAPI** on Windows, **PipeWire / ALSA** on Linux) with hardware input device selection and multi-channel downmixing (works with built-in mics and 2+ channel audio interfaces)
  - Adjustable **A4 calibration (415 – 448 Hz)** and **14 instrument & alternate tuning presets** (Standard, Drop D, Half-Step Down, 4- & 5-String Bass, Ukulele High-G & Low-G, Open G, Open D, DADGAD, Baritone, Mandolin, 5-String Banjo, Chromatic)
  - Click any string pill to play a realistic plucked reference tone
- **Lightweight (Native WebView, Zero Electron Bloat):**
  - Built with **Tauri v2 + Rust** and a **zero-dependency** HTML/CSS/JS frontend (`web/`)
  - Zero runtime npm packages, zero telemetry, tiny disk and RAM footprint (typically ~6–12 MB depending on platform)
- **Truly Multiplatform:**
  - **macOS** (Apple Silicon & Intel `.dmg`), **Windows** (`.msi` / `.exe`), and **Linux** (`x86_64` & `ARM64` `.AppImage` / `.deb`) via GitHub Releases
  - **Offline Browser / Mobile PWA:** The exact same `web/` directory runs standalone in any modern browser with a Web Audio YIN fallback (and offline Service Worker)
  - Also available on the web at **[guitarshark.app](https://guitarshark.app)** and free on **[iOS](https://apps.apple.com/us/app/guitar-shark/id6759801285)**

---

## Included Tools

| Key | Tool | What It Does |
| --- | --- | --- |
| `1` | **Pro Tuner** | Real-time chromatic & preset tuner, precision needle cents gauge, A4 calibration, hardware input picker, plucked reference tones |
| `2` | **Metronome & Speed Trainer** | Hardware sample-accurate native Rust audio clock (Web Audio fallback in browser), 8 time signatures (`2/4`–`11/8`), subdivisions, tap tempo, and automatic phrase-based BPM ramping |
| `3` | **Capo & Transpose** | Recommends the easiest open-chord capo fret for any progression, with clickable diagrams + full chord-sheet transposer |
| `4` | **Chord Library** | 120 playable chord diagrams across all 12 roots — click any diagram to hear it strummed |
| `5` | **Scale Fretboard** | Interactive 15-fret scale map (Pentatonic, Blues, Major, Natural Minor, Dorian, Mixolydian, Harmonic Minor, Lydian) — click any note to hear it |

**Keyboard shortcuts:** `Space` starts/stops the active tuner or metronome · `1`–`5` switches tools.

---

## Download & Install

### Desktop App (macOS, Windows, Linux)
Download the latest pre-built installer from **[GitHub Releases](https://github.com/sourthumbs/guitarshark/releases)**:

- **macOS:** `.dmg` (Apple Silicon `aarch64` or Intel `x86_64`)
- **Windows:** `.msi` or `.exe` installer
- **Linux:** `.AppImage` or `.deb` (`x86_64` and `ARM64`)

### Browser / Offline PWA (Zero Install)
Serve the `web/` folder locally (microphone access requires `localhost` or HTTPS):

```bash
python3 -m http.server 8080 --directory web
# Open http://localhost:8080
```

---

## Build From Source

### Prerequisites
- [Rust toolchain](https://rustup.rs/) (`rustc` + `cargo`)
- [Node.js](https://nodejs.org/) (only used to run the Tauri CLI and JS unit tests — zero runtime deps)
- **Linux only (Debian/Ubuntu):**
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libasound2-dev pkg-config
  ```

### Run & Build

```bash
git clone https://github.com/sourthumbs/guitarshark.git
cd guitarshark

# Run unit tests (Rust YIN DSP + JS Music Theory)
cargo test --manifest-path src-tauri/Cargo.toml
node tests/music-theory.test.mjs

# Install Tauri CLI devDependency and launch native desktop app
npm install
npm run dev

# Build optimized release installer for your OS
npm run build
```

---

## Architecture

```text
guitarshark/
├── src-tauri/              # Native Rust + Tauri v2 backend
│   ├── src/
│   │   ├── dsp.rs          # Pure-Rust YIN pitch detector (27–2200 Hz) + median/EMA smoother + tests
│   │   ├── audio.rs        # Real-time cpal audio capture & hardware device enumeration
│   │   ├── synth.rs        # Native cpal hardware-accurate metronome + acoustic plucked-string synth
│   │   ├── lib.rs          # Tauri IPC commands (tuner, metronome, plucked audio synth)
│   │   └── main.rs         # Desktop entry point
│   ├── capabilities/       # Tauri v2 least-privilege permissions
│   ├── icons/              # macOS .icns, Windows .ico, PNG app icons
│   └── tauri.conf.json     # Strict CSP, bundle config, macOS mic plist
├── web/                    # Zero-dependency frontend (works in Tauri AND standalone browser/PWA)
│   ├── index.html
│   ├── styles.css
│   ├── music-theory.js     # 14 tunings, 120 chords, capo engine, transposer, scales, Circle & Nashville
│   ├── audio-engine.js     # Web Audio YIN fallback, plucked string synth, lookahead metronome
│   ├── app.js              # Dual-mode UI controller (native Rust IPC on desktop, Web Audio on web)
│   ├── manifest.webmanifest
│   └── sw.js               # Offline PWA cache
├── tests/
│   └── music-theory.test.mjs
└── .github/workflows/
    ├── ci.yml              # Cross-platform Rust + JS test suite (Linux, macOS, Windows)
    └── release.yml         # Automated multi-OS Tauri release builds
```

---

## Privacy & License

- **100% On-Device:** Microphone input is analyzed locally in memory and never recorded, stored, or transmitted anywhere.
- **MIT License:** Free to use, study, modify, and share. See [LICENSE](LICENSE).

---

*Built by [Zane Benton](https://devzane.ai) in Boerne, TX — born alongside the acoustic guitar community at [Hearts' Home Acoustics](https://www.heartshomeacoustics.com/).*
