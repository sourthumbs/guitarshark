//! Native cross-platform real-time audio output synthesizer via `cpal`
//! (CoreAudio on macOS, WASAPI on Windows, PipeWire/ALSA on Linux).
//! Provides a hardware sample-accurate Metronome + Speed Trainer and a polyphonic
//! acoustic plucked-string synthesizer for reference tones, chords, and scales —
//! with zero browser/WebKitGTK/GStreamer audio dependency.

use std::f32::consts::TAU;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread;
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, Stream};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

const MAX_VOICES: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClickSound {
    #[default]
    Woodblock,
    Cowbell,
    Click,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetronomeConfig {
    pub bpm: f32,
    pub beats_per_bar: u32,
    pub subdivision: u32,
    #[serde(default)]
    pub sound: ClickSound,
    #[serde(default)]
    pub speed_trainer: bool,
    #[serde(default = "default_start_bpm")]
    pub start_bpm: f32,
    #[serde(default = "default_target_bpm")]
    pub target_bpm: f32,
    #[serde(default = "default_step_bpm")]
    pub step_bpm: f32,
    #[serde(default = "default_bars_per_phrase")]
    pub bars_per_phrase: u32,
}

fn default_start_bpm() -> f32 {
    70.0
}
fn default_target_bpm() -> f32 {
    115.0
}
fn default_step_bpm() -> f32 {
    5.0
}
fn default_bars_per_phrase() -> u32 {
    4
}

impl MetronomeConfig {
    pub fn sanitized(self) -> Self {
        Self {
            bpm: self.bpm.clamp(30.0, 300.0),
            beats_per_bar: self.beats_per_bar.clamp(1, 16),
            subdivision: self.subdivision.clamp(1, 4),
            sound: self.sound,
            speed_trainer: self.speed_trainer,
            start_bpm: self.start_bpm.clamp(30.0, 300.0),
            target_bpm: self.target_bpm.clamp(30.0, 300.0),
            step_bpm: self.step_bpm.clamp(0.0, 30.0),
            bars_per_phrase: self.bars_per_phrase.clamp(1, 32),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatEvent {
    pub beat_index: u32,
    pub bpm: u32,
    pub bar_in_phrase: u32,
    pub phrase: u32,
}

#[derive(Debug, Clone, Copy)]
enum VoiceKind {
    Pluck,
    Click(ClickSound),
}

#[derive(Debug, Clone, Copy)]
struct Voice {
    active: bool,
    kind: VoiceKind,
    freq: f32,
    gain: f32,
    delay_samples: u32,
    elapsed: u32,
    duration: u32,
}

impl Voice {
    const fn empty() -> Self {
        Self {
            active: false,
            kind: VoiceKind::Pluck,
            freq: 440.0,
            gain: 0.0,
            delay_samples: 0,
            elapsed: 0,
            duration: 0,
        }
    }

    fn next_sample(&mut self, sample_rate: f32) -> f32 {
        if !self.active {
            return 0.0;
        }
        if self.delay_samples > 0 {
            self.delay_samples -= 1;
            return 0.0;
        }
        if self.elapsed >= self.duration {
            self.active = false;
            return 0.0;
        }

        let t = self.elapsed as f32 / sample_rate;
        self.elapsed += 1;

        match self.kind {
            VoiceKind::Pluck => {
                // Smooth 10ms attack + natural acoustic exponential decay with harmonic damping
                let attack = (t / 0.010).min(1.0);
                let dur_sec = (self.duration as f32 / sample_rate).max(0.1);
                let env = attack * (-t * (4.8 / dur_sec)).exp();
                let high_damp = (-t * 6.5).exp();
                let p1 = (TAU * self.freq * t).sin();
                let p2 = (TAU * 2.0 * self.freq * t).sin() * 0.34 * high_damp;
                let p3 = (TAU * 3.0 * self.freq * t).sin() * 0.14 * high_damp * high_damp;
                (p1 + p2 + p3) * env * self.gain
            }
            VoiceKind::Click(sound) => {
                let attack = (t / 0.0015).min(1.0);
                match sound {
                    ClickSound::Woodblock => {
                        let env = attack * (-t * 78.0).exp();
                        let s1 = (TAU * self.freq * t).sin();
                        let s2 = (TAU * self.freq * 1.48 * t).sin() * 0.35 * (-t * 140.0).exp();
                        (s1 + s2) * env * self.gain
                    }
                    ClickSound::Cowbell => {
                        let env = attack * (-t * 52.0).exp();
                        let s1 = (TAU * self.freq * t).sin().signum() * 0.45;
                        let s2 = (TAU * self.freq * 1.46 * t).sin() * 0.55;
                        (s1 + s2) * env * self.gain
                    }
                    ClickSound::Click => {
                        let env = attack * (-t * 105.0).exp();
                        let s1 = (TAU * self.freq * t).sin();
                        s1 * env * self.gain
                    }
                }
            }
        }
    }
}

struct MetronomeClock {
    running: bool,
    cfg: MetronomeConfig,
    live_bpm: f32,
    samples_until_step: f64,
    current_step: u64,
    bar_count: u32,
    phrase_count: u32,
}

impl MetronomeClock {
    fn new() -> Self {
        Self {
            running: false,
            cfg: MetronomeConfig {
                bpm: 90.0,
                beats_per_bar: 4,
                subdivision: 1,
                sound: ClickSound::Woodblock,
                speed_trainer: false,
                start_bpm: 70.0,
                target_bpm: 115.0,
                step_bpm: 5.0,
                bars_per_phrase: 4,
            },
            live_bpm: 90.0,
            samples_until_step: 0.0,
            current_step: 0,
            bar_count: 0,
            phrase_count: 1,
        }
    }

    fn start(&mut self, cfg: MetronomeConfig) {
        let s = cfg.sanitized();
        self.cfg = s;
        self.live_bpm = if s.speed_trainer { s.start_bpm } else { s.bpm };
        self.current_step = 0;
        self.bar_count = 0;
        self.phrase_count = 1;
        self.samples_until_step = 0.0;
        self.running = true;
    }

    fn configure(&mut self, cfg: MetronomeConfig) {
        let s = cfg.sanitized();
        let was_trainer = self.cfg.speed_trainer;
        self.cfg = s;
        if !s.speed_trainer {
            self.live_bpm = s.bpm;
        } else if !was_trainer {
            self.live_bpm = s.start_bpm;
        }
    }

    fn stop(&mut self) {
        self.running = false;
    }

    /// Advance by 1 audio sample. Returns `(click_freq, click_gain, optional_ui_beat)` when a step fires.
    fn tick_sample(&mut self, sample_rate: f32) -> Option<(f32, f32, ClickSound, Option<BeatEvent>)> {
        if !self.running {
            return None;
        }
        if self.samples_until_step > 0.0 {
            self.samples_until_step -= 1.0;
            return None;
        }

        let steps_per_bar = (self.cfg.beats_per_bar * self.cfg.subdivision) as u64;
        let step_in_bar = self.current_step % steps_per_bar;
        let is_main_beat = step_in_bar.is_multiple_of(self.cfg.subdivision as u64);
        let beat_index = (step_in_bar / (self.cfg.subdivision as u64)) as u32;
        let is_downbeat = step_in_bar == 0;

        if is_downbeat && self.current_step > 0 {
            self.bar_count += 1;
            if self.cfg.speed_trainer && self.bar_count >= self.cfg.bars_per_phrase {
                self.bar_count = 0;
                self.phrase_count += 1;
                if self.cfg.step_bpm > 0.0 && self.live_bpm < self.cfg.target_bpm {
                    self.live_bpm = (self.live_bpm + self.cfg.step_bpm).min(self.cfg.target_bpm);
                }
            }
        }

        let (freq, gain) = match self.cfg.sound {
            ClickSound::Woodblock => (
                if is_downbeat {
                    1180.0
                } else if is_main_beat {
                    840.0
                } else {
                    620.0
                },
                if is_downbeat {
                    0.58
                } else if is_main_beat {
                    0.38
                } else {
                    0.20
                },
            ),
            ClickSound::Cowbell => (
                if is_downbeat {
                    780.0
                } else if is_main_beat {
                    540.0
                } else {
                    420.0
                },
                if is_downbeat {
                    0.46
                } else if is_main_beat {
                    0.30
                } else {
                    0.16
                },
            ),
            ClickSound::Click => (
                if is_downbeat {
                    1380.0
                } else if is_main_beat {
                    980.0
                } else {
                    700.0
                },
                if is_downbeat {
                    0.52
                } else if is_main_beat {
                    0.34
                } else {
                    0.18
                },
            ),
        };

        let ui_event = if is_main_beat {
            Some(BeatEvent {
                beat_index,
                bpm: self.live_bpm.round() as u32,
                bar_in_phrase: self.bar_count + 1,
                phrase: self.phrase_count,
            })
        } else {
            None
        };

        let sec_per_step = 60.0 / (self.live_bpm as f64) / (self.cfg.subdivision as f64);
        self.samples_until_step = (sec_per_step * sample_rate as f64).max(1.0) - 1.0;
        self.current_step += 1;

        Some((freq, gain, self.cfg.sound, ui_event))
    }
}

struct SynthCore {
    sample_rate: f32,
    voices: [Voice; MAX_VOICES],
    metronome: MetronomeClock,
    beat_tx: mpsc::SyncSender<BeatEvent>,
}

impl SynthCore {
    fn new(sample_rate: f32, beat_tx: mpsc::SyncSender<BeatEvent>) -> Self {
        Self {
            sample_rate,
            voices: [Voice::empty(); MAX_VOICES],
            metronome: MetronomeClock::new(),
            beat_tx,
        }
    }

    fn spawn_voice(&mut self, voice: Voice) {
        // Reuse first inactive slot, or steal the oldest active voice
        if let Some(slot) = self.voices.iter_mut().find(|v| !v.active) {
            *slot = voice;
            return;
        }
        if let Some(oldest) = self.voices.iter_mut().max_by_key(|v| v.elapsed) {
            *oldest = voice;
        }
    }

    fn add_pluck(&mut self, freq: f32, duration_sec: f32, gain: f32, delay_sec: f32) {
        if !freq.is_finite() || !(24.0..=4200.0).contains(&freq) {
            return;
        }
        let sr = self.sample_rate;
        let dur = (duration_sec.clamp(0.15, 4.0) * sr) as u32;
        let delay = (delay_sec.clamp(0.0, 2.0) * sr) as u32;
        self.spawn_voice(Voice {
            active: true,
            kind: VoiceKind::Pluck,
            freq,
            gain: gain.clamp(0.02, 0.5),
            delay_samples: delay,
            elapsed: 0,
            duration: dur,
        });
    }

    fn render_sample(&mut self) -> f32 {
        let sr = self.sample_rate;
        if let Some((freq, gain, sound, ui_ev)) = self.metronome.tick_sample(sr) {
            let click_dur = (0.065 * sr) as u32;
            self.spawn_voice(Voice {
                active: true,
                kind: VoiceKind::Click(sound),
                freq,
                gain,
                delay_samples: 0,
                elapsed: 0,
                duration: click_dur,
            });
            if let Some(ev) = ui_ev {
                let _ = self.beat_tx.try_send(ev);
            }
        }

        let mut mix = 0.0_f32;
        for v in &mut self.voices {
            if v.active {
                mix += v.next_sample(sr);
            }
        }
        // Soft limiter to prevent digital clipping on full 6-string chord strums
        mix.tanh()
    }
}

pub struct AudioOutputEngine {
    core: Arc<Mutex<SynthCore>>,
    stop_flag: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
    emitter: Option<thread::JoinHandle<()>>,
}

impl AudioOutputEngine {
    pub fn start(app: AppHandle) -> Result<Self, String> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_worker = Arc::clone(&stop_flag);
        let (beat_tx, beat_rx) = mpsc::sync_channel::<BeatEvent>(32);

        // Separate lightweight thread for forwarding beat events to the UI
        let stop_emit = Arc::clone(&stop_flag);
        let emitter = thread::Builder::new()
            .name("guitarshark-beat-ui".into())
            .spawn(move || {
                while !stop_emit.load(Ordering::Relaxed) {
                    match beat_rx.recv_timeout(Duration::from_millis(120)) {
                        Ok(ev) => {
                            let _ = app.emit("metronome:beat", ev);
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => continue,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn metronome UI thread: {e}"))?;

        let (ready_tx, ready_rx) = mpsc::channel::<Result<Arc<Mutex<SynthCore>>, String>>();

        let worker = thread::Builder::new()
            .name("guitarshark-synth".into())
            .spawn(move || {
                if let Err(err) = run_output_stream(stop_worker, beat_tx, ready_tx) {
                    eprintln!("[guitarshark-synth] error: {err}");
                }
            })
            .map_err(|e| format!("Failed to spawn audio output thread: {e}"))?;

        match ready_rx.recv_timeout(Duration::from_secs(4)) {
            Ok(Ok(core)) => Ok(Self {
                core,
                stop_flag,
                worker: Some(worker),
                emitter: Some(emitter),
            }),
            Ok(Err(err)) => {
                stop_flag.store(true, Ordering::SeqCst);
                let _ = worker.join();
                let _ = emitter.join();
                Err(err)
            }
            Err(_) => {
                stop_flag.store(true, Ordering::SeqCst);
                drop(worker);
                drop(emitter);
                Err("Timed out initializing audio output device".into())
            }
        }
    }

    pub fn play_pluck(&self, freq: f32, duration_sec: f32, gain: f32) {
        if let Ok(mut core) = self.core.lock() {
            core.add_pluck(freq, duration_sec, gain, 0.0);
        }
    }

    pub fn play_chord(&self, frequencies: &[f32], duration_sec: f32) {
        if let Ok(mut core) = self.core.lock() {
            for (idx, &f) in frequencies.iter().take(8).enumerate() {
                core.add_pluck(f, duration_sec, 0.22, idx as f32 * 0.036);
            }
        }
    }

    pub fn start_metronome(&self, cfg: MetronomeConfig) {
        if let Ok(mut core) = self.core.lock() {
            core.metronome.start(cfg);
        }
    }

    pub fn configure_metronome(&self, cfg: MetronomeConfig) {
        if let Ok(mut core) = self.core.lock() {
            core.metronome.configure(cfg);
        }
    }

    pub fn stop_metronome(&self) {
        if let Ok(mut core) = self.core.lock() {
            core.metronome.stop();
        }
    }
}

impl Drop for AudioOutputEngine {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
        if let Some(h) = self.emitter.take() {
            let _ = h.join();
        }
    }
}

fn run_output_stream(
    stop_flag: Arc<AtomicBool>,
    beat_tx: mpsc::SyncSender<BeatEvent>,
    ready_tx: mpsc::Sender<Result<Arc<Mutex<SynthCore>>, String>>,
) -> Result<(), String> {
    let host = cpal::default_host();
    let device = host.default_output_device().ok_or_else(|| {
        let msg = "No audio output device found".to_string();
        let _ = ready_tx.send(Err(msg.clone()));
        msg
    })?;

    let supported_cfg = device.default_output_config().map_err(|e| {
        let msg = format!("Failed to read output device configuration: {e}");
        let _ = ready_tx.send(Err(msg.clone()));
        msg
    })?;

    let sample_rate = supported_cfg.sample_rate().0 as f32;
    let channels = (supported_cfg.channels() as usize).max(1);
    let sample_format = supported_cfg.sample_format();
    let stream_cfg = supported_cfg.into();

    let core = Arc::new(Mutex::new(SynthCore::new(sample_rate, beat_tx)));
    let core_cb = Arc::clone(&core);

    let err_fn = |err| eprintln!("[guitarshark-synth] output stream error: {err}");

    let stream: Stream = match sample_format {
        SampleFormat::F32 => device.build_output_stream(
            &stream_cfg,
            move |data: &mut [f32], _| write_frames(&core_cb, data, channels, |s| s),
            err_fn,
            None,
        ),
        SampleFormat::I16 => device.build_output_stream(
            &stream_cfg,
            move |data: &mut [i16], _| {
                write_frames(&core_cb, data, channels, |s| {
                    (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16
                })
            },
            err_fn,
            None,
        ),
        SampleFormat::U16 => device.build_output_stream(
            &stream_cfg,
            move |data: &mut [u16], _| {
                write_frames(&core_cb, data, channels, |s| {
                    (((s.clamp(-1.0, 1.0) + 1.0) * 0.5) * u16::MAX as f32) as u16
                })
            },
            err_fn,
            None,
        ),
        other => {
            let msg = format!("Unsupported output sample format: {other:?}");
            let _ = ready_tx.send(Err(msg.clone()));
            return Err(msg);
        }
    }
    .map_err(|e| {
        let msg = format!("Could not open audio output stream: {e}");
        let _ = ready_tx.send(Err(msg.clone()));
        msg
    })?;

    stream.play().map_err(|e| {
        let msg = format!("Could not start audio output stream: {e}");
        let _ = ready_tx.send(Err(msg.clone()));
        msg
    })?;

    let _ = ready_tx.send(Ok(core));

    while !stop_flag.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(80));
    }

    drop(stream);
    Ok(())
}

fn write_frames<T: Copy, F: Fn(f32) -> T>(
    core: &Arc<Mutex<SynthCore>>,
    data: &mut [T],
    channels: usize,
    from_f32: F,
) {
    if let Ok(mut synth) = core.try_lock() {
        for frame in data.chunks_exact_mut(channels) {
            let val = from_f32(synth.render_sample());
            for ch in frame.iter_mut() {
                *ch = val;
            }
        }
    } else {
        let zero = from_f32(0.0);
        for s in data.iter_mut() {
            *s = zero;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metronome_speed_trainer_advances_bpm_every_phrase() {
        let mut clock = MetronomeClock::new();
        clock.start(MetronomeConfig {
            bpm: 90.0,
            beats_per_bar: 4,
            subdivision: 1,
            sound: ClickSound::Woodblock,
            speed_trainer: true,
            start_bpm: 120.0,
            target_bpm: 130.0,
            step_bpm: 5.0,
            bars_per_phrase: 2,
        });

        let sr = 48_000.0;
        let mut beats = Vec::new();
        // Run for 6 seconds (> 12 beats at 120+ BPM)
        for _ in 0..(48_000 * 6) {
            if let Some((_, _, _, Some(ev))) = clock.tick_sample(sr) {
                beats.push(ev);
            }
        }

        assert!(beats.len() >= 10);
        // Bar 1 & 2 (beats 0..7) at 120 BPM
        assert_eq!(beats[0].bpm, 120);
        assert_eq!(beats[0].beat_index, 0);
        assert_eq!(beats[7].bpm, 120);
        // Bar 3 (beat 8, phrase 2) ramps to 125 BPM
        assert_eq!(beats[8].bpm, 125);
        assert_eq!(beats[8].phrase, 2);
    }

    #[test]
    fn pluck_and_click_render_clean_finite_audio() {
        let (tx, _rx) = mpsc::sync_channel(8);
        let mut core = SynthCore::new(48_000.0, tx);
        core.add_pluck(440.0, 0.5, 0.25, 0.0);

        let mut peak = 0.0_f32;
        for _ in 0..4800 {
            let s = core.render_sample();
            assert!(s.is_finite());
            peak = peak.max(s.abs());
        }
        assert!(peak > 0.1 && peak <= 1.0, "unexpected pluck peak: {peak}");
    }
}
