#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod oauth;
mod settings;
mod ym;

use serde_json::{json, Value};
use settings::Settings;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, WindowEvent};
use ym::YmClient;

pub struct AppState {
    pub app_data: PathBuf,
    pub settings: RwLock<Settings>,
    pub client: Mutex<Option<Arc<YmClient>>>,
    pub liked_cache: Mutex<Option<Value>>,
    pub liked_ids: Mutex<Option<std::collections::HashSet<String>>>,
    pub log_file: PathBuf,
}

impl AppState {
    /// Ленивая инициализация клиента API (аналог getApi() в Electron-версии)
    fn client(&self) -> Result<Arc<YmClient>, String> {
        let mut guard = self.client.lock().unwrap();
        if let Some(c) = &*guard {
            return Ok(c.clone());
        }
        let (token, uid_raw) = {
            let s = self.settings.read().unwrap();
            (s.ym_token.trim().to_string(), s.ym_uid.trim().to_string())
        };
        if token.is_empty() || uid_raw.is_empty() {
            return Err("Токен Яндекс.Музыки не настроен. Открой ⚙️ Настройки и введи токен и UID, либо авторизуйся через Яндекс.".into());
        }
        let uid: i64 = uid_raw.parse().unwrap_or(0);
        let client = Arc::new(YmClient::new(token, uid)?);
        *guard = Some(client.clone());
        Ok(client)
    }

    fn invalidate(&self) {
        *self.client.lock().unwrap() = None;
        *self.liked_cache.lock().unwrap() = None;
        *self.liked_ids.lock().unwrap() = None;
    }

    fn persist_settings(&self) -> Result<(), String> {
        let snapshot = self.settings.read().unwrap().clone();
        settings::save(&self.app_data, &snapshot)
    }
}

fn append_log(path: &PathBuf, line: &str) {
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = f.write_all(line.as_bytes());
        let _ = f.write_all(b"\n");
    }
}

fn str_field(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string()
}

// --- Логирование ---

#[tauri::command]
fn log_write(state: State<'_, AppState>, entry: Value) {
    if let Ok(line) = serde_json::to_string(&entry) {
        append_log(&state.log_file, &line);
    }
}

#[tauri::command]
fn log_path(state: State<'_, AppState>) -> String {
    state.log_file.display().to_string()
}

#[tauri::command]
fn log_open(state: State<'_, AppState>) -> String {
    let path = state.log_file.display().to_string();
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("explorer")
            .arg(format!("/select,{}", path))
            .spawn();
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(parent) = state.log_file.parent() {
            let _ = Command::new("xdg-open").arg(parent).spawn();
        }
    }
    path
}

// --- Настройки ---

#[tauri::command]
fn settings_load(state: State<'_, AppState>) -> Value {
    let s = state.settings.read().unwrap().clone();
    json!({
        "ymToken": s.ym_token,
        "ymUid": s.ym_uid,
        "signalingUrl": s.signaling_url,
        "roomName": s.room_name,
        "roomMode": s.room_mode,
        "searchMode": s.search_mode
    })
}

#[tauri::command]
fn settings_save(state: State<'_, AppState>, config: Value) -> Value {
    {
        let mut s = state.settings.write().unwrap();
        s.ym_token = str_field(&config, "ymToken");
        s.ym_uid = str_field(&config, "ymUid");
        let url = str_field(&config, "signalingUrl");
        s.signaling_url = if url.is_empty() { "ws://localhost:8080".into() } else { url };
        let room = str_field(&config, "roomName");
        s.room_name = if room.is_empty() { "test-room-1".into() } else { room };
        let mode = str_field(&config, "roomMode");
        s.room_mode = if mode == "equal" { "equal".into() } else { "host".into() };
        let smode = str_field(&config, "searchMode");
        s.search_mode = if smode.is_empty() { "artist".into() } else { smode };
    }
    match state.persist_settings() {
        Ok(()) => {
            state.invalidate();
            println!("✅ Настройки сохранены");
            json!({ "success": true })
        }
        Err(e) => json!({ "success": false, "error": e }),
    }
}

// --- Поиск и аудио ---

#[tauri::command]
async fn search_tracks(
    state: State<'_, AppState>,
    query: String,
    mode: String,
) -> Result<Vec<Value>, String> {
    let client = state.client()?;
    client.search_tracks(&query, &mode).await
}

#[tauri::command]
async fn get_audio_url(state: State<'_, AppState>, track_id: Value) -> Result<String, String> {
    let id = ym::value_id_to_string(&track_id);
    if id.is_empty() {
        return Err("Пустой ID трека".into());
    }
    let client = state.client()?;
    let url = client.get_audio_url(&id).await?;
    println!("🎵 URL получен для трека {}", id);
    Ok(url)
}

// --- Поиск v2 (как в Яндекс Музыке) ---

#[tauri::command]
async fn search_all(state: State<'_, AppState>, query: String) -> Result<Value, String> {
    let client = state.client()?;
    client.search_all(&query).await
}

#[tauri::command]
async fn get_artist_tracks(
    state: State<'_, AppState>,
    artist_id: Value,
    page: i64,
    page_size: i64,
) -> Result<Value, String> {
    // artistId приходит и строкой, и числом — приводим сами
    let id_str = ym::value_id_to_string(&artist_id);
    let id: i64 = id_str
        .parse()
        .map_err(|_| format!("Некорректный artistId: {}", id_str))?;
    if id <= 0 {
        return Err("Пустой artistId".into());
    }
    let page = if page < 0 { 0 } else { page as usize };
    let page_size = if page_size <= 0 { 20 } else { page_size as usize };
    let client = state.client()?;
    let (tracks, has_more) = client.get_artist_tracks(id, page, page_size).await?;
    Ok(json!({ "tracks": tracks, "hasMore": has_more }))
}

// --- Тексты ---

#[tauri::command]
async fn get_track_lyrics(state: State<'_, AppState>, track_id: Value) -> Result<Value, ()> {
    let id = ym::value_id_to_string(&track_id);
    if id.is_empty() {
        return Ok(json!({ "available": false, "synced": false }));
    }
    let client = match state.client() {
        Ok(c) => c,
        Err(_) => return Ok(json!({ "available": false, "synced": false })),
    };

    // 1. LRC (синхронизированный текст)
    match client.get_lyrics_formatted(&id, "LRC").await {
        Ok((text, writers)) => {
            println!("🎤 LRC получен для трека {}", id);
            return Ok(json!({
                "available": true,
                "synced": true,
                "format": "lrc",
                "text": text,
                "writers": writers
            }));
        }
        Err(e) => println!("  ℹ️ LRC не найден для {}: {}", id, e),
    }

    // 2. Обычный TEXT
    match client.get_lyrics_formatted(&id, "TEXT").await {
        Ok((text, writers)) => {
            println!("🎤 TEXT получен для трека {}", id);
            return Ok(json!({
                "available": true,
                "synced": false,
                "format": "text",
                "text": text,
                "writers": writers
            }));
        }
        Err(e) => println!("  ℹ️ TEXT не найден для {}: {}", id, e),
    }

    // 3. Supplement
    if let Ok(text) = client.get_lyrics_supplement(&id).await {
        println!("🎤 Текст получен из supplement для трека {}", id);
        return Ok(json!({
            "available": true,
            "synced": false,
            "format": "text",
            "text": text
        }));
    }

    Ok(json!({ "available": false, "synced": false }))
}

// --- Волна ---

#[tauri::command]
async fn radio_start(state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client()?;
    let (session_id, tracks) = client.radio_start().await?;
    Ok(json!({ "sessionId": session_id, "tracks": tracks }))
}

#[tauri::command]
async fn radio_next(
    state: State<'_, AppState>,
    session_id: String,
    exclude_ids: Vec<String>,
) -> Result<Vec<Value>, String> {
    let client = state.client()?;
    client.radio_next(&session_id, &exclude_ids).await
}

#[tauri::command]
async fn radio_feedback(
    state: State<'_, AppState>,
    session_id: String,
    r#type: String,
    track_id: Value,
) -> Result<Value, String> {
    let sid = session_id.trim().to_string();
    let tid = ym::value_id_to_string(&track_id);
    if sid.is_empty() || r#type.is_empty() || tid.is_empty() {
        return Ok(json!({ "success": false, "reason": "bad-args" }));
    }
    let client = state.client()?;
    Ok(client.radio_feedback(&sid, &r#type, &tid).await)
}

// --- Избранное ---

#[tauri::command]
async fn get_liked_tracks(
    app: AppHandle,
    state: State<'_, AppState>,
    opts: Option<Value>,
) -> Result<Value, String> {
    let force = opts
        .as_ref()
        .and_then(|o| o.get("force"))
        .and_then(|f| f.as_bool())
        .unwrap_or(false);

    if !force {
        if let Some(cache) = state.liked_cache.lock().unwrap().clone() {
            println!("❤️ Отдаём из кэша");
            return Ok(cache);
        }
    }

    let client = state.client()?;
    let progress = |loaded: usize, total: usize| {
        let _ = app.emit(
            "liked-progress",
            json!({ "loaded": loaded.min(total), "total": total }),
        );
    };

    let (tracks, total_liked, truncated, elapsed_ms) =
        client.get_liked_tracks(&progress).await?;

    let value = json!({
        "tracks": tracks,
        "totalLiked": total_liked,
        "truncated": truncated,
        "elapsedMs": elapsed_ms
    });
    *state.liked_cache.lock().unwrap() = Some(value.clone());
    Ok(value)
}

#[tauri::command]
async fn get_liked_ids(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let client = state.client()?;
    let (ids, _total) = client.get_liked_ids().await?;
    *state.liked_ids.lock().unwrap() = Some(ids.iter().cloned().collect());
    Ok(ids)
}

#[tauri::command]
async fn like_track(state: State<'_, AppState>, track_id: Value) -> Result<Value, String> {
    let id = ym::value_id_to_string(&track_id);
    if id.is_empty() {
        return Err("Пустой ID трека".into());
    }
    let client = state.client()?;
    client.like_track(&id).await?;
    if let Some(set) = &mut *state.liked_ids.lock().unwrap() {
        set.insert(id);
    }
    *state.liked_cache.lock().unwrap() = None;
    Ok(json!({ "success": true }))
}

#[tauri::command]
async fn unlike_track(state: State<'_, AppState>, track_id: Value) -> Result<Value, String> {
    let id = ym::value_id_to_string(&track_id);
    if id.is_empty() {
        return Err("Пустой ID трека".into());
    }
    let client = state.client()?;
    client.unlike_track(&id).await?;
    if let Some(set) = &mut *state.liked_ids.lock().unwrap() {
        set.remove(&id);
    }
    *state.liked_cache.lock().unwrap() = None;
    Ok(json!({ "success": true }))
}

// --- OAuth ---

#[tauri::command]
async fn oauth_login(app: AppHandle, state: State<'_, AppState>) -> Result<Value, ()> {
    let result = oauth::run_oauth_login(app).await;
    if result.get("success").and_then(|s| s.as_bool()) == Some(true) {
        if let Some(token) = result.get("accessToken").and_then(|t| t.as_str()) {
            let token = token.to_string();

            // Автоматически определяем UID по токену (/account/status)
            let mut resolved_uid: i64 = 0;
            match YmClient::new(token.clone(), 0) {
                Ok(tmp) => {
                    resolved_uid = tmp.resolve_real_uid().await;
                    if resolved_uid > 0 {
                        println!("✅ OAuth: UID определён автоматически: {}", resolved_uid);
                    } else {
                        println!("⚠️ OAuth: UID не удалось определить, введи вручную в настройках");
                    }
                }
                Err(e) => println!("⚠️ OAuth: клиент для определения UID не создался: {}", e),
            }

            {
                let mut s = state.settings.write().unwrap();
                s.ym_token = token;
                if resolved_uid > 0 {
                    s.ym_uid = resolved_uid.to_string();
                }
            }
            if state.persist_settings().is_ok() {
                println!("✅ OAuth токен и UID сохранены в настройки");
            }
            state.invalidate();

            let mut out = result;
            if resolved_uid > 0 {
                out["uid"] = json!(resolved_uid);
            }
            return Ok(out);
        }
    }
    Ok(result)
}

// --- Управление окном (кастомный titlebar) ---

#[tauri::command]
fn window_minimize(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn window_close(window: WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
fn window_is_maximized(window: WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false)
}

#[tauri::command]
fn window_toggle_maximize(window: WebviewWindow) -> bool {
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
    window.is_maximized().unwrap_or(false)
}

// --- Точка входа ---

fn main() {
    tauri::Builder::default()
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::Resized(_) = event {
                    let maximized = window.is_maximized().unwrap_or(false);
                    let _ = window.emit("window-maximized-changed", maximized);
                }
            }
        })
        .setup(|app| {
            let app_data = app
                .path()
                .app_data_dir()
                .expect("Не удалось определить папку данных приложения");
            fs::create_dir_all(&app_data).ok();

            let log_dir = app_data.join("logs");
            fs::create_dir_all(&log_dir).ok();
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let log_file = log_dir.join(format!("sync-{}-{}.jsonl", ts, std::process::id()));
            println!("📝 Лог пишется в: {}", log_file.display());

            let st = settings::load(&app_data);

            app.manage(AppState {
                app_data,
                settings: RwLock::new(st),
                client: Mutex::new(None),
                liked_cache: Mutex::new(None),
                liked_ids: Mutex::new(None),
                log_file,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            log_write,
            log_path,
            log_open,
            settings_load,
            settings_save,
            search_tracks,
            search_all,
            get_artist_tracks,
            get_audio_url,
            get_track_lyrics,
            radio_start,
            radio_next,
            radio_feedback,
            get_liked_tracks,
            get_liked_ids,
            like_track,
            unlike_track,
            oauth_login,
            window_minimize,
            window_close,
            window_is_maximized,
            window_toggle_maximize
        ])
        .run(tauri::generate_context!())
        .expect("Ошибка при запуске приложения");
}
