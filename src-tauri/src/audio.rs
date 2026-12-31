//! Native cross-platform real-time microphone capture via `cpal`
//! (CoreAudio on macOS, WASAPI on Windows, PipeWire/ALSA on Linux).

use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, Stream};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::dsp::{
    detect_pitch_yin_with_scratch, recommended_window_size, PitchReading, PitchSmoother, YinConfig,
    YinScratch,
};

const RING_CAPACITY: usize = 32768;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioInputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

/// Fixed-capacity circular sample buffer — zero heap allocations inside the real-time audio callback.
struct CircularBuffer {
    data: Vec<f32>,
    write_pos: usize,
    filled: usize,
}

impl CircularBuffer {
    fn new(capacity: usize) -> Self {
        Self {
            data: vec![0.0; capacity],
            write_pos: 0,
            filled: 0,
        }
    }

    fn push(&mut self, sample: f32) {
        let cap = self.data.len();
        self.data[self.write_pos] = sample;
        self.write_pos = (self.write_pos + 1) % cap;
        if self.filled < cap {
            self.filled += 1;
        }
    }

    fn copy_latest(&self, count: usize, out: &mut Vec<f32>) -> bool {
        if self.filled < count || count == 0 {
            return false;
        }
        let cap = self.data.len();
        out.clear();
        let start = (self.write_pos + cap - count) % cap;
        if start + count <= cap {
            out.extend_from_slice(&self.data[start..start + count]);
        } else {
            let first = cap - start;
            out.extend_from_slice(&self.data[start..]);
            out.extend_from_slice(&self.data[..count - first]);
        }
        true
    }
}

pub fn list_input_devices() -> Result<Vec<AudioInputDevice>, String> {
    let host = cpal::default_host();
    let default_name = host
        .default_input_device()
        .and_then(|d| d.name().ok())
        .unwrap_or_default();

    let devices = host
        .input_devices()
        .map_err(|e| format!("Could not enumerate audio inputs: {e}"))?;

    let mut out = Vec::new();
    for (idx, dev) in devices.enumerate() {
        let name = dev
            .name()
            .unwrap_or_else(|_| format!("Audio Input {}", idx + 1));
        out.push(AudioInputDevice {
            id: format!("{idx}:{name}"),
            is_default: !default_name.is_empty() && name == default_name,
            name,
        });
    }
    Ok(out)
}

pub struct TunerRuntime {
    stop_flag: Arc<AtomicBool>,
    config: Arc<Mutex<YinConfig>>,
    reset_smoother: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl TunerRuntime {
    pub fn start(
        app: AppHandle,
        device_id: Option<String>,
        initial_cfg: YinConfig,
    ) -> Result<Self, String> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let config = Arc::new(Mutex::new(initial_cfg));
        let reset_smoother = Arc::new(AtomicBool::new(false));

        let stop_worker = Arc::clone(&stop_flag);
        let cfg_worker = Arc::clone(&config);
        let reset_worker = Arc::clone(&reset_smoother);

        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();

        let worker = thread::Builder::new()
            .name("guitarshark-audio".into())
            .spawn(move || {
                let run_res = run_audio_loop(
                    app,
                    device_id,
                    stop_worker,
                    cfg_worker,
                    reset_worker,
                    tx,
                );
                if let Err(err) = run_res {
                    eprintln!("[guitarshark-audio] error: {err}");
                }
            })
            .map_err(|e| format!("Failed to spawn audio thread: {e}"))?;

        match rx.recv_timeout(Duration::from_secs(4)) {
            Ok(Ok(())) => Ok(Self {
                stop_flag,
                config,
                reset_smoother,
                worker: Some(worker),
            }),
            Ok(Err(err)) => {
                stop_flag.store(true, Ordering::SeqCst);
                let _ = worker.join();
                Err(err)
            }
            Err(_) => {
                // Signal cancellation without blocking indefinitely on a hung OS driver.
                stop_flag.store(true, Ordering::SeqCst);
                drop(worker);
                Err("Timed out initializing audio input device".into())
            }
        }
    }

    pub fn update_range(&self, min_freq: f32, max_freq: f32) {
        if let Ok(mut cfg) = self.config.lock() {
            cfg.min_freq = min_freq.clamp(24.0, 1000.0);
            cfg.max_freq = max_freq.clamp(cfg.min_freq + 20.0, 3000.0);
        }
        self.reset_smoother.store(true, Ordering::Relaxed);
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for TunerRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}

fn resolve_input_device(
    host: &cpal::Host,
    device_id: Option<&str>,
) -> Result<cpal::Device, String> {
    match device_id {
        Some(wanted) if !wanted.is_empty() => {
            let devices = host
                .input_devices()
                .map_err(|e| format!("Could not enumerate audio inputs: {e}"))?;

            // Match either exact "idx:name" id or bare device name
            let mut name_fallback = None;
            for (idx, dev) in devices.enumerate() {
                let name = dev
                    .name()
                    .unwrap_or_else(|_| format!("Audio Input {}", idx + 1));
                let composite = format!("{idx}:{name}");
                if composite == wanted {
                    return Ok(dev);
                }
                if name == wanted && name_fallback.is_none() {
                    name_fallback = Some(dev);
                }
            }
            name_fallback.ok_or_else(|| {
                format!("Selected audio input device '{wanted}' is no longer available")
            })
        }
        _ => host
            .default_input_device()
            .ok_or_else(|| "No microphone or audio input device found".to_string()),
    }
}

fn run_audio_loop(
    app: AppHandle,
    device_id: Option<String>,
    stop_flag: Arc<AtomicBool>,
    config: Arc<Mutex<YinConfig>>,
    reset_smoother: Arc<AtomicBool>,
    startup_tx: std::sync::mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    let host = cpal::default_host();

    let device = match resolve_input_device(&host, device_id.as_deref()) {
        Ok(d) => d,
        Err(msg) => {
            let _ = startup_tx.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    let supported_cfg = device.default_input_config().map_err(|e| {
        let msg = format!("Failed to read input device configuration: {e}");
        let _ = startup_tx.send(Err(msg.clone()));
        msg
    })?;

    let sample_rate = supported_cfg.sample_rate().0 as f32;
    let channels = supported_cfg.channels() as usize;
    let sample_format = supported_cfg.sample_format();
    let stream_cfg = supported_cfg.into();

    let ring = Arc::new(Mutex::new(CircularBuffer::new(RING_CAPACITY)));
    let ring_cb = Arc::clone(&ring);

    let frames_written = Arc::new(AtomicU64::new(0));
    let frames_cb = Arc::clone(&frames_written);

    let stream_errored = Arc::new(AtomicBool::new(false));
    let err_flag = Arc::clone(&stream_errored);
    let err_app = app.clone();

    let err_fn = move |err: cpal::StreamError| {
        eprintln!("[guitarshark-audio] stream error: {err}");
        if !err_flag.swap(true, Ordering::SeqCst) {
            let _ = err_app.emit("tuner:error", format!("Audio input disconnected: {err}"));
        }
    };

    let stream: Stream = match sample_format {
        SampleFormat::F32 => device.build_input_stream(
            &stream_cfg,
            move |data: &[f32], _| push_mono(&ring_cb, &frames_cb, data, channels, |s| s),
            err_fn,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream(
            &stream_cfg,
            move |data: &[i16], _| {
                push_mono(&ring_cb, &frames_cb, data, channels, |s| {
                    s as f32 / i16::MAX as f32
                })
            },
            err_fn,
            None,
        ),
        SampleFormat::U16 => device.build_input_stream(
            &stream_cfg,
            move |data: &[u16], _| {
                push_mono(&ring_cb, &frames_cb, data, channels, |s| {
                    (s as f32 / u16::MAX as f32) * 2.0 - 1.0
                })
            },
            err_fn,
            None,
        ),
        other => {
            let msg = format!("Unsupported audio sample format: {other:?}");
            let _ = startup_tx.send(Err(msg.clone()));
            return Err(msg);
        }
    }
    .map_err(|e| {
        let msg = format!("Could not open audio input stream: {e}");
        let _ = startup_tx.send(Err(msg.clone()));
        msg
    })?;

    if stop_flag.load(Ordering::SeqCst) {
        drop(stream);
        return Ok(());
    }

    stream.play().map_err(|e| {
        let msg = format!("Could not start microphone stream (check OS mic permission): {e}");
        let _ = startup_tx.send(Err(msg.clone()));
        msg
    })?;

    let _ = startup_tx.send(Ok(()));

    let mut smoother = PitchSmoother::new();
    let mut yin_scratch = YinScratch::default();
    let mut sample_window: Vec<f32> = Vec::with_capacity(RING_CAPACITY);
    let mut last_seen_frames: u64 = 0;
    let mut stale_ticks: u32 = 0;

    // Emit smooth pitch readings at ~25 Hz (40ms) — silky needle, ultra-low CPU
    while !stop_flag.load(Ordering::Relaxed) && !stream_errored.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(40));

        if reset_smoother.swap(false, Ordering::Relaxed) {
            smoother.reset();
        }

        let cur_frames = frames_written.load(Ordering::Relaxed);
        if cur_frames == last_seen_frames {
            stale_ticks = stale_ticks.saturating_add(1);
            if stale_ticks >= 10 {
                smoother.reset();
                let _ = app.emit(
                    "tuner:pitch",
                    PitchReading {
                        frequency: 0.0,
                        confidence: 0.0,
                        rms: 0.0,
                    },
                );
            }
            continue;
        }
        last_seen_frames = cur_frames;
        stale_ticks = 0;

        let cur_cfg = config.lock().map(|g| *g).unwrap_or_default();
        let win_size = recommended_window_size(cur_cfg.min_freq, sample_rate);

        let copied = ring
            .lock()
            .map(|buf| buf.copy_latest(win_size, &mut sample_window))
            .unwrap_or(false);

        if copied {
            let raw = detect_pitch_yin_with_scratch(
                &sample_window,
                sample_rate,
                cur_cfg,
                &mut yin_scratch,
            );
            let smoothed = smoother.push(raw);
            let _ = app.emit("tuner:pitch", smoothed);
        }
    }

    drop(stream);
    Ok(())
}

fn push_mono<T: Copy, F: Fn(T) -> f32>(
    ring: &Arc<Mutex<CircularBuffer>>,
    frames_written: &Arc<AtomicU64>,
    data: &[T],
    channels: usize,
    to_f32: F,
) {
    let ch = channels.max(1);
    let inv_ch = 1.0 / ch as f32;
    if let Ok(mut buf) = ring.try_lock() {
        let mut count = 0u64;
        for frame in data.chunks_exact(ch) {
            // Downmix all channels so stereo mics and 2-input audio interfaces (e.g. Ch 2 guitar) both work
            let mut sum = 0.0_f32;
            for &sample in frame {
                sum += to_f32(sample);
            }
            buf.push(sum * inv_ch);
            count += 1;
        }
        if count > 0 {
            frames_written.fetch_add(count, Ordering::Relaxed);
        }
    }
}
