//! Pure-Rust YIN pitch detection + zero-allocation median/EMA smoother.
//! Supports 27 Hz (5-string bass low B0 30.87 Hz) through 2200 Hz (mandolin/violin/harmonics)
//! across 44.1 kHz, 48 kHz, 96 kHz, and 192 kHz audio interfaces.

use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PitchReading {
    /// Detected fundamental frequency in Hz (0.0 when silent or unvoiced).
    pub frequency: f32,
    /// YIN confidence in [0.0, 1.0].
    pub confidence: f32,
    /// Input RMS level in [0.0, 1.0].
    pub rms: f32,
}

#[derive(Debug, Clone, Copy)]
pub struct YinConfig {
    pub min_freq: f32,
    pub max_freq: f32,
    pub threshold: f32,
    pub rms_floor: f32,
    pub min_confidence: f32,
}

impl Default for YinConfig {
    fn default() -> Self {
        Self {
            min_freq: 27.0,
            max_freq: 2200.0,
            threshold: 0.14,
            rms_floor: 0.0035,
            min_confidence: 0.78,
        }
    }
}

/// Recommended capture window size in samples for the target lowest frequency and sample rate.
/// Guarantees >= 2.5 full cycles at `min_freq` (capped at 32768 so 192 kHz low B0 works cleanly).
pub fn recommended_window_size(min_freq: f32, sample_rate: f32) -> usize {
    let min_f = min_freq.max(24.0);
    let sr = sample_rate.max(8000.0);
    let needed = ((2.5 * sr) / min_f).ceil() as usize;
    needed.next_power_of_two().clamp(4096, 32768)
}

/// Reusable scratch buffers to keep steady-state YIN detection allocation-free.
#[derive(Default)]
pub struct YinScratch {
    decimated: Vec<f32>,
    norm: Vec<f32>,
    diff: Vec<f32>,
    cmndf: Vec<f32>,
}

/// Detect fundamental frequency using the YIN algorithm with:
/// - automatic integer decimation + boxcar anti-aliasing for 88.2/96/192 kHz interfaces,
/// - sub-harmonic verification to resist octave errors on harmonic-dominant bass strings,
/// - parabolic sub-sample interpolation.
pub fn detect_pitch_yin(samples: &[f32], sample_rate: f32, cfg: YinConfig) -> PitchReading {
    let mut scratch = YinScratch::default();
    detect_pitch_yin_with_scratch(samples, sample_rate, cfg, &mut scratch)
}

pub fn detect_pitch_yin_with_scratch(
    samples: &[f32],
    sample_rate: f32,
    cfg: YinConfig,
    scratch: &mut YinScratch,
) -> PitchReading {
    if samples.len() < 512 || sample_rate <= 0.0 {
        return PitchReading {
            frequency: 0.0,
            confidence: 0.0,
            rms: 0.0,
        };
    }

    // Compute RMS & peak on full-rate input
    let mut sum_sq = 0.0_f64;
    let mut peak = 0.0_f32;
    for &s in samples {
        let sf = s as f64;
        sum_sq += sf * sf;
        let a = s.abs();
        if a > peak {
            peak = a;
        }
    }
    let rms = (sum_sq / samples.len() as f64).sqrt() as f32;
    if rms < cfg.rms_floor || peak < 1e-5 {
        return PitchReading {
            frequency: 0.0,
            confidence: 0.0,
            rms,
        };
    }

    // For high sample rates (>64 kHz, e.g. 88.2/96/192 kHz studio interfaces),
    // boxcar anti-alias + decimate down to ~44.1-48 kHz so low bass stays fast and exact.
    let decim = if sample_rate > 64_000.0 {
        (sample_rate / 48_000.0).round().max(2.0) as usize
    } else {
        1
    };

    let (work, eff_sr): (&[f32], f32) = if decim > 1 {
        let out_len = samples.len() / decim;
        scratch.decimated.clear();
        scratch.decimated.reserve(out_len);
        let inv = 1.0 / decim as f32;
        for chunk in samples.chunks_exact(decim) {
            let sum: f32 = chunk.iter().copied().sum();
            scratch.decimated.push(sum * inv);
        }
        (&scratch.decimated, sample_rate / decim as f32)
    } else {
        (samples, sample_rate)
    };

    let n = work.len();
    let half = n / 2;
    let min_tau = ((eff_sr / cfg.max_freq).floor() as usize).max(2);
    let max_tau = ((eff_sr / cfg.min_freq).ceil() as usize).min(half.saturating_sub(1));
    if max_tau <= min_tau || half < 4 {
        return PitchReading {
            frequency: 0.0,
            confidence: 0.0,
            rms,
        };
    }

    // Normalize working buffer to peak = 1.0 for numerical stability
    let mut work_peak = 0.0_f32;
    for &s in work {
        let a = s.abs();
        if a > work_peak {
            work_peak = a;
        }
    }
    if work_peak < 1e-5 {
        return PitchReading {
            frequency: 0.0,
            confidence: 0.0,
            rms,
        };
    }
    let inv_peak = 1.0 / work_peak;
    scratch.norm.clear();
    scratch.norm.extend(work.iter().map(|&s| s * inv_peak));

    // Step 1: Squared difference function d(tau)
    scratch.diff.clear();
    scratch.diff.resize(max_tau + 1, 0.0);
    for tau in 1..=max_tau {
        let mut sum = 0.0_f32;
        let a = &scratch.norm[..half];
        let b = &scratch.norm[tau..tau + half];
        for (&x, &y) in a.iter().zip(b.iter()) {
            let d = x - y;
            sum += d * d;
        }
        scratch.diff[tau] = sum;
    }

    // Step 2: Cumulative mean normalized difference function (CMNDF)
    scratch.cmndf.clear();
    scratch.cmndf.resize(max_tau + 1, 0.0);
    scratch.cmndf[0] = 1.0;
    let mut running = 0.0_f32;
    for tau in 1..=max_tau {
        running += scratch.diff[tau];
        scratch.cmndf[tau] = if running > 0.0 {
            (scratch.diff[tau] * tau as f32) / running
        } else {
            1.0
        };
    }

    // Step 3: Absolute threshold search — first local minimum below threshold
    let mut tau_est: Option<usize> = None;
    let mut tau = min_tau;
    while tau <= max_tau {
        if scratch.cmndf[tau] < cfg.threshold {
            while tau < max_tau && scratch.cmndf[tau + 1] < scratch.cmndf[tau] {
                tau += 1;
            }
            tau_est = Some(tau);
            break;
        }
        tau += 1;
    }

    let mut tau_idx = match tau_est {
        Some(t) => t,
        None => {
            return PitchReading {
                frequency: 0.0,
                confidence: 0.0,
                rms,
            }
        }
    };

    // Step 3b: Sub-harmonic check for harmonic-dominant bass strings
    // If 2*tau or 3*tau has a dramatically deeper CMNDF valley than tau_idx,
    // the signal's true fundamental is an octave (or 12th) below the dominant harmonic.
    let base_val = scratch.cmndf[tau_idx];
    for mult in [2usize, 3usize] {
        let center = tau_idx.saturating_mul(mult);
        if center >= max_tau {
            break;
        }
        let lo = center.saturating_sub(3).max(min_tau);
        let hi = (center + 3).min(max_tau);
        let mut best_t = lo;
        for t in (lo + 1)..=hi {
            if scratch.cmndf[t] < scratch.cmndf[best_t] {
                best_t = t;
            }
        }
        while best_t < max_tau && scratch.cmndf[best_t + 1] < scratch.cmndf[best_t] {
            best_t += 1;
        }
        while best_t > min_tau && scratch.cmndf[best_t - 1] < scratch.cmndf[best_t] {
            best_t -= 1;
        }
        let sub_val = scratch.cmndf[best_t];
        if sub_val < cfg.threshold && sub_val < base_val * 0.55 && (base_val - sub_val) > 0.015 {
            tau_idx = best_t;
            break;
        }
    }

    // Step 4: Parabolic interpolation around tau_idx for sub-sample precision
    let better_tau = if tau_idx > 1 && tau_idx < max_tau {
        let s0 = scratch.cmndf[tau_idx - 1];
        let s1 = scratch.cmndf[tau_idx];
        let s2 = scratch.cmndf[tau_idx + 1];
        let denom = 2.0 * s1 - s2 - s0;
        if denom.abs() > 1e-10 {
            (tau_idx as f32) + (s2 - s0) / (2.0 * denom)
        } else {
            tau_idx as f32
        }
    } else {
        tau_idx as f32
    };

    let frequency = eff_sr / better_tau;
    let confidence = (1.0 - scratch.cmndf[tau_idx]).clamp(0.0, 1.0);

    if frequency < cfg.min_freq || frequency > cfg.max_freq || confidence < cfg.min_confidence {
        return PitchReading {
            frequency: 0.0,
            confidence: 0.0,
            rms,
        };
    }

    PitchReading {
        frequency,
        confidence,
        rms,
    }
}

/// Fixed-capacity 5-frame median + adaptive EMA pitch smoother (zero heap allocations).
pub struct PitchSmoother {
    window: [f32; 5],
    len: usize,
    pos: usize,
    ema: f32,
    silent_frames: usize,
}

impl Default for PitchSmoother {
    fn default() -> Self {
        Self::new()
    }
}

impl PitchSmoother {
    pub fn new() -> Self {
        Self {
            window: [0.0; 5],
            len: 0,
            pos: 0,
            ema: 0.0,
            silent_frames: 0,
        }
    }

    pub fn reset(&mut self) {
        self.len = 0;
        self.pos = 0;
        self.ema = 0.0;
        self.silent_frames = 0;
    }

    pub fn push(&mut self, reading: PitchReading) -> PitchReading {
        if reading.frequency <= 0.0 {
            self.silent_frames += 1;
            if self.silent_frames >= 8 {
                self.reset();
            }
            return PitchReading {
                frequency: 0.0,
                confidence: 0.0,
                rms: reading.rms,
            };
        }

        self.silent_frames = 0;
        self.window[self.pos] = reading.frequency;
        self.pos = (self.pos + 1) % 5;
        if self.len < 5 {
            self.len += 1;
        }

        let mut sorted = [0.0_f32; 5];
        sorted[..self.len].copy_from_slice(&self.window[..self.len]);
        sorted[..self.len].sort_by(|a, b| a.total_cmp(b));
        let med = sorted[self.len / 2];

        if self.ema <= 0.0 || ((med - self.ema).abs() / self.ema) > 0.06 {
            self.ema = med;
        } else {
            // Smooth closely near target, track faster when turning a tuning peg
            let delta_ratio = (med - self.ema).abs() / self.ema;
            let alpha = if delta_ratio < 0.004 { 0.16 } else { 0.36 };
            self.ema = alpha * med + (1.0 - alpha) * self.ema;
        }

        PitchReading {
            frequency: self.ema,
            confidence: reading.confidence,
            rms: reading.rms,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn synth_guitar_wave(freq: f32, sample_rate: f32, len: usize) -> Vec<f32> {
        (0..len)
            .map(|i| {
                let t = i as f32 / sample_rate;
                0.65 * (TAU * freq * t).sin()
                    + 0.25 * (TAU * 2.0 * freq * t).sin()
                    + 0.10 * (TAU * 3.0 * freq * t).sin()
                    + 0.04 * (TAU * 4.0 * freq * t).sin()
            })
            .collect()
    }

    fn cents_error(detected: f32, expected: f32) -> f32 {
        (1200.0 * (detected / expected).log2()).abs()
    }

    #[test]
    fn detects_5_string_bass_b0_accurately() {
        for &sr in &[44_100.0_f32, 48_000.0, 96_000.0, 192_000.0] {
            let win = recommended_window_size(27.0, sr);
            let buf = synth_guitar_wave(30.8677, sr, win);
            let res = detect_pitch_yin(&buf, sr, YinConfig::default());
            assert!(
                res.frequency > 0.0,
                "failed to detect B0 at {sr} Hz (win={win})"
            );
            let err = cents_error(res.frequency, 30.8677);
            assert!(
                err < 1.5,
                "B0 at {sr} Hz error too large: got {} Hz ({err:.2} cents)",
                res.frequency
            );
        }
    }

    #[test]
    fn detects_harmonic_dominant_bass_b0_without_octave_error() {
        let sr = 48_000.0;
        let b0 = 30.8677_f32;
        let buf: Vec<f32> = (0..8192)
            .map(|i| {
                let t = i as f32 / sr;
                0.10 * (TAU * b0 * t).sin() + 0.60 * (TAU * 2.0 * b0 * t).sin()
            })
            .collect();
        let res = detect_pitch_yin(&buf, sr, YinConfig::default());
        assert!(res.frequency > 0.0, "failed to detect harmonic-dominant B0");
        let err = cents_error(res.frequency, b0);
        assert!(
            err < 2.0,
            "harmonic-dominant B0 octave error: got {} Hz ({err:.2} cents)",
            res.frequency
        );
    }

    #[test]
    fn detects_standard_guitar_and_mandolin_strings_within_1_cent() {
        let sr = 48_000.0;
        let targets = [
            ("E1 Bass", 41.2034_f32),
            ("E2 Guitar", 82.4069),
            ("A2 Guitar", 110.0),
            ("D3 Guitar", 146.8324),
            ("G3 Guitar", 195.9977),
            ("B3 Guitar", 246.9417),
            ("E4 Guitar", 329.6276),
            ("A4 Reference", 440.0),
            ("E5 Mandolin", 659.2551),
            ("E6 Harmonic", 1318.5102),
        ];

        for (label, target) in targets {
            let buf = synth_guitar_wave(target, sr, 4096);
            let res = detect_pitch_yin(&buf, sr, YinConfig::default());
            assert!(res.frequency > 0.0, "{label}: failed to detect");
            let err = cents_error(res.frequency, target);
            assert!(
                err < 1.0,
                "{label}: got {:.3} Hz, expected {:.3} Hz (err {:.3} cents)",
                res.frequency,
                target,
                err
            );
        }
    }

    #[test]
    fn rejects_silence_and_tiny_buffers_safely() {
        let silence = vec![0.0_f32; 4096];
        let res = detect_pitch_yin(&silence, 48_000.0, YinConfig::default());
        assert_eq!(res.frequency, 0.0);

        let tiny = vec![0.5_f32; 64];
        let res2 = detect_pitch_yin(&tiny, 48_000.0, YinConfig::default());
        assert_eq!(res2.frequency, 0.0);
    }

    #[test]
    fn smoother_rejects_single_frame_octave_glitch() {
        let mut sm = PitchSmoother::new();
        for _ in 0..4 {
            sm.push(PitchReading {
                frequency: 82.41,
                confidence: 0.96,
                rms: 0.1,
            });
        }
        let after_glitch = sm.push(PitchReading {
            frequency: 164.82,
            confidence: 0.85,
            rms: 0.1,
        });
        assert!(
            (after_glitch.frequency - 82.41).abs() < 1.0,
            "glitch leaked through smoother: {}",
            after_glitch.frequency
        );
    }
}
