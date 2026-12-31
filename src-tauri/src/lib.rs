pub mod audio;
pub mod dsp;
pub mod synth;

use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};

use audio::{AudioInputDevice, TunerRuntime};
use dsp::YinConfig;
use synth::{AudioOutputEngine, MetronomeConfig};

struct AppState {
    tuner: Arc<Mutex<Option<TunerRuntime>>>,
    output: Arc<Mutex<Option<AudioOutputEngine>>>,
}

fn ensure_output(
    app: &AppHandle,
    slot: &Arc<Mutex<Option<AudioOutputEngine>>>,
) -> Result<(), String> {
    {
        let guard = slot
            .lock()
            .map_err(|_| "Audio output lock poisoned".to_string())?;
        if guard.is_some() {
            return Ok(());
        }
    }
    let engine = AudioOutputEngine::start(app.clone())?;
    let mut guard = slot
        .lock()
        .map_err(|_| "Audio output lock poisoned".to_string())?;
    if guard.is_none() {
        *guard = Some(engine);
    }
    Ok(())
}

#[tauri::command]
async fn list_audio_devices() -> Result<Vec<AudioInputDevice>, String> {
    tauri::async_runtime::spawn_blocking(audio::list_input_devices)
        .await
        .map_err(|e| format!("Audio device task failed: {e}"))?
}

#[tauri::command]
async fn start_tuner(
    app: AppHandle,
    state: State<'_, AppState>,
    device_name: Option<String>,
    min_freq: Option<f32>,
    max_freq: Option<f32>,
) -> Result<(), String> {
    let tuner_slot = Arc::clone(&state.tuner);

    tauri::async_runtime::spawn_blocking(move || {
        let previous = {
            let mut guard = tuner_slot
                .lock()
                .map_err(|_| "Audio state lock poisoned".to_string())?;
            guard.take()
        };
        if let Some(mut existing) = previous {
            existing.stop();
        }

        let mut cfg = YinConfig::default();
        if let Some(min_f) = min_freq {
            cfg.min_freq = min_f.clamp(24.0, 1000.0);
        }
        if let Some(max_f) = max_freq {
            cfg.max_freq = max_f.clamp(cfg.min_freq + 20.0, 3000.0);
        }

        let runtime = TunerRuntime::start(app, device_name, cfg)?;

        let mut guard = tuner_slot
            .lock()
            .map_err(|_| "Audio state lock poisoned".to_string())?;
        if let Some(mut raced) = guard.replace(runtime) {
            drop(guard);
            raced.stop();
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Audio startup task failed: {e}"))?
}

#[tauri::command]
fn set_tuner_range(
    state: State<'_, AppState>,
    min_freq: f32,
    max_freq: f32,
) -> Result<(), String> {
    let guard = state
        .tuner
        .lock()
        .map_err(|_| "Audio state lock poisoned".to_string())?;
    if let Some(ref runtime) = *guard {
        runtime.update_range(min_freq, max_freq);
    }
    Ok(())
}

#[tauri::command]
async fn stop_tuner(state: State<'_, AppState>) -> Result<(), String> {
    let tuner_slot = Arc::clone(&state.tuner);

    tauri::async_runtime::spawn_blocking(move || {
        let existing = {
            let mut guard = tuner_slot
                .lock()
                .map_err(|_| "Audio state lock poisoned".to_string())?;
            guard.take()
        };
        if let Some(mut runtime) = existing {
            runtime.stop();
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Audio stop task failed: {e}"))?
}

#[tauri::command]
async fn play_pluck(
    app: AppHandle,
    state: State<'_, AppState>,
    freq: f32,
    duration_sec: Option<f32>,
    gain: Option<f32>,
) -> Result<(), String> {
    let out_slot = Arc::clone(&state.output);
    tauri::async_runtime::spawn_blocking(move || {
        ensure_output(&app, &out_slot)?;
        let guard = out_slot
            .lock()
            .map_err(|_| "Audio output lock poisoned".to_string())?;
        if let Some(ref engine) = *guard {
            engine.play_pluck(freq, duration_sec.unwrap_or(1.5), gain.unwrap_or(0.28));
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Pluck task failed: {e}"))?
}

#[tauri::command]
async fn play_chord(
    app: AppHandle,
    state: State<'_, AppState>,
    frequencies: Vec<f32>,
    duration_sec: Option<f32>,
) -> Result<(), String> {
    let out_slot = Arc::clone(&state.output);
    tauri::async_runtime::spawn_blocking(move || {
        ensure_output(&app, &out_slot)?;
        let guard = out_slot
            .lock()
            .map_err(|_| "Audio output lock poisoned".to_string())?;
        if let Some(ref engine) = *guard {
            engine.play_chord(&frequencies, duration_sec.unwrap_or(1.8));
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Chord task failed: {e}"))?
}

#[tauri::command]
async fn start_metronome(
    app: AppHandle,
    state: State<'_, AppState>,
    config: MetronomeConfig,
) -> Result<(), String> {
    let out_slot = Arc::clone(&state.output);
    tauri::async_runtime::spawn_blocking(move || {
        ensure_output(&app, &out_slot)?;
        let guard = out_slot
            .lock()
            .map_err(|_| "Audio output lock poisoned".to_string())?;
        if let Some(ref engine) = *guard {
            engine.start_metronome(config);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Metronome start failed: {e}"))?
}

#[tauri::command]
fn configure_metronome(state: State<'_, AppState>, config: MetronomeConfig) -> Result<(), String> {
    let guard = state
        .output
        .lock()
        .map_err(|_| "Audio output lock poisoned".to_string())?;
    if let Some(ref engine) = *guard {
        engine.configure_metronome(config);
    }
    Ok(())
}

#[tauri::command]
fn stop_metronome(state: State<'_, AppState>) -> Result<(), String> {
    let guard = state
        .output
        .lock()
        .map_err(|_| "Audio output lock poisoned".to_string())?;
    if let Some(ref engine) = *guard {
        engine.stop_metronome();
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            tuner: Arc::new(Mutex::new(None)),
            output: Arc::new(Mutex::new(None)),
        })
        .invoke_handler(tauri::generate_handler![
            list_audio_devices,
            start_tuner,
            set_tuner_range,
            stop_tuner,
            play_pluck,
            play_chord,
            start_metronome,
            configure_metronome,
            stop_metronome
        ])
        .run(tauri::generate_context!())
        .expect("error while running Guitar Shark");
}
