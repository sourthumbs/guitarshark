pub mod audio;
pub mod dsp;

use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};

use audio::{AudioInputDevice, TunerRuntime};
use dsp::YinConfig;

struct AppState {
    tuner: Arc<Mutex<Option<TunerRuntime>>>,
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
        // Take any existing stream out of the mutex before stopping so the lock is never held across teardown.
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            tuner: Arc::new(Mutex::new(None)),
        })
        .invoke_handler(tauri::generate_handler![
            list_audio_devices,
            start_tuner,
            set_tuner_range,
            stop_tuner
        ])
        .run(tauri::generate_context!())
        .expect("error while running Guitar Shark");
}
