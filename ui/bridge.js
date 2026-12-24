// --- Мост между renderer.js и Rust-бэкендом Tauri ---
// Эмулирует интерфейс Electron ipcRenderer (invoke/send/on), чтобы
// renderer.js остался практически без изменений.
// Требует app.withGlobalTauri: true (window.__TAURI__).

(function () {
    'use strict';

    const T = window.__TAURI__;
    if (!T || !T.core) {
        console.error('Tauri API недоступен: window.__TAURI__ не найден');
        return;
    }

    // Имена аргументов для каждого канала (позиционные → именованные)
    const ARG_NAMES = {
        'get-track-lyrics': ['trackId'],
        'search-tracks': ['query', 'mode'],
        'search-all': ['query'],
        'get-artist-tracks': ['artistId', 'page', 'pageSize'],
        'get-audio-url': ['trackId'],
        'radio-start': [],
        'radio-next': ['sessionId', 'excludeIds'],
        'radio-feedback': ['sessionId', 'type', 'trackId'],
        'get-liked-tracks': ['opts'],
        'get-liked-ids': [],
        'like-track': ['trackId'],
        'unlike-track': ['trackId'],
        'settings-load': [],
        'settings-save': ['config'],
        'oauth-login': [],
        'log-write': ['entry'],
        'log-open': [],
        'log-path': [],
        'window-minimize': [],
        'window-close': [],
        'window-is-maximized': [],
        'window-toggle-maximize': []
    };

    async function invoke(channel, ...args) {
        const names = ARG_NAMES[channel];
        if (!names) throw new Error('Неизвестный канал: ' + channel);
        const payload = {};
        names.forEach((name, i) => { payload[name] = args[i]; });
        const cmd = channel.replace(/-/g, '_');
        return T.core.invoke(cmd, payload);
    }

    const ipcRenderer = {
        invoke,
        // fire-and-forget
        send(channel, ...args) {
            invoke(channel, ...args).catch((err) => {
                console.warn('bridge:send failed', channel, err);
            });
        },
        // подписка на события из Rust (app.emit)
        on(channel, callback) {
            return T.event.listen(channel, (event) => callback(event, event.payload));
        }
    };

    window.ipcRenderer = ipcRenderer;
})();
