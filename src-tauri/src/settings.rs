// --- Настройки приложения ---
// Хранятся в JSON рядом с данными приложения (app_data_dir).
// Формат полностью совместим со старым Electron-приложением:
// { ymToken, ymUid, signalingUrl, roomName, searchMode }

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub ym_token: String,
    pub ym_uid: String,
    pub signaling_url: String,
    pub room_name: String,
    pub room_mode: String,
    pub search_mode: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            ym_token: String::new(),
            ym_uid: String::new(),
            signaling_url: "ws://localhost:8080".into(),
            room_name: "test-room-1".into(),
            room_mode: "host".into(),
            search_mode: "artist".into(),
        }
    }
}

impl Settings {
    pub fn has_credentials(&self) -> bool {
        let token = self.ym_token.trim();
        let uid = self.ym_uid.trim();
        !token.is_empty() && !uid.is_empty()
    }
}

/// Новый путь настроек (Tauri): %APPDATA%/<identifier>/sync-settings.json
pub fn settings_path(app_data: &Path) -> PathBuf {
    app_data.join("sync-settings.json")
}

/// Легаси-путь от Electron-версии: %APPDATA%/sync_yndmusic/sync-settings.json
fn legacy_settings_path() -> Option<PathBuf> {
    let base = dirs_home()?.join("sync_yndmusic");
    let p = base.join("sync-settings.json");
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

fn dirs_home() -> Option<PathBuf> {
    // %APPDATA% (Roaming) — как app.getPath('userData') в Electron по умолчанию
    std::env::var_os("APPDATA").map(std::path::PathBuf::from)
}

pub fn load(app_data: &Path) -> Settings {
    let new_path = settings_path(app_data);
    let raw = fs::read_to_string(&new_path)
        .ok()
        .or_else(|| legacy_settings_path().and_then(|p| fs::read_to_string(p).ok()));

    match raw {
        Some(text) => match serde_json::from_str::<Settings>(&text) {
            Ok(mut s) => {
                // миграция: старый файл мог содержать пустые значения по умолчанию
                if s.signaling_url.is_empty() {
                    s.signaling_url = Settings::default().signaling_url;
                }
                if s.room_name.is_empty() {
                    s.room_name = Settings::default().room_name;
                }
                if s.search_mode.is_empty() {
                    s.search_mode = Settings::default().search_mode;
                }
                if s.room_mode != "equal" {
                    s.room_mode = "host".into();
                }
                s
            }
            Err(e) => {
                println!("⚠️ Не смог разобрать настройки ({}), использую пустые", e);
                Settings::default()
            }
        },
        None => Settings::default(),
    }
}

pub fn save(app_data: &Path, settings: &Settings) -> Result<(), String> {
    let path = settings_path(app_data);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    fs::write(&path, text).map_err(|e| e.to_string())
}
