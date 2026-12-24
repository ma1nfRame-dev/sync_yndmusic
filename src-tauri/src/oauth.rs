// --- OAuth через окно Яндекса ---
// Открываем окно с https://oauth.yandex.ru/authorize?response_type=token&client_id=...
// Токен ловим тремя способами одновременно (Яндекс после логина делает редирект на
// oauth.yandex.ru/verification_code#access_token=...):
//   1. on_navigation — перехват URL редиректа до его коммита
//   2. initialization_script — JS внутри окна ставит маркер в document.title
//   3. polling window.url() — резерв

use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const YANDEX_CLIENT_ID: &str = "23cabbbdc6cd418abb4b39c32c41195d";
const AUTH_TIMEOUT_SECS: u64 = 180;
const TITLE_MARKER: &str = "OAUTH_READY";

/// Достаёт access_token и expires_in из строки вида "access_token=...&expires_in=..."
fn parse_token_params(params: &str) -> Option<(String, Option<String>)> {
    let mut access_token = None;
    let mut expires_in = None;
    for pair in params.split('&') {
        let mut kv = pair.splitn(2, '=');
        let k = kv.next().unwrap_or("");
        let v = kv.next().unwrap_or("");
        if k == "access_token" && !v.is_empty() {
            access_token = Some(v.to_string());
        } else if k == "expires_in" && !v.is_empty() {
            expires_in = Some(v.to_string());
        }
    }
    access_token.map(|t| (t, expires_in))
}

fn extract_from_fragment(fragment: &str) -> Option<(String, Option<String>)> {
    if fragment.contains("access_token=") {
        parse_token_params(fragment)
    } else {
        None
    }
}

pub async fn run_oauth_login(app: AppHandle) -> Value {
    let auth_url = format!(
        "https://oauth.yandex.ru/authorize?response_type=token&client_id={}",
        YANDEX_CLIENT_ID
    );
    let url: url::Url = match auth_url.parse() {
        Ok(u) => u,
        Err(e) => {
            return json!({ "success": false, "error": format!("Некорректный URL: {}", e) })
        }
    };

    // если окно уже открыто — закрываем старое
    if let Some(existing) = app.get_webview_window("oauth") {
        let _ = existing.close();
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }

    // 1) ловим через on_navigation (URL редиректа приходит с фрагментом)
    let nav_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let nav_slot_for_nav = nav_slot.clone();

    let marker_script = format!(
        r#"(function(){{
            setInterval(function(){{
                try {{
                    var h = location.hash || '';
                    if (h.indexOf('access_token=') !== -1 && document.title.indexOf('{marker}') === -1) {{
                        document.title = '{marker} ' + h;
                    }}
                }} catch (e) {{}}
            }}, 300);
        }})();"#,
        marker = TITLE_MARKER
    );

    let builder = WebviewWindowBuilder::new(&app, "oauth", WebviewUrl::External(url))
        .title("Вход через Яндекс")
        .inner_size(800.0, 700.0)
        .resizable(true)
        .center()
        .initialization_script(&marker_script)
        .on_navigation(move |nav_url| {
            if let Some(fragment) = nav_url.fragment() {
                if let Some((token, _)) = extract_from_fragment(fragment) {
                    let mut slot = nav_slot_for_nav.lock().unwrap();
                    if slot.is_none() {
                        *slot = Some(token);
                    }
                    // блокируем показ страницы verification_code
                    return false;
                }
            }
            true
        });

    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            return json!({ "success": false, "error": format!("Не удалось открыть окно: {}", e) })
        }
    };

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(AUTH_TIMEOUT_SECS);

    loop {
        if std::time::Instant::now() >= deadline {
            let _ = window.close();
            return json!({ "success": false, "error": "Время ожидания авторизации истекло" });
        }

        tokio::time::sleep(std::time::Duration::from_millis(400)).await;

        // способ 1: on_navigation уже поймал токен
        let from_nav = nav_slot.lock().unwrap().take();
        if let Some(token) = from_nav {
            println!("✅ OAuth токен получен (on_navigation)");
            let _ = window.close();
            return json!({ "success": true, "accessToken": token, "expiresIn": Value::Null });
        }

        // окно закрыли руками?
        if app.get_webview_window("oauth").is_none() {
            return json!({ "success": false, "error": "Окно авторизации закрыто" });
        }

        // способ 2: маркер в title (инициализационный скрипт)
        if let Ok(title) = window.title() {
            if let Some(rest) = title.strip_prefix(TITLE_MARKER) {
                if let Some((token, expires)) = parse_token_params(rest.trim()) {
                    println!("✅ OAuth токен получен (title marker)");
                    let _ = window.close();
                    return json!({
                        "success": true,
                        "accessToken": token,
                        "expiresIn": expires
                    });
                }
            }
        }

        // способ 3: polling URL
        if let Ok(current) = window.url() {
            if let Some(fragment) = current.fragment() {
                if let Some((token, expires)) = extract_from_fragment(fragment) {
                    println!("✅ OAuth токен получен (url polling)");
                    let _ = window.close();
                    return json!({
                        "success": true,
                        "accessToken": token,
                        "expiresIn": expires
                    });
                }
            }
        }
    }
}
