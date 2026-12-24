# 🎵 Sync YND Music

<p align="center">
  <strong>Слушай музыку вместе. Синхронно.</strong>
</p>

<p align="center">
  Desktop-приложение для синхронного прослушивания Яндекс Музыки.
</p>

> 🦀 **v2 — миграция на Tauri + Rust.** Бэкенд переписан с Node/Electron на Rust
> (`src-tauri/`): мгновенный запуск, дистрибутив в разы меньше, никакого bundled Chromium.
> Signaling-сервер обновлён до v2: presence, heartbeat, реконнект, автоповышение хоста.
> Electron-версия осталась в корне как legacy (`main.js`, `renderer.js`); новый UI — в `ui/`.

<p align="center">

![Electron](https://img.shields.io/badge/Electron-2B2E3A?style=for-the-badge\&logo=electron\&logoColor=9FEAF9)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge\&logo=javascript\&logoColor=000000)
![WebRTC](https://img.shields.io/badge/WebRTC-333333?style=for-the-badge\&logo=webrtc\&logoColor=ffffff)
![WebSocket](https://img.shields.io/badge/WebSocket-333333?style=for-the-badge\&logo=socketdotio\&logoColor=ffffff)
![Yandex Music](https://img.shields.io/badge/Yandex%20Music-FC3F1D?style=for-the-badge\&logo=yandex\&logoColor=ffffff)

</p>

---

## ✨ Features

* 🎧 **Synchronized playback** — слушайте один трек одновременно
* 🔎 **Search** — поиск музыки прямо в приложении
* 📋 **Queue** — управление очередью воспроизведения
* ❤️ **Favorites** — работа с избранными треками
* 🌊 **Yandex Wave** — доступ к Яндекс.Волне
* 🎤 **Lyrics** — тексты песен
* 🎶 **Karaoke / LRC** — синхронизированные тексты
* 👑 **Host mode** — управление совместным прослушиванием
* 🔄 **Host transfer** — передача управления другому пользователю
* 🌐 **WebRTC** — P2P-синхронизация между клиентами
* 🖥️ **Desktop app** — работает как отдельное Electron-приложение

---

## 🎨 Preview

<p align="center">
  <img src="assets/preview.png" alt="Sync YND Music" width="900">
</p>

---

## 🚀 Getting Started

### Requirements

* [Node.js](https://nodejs.org/)
* [Rust](https://rustup.rs/) (для Tauri-версии)
* Yandex Music account

### Tauri-версия (основная)

```bash
git clone https://github.com/ma1nfRame-dev/sync_yndmusic.git
cd sync_yndmusic
npm install
npm run app:dev      # запуск в режиме разработки
npm run app:build    # сборка релиза (NSIS-установщик в src-tauri/target/release/bundle)
```

### Signaling-сервер

```bash
cd signaling-server
npm install
npm start            # ws://localhost:8080, PORT/MAX_ROOM_SIZE через env
```

### Legacy Electron-версия

```bash
npm install
npm start
```

---

## 🔗 Connection

Для совместного прослушивания пользователи подключаются к одной комнате.

```text
Room: my-room
```

Подключения устойчивы: signaling-сервер v2 рассылает `joined / peer-joined /
peer-left / host-promoted`, отсекает «мертвые» соединения по heartbeat и
переживает кривые сообщения без падений. Клиент автоматически переподключается
с экспоненциальным backoff; при переподключении слушателя хост повторно
передаёт плейлист, текущий трек и позицию.

---

## 🎤 Lyrics

В приложении доступны тексты песен и синхронизированные **LRC lyrics**.

Во время воспроизведения текущая строка текста автоматически отслеживается.

---

## 🛠️ Built With

| Technology       | Usage                |
| ---------------- | -------------------- |
| **Electron**     | Desktop application  |
| **JavaScript**   | Application logic    |
| **WebRTC**       | P2P synchronization  |
| **WebSocket**    | Connection signaling |
| **esbuild**      | Bundling             |
| **Yandex Music** | Music & search       |
| **LRC**          | Synchronized lyrics  |

---

## 📦 Scripts

```bash
npm start
```

Запуск приложения.

```bash
npm run build
```

Сборка renderer.

---

## 👥 Authors

<p align="center">

<a href="https://github.com/ma1nfRame-dev">
  <img src="https://github.com/ma1nfRame-dev.png" width="80px" alt="ma1nfRame-dev">
</a>

<a href="https://github.com/Shuupa">
  <img src="https://github.com/Shuupa.png" width="80px" alt="Shuupa">
</a>

</p>

<p align="center">
  <a href="https://github.com/ma1nfRame-dev"><strong>ma1nfRame-dev</strong></a>
  &nbsp; · &nbsp;
  <a href="https://github.com/Shuupa"><strong>Shuupa</strong></a>
</p>

---

## ⚠️ Disclaimer

This project is not affiliated with or endorsed by Yandex.

Yandex Music is a trademark of Yandex.

---

<p align="center">
  Made with ❤️ for music
</p>


<p align="center">
  <img src="assets/dalbayeby.png" alt=":)" width="300">
</p>
