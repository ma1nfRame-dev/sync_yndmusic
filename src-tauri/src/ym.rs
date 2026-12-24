// --- Клиент API Яндекс.Музыки (порт логики yamd2 + WrappedYMApi на Rust) ---
//
// Эндпоинты и алгоритмы повторяют поведение JS-библиотек из Electron-версии:
//   * /search                       — поиск (type=track|artist, pageSize)
//   * /artists/{id}/tracks          — треки артиста (page, pageSize)
//   * POST /tracks                  — батч треков по ids (trackIds=1,2,3)
//   * /tracks/{id}/lyrics?format=   — LRC/TEXT, отдаёт downloadUrl
//   * /tracks/{id}/supplement       — обычный текст (fullLyrics)
//   * POST /rotor/session/new       — сессия Волны (seeds, includeTracksInResponse)
//   * POST /rotor/session/{id}/tracks      — следующая порция
//   * POST /rotor/session/{id}/feedback    — feedback (trackStarted/skip/...)
//   * /users/{uid}/likes/tracks     — лайки; add-multiple/remove с form trackIds
//   * /get-file-info                — прямая ссылка (HMAC-подпись, как в yamd2)
//   * fallback: XML download-info + md5 (createTrackDirectLink)

use base64::Engine as _;
use hmac::{Hmac, Mac};
use md5::{Digest, Md5};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const API_BASE: &str = "https://api.music.yandex.net";
const SIGN_KEY: &str = "kzqU4XhfCaY6B6JTHODeq5";
const DIRECT_LINK_SALT: &str = "XGRlBW9FXlekgbPrRHuSiA";
const DESKTOP_UA: &str = "YandexMusicDesktopAppWindows/5.23.2";
const LIKED_BATCH_SIZE: usize = 100;
// грузим ВСЁ избранное: после починки батчей (form trackIds) это ~150мс на 100 треков

pub struct YmClient {
    http: reqwest::Client,
    pub token: String,
    pub uid: i64,
    server_offset: Mutex<Option<(i64, Instant)>>,
    /// последний batchId каждой rotor-сессии: sessionId -> batchId
    session_batches: Mutex<HashMap<String, String>>,
}

/// id трека из JSON-значения без кавычек (Value::to_string даёт "123" со кавычками!)
pub fn value_id_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

pub fn track_id_string(t: &Value) -> String {
    t.get("id")
        .or_else(|| t.get("realId"))
        .map(value_id_to_string)
        .unwrap_or_default()
}

fn now_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn unwrap_result(v: Value) -> Result<Value, String> {
    if let Some(obj) = v.as_object() {
        if let Some(err) = obj.get("error") {
            let msg = err
                .get("message")
                .and_then(|m| m.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| err.to_string());
            return Err(format!("API error: {}", msg));
        }
        if let Some(res) = obj.get("result") {
            return Ok(res.clone());
        }
    }
    Err("Некорректный ответ API (нет поля result)".into())
}

pub fn wrap_binding_error(msg: &str) -> String {
    if msg.contains("ownerOtherwiseUserBindingError") {
        return "UID не совпадает с владельцем токена. Проверь ⚙️ Настройки — там не должно быть \"1\" или другой заглушки.".into();
    }
    msg.to_string()
}

impl YmClient {
    pub fn new(token: String, uid: i64) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            http,
            token,
            uid,
            server_offset: Mutex::new(None),
            session_batches: Mutex::new(HashMap::new()),
        })
    }

    fn auth_header(&self) -> String {
        format!("OAuth {}", self.token)
    }

    async fn get_json(&self, path_and_query: &str, with_ua: bool) -> Result<Value, String> {
        let url = format!("{}{}", API_BASE, path_and_query);
        let mut req = self
            .http
            .get(&url)
            .header("Authorization", self.auth_header());
        if with_ua {
            req = req.header("User-Agent", DESKTOP_UA);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        let body: Value = resp.json().await.map_err(|e| format!("{}: {}", status, e))?;
        unwrap_result(body)
    }

    async fn post_json(&self, path: &str, body: &Value) -> Result<Value, String> {
        let url = format!("{}{}", API_BASE, path);
        let resp = self
            .http
            .post(&url)
            .header("Authorization", self.auth_header())
            .json(body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|e| format!("HTTP {}: {}", status, e))?;
        unwrap_result(parsed)
    }

    async fn post_form(&self, path: &str, form: &str) -> Result<Value, String> {
        let url = format!("{}{}", API_BASE, path);
        let resp = self
            .http
            .post(&url)
            .header("Authorization", self.auth_header())
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(form.to_string())
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if text.trim().is_empty() {
            return Ok(json!({}));
        }
        match serde_json::from_str::<Value>(&text) {
            Ok(v) => unwrap_result(v),
            Err(_) => {
                if status.is_success() {
                    Ok(json!({}))
                } else {
                    Err(format!("HTTP {}", status))
                }
            }
        }
    }

    /// Оффсет часов сервера Яндекса (из Date-заголовка), кэш 5 минут.
    async fn server_time_offset(&self) -> i64 {
        {
            let cache = self.server_offset.lock().unwrap();
            if let Some((offset, at)) = *cache {
                if at.elapsed() < Duration::from_secs(300) {
                    return offset;
                }
            }
        }
        let fetch = || async {
            let resp = self
                .http
                .get(API_BASE)
                .timeout(Duration::from_secs(4))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let date = resp
                .headers()
                .get("date")
                .and_then(|d| d.to_str().ok())
                .ok_or("Date header missing")?
                .to_string();
            // RFC 2822 date, например: Wed, 23 Dec 2026 12:00:00 GMT
            let server = httpdate_to_epoch(&date).ok_or("bad date")?;
            Ok::<i64, String>(server - now_epoch_secs())
        };
        let offset = fetch().await.unwrap_or(0);
        *self.server_offset.lock().unwrap() = Some((offset, Instant::now()));
        offset
    }

    /// Подпись трека: base64(HMAC-SHA256(key, ts+trackId+quality+codecs+transports)), без '='
    fn track_signature(
        &self,
        ts: i64,
        track_id: &str,
        quality: &str,
        codecs: &str,
        transports: &str,
    ) -> String {
        let msg = format!("{}{}{}{}{}", ts, track_id, quality, codecs, transports)
            .replace(',', "");
        let mut mac = Hmac::<Sha256>::new_from_slice(SIGN_KEY.as_bytes())
            .expect("hmac key");
        mac.update(msg.as_bytes());
        let out = mac.finalize().into_bytes();
        base64::engine::general_purpose::STANDARD
            .encode(out)
            .trim_end_matches('=')
            .to_string()
    }

    // --- Прямая ссылка на аудио ---

    pub async fn get_audio_url(&self, track_id: &str) -> Result<String, String> {
        // После rotor-сессии файл первого трека иногда «дозревает»: /get-file-info
        // отвечает 200, но downloadInfo без url. Ретраим с паузой, в конце — XML-fallback.
        let mut last_err = String::new();
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(700)).await;
            }
            match self.get_audio_url_once(track_id).await {
                Ok(url) => return Ok(url),
                Err(e) => {
                    last_err = e;
                    println!(
                        "🎵 get-audio-url: попытка {} для {} не удалась: {}",
                        attempt + 1,
                        track_id,
                        last_err
                    );
                }
            }
        }
        println!("⚠️ get-file-info не сработал после 3 попыток, fallback на XML direct-link");
        self.get_audio_url_xml_fallback(track_id).await
    }

    async fn get_audio_url_once(&self, track_id: &str) -> Result<String, String> {
        // Новый /get-file-info (как WrappedYMApi.getDownloadInfo, codec mp3 → transport raw)
        let offset = self.server_time_offset().await;
        let ts = now_epoch_secs() + offset;
        let quality = "lossless";
        let codecs = "mp3";
        let transports = "raw";
        let sign = self.track_signature(ts, track_id, quality, codecs, transports);
        let path = format!(
            "/get-file-info?ts={}&trackId={}&quality={}&codecs={}&transports={}&sign={}",
            ts, track_id, quality, codecs, transports, sign
        );
        match self.get_json(&path, true).await {
            Ok(result) => {
                if let Some(info) = result.get("downloadInfo") {
                    let url = info
                        .get("url")
                        .and_then(|u| u.as_str())
                        .or_else(|| {
                            info.get("urls")
                                .and_then(|u| u.as_array())
                                .and_then(|a| a.first())
                                .and_then(|u| u.as_str())
                        });
                    if let Some(url) = url {
                        return Ok(url.to_string());
                    }
                }
                Err("downloadInfo не содержит url".into())
            }
            Err(e) => Err(e),
        }
    }

    /// Вариант 2 (fallback): XML download-info + md5, как ApiContext.createTrackDirectLink
    async fn get_audio_url_xml_fallback(&self, track_id: &str) -> Result<String, String> {
        // нужен albumId
        let track = self.get_single_track(track_id).await?;
        let album_id = track
            .get("albums")
            .and_then(|a| a.as_array())
            .and_then(|a| a.first())
            .and_then(|a| a.get("id"))
            .and_then(|v| v.as_i64())
            .ok_or("У трека нет album id")?;

        let url = format!(
            "https://music.yandex.ru/download-info/{}/{}",
            album_id, track_id
        );
        let resp = self
            .http
            .get(&url)
            .header("Authorization", self.auth_header())
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let xml = resp.text().await.map_err(|e| e.to_string())?;

        let grab = |tag: &str| -> Option<String> {
            let open = format!("<{}>", tag);
            let close = format!("</{}>", tag);
            let start = xml.find(&open)? + open.len();
            let end = xml[start..].find(&close)? + start;
            Some(xml[start..end].to_string())
        };

        let host = grab("host").ok_or("XML: нет host")?;
        let path = grab("path").ok_or("XML: нет path")?;
        let ts_v = grab("ts").ok_or("XML: нет ts")?;
        let s_v = grab("s").ok_or("XML: нет s")?;

        let path = path.replace("&amp;", "&");
        let mut h = Md5::new();
        h.update(format!("{}{}{}", DIRECT_LINK_SALT, &path[1..], s_v));
        let digest = hex::encode(h.finalize());

        Ok(format!("https://{}/get-mp3/{}/{}{}", host, digest, ts_v, path))
    }

    // --- Треки ---

    pub async fn get_single_track(&self, track_id: &str) -> Result<Value, String> {
        let result = self
            .get_json(&format!("/tracks/{}", track_id), false)
            .await?;
        result
            .as_array()
            .and_then(|a| a.first().cloned())
            .ok_or_else(|| format!("Трек {} не найден", track_id))
    }

    pub async fn get_tracks_batch(&self, ids: &[String]) -> Result<Vec<Value>, String> {
        // ВАЖНО: /tracks принимает trackIds ТОЛЬКО как form-urlencoded.
        // JSON-тело даёт HTTP 400 "trackIds: Parameter value is not set" (проверено тестом),
        // из-за чего каждый батч «падал» и включался медленный поштучный fallback.
        let result = self
            .post_form("/tracks", &format!("trackIds={}", ids.join(",")))
            .await?;
        Ok(result.as_array().cloned().unwrap_or_default())
    }

    // --- Поиск ---

    pub async fn search_tracks(&self, query: &str, mode: &str) -> Result<Vec<Value>, String> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(vec![]);
        }
        println!("🔍 Поиск: \"{}\" (режим: {})", q, mode);

        let q_enc = urlencoding_lite(q);
        let raw_tracks = self
            .get_json(
                &format!(
                    "/search?type=track&text={}&page=0&nocorrect=false",
                    q_enc
                ),
                false,
            )
            .await?;
        let mut raw = raw_tracks
            .get("tracks")
            .and_then(|t| t.get("results"))
            .and_then(|r| r.as_array())
            .cloned()
            .unwrap_or_default();

        if mode != "artist" {
            let tracks: Vec<Value> = raw
                .iter()
                .filter(|t| t.get("available").and_then(|a| a.as_bool()) != Some(false))
                .take(15)
                .map(normalize_track)
                .collect();
            println!("  → треков по названию: {}", tracks.len());
            return Ok(tracks);
        }

        println!("  → треков по названию: {}, ищем исполнителя...", raw.len());
        let mut artist_tracks: Vec<Value> = Vec::new();

        let artist_result = self
            .get_json(
                &format!("/search?type=artist&text={}&page=0&nocorrect=false", q_enc),
                false,
            )
            .await;
        if let Ok(ar) = artist_result {
            let first = ar
                .get("artists")
                .and_then(|a| a.get("results"))
                .and_then(|r| r.as_array())
                .and_then(|a| a.first().cloned());
            if let Some(artist) = first {
                let artist_name = artist
                    .get("name")
                    .and_then(|n| n.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "неизвестный".to_string());
                if let Some(artist_id) = artist.get("id").and_then(|v| v.as_i64()) {
                    // /artists/{id}/tracks отдаёт либо готовые tracks, либо series.ids
                    let at = self
                        .get_json(
                            &format!(
                                "/artists/{}/tracks?page=0&pageSize=10",
                                artist_id
                            ),
                            false,
                        )
                        .await;
                    if let Ok(data) = at {
                        if let Some(list) = data.get("tracks").and_then(|t| t.as_array()) {
                            artist_tracks = list.clone();
                        } else if let Some(series) =
                            data.get("series").and_then(|s| s.get("ids")).and_then(|i| i.as_array())
                        {
                            let ids: Vec<String> = series
                                .iter()
                                .filter_map(|v| v.as_i64().map(|n| n.to_string()))
                                .collect();
                            if !ids.is_empty() {
                                if let Ok(batch) = self.get_tracks_batch(&ids).await {
                                    artist_tracks = batch;
                                }
                            }
                        }
                    }
                }
                println!(
                    "  → треков исполнителя \"{}\": {}",
                    artist_name,
                    artist_tracks.len()
                );
            } else {
                println!("  → исполнитель не найден");
            }
        }

        // артист вперёд, затем совпадения по названию; дедуп по id
        let mut seen = std::collections::HashSet::new();
        let mut merged: Vec<Value> = Vec::new();
        let push = |t: &Value, seen: &mut std::collections::HashSet<String>, merged: &mut Vec<Value>| {
            if t.get("available").and_then(|a| a.as_bool()) == Some(false) {
                return;
            }
            let id = t
                .get("id")
                .or_else(|| t.get("realId"))
                .map(|v| v.to_string())
                .unwrap_or_default();
            if id.is_empty() || seen.contains(&id) {
                return;
            }
            seen.insert(id);
            merged.push(t.clone());
        };
        for t in &artist_tracks {
            push(t, &mut seen, &mut merged);
        }
        for t in &raw {
            push(t, &mut seen, &mut merged);
        }
        raw.clear();

        let tracks: Vec<Value> = merged.iter().take(15).map(normalize_track).collect();
        println!("✅ Итог: {} треков (артист вперёд)", tracks.len());
        Ok(tracks)
    }

    /// Комбинированный поиск как в Яндекс Музыке: треки + исполнители одним запросом
    pub async fn search_all(&self, query: &str) -> Result<Value, String> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(json!({ "tracks": [], "artists": [] }));
        }
        println!("🔍 Комбинированный поиск: \"{}\"", q);

        let q_enc = urlencoding_lite(q);
        let result = self
            .get_json(
                &format!(
                    "/search?type=all&text={}&page=0&nocorrect=false&pageSize=20",
                    q_enc
                ),
                false,
            )
            .await?;

        let tracks: Vec<Value> = result
            .get("tracks")
            .and_then(|t| t.get("results"))
            .and_then(|r| r.as_array())
            .map(|a| {
                a.iter()
                    .filter(|t| t.get("available").and_then(|x| x.as_bool()) != Some(false))
                    .take(20)
                    .map(normalize_track)
                    .collect()
            })
            .unwrap_or_default();

        let artists: Vec<Value> = result
            .get("artists")
            .and_then(|a| a.get("results"))
            .and_then(|r| r.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|art| {
                        let id = art.get("id")?.as_i64()?;
                        let name = art
                            .get("name")
                            .and_then(|n| n.as_str())
                            .unwrap_or("")
                            .to_string();
                        let cover = art
                            .get("cover")
                            .and_then(|c| c.get("uri"))
                            .and_then(|u| u.as_str())
                            .map(|uri| format!("https://{}", uri.replace("%%", "200x200")));
                        Some(json!({ "id": id, "name": name, "cover": cover }))
                    })
                    .take(12)
                    .collect()
            })
            .unwrap_or_default();

        println!("✅ Поиск: {} треков, {} исполнителей", tracks.len(), artists.len());
        Ok(json!({ "tracks": tracks, "artists": artists }))
    }

    /// Треки исполнителя (пагинация)
    /// Возвращает (tracks, has_more)
    pub async fn get_artist_tracks(
        &self,
        artist_id: i64,
        page: usize,
        page_size: usize,
    ) -> Result<(Vec<Value>, bool), String> {
        println!(
            "🎤 Треки исполнителя {}: страница {} (по {})",
            artist_id, page, page_size
        );
        let data = self
            .get_json(
                &format!(
                    "/artists/{}/tracks?page={}&pageSize={}",
                    artist_id, page, page_size
                ),
                false,
            )
            .await?;

        // Формат ответа: { pager: {...}, tracks: [Track...] } — готовые треки.
        // У некоторых эндпоинтов бывает series.ids — поддерживаем и его.
        let mut tracks: Vec<Value> = data
            .get("tracks")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .filter(|t| t.get("available").and_then(|x| x.as_bool()) != Some(false))
                    .filter(|t| t.get("id").is_some() || t.get("realId").is_some())
                    .map(normalize_track)
                    .collect()
            })
            .unwrap_or_default();

        if tracks.is_empty() {
            if let Some(ids) = data
                .get("series")
                .and_then(|s| s.get("ids"))
                .and_then(|i| i.as_array())
            {
                let id_list: Vec<String> = ids.iter().map(value_id_to_string).collect();
                if !id_list.is_empty() {
                    let raw = self.get_tracks_batch(&id_list).await?;
                    tracks = raw
                        .iter()
                        .filter(|t| t.get("available").and_then(|x| x.as_bool()) != Some(false))
                        .map(normalize_track)
                        .collect();
                }
            }
        }

        // hasMore: по pager.total если есть, иначе эвристика по размеру страницы
        let has_more = match data
            .get("pager")
            .and_then(|p| p.get("total"))
            .and_then(|v| v.as_i64())
        {
            Some(total) => ((page as i64 + 1) * page_size as i64) < total,
            None => tracks.len() >= page_size,
        };

        println!(
            "🎤 Получено {} треков (hasMore: {})",
            tracks.len(),
            has_more
        );
        Ok((tracks, has_more))
    }

    // --- Волна (rotor) ---

    pub async fn radio_start(&self) -> Result<(String, Vec<Value>), String> {
        println!("📻 Создаём rotor-сессию...");
        // Варианты тела запроса: первый — ровно тот, что работал в Electron-версии
        // (yamd2 с createRotorSession() без аргументов отправляет только includeTracksInResponse)
        let bodies = [
            json!({ "includeTracksInResponse": true }),
            json!({ "seeds": [{ "type": "radio", "id": "user:onyourwave" }], "includeTracksInResponse": true }),
            json!({ "seeds": [{ "type": "radio", "pattern": "user:onyourwave" }], "includeTracksInResponse": true }),
        ];

        let mut last_err = String::new();
        for (i, body) in bodies.iter().enumerate() {
            match self.post_json("/rotor/session/new", body).await {
                Ok(result) => {
                    let session_id = result
                        .get("sessionId")
                        .or_else(|| result.get("id"))
                        .or_else(|| result.get("radioSessionId"))
                        .map(|v| match v {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        });
                    if let Some(session_id) = session_id {
                        if !session_id.is_empty() && session_id != "null" {
                            println!("📻 sessionId: {} (вариант {})", session_id, i + 1);
                            // запоминаем batchId — с ним сервер выдает СЛЕДУЮЩИЕ треки, а не повторяет
                            if let Some(batch_id) = result.get("batchId").map(value_id_to_string) {
                                if !batch_id.is_empty() {
                                    self.session_batches
                                        .lock()
                                        .unwrap()
                                        .insert(session_id.clone(), batch_id);
                                }
                            }
                            let mut tracks = extract_rotor_tracks(&result);
                            if tracks.is_empty() {
                                let batch = self
                                    .post_json(
                                        &format!("/rotor/session/{}/tracks", session_id),
                                        &json!({}),
                                    )
                                    .await?;
                                tracks = extract_rotor_tracks(&batch);
                            }
                            println!("📻 Волна запущена, треков: {}", tracks.len());
                            return Ok((session_id, tracks));
                        }
                    }
                    let snippet: String = serde_json::to_string(&result)
                        .unwrap_or_default()
                        .chars()
                        .take(300)
                        .collect();
                    last_err = format!(
                        "вариант {}: в ответе нет sessionId: {}",
                        i + 1,
                        snippet
                    );
                }
                Err(e) => {
                    last_err = format!("вариант {}: {}", i + 1, e);
                    println!("📻 session/new вариант {} не сработал: {}", i + 1, e);
                }
            }
        }
        Err(format!("Не удалось создать rotor-сессию ({})", last_err))
    }

    pub async fn radio_next(
        &self,
        session_id: &str,
        exclude_ids: &[String],
    ) -> Result<Vec<Value>, String> {
        let exclude: HashSet<&str> = exclude_ids.iter().map(|s| s.as_str()).collect();
        println!(
            "📻 Запрос порции: sessionId={}, исключаем {} уже виденных",
            session_id,
            exclude.len()
        );

        let mut collected: Vec<Value> = Vec::new();
        let mut collected_ids: HashSet<String> = HashSet::new();
        const TARGET: usize = 5;
        const MAX_ATTEMPTS: usize = 5;

        for attempt in 1..=MAX_ATTEMPTS {
            // queue=<batchId> — сервер понимает, что порцию прослушали, и выдает следующую
            let saved_batch = self
                .session_batches
                .lock()
                .unwrap()
                .get(session_id)
                .cloned();
            let path = match &saved_batch {
                Some(b) => format!(
                    "/rotor/session/{}/tracks?queue={}",
                    urlencode_path(session_id),
                    urlencode_path(b)
                ),
                None => format!("/rotor/session/{}/tracks", urlencode_path(session_id)),
            };

            let batch = match self.post_json(&path, &json!({})).await {
                Ok(b) => b,
                Err(e) => {
                    if saved_batch.is_some() {
                        // возможно сервер не понял queue= — пробуем без него
                        println!("📻 с queue= не вышло ({}), пробуем без", e);
                        self.post_json(
                            &format!("/rotor/session/{}/tracks", urlencode_path(session_id)),
                            &json!({}),
                        )
                        .await?
                    } else {
                        return Err(e);
                    }
                }
            };

            // обновляем batchId для следующей порции
            if let Some(batch_id) = batch.get("batchId").map(value_id_to_string) {
                if !batch_id.is_empty() {
                    self.session_batches
                        .lock()
                        .unwrap()
                        .insert(session_id.to_string(), batch_id);
                }
            }

            let tracks = extract_rotor_tracks(&batch);
            let mut fresh = 0usize;
            for t in tracks {
                let id = track_id_string(&t);
                if id.is_empty() || exclude.contains(id.as_str()) || collected_ids.contains(&id)
                {
                    continue;
                }
                collected_ids.insert(id);
                collected.push(t);
                fresh += 1;
            }
            println!(
                "📻 Попытка {}: получено, новых {}, всего набрано {}",
                attempt,
                fresh,
                collected.len()
            );
            if collected.len() >= TARGET {
                break;
            }
        }
        println!("📻 Итог: {} треков (после фильтрации)", collected.len());
        Ok(collected)
    }

    pub async fn radio_feedback(
        &self,
        session_id: &str,
        feedback_type: &str,
        track_id: &str,
    ) -> Value {
        let rotor_type = match feedback_type {
            "start" => "trackStarted",
            "end" => "trackFinished",
            "skip" => "skip",
            "like" => "like",
            "dislike" => "dislike",
            other => other,
        };
        let body = json!({ "type": rotor_type, "trackId": track_id });
        let path = format!(
            "/rotor/session/{}/feedback",
            urlencode_path(session_id)
        );
        // Вариант 1: JSON-тело
        match self.post_json(&path, &body).await {
            Ok(_) => {
                println!("📻 Feedback OK: {}/{}", rotor_type, track_id);
                return json!({ "success": true, "via": "json" });
            }
            Err(e) => {
                println!("📻 Feedback json не сработал: {} ({})", rotor_type, e);
            }
        }
        // Вариант 2: query-параметры (как второй вариант в Electron-версии)
        let qs_path = format!(
            "{}?type={}&track_id={}",
            path,
            urlencoding_lite(rotor_type),
            urlencoding_lite(track_id)
        );
        match self.post_json(&qs_path, &json!({})).await {
            Ok(_) => {
                println!("📻 Feedback OK (qs): {}/{}", rotor_type, track_id);
                json!({ "success": true, "via": "query" })
            }
            Err(e) => {
                println!("📻 Feedback не отправлен: {}/{} ({})", rotor_type, track_id, e);
                json!({ "success": false, "reason": "failed", "error": e })
            }
        }
    }

    // --- Аккаунт и лайки ---

    pub async fn resolve_real_uid(&self) -> i64 {
        match self.get_json("/account/status", false).await {
            Ok(status) => {
                let uid = status
                    .get("account")
                    .and_then(|a| a.get("uid"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                if uid != 0 {
                    println!("❤️ uid из аккаунта: {}", uid);
                }
                uid
            }
            Err(e) => {
                println!(
                    "❤️ Не смог получить account status ({}), используем uid из настроек",
                    e
                );
                self.uid
            }
        }
    }

    pub async fn get_liked_ids(&self) -> Result<(Vec<String>, usize), String> {
        let uid = self.resolve_real_uid().await;
        let result = self
            .get_json(&format!("/users/{}/likes/tracks", uid), false)
            .await
            .map_err(|e| wrap_binding_error(&e))?;
        let metas = result
            .get("library")
            .and_then(|l| l.get("tracks"))
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        let total = metas.len();
        let ids: Vec<String> = metas
            .iter()
            .filter_map(|m| {
                m.get("id").map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
            })
            .filter(|s| !s.is_empty())
            .collect();
        Ok((ids, total))
    }

    /// (tracks, totalLiked, truncated, elapsedMs)
    pub async fn get_liked_tracks<P: Fn(usize, usize) + Send + Sync>(
        &self,
        progress: &P,
    ) -> Result<(Vec<Value>, usize, bool, u128), String> {
        let started = Instant::now();
        println!("❤️ Загружаем избранное...");

        let (ids, total_liked) = self.get_liked_ids().await?;
        if ids.is_empty() {
            println!("❤️ Лайкнутых треков нет");
            return Ok((vec![], 0, false, started.elapsed().as_millis()));
        }

        let truncated = false;
        println!(
            "❤️ Лайков всего: {}, грузим все",
            total_liked
        );

        let mut tracks: Vec<Value> = Vec::new();
        let total = ids.len();
        for (i, batch_ids) in ids.chunks(LIKED_BATCH_SIZE).enumerate() {
            let batch = batch_ids.to_vec();
            let raw = match self.get_tracks_batch(&batch).await {
                Ok(r) => r,
                Err(e) => {
                    println!(
                        "❤️ Ошибка: батч {}–{} не загрузился ({}), пробуем поштучно",
                        i * LIKED_BATCH_SIZE,
                        i * LIKED_BATCH_SIZE + batch.len(),
                        e
                    );
                    let mut one_by_one = Vec::new();
                    for id in &batch {
                        if let Ok(t) = self.get_single_track(id).await {
                            one_by_one.push(t);
                        }
                    }
                    one_by_one
                }
            };
            for t in raw {
                if t.get("available").and_then(|a| a.as_bool()) == Some(false) {
                    continue;
                }
                if t.get("id").is_none() && t.get("realId").is_none() {
                    continue;
                }
                tracks.push(normalize_track(&t));
            }
            progress(
                (i + 1) * LIKED_BATCH_SIZE,
                total,
            );
        }

        let elapsed = started.elapsed().as_millis();
        println!("❤️ Загружено {} треков за {}мс", tracks.len(), elapsed);
        Ok((tracks, total_liked, truncated, elapsed))
    }

    pub async fn like_track(&self, track_id: &str) -> Result<(), String> {
        let uid = self.resolve_real_uid().await;
        self.post_form(
            &format!("/users/{}/likes/tracks/add-multiple", uid),
            &format!("trackIds={}", track_id),
        )
        .await
        .map_err(|e| wrap_binding_error(&e))?;
        println!("❤️ Лайкнут трек {}", track_id);
        Ok(())
    }

    pub async fn unlike_track(&self, track_id: &str) -> Result<(), String> {
        let uid = self.resolve_real_uid().await;
        self.post_form(
            &format!("/users/{}/likes/tracks/remove", uid),
            &format!("trackIds={}", track_id),
        )
        .await
        .map_err(|e| wrap_binding_error(&e))?;
        println!("💔 Убран лайк с трека {}", track_id);
        Ok(())
    }

    // --- Тексты ---

    /// (text, writers, synced) для формата LRC или TEXT
    pub async fn get_lyrics_formatted(
        &self,
        track_id: &str,
        format: &str,
    ) -> Result<(String, Vec<String>), String> {
        let result = self
            .get_json(
                &format!("/tracks/{}/lyrics?format={}", track_id, format),
                false,
            )
            .await?;
        let download_url = result
            .get("downloadUrl")
            .and_then(|u| u.as_str())
            .ok_or("нет downloadUrl")?
            .to_string();
        let writers: Vec<String> = result
            .get("writers")
            .and_then(|w| w.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|w| w.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();

        let resp = self.http.get(&download_url).send().await.map_err(|e| e.to_string())?;
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if text.trim().is_empty() {
            return Err("пустой текст".into());
        }
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        Ok((text, writers))
    }

    /// Обычный текст из supplement (fullLyrics)
    pub async fn get_lyrics_supplement(&self, track_id: &str) -> Result<String, String> {
        let result = self
            .get_json(&format!("/tracks/{}/supplement", track_id), false)
            .await?;
        let candidates = [
            result.pointer("/lyrics/fullLyrics"),
            result.pointer("/lyrics/text"),
            result.get("lyrics"),
        ];
        for c in candidates.iter().flatten() {
            if let Some(s) = c.as_str() {
                if !s.trim().is_empty() {
                    return Ok(s.trim().to_string());
                }
            }
        }
        Err("текст не найден в supplement".into())
    }
}

// --- Нормализация трека (совместима с normalizeTrack из renderer.js) ---

pub fn normalize_track(t: &Value) -> Value {
    let cover_uri = t
        .get("coverUri")
        .and_then(|v| v.as_str())
        .or_else(|| {
            t.get("albums")
                .and_then(|a| a.as_array())
                .and_then(|a| a.first())
                .and_then(|al| al.get("coverUri"))
                .and_then(|v| v.as_str())
        })
        .map(|s| s.to_string());

    let cover = cover_uri.map(|uri| {
        format!("https://{}", uri.replace("%%", "200x200"))
    });

    let lyrics_info = t.get("lyricsInfo");
    let lyrics_available = match t.get("lyricsAvailable") {
        Some(Value::Bool(b)) => Some(*b),
        _ => {
            let has_text = lyrics_info
                .and_then(|l| l.get("hasAvailableTextLyrics"))
                .and_then(|v| v.as_bool());
            let has_sync = lyrics_info
                .and_then(|l| l.get("hasAvailableSyncLyrics"))
                .and_then(|v| v.as_bool());
            match (has_text, has_sync) {
                (Some(a), Some(b)) => Some(a || b),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                _ => None,
            }
        }
    };
    let text_lyrics_available = lyrics_info
        .and_then(|l| l.get("hasAvailableTextLyrics"))
        .and_then(|v| v.as_bool());

    let artists: Vec<String> = t
        .get("artists")
        .and_then(|a| a.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|ar| ar.get("name").and_then(|n| n.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    // основной исполнитель (совместимость) + все исполнители с id (для меню)
    let first_artist = t
        .get("artists")
        .and_then(|a| a.as_array())
        .and_then(|a| a.first());
    let artist_id = first_artist
        .and_then(|ar| ar.get("id"))
        .map(value_id_to_string)
        .filter(|s| !s.is_empty());
    let artist_name = first_artist
        .and_then(|ar| ar.get("name"))
        .and_then(|n| n.as_str())
        .map(|s| s.to_string());
    let artists_list: Vec<Value> = t
        .get("artists")
        .and_then(|a| a.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|ar| {
                    let id = ar.get("id").map(value_id_to_string)?;
                    if id.is_empty() {
                        return None;
                    }
                    let name = ar
                        .get("name")
                        .and_then(|n| n.as_str())
                        .unwrap_or("")
                        .to_string();
                    Some(json!({ "id": id, "name": name }))
                })
                .collect()
        })
        .unwrap_or_default();

    json!({
        // id всегда строкой: поиск отдаёт числа, волна/лайки — строки (иначе invoke в JS падает)
        "id": t.get("id")
            .or_else(|| t.get("realId"))
            .map(value_id_to_string)
            .filter(|s| !s.is_empty())
            .map(Value::String)
            .unwrap_or(Value::Null),
        "title": t.get("title").cloned().unwrap_or(Value::Null),
        "version": t.get("version").cloned().unwrap_or(Value::Null),
        "artists": artists.join(", "),
        "album": t.get("albums")
            .and_then(|a| a.as_array())
            .and_then(|a| a.first())
            .and_then(|al| al.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        "durationMs": t.get("durationMs").cloned().unwrap_or(json!(0)),
        "cover": cover,
        "artistId": artist_id,
        "artistName": artist_name,
        "artistsList": artists_list,
        "lyricsAvailable": lyrics_available,
        "textLyricsAvailable": text_lyrics_available
    })
}

pub fn extract_rotor_tracks(batch: &Value) -> Vec<Value> {
    batch
        .get("sequence")
        .and_then(|s| s.as_array())
        .map(|seq| {
            seq.iter()
                .filter_map(|item| item.get("track"))
                .filter(|t| t.get("id").is_some() || t.get("realId").is_some())
                .map(normalize_track)
                .collect()
        })
        .unwrap_or_default()
}

// --- Мелкие утилиты ---

/// Процентное кодирование для query-параметров (достаточно для поиска)
fn urlencoding_lite(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn urlencode_path(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Парсер RFC 2822 даты вида "Wed, 23 Dec 2026 12:00:00 GMT" (без внешних крейтов)
fn httpdate_to_epoch(s: &str) -> Option<i64> {
    let parts: Vec<&str> = s.split_whitespace().collect();
    // [0]="Wed," [1]="23" [2]="Dec" [3]="2026" [4]="12:00:00" [5]="GMT"
    if parts.len() < 5 {
        return None;
    }
    let day: i64 = parts[1].parse().ok()?;
    let month = match parts[2] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[3].parse().ok()?;
    let time: Vec<&str> = parts[4].split(':').collect();
    if time.len() != 3 {
        return None;
    }
    let h: i64 = time[0].parse().ok()?;
    let m: i64 = time[1].parse().ok()?;
    let sec: i64 = time[2].parse().ok()?;

    // days from civil (Howard Hinnant algorithm)
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + h * 3600 + m * 60 + sec)
}
