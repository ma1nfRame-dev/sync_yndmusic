// --- Мост (Tauri: window.ipcRenderer из bridge.js) ---
const ipcRenderer = window.ipcRenderer;

// --- Логгер ---
function logEvent(type, data = {}) {
    const entry = {
        t: Date.now(),
        iso: new Date().toISOString(),
        pid: 'renderer',
        type,
        ...data
    };
    // защита от перезаписи type данными (spread идёт после type)
    if (data && typeof data === 'object' && 'type' in data) {
        entry.type = type;
    }
    try { console.log(`[${type}]`, data); } catch (e) { }
    try { ipcRenderer.send('log-write', entry); } catch (e) { }
}

// единый формат ошибки из invoke (Tauri отдаёт строку, не Error)
function errText(err) {
    return String((err && err.message) || err || 'unknown');
}

function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

let ROOM = 'test-room-1';
let SIGNALING_URL = 'ws://localhost:8080';
let SEARCH_MODE = 'artist';
// Режим комнаты: 'host' — управляет хост, 'equal' — равноправный доступ у всех
let ROOM_MODE = 'host';

// --- DOM ---
const statusEl = document.getElementById('status');
const trackTitleEl = document.getElementById('trackTitle');
const trackQueueEl = document.getElementById('trackQueue');
const trackArtworkEl = document.getElementById('trackArtwork');
const dynamicBackdropEl = document.getElementById('dynamicBackdrop');
const backdropAEl = document.getElementById('backdropA');
const backdropBEl = document.getElementById('backdropB');
let activeBackdrop = 'A';
const seekRow = document.getElementById('seekRow');
const seekBar = document.getElementById('seekBar');
const timeCurrentEl = document.getElementById('timeCurrent');
const timeTotalEl = document.getElementById('timeTotal');
const searchRow = document.getElementById('searchRow');
const searchInput = document.getElementById('searchInput');
const searchBtn = document.getElementById('searchBtn');
const searchResultsEl = document.getElementById('searchResults');
const playRow = document.getElementById('playRow');
const playBtn = document.getElementById('playBtn');
const pauseBtn = document.getElementById('pauseBtn');
const prevBtn = document.getElementById('prevBtn');
const nextBtn = document.getElementById('nextBtn');
const lyricsBtn = document.getElementById('lyricsBtn');
const lyricsPanel = document.getElementById('lyricsPanel');
const lyricsCloseBtn = document.getElementById('lyricsCloseBtn');
const lyricsStateEl = document.getElementById('lyricsState');
const lyricsContentEl = document.getElementById('lyricsContent');
const lyricsTrackNameEl = document.getElementById('lyricsTrackName');
const volumeRow = document.getElementById('volumeRow');
const volumeBar = document.getElementById('volumeBar');
const volumeLabel = document.getElementById('volumeLabel');
const muteBtn = document.getElementById('muteBtn');
const waveBtn = document.getElementById('waveBtn');
const likedBtn = document.getElementById('likedBtn');
const queuePanel = document.getElementById('queuePanel');
const queueList = document.getElementById('queueList');

const hostBadge = document.getElementById('hostBadge');
const transferHostBtn = document.getElementById('transferHostBtn');

const settingsBtn = document.getElementById('settingsBtn');
const settingsModal = document.getElementById('settingsModal');

const windowMinimizeBtn = document.getElementById('windowMinimizeBtn');
const windowMaximizeBtn = document.getElementById('windowMaximizeBtn');
const windowCloseBtn = document.getElementById('windowCloseBtn');
const titlebarDragArea = document.getElementById('titlebarDragArea');
const ymTokenInput = document.getElementById('ymTokenInput');
const ymUidInput = document.getElementById('ymUidInput');
const signalingUrlInput = document.getElementById('signalingUrlInput');
const roomNameInput = document.getElementById('roomNameInput');
const settingsSaveBtn = document.getElementById('settingsSaveBtn');
const settingsCancelBtn = document.getElementById('settingsCancelBtn');
const logBtn = document.getElementById('logBtn');
const oauthLoginBtn = document.getElementById('oauthLoginBtn');
const roomModeHostBtn = document.getElementById('roomModeHostBtn');
const roomModeEqualBtn = document.getElementById('roomModeEqualBtn');
const modeRequestModal = document.getElementById('modeRequestModal');
const modeRequestText = document.getElementById('modeRequestText');
const modeRequestAcceptBtn = document.getElementById('modeRequestAcceptBtn');
const modeRequestRejectBtn = document.getElementById('modeRequestRejectBtn');
// если смена режима запрошена из настроек — перезагружаемся после её решения
let pendingReloadAfterMode = false;

// --- Аудио ---
const audio = new Audio();
audio.crossOrigin = 'anonymous';
let audioReady = false;
let isSeeking = false;
let isReloading = false;

// --- Состояние ---
// ws и роль объявляются в блоке Signaling v2 ниже
let pc = null;
let dataChannel = null;
// Соло-режим по умолчанию: поиск/волна/избранное работают без партнёра
let role = 'host';
let isHost = true;

let clockOffset = 0;
const pingSamples = [];
const PING_SAMPLE_COUNT = 8;
const LEAD_TIME_MS = 500;
const RESYNC_INTERVAL_MS = 30000;

let virtualPosition = 0;
let isPlaying = false;
let positionTimer = null;
let clockResyncTimer = null;
// гарантированный автозапуск трека после загрузки (фикс: таймер 1.5с промахивался,
// если трек грузился дольше — команда play пропускалась и всё висело на паузе)
let pendingAutoplay = false;
let waveLoadFails = 0;
// отложенные команды: play/seek прилетели, пока трек ещё грузился
let pendingPlayPosition = null;
let pendingSeekPosition = null;
// сборка плейлиста из кусков (playlist-chunk → playlist-end)
let incomingPlaylist = null;
// ICE-кандидаты, прилетевшие до применения remote description
let pendingIceCandidates = [];
let remoteDescApplied = false;

// --- Плейлист ---
let playlist = [];
let playlistIndex = -1;
let playlistMode = null;
let waveSessionId = null;
let waveSeenIds = new Set();
let likedLoading = false;
let likedIds = new Set();
let likedIdsPending = new Set();
let likedTotal = 0;
let isLoadingNext = false;
let isAdvancing = false;
let isPlayCurrentBusy = false;
let currentTrackForLyrics = null;
let lyricsRequestId = 0;
let currentLyricsResult = null;
const remoteLyricsCache = new Map();

// --- Drag & drop / context menu ---
let dragSrcIndex = -1;
let contextMenuEl = null;

const rtcConfig = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun.relay.metered.ca:80' },
        {
            urls: 'turn:global.relay.metered.ca:80',
            username: 'eb52c036ac8bb9e9a6dbf1ae',
            credential: 'QVqGYt/U4v9/MFTG'
        },
        {
            urls: 'turn:global.relay.metered.ca:80?transport=tcp',
            username: 'eb52c036ac8bb9e9a6dbf1ae',
            credential: 'QVqGYt/U4v9/MFTG'
        },
        {
            urls: 'turn:global.relay.metered.ca:443',
            username: 'eb52c036ac8bb9e9a6dbf1ae',
            credential: 'QVqGYt/U4v9/MFTG'
        },
        {
            urls: 'turns:global.relay.metered.ca:443?transport=tcp',
            username: 'eb52c036ac8bb9e9a6dbf1ae',
            credential: 'QVqGYt/U4v9/MFTG'
        }
    ]
};

// --- Утилиты ---
function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
}

function snapshotState() {
    return {
        audioReady,
        isReloading,
        isAdvancing,
        isSeeking,
        isPlaying,
        paused: audio.paused,
        currentTime: Number(audio.currentTime.toFixed(3)),
        duration: Number((audio.duration || 0).toFixed(3)),
        playlistIndex,
        playlistLen: playlist.length,
        playlistMode,
        waveSessionId,
        waveSeenCount: waveSeenIds.size,
        isHost,
        roomMode: ROOM_MODE,
        pairRole,
        dataChannelState: dataChannel ? dataChannel.readyState : 'none',
        wsState: ws ? ws.readyState : 'none',
        clockOffset: Number(clockOffset.toFixed(2)),
        searchMode: SEARCH_MODE
    };
}

function setMaximizeButtonState(isMaximized) {
    if (!windowMaximizeBtn) return;
    windowMaximizeBtn.classList.toggle('is-maximized', Boolean(isMaximized));
    windowMaximizeBtn.textContent = '';
    windowMaximizeBtn.title = isMaximized ? 'Восстановить' : 'Развернуть';
    windowMaximizeBtn.setAttribute(
        'aria-label',
        isMaximized ? 'Восстановить размер' : 'Развернуть окно'
    );
}

ipcRenderer.on('window-maximized-changed', (_event, isMaximized) => {
    setMaximizeButtonState(Boolean(isMaximized));
});

async function syncMaximizeButtonState() {
    try {
        const isMaximized = await ipcRenderer.invoke('window-is-maximized');
        setMaximizeButtonState(Boolean(isMaximized));
    } catch (err) {
        logEvent('window:maximize-state:error', { error: errText(err) });
    }
}

async function toggleMaximizeWindow() {
    try {
        const isMaximized = await ipcRenderer.invoke('window-toggle-maximize');
        setMaximizeButtonState(Boolean(isMaximized));
    } catch (err) {
        logEvent('window:maximize:error', { error: errText(err) });
    }
}

if (windowMinimizeBtn) {
    windowMinimizeBtn.addEventListener('click', () => ipcRenderer.send('window-minimize'));
}
if (windowMaximizeBtn) {
    windowMaximizeBtn.addEventListener('click', toggleMaximizeWindow);
}
if (windowCloseBtn) {
    windowCloseBtn.addEventListener('click', () => ipcRenderer.send('window-close'));
}
if (titlebarDragArea) {
    // перетаскивание и двойной клик (разворот окна) обрабатывает Tauri
    // через data-tauri-drag-region на элементе
}

syncMaximizeButtonState();

function updateTrackProgressUI(currentTime = audio.currentTime) {
    if (!seekBar) return;
    const duration = Number(audio.duration) || 0;
    const position = Number(currentTime) || 0;
    const percent = duration > 0
        ? Math.max(0, Math.min(100, (position / duration) * 100))
        : 0;

    seekBar.style.setProperty('--progress', `${percent}%`);
    seekBar.value = duration > 0 ? Math.min(position, duration) : 0;

    if (timeCurrentEl) timeCurrentEl.textContent = formatTime(position);
    if (timeTotalEl && duration > 0) timeTotalEl.textContent = formatTime(duration);
}

function updatePlaybackUI(playing) {
    const isActuallyPlaying = Boolean(playing) && audioReady && !audio.paused;
    isPlaying = isActuallyPlaying;
    updateTrackProgressUI(audio.currentTime);

    playBtn.classList.toggle('active', isActuallyPlaying);
    pauseBtn.classList.toggle('active', !isActuallyPlaying && audioReady);
    playBtn.setAttribute('aria-pressed', isActuallyPlaying ? 'true' : 'false');
    pauseBtn.setAttribute('aria-pressed', !isActuallyPlaying && audioReady ? 'true' : 'false');

    playBtn.title = isActuallyPlaying ? 'Играет' : 'Воспроизвести';
    pauseBtn.title = !isActuallyPlaying && audioReady ? 'Пауза' : 'Поставить на паузу';
}

function updateCurrentTrackArtwork(track) {
    const cover = track?.cover || '';
    if (trackArtworkEl) {
        if (!cover) {
            trackArtworkEl.removeAttribute('src');
            trackArtworkEl.classList.remove('has-cover');
        } else {
            trackArtworkEl.onload = () => trackArtworkEl.classList.add('has-cover');
            trackArtworkEl.onerror = () => {
                trackArtworkEl.classList.remove('has-cover');
                trackArtworkEl.removeAttribute('src');
            };
            trackArtworkEl.src = cover;
        }
    }
    updateDynamicBackdrop(cover);
}

function updateDynamicBackdrop(cover) {
    if (!dynamicBackdropEl || !backdropAEl || !backdropBEl) return;

    if (!cover) {
        backdropAEl.classList.remove('active');
        backdropBEl.classList.remove('active');
        backdropAEl.classList.add('fade');
        backdropBEl.classList.add('fade');
        dynamicBackdropEl.classList.remove('has-track');
        return;
    }

    const next = activeBackdrop === 'A' ? backdropBEl : backdropAEl;
    const current = activeBackdrop === 'A' ? backdropAEl : backdropBEl;

    next.onload = () => {
        next.classList.remove('fade');
        next.classList.add('active');
        current.classList.remove('active');
        current.classList.add('fade');
        activeBackdrop = activeBackdrop === 'A' ? 'B' : 'A';
        dynamicBackdropEl.classList.add('has-track');
    };

    next.onerror = () => {
        next.classList.remove('active');
        next.classList.add('fade');
    };

    next.src = cover;
}

// --- UI обновление по роли ---
function updateUIForRole() {
    const hostOnlyControls = [playBtn, pauseBtn, prevBtn, nextBtn];

    hostOnlyControls.forEach((btn) => {
        if (!btn) return;
        btn.classList.toggle('hostOnlyControl', !isHost);
        btn.setAttribute('aria-hidden', isHost ? 'false' : 'true');
    });

    if (isHost) {
        hostBadge.textContent = ROOM_MODE === 'equal' ? '🤝 Равноправный' : '👑 Хост';
        hostBadge.style.color = ROOM_MODE === 'equal' ? '#43a047' : '#1e88e5';
        searchRow.classList.add('visible');
        playRow.classList.add('visible');
        playRow.classList.remove('listener-mode');
        transferHostBtn.style.display = ROOM_MODE === 'host' ? 'inline-block' : 'none';
        queuePanel.classList.remove('readonly');
        if (audioReady) seekBar.disabled = false;
    } else {
        hostBadge.textContent = '🎧 Слушатель';
        hostBadge.style.color = '#888';
        searchRow.classList.remove('visible');
        playRow.classList.toggle('visible', Boolean(currentTrackForLyrics));
        playRow.classList.add('listener-mode');
        transferHostBtn.style.display = 'none';
        queuePanel.classList.add('readonly');
        seekBar.disabled = true;
    }

    setLyricsButtonVisible(Boolean(currentTrackForLyrics));
    // Перерисовываем очередь — чтобы при смене роли добавились/убрались drag&drop и contextmenu
    if (playlist.length > 0) renderQueue();
    logEvent('ui:role-updated', { isHost, role });
}

// --- Signaling v2: устойчивое подключение ---
// Протокол сервера:
//   → { type: 'join', room, name }
//   ← { type: 'joined', self: {id, isHost, name}, peers: [...] }
//   ← { type: 'peer-joined', peer }
//   ← { type: 'peer-left', peerId, wasHost, newHost }
//   ← { type: 'host-promoted', host }
//   → { type: 'signal', to, data }  ← { type: 'signal', from, data }
//   → { type: 'hb' }                ← { type: 'hb' }
//   ← { type: 'error', code?, message }
const WS_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];
const HEARTBEAT_INTERVAL_MS = 10000;
const HEARTBEAT_MAX_MISSES = 3;

let ws = null;
let myId = null;
let partnerId = null;
// pairRole — кто инициирует P2P ('offerer' по порядку входа), независимо от прав управления
let pairRole = 'answerer';
let wsRetryCount = 0;
let wsReconnectTimer = null;
let heartbeatTimer = null;
let heartbeatMisses = 0;
let intentionalWsClose = false;

// Соло-режим: пока нет партнёра — ты хост, весь функционал доступен сразу.
// При подключении к занятой комнате сервер присвоит роль слушателя.
let CLIENT_NAME = null;
try {
    CLIENT_NAME = localStorage.getItem('clientName');
    if (!CLIENT_NAME) {
        CLIENT_NAME = 'user-' + Math.random().toString(36).slice(2, 6);
        localStorage.setItem('clientName', CLIENT_NAME);
    }
} catch (e) {
    CLIENT_NAME = 'user-' + Math.random().toString(36).slice(2, 6);
}

function wsSendSafe(msg) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        logEvent('ws:send:SKIPPED', { reason: 'not open', type: msg.type });
        return false;
    }
    try {
        ws.send(JSON.stringify(msg));
        return true;
    } catch (e) {
        logEvent('ws:send:error', { error: errText(e) });
        return false;
    }
}

function startHeartbeat() {
    stopHeartbeat();
    heartbeatMisses = 0;
    heartbeatTimer = setInterval(() => {
        heartbeatMisses++;
        if (heartbeatMisses > HEARTBEAT_MAX_MISSES) {
            logEvent('ws:hb-timeout', { misses: heartbeatMisses });
            // сервер не отвечает — рвём соединение, сработает onclose → reconnect
            try { ws.close(); } catch (e) { }
        } else {
            wsSendSafe({ type: 'hb' });
        }
    }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
}

function scheduleReconnect() {
    clearTimeout(wsReconnectTimer);
    const delay = WS_BACKOFF_MS[Math.min(wsRetryCount, WS_BACKOFF_MS.length - 1)];
    wsRetryCount++;
    logEvent('ws:reconnect-scheduled', { delay, attempt: wsRetryCount });
    statusEl.textContent = `Соединение потеряно, переподключаемся (${wsRetryCount})...`;
    wsReconnectTimer = setTimeout(() => connectSignaling(), delay);
}

function connectSignaling() {
    clearTimeout(wsReconnectTimer);
    logEvent('ws:connect', { url: SIGNALING_URL, room: ROOM, attempt: wsRetryCount + 1 });

    try {
        ws = new WebSocket(SIGNALING_URL);
    } catch (e) {
        logEvent('ws:open:error', { error: errText(e) });
        scheduleReconnect();
        return;
    }

    ws.onopen = () => {
        wsRetryCount = 0;
        startHeartbeat();
        wsSendSafe({ type: 'join', room: ROOM, name: CLIENT_NAME, mode: ROOM_MODE });
        statusEl.textContent = 'Подключено к signaling, ждём партнёра...';
    };

    ws.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); }
        catch (e) { logEvent('ws:recv:parse-error', { raw: String(event.data).slice(0, 200) }); return; }
        handleServerMessage(msg);
    };

    ws.onerror = (e) => {
        logEvent('ws:error', { message: errText(e) });
    };

    ws.onclose = (e) => {
        stopHeartbeat();
        logEvent('ws:close', { code: e.code, reason: e.reason });
        teardownPeer('ws-closed');
        if (!intentionalWsClose) {
            scheduleReconnect();
        }
    };
}

function handleServerMessage(msg) {
    // hb-трафик не логируем — иначе шторм записей при проблемах с сетью
    if (msg.type === 'hb' || msg.type === 'hb-ack') {
        if (msg.type === 'hb-ack') {
            heartbeatMisses = 0;
        } else {
            // сервер пингует нас — отвечаем, сервер подтвердит hb-ack'ом
            wsSendSafe({ type: 'hb' });
        }
        return;
    }

    logEvent('ws:recv', { msgType: msg.type, from: msg.from });

    if (msg.type === 'hello') {
        // сервер подтвердил соединение, id придёт в joined
        return;
    }

    if (msg.type === 'joined') {
        myId = msg.self?.id || null;
        ROOM_MODE = msg.mode === 'equal' ? 'equal' : 'host';
        pairRole = msg.self?.pairRole === 'offerer' ? 'offerer' : 'answerer';
        const wasHost = isHost;
        role = msg.self?.isHost ? 'host' : 'listener';
        isHost = Boolean(msg.self?.isHost);
        if (wasHost !== isHost) {
            updateUIForRole();
        }

        // сопряжение: offerer создаёт соединение, answerer ждёт offer
        const others = (msg.peers || []).filter(p => p.id !== myId);
        if (pairRole === 'offerer') {
            if (others.length > 0 && !partnerId) {
                tryPairWith(others[0]);
            }
        } else if (others.length > 0) {
            partnerId = others[0].id;
        }
        logEvent('ws:joined', { mode: ROOM_MODE, pairRole, isHost });
        return;
    }

    if (msg.type === 'peer-joined') {
        const peer = msg.peer;
        if (!peer || peer.id === myId) return;
        statusEl.textContent = 'Партнёр подключился, устанавливаем P2P...';
        if (pairRole === 'offerer' && !partnerId) {
            tryPairWith(peer);
        }
        return;
    }

    if (msg.type === 'peer-left') {
        logEvent('ws:peer-left', { peerId: msg.peerId, wasHost: msg.wasHost });
        if (msg.peerId === partnerId) {
            partnerId = null;
            teardownPeer('partner-left');
            if (msg.wasHost) {
                // партнёр был хостом — сервер повысил нас
                isHost = true;
                role = 'host';
                updateUIForRole();
                statusEl.textContent = '👑 Хост отключился — теперь хост ты. Ждём слушателя...';
            } else {
                statusEl.textContent = 'Партнёр отключился, ждём нового...';
            }
        }
        return;
    }

    if (msg.type === 'host-promoted') {
        const newHostId = msg.host?.id;
        isHost = newHostId === myId;
        role = isHost ? 'host' : 'listener';
        updateUIForRole();
        statusEl.textContent = isHost ? '👑 Ты теперь хост' : '🎧 Слушатель';
        return;
    }

    if (msg.type === 'signal') {
        handleSignalFromPeer(msg.from, msg.data || {});
        return;
    }

    if (msg.type === 'pair-role-changed') {
        pairRole = msg.pairRole === 'offerer' ? 'offerer' : 'answerer';
        logEvent('ws:pair-role-changed', { pairRole });
        // мы стали инициатором, а живого канала нет — сами создаём соединение
        if (pairRole === 'offerer' && partnerId && (!dataChannel || dataChannel.readyState !== 'open')) {
            logEvent('peer:self-initiate', { to: partnerId });
            if (pc) teardownPeer('repair');
            createPeerConnection();
            dataChannel = pc.createDataChannel('sync');
            setupDataChannel();
            pc.createOffer()
                .then(async (offer) => {
                    await pc.setLocalDescription(offer);
                    wsSendSafe({ type: 'signal', to: partnerId, data: { type: 'offer', sdp: offer } });
                })
                .catch((e) => logEvent('pc:offer-error', { error: errText(e) }));
        }
        return;
    }

    if (msg.type === 'error') {
        logEvent('ws:error-msg', { code: msg.code, message: msg.message });
        if (msg.code === 'room-full') {
            statusEl.textContent = '❌ Комната заполнена';
            intentionalWsClose = true;
        } else if (msg.code === 'mode-pending') {
            statusEl.textContent = '⏳ Запрос смены режима уже рассматривается';
        }
        return;
    }

    if (msg.type === 'mode-request') {
        if (modeRequestText) {
            modeRequestText.innerHTML =
                `<b>${escapeHtml(msg.fromName || 'Партнёр')}</b> хочет переключить комнату в режим<br>` +
                `<b>${modeLabel(msg.mode)}</b>`;
        }
        if (modeRequestModal) modeRequestModal.classList.add('visible');
        logEvent('room:mode-request', { mode: msg.mode, from: msg.fromName });
        return;
    }

    if (msg.type === 'mode-changed') {
        handleModeChanged(msg);
        return;
    }

    if (msg.type === 'mode-rejected') {
        closeModeRequestModal();
        const who = msg.by ? ` — отклонил ${msg.by}` : (msg.reason === 'timeout' ? ' — нет ответа' : '');
        statusEl.textContent = `Смена режима не принята${who}`;
        logEvent('room:mode-rejected', { mode: msg.mode, by: msg.by, reason: msg.reason });
        if (pendingReloadAfterMode) {
            pendingReloadAfterMode = false;
            window.location.reload();
        }
        return;
    }

    if (msg.type === 'mode-request-cancelled') {
        closeModeRequestModal();
        return;
    }
}

// --- P2P-сопряжение ---

function tryPairWith(peer) {
    // P2P инициирует только offerer (первый вошедший) — независимо от прав управления
    if (pairRole !== 'offerer' || partnerId) return;
    if (!peer || peer.id === myId) return;

    partnerId = peer.id;
    createPeerConnection();
    dataChannel = pc.createDataChannel('sync');
    setupDataChannel();

    pc.createOffer()
        .then(async (offer) => {
            await pc.setLocalDescription(offer);
            wsSendSafe({
                type: 'signal',
                to: partnerId,
                data: { type: 'offer', sdp: offer }
            });
            logEvent('ws:send', { msg: { type: 'offer' } });
        })
        .catch((e) => logEvent('pc:offer-error', { error: e.message }));
}

function handleSignalFromPeer(from, data) {
    if (data.type === 'offer') {
        // offerer не отвечает на чужие offer (защита от glare)
        if (pairRole === 'offerer') return;
        if (pc && partnerId !== from) {
            teardownPeer('reoffer');
        }
        partnerId = from;
        if (!pc) createPeerConnection();

        pc.setRemoteDescription(data.sdp)
            .then(async () => {
                remoteDescApplied = true;
                await flushPendingIce();
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                wsSendSafe({ type: 'signal', to: from, data: { type: 'answer', sdp: answer } });
                logEvent('ws:send', { msg: { type: 'answer' } });
            })
            .catch((e) => logEvent('pc:answer-error', { error: errText(e) }));
        return;
    }

    if (data.type === 'answer') {
        if (!pc || from !== partnerId) return;
        pc.setRemoteDescription(data.sdp)
            .then(async () => {
                remoteDescApplied = true;
                await flushPendingIce();
            })
            .catch((e) => logEvent('pc:remote-desc-error', { error: errText(e) }));
        return;
    }

    if (data.type === 'ice') {
        if (!pc || from !== partnerId) return;
        if (!data.candidate) return;
        // кандидат до применения remote description — буферизуем, иначе потеряем
        if (!remoteDescApplied) {
            pendingIceCandidates.push(data.candidate);
            logEvent('pc:ice-buffered', { buffered: pendingIceCandidates.length });
            return;
        }
        pc.addIceCandidate(data.candidate).catch((e) => logEvent('pc:ice-error', { error: errText(e) }));
        return;
    }
}

async function flushPendingIce() {
    if (!pc) return;
    const list = pendingIceCandidates.splice(0);
    for (const c of list) {
        try { await pc.addIceCandidate(c); } catch (e) { logEvent('pc:ice-error', { error: errText(e) }); }
    }
    if (list.length) logEvent('pc:ice-flushed', { count: list.length });
}

function teardownPeer(reason = 'unknown') {
    if (dataChannel) {
        try {
            dataChannel.onclose = null;
            dataChannel.onmessage = null;
            dataChannel.close();
        } catch (e) { }
        dataChannel = null;
    }
    if (pc) {
        try {
            pc.onicecandidate = null;
            pc.ondatachannel = null;
            pc.close();
        } catch (e) { }
        pc = null;
    }
    logEvent('peer:teardown', { reason });
}

function createPeerConnection() {
    pc = new RTCPeerConnection(rtcConfig);
    pendingIceCandidates = [];
    remoteDescApplied = false;

    pc.onicecandidate = (event) => {
        if (event.candidate) {
            wsSendSafe({
                type: 'signal',
                to: partnerId,
                data: { type: 'ice', candidate: event.candidate }
            });
            logEvent('ws:send', { msg: { type: 'ice', candidateType: event.candidate.type } });
        } else {
            logEvent('ice:end-of-candidates');
        }
    };

    pc.oniceconnectionstatechange = () => logEvent('pc:iceConnectionState', { state: pc.iceConnectionState });
    pc.onconnectionstatechange = () => {
        logEvent('pc:connectionState', { state: pc.connectionState });
        if (partnerId && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) {
            // даём шанс на самовосстановление, при failed через 5с рвём пару
            setTimeout(() => {
                if (pc && (pc.connectionState === 'failed')) {
                    teardownPeer('pc-failed');
                    statusEl.textContent = 'P2P-соединение разорвано, ждём переподключения...';
                }
            }, 5000);
        }
    };
    pc.onsignalingstatechange = () => logEvent('pc:signalingState', { state: pc.signalingState });

    pc.ondatachannel = (event) => {
        dataChannel = event.channel;
        setupDataChannel();
    };
}

function setupDataChannel() {
    logEvent('dc:setup', { label: dataChannel.label });

    dataChannel.onopen = () => {
        logEvent('dc:open', { state: dataChannel.readyState });
        statusEl.textContent = 'P2P установлен, замеряем пинг...';
        updateUIForRole();
        runClockSync();
        // фикс: один таймер ресинка вместо нового при каждом реконнекте
        clearInterval(clockResyncTimer);
        clockResyncTimer = setInterval(runClockSync, RESYNC_INTERVAL_MS);

        if (isHost) {
            // новый/переподключённый партнёр получает текущее состояние
            resyncPartner();
        }
    };

    dataChannel.onclose = () => logEvent('dc:close', { state: dataChannel.readyState });
    dataChannel.onerror = (e) => logEvent('dc:error', { message: errText(e) });

    dataChannel.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); }
        catch (e) { logEvent('dc:recv:parse-error', { raw: event.data }); return; }

        if (msg.type === 'ping' || msg.type === 'pong') {
            logEvent('dc:recv', { type: msg.type, t0: msg.t0, t1: msg.t1, t2: msg.t2 });
        } else {
            logEvent('dc:recv', { msg });
        }
        handleMessage(msg);
    };
}

function dcSend(msg) {
    if (!dataChannel || dataChannel.readyState !== 'open') {
        logEvent('dc:send:SKIPPED', { reason: 'not open', state: dataChannel ? dataChannel.readyState : 'none', msg });
        return false;
    }
    try {
        dataChannel.send(JSON.stringify(msg));
        return true;
    } catch (e) {
        logEvent('dc:send:error', { error: errText(e), type: msg.type });
        return false;
    }
}

// Плейлист уходит по кускам: 679 треков одним сообщением превышает лимит
// DataChannel (~256 КБ) и роняет весь sync
const PLAYLIST_CHUNK_SIZE = 100;

function trimTrackForSync(t) {
    return {
        id: t.id, title: t.title, version: t.version,
        artists: t.artists, album: t.album, durationMs: t.durationMs,
        cover: t.cover, artistId: t.artistId, artistName: t.artistName,
        artistsList: t.artistsList
    };
}

// --- Синхронизация плейлиста ---
function broadcastPlaylist() {
    if (!isHost) return;
    const tracks = playlist.map(trimTrackForSync);
    const chunkTotal = Math.ceil(tracks.length / PLAYLIST_CHUNK_SIZE) || 1;
    for (let i = 0; i < chunkTotal; i++) {
        dcSend({
            type: 'playlist-chunk',
            chunkIndex: i,
            chunkTotal,
            tracks: tracks.slice(i * PLAYLIST_CHUNK_SIZE, (i + 1) * PLAYLIST_CHUNK_SIZE)
        });
    }
    dcSend({
        type: 'playlist-end',
        playlistIndex,
        playlistMode,
        waveSessionId,
        trackCount: tracks.length
    });
}

// Вызывается когда к хосту подключается новый/переподключившийся слушатель:
// передаём плейлист, текущий трек и позицию, чтобы он не оказался в пустоте
function resyncPartner() {
    if (!isHost) return;
    logEvent('peer:resync', { playlistLen: playlist.length, idx: playlistIndex });
    broadcastPlaylist();

    const track = playlist[playlistIndex] || currentTrackForLyrics;
    if (track?.id) {
        dcSend({ type: 'load', track });
        void fetchLyricsForHost(track);
        if (audioReady) {
            // даём партнёру время на загрузку трека, затем подводим позицию
            setTimeout(() => {
                if (!audioReady) return;
                if (audio.paused) {
                    sendCommand('pause', audio.currentTime, 'partner-resync');
                } else {
                    sendCommand('play', audio.currentTime, 'partner-resync');
                }
            }, 1200);
        }
    }
}

// --- Поиск v2 (как в Яндекс Музыке): треки + исполнители, с раскрытием дисографии ---
let searchState = { query: '', tracks: [], artists: [] };
let artistState = null; // { id, name, tracks, page, hasMore, loading }

async function doSearch() {
    const query = searchInput.value.trim();
    if (!query) return;

    logEvent('ui:search', { query });
    searchState = { query, tracks: [], artists: [] };
    artistState = null;
    searchResultsEl.innerHTML = '<div class="searchHint">Поиск...</div>';
    searchResultsEl.classList.add('visible');

    try {
        const res = await ipcRenderer.invoke('search-all', query);
        searchState.tracks = res.tracks || [];
        searchState.artists = res.artists || [];
        renderSearchResults();
    } catch (err) {
        logEvent('ui:search:error', { error: errText(err) });
        searchResultsEl.innerHTML = '<div class="searchHint">Ошибка поиска: ' + errText(err) + '</div>';
    }
}

// Универсальная строка трека (используется в общем поиске и в дисографии артиста)
function makeTrackRow(list, idx) {
    const t = list[idx];
    const item = document.createElement('div');
    item.className = 'searchItem';

    const img = document.createElement('img');
    if (t.cover) img.src = t.cover;
    item.appendChild(img);

    const info = document.createElement('div');
    info.className = 'info';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = t.title + (t.version ? ` (${t.version})` : '');
    const sub = document.createElement('div');
    sub.className = 'subtitle';
    sub.textContent = `${t.artists}${t.album ? ' • ' + t.album : ''}`;
    info.appendChild(title);
    info.appendChild(sub);
    item.appendChild(info);

    const dur = document.createElement('div');
    dur.className = 'duration';
    dur.textContent = formatTime(t.durationMs / 1000);
    item.appendChild(dur);

    item.appendChild(makeLikeButton(t.id));

    item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openContextMenu(e.clientX, e.clientY, artistMenuItems(t));
    });

    item.addEventListener('click', () => pickTrackFromSearch(list, idx));
    return item;
}

function makeSectionTitle(text) {
    const el = document.createElement('div');
    el.className = 'searchSectionTitle';
    el.textContent = text;
    return el;
}

function renderSearchResults() {
    const tracks = searchState.tracks;
    const artists = searchState.artists;

    if (!tracks.length && !artists.length) {
        searchResultsEl.innerHTML = '<div class="searchHint">Ничего не найдено</div>';
        return;
    }

    searchResultsEl.innerHTML = '';

    if (tracks.length) {
        searchResultsEl.appendChild(makeSectionTitle('Треки'));
        tracks.forEach((t, idx) => {
            searchResultsEl.appendChild(makeTrackRow(tracks, idx));
        });
    }

    if (artists.length) {
        searchResultsEl.appendChild(makeSectionTitle('Исполнители'));
        artists.forEach((a) => {
            searchResultsEl.appendChild(makeArtistChip(a));
        });
    }
}

function makeArtistChip(artist) {
    const chip = document.createElement('div');
    chip.className = 'artistChip';

    const cover = artist.cover;
    if (cover) {
        const img = document.createElement('img');
        img.src = cover;
        img.loading = 'lazy';
        chip.appendChild(img);
    } else {
        const fallback = document.createElement('div');
        fallback.className = 'artistChipFallback';
        fallback.textContent = (artist.name || '?').charAt(0).toUpperCase();
        chip.appendChild(fallback);
    }

    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('div');
    name.className = 'artistChipName';
    name.textContent = artist.name || 'Неизвестный исполнитель';
    const sub = document.createElement('div');
    sub.className = 'artistChipSub';
    sub.textContent = 'Исполнитель • смотреть треки';
    info.appendChild(name);
    info.appendChild(sub);
    chip.appendChild(info);

    chip.addEventListener('click', () => openArtist(artist.id, artist.name));
    return chip;
}

// Открытие дисографии исполнителя внутри панели поиска
async function openArtist(artistId, name) {
    logEvent('ui:openArtist', { artistId, name });
    artistState = { id: artistId, name: name || 'Исполнитель', tracks: [], page: 0, hasMore: true, loading: false };
    // панель должна быть видима и для слушателя (из контекстного меню очереди)
    searchResultsEl.classList.add('visible');
    renderArtistView();
    await loadMoreArtistTracks();
}

async function loadMoreArtistTracks() {
    if (!artistState || artistState.loading || !artistState.hasMore) return;
    artistState.loading = true;
    renderArtistView();

    try {
        const res = await ipcRenderer.invoke('get-artist-tracks', artistState.id, artistState.page, 20);
        const batch = res.tracks || [];
        artistState.tracks = artistState.tracks.concat(batch);
        artistState.hasMore = Boolean(res.hasMore) && batch.length > 0;
        artistState.page += 1;
        logEvent('artist:tracks:loaded', { artistId: artistState.id, batch: batch.length, total: artistState.tracks.length });
    } catch (err) {
        logEvent('artist:tracks:error', { error: errText(err) });
        artistState.hasMore = false;
    }

    artistState.loading = false;
    renderArtistView();
}

function renderArtistView() {
    if (!artistState) return;
    searchResultsEl.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'artistHeader';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'searchBackBtn';
    backBtn.textContent = '←';
    backBtn.title = 'К результатам поиска';
    backBtn.addEventListener('click', () => {
        artistState = null;
        renderSearchResults();
    });
    header.appendChild(backBtn);

    const title = document.createElement('div');
    title.className = 'artistHeaderTitle';
    const nameEl = document.createElement('div');
    nameEl.className = 'artistHeaderName';
    nameEl.textContent = artistState.name;
    const subEl = document.createElement('div');
    subEl.className = 'artistHeaderSub';
    const n = artistState.tracks.length;
    subEl.textContent = artistState.loading && !n
        ? 'Загружаем треки...'
        : n ? `Треки • ${n}${artistState.hasMore ? '+' : ''}` : 'Треки';
    title.appendChild(nameEl);
    title.appendChild(subEl);
    header.appendChild(title);
    searchResultsEl.appendChild(header);

    artistState.tracks.forEach((t, idx) => {
        searchResultsEl.appendChild(makeTrackRow(artistState.tracks, idx));
    });

    if (artistState.loading && artistState.tracks.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'searchHint';
        hint.textContent = 'Загружаем треки...';
        searchResultsEl.appendChild(hint);
        return;
    }

    if (!artistState.loading && artistState.tracks.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'searchHint';
        hint.textContent = 'У исполнителя пока нет доступных треков';
        searchResultsEl.appendChild(hint);
        return;
    }

    if (artistState.hasMore) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'showMoreBtn';
        more.textContent = artistState.loading ? 'Загрузка...' : 'Показать ещё';
        more.disabled = artistState.loading;
        more.addEventListener('click', loadMoreArtistTracks);
        searchResultsEl.appendChild(more);
    }
}

async function pickTrackFromSearch(results, index) {
    if (!isHost) {
        statusEl.textContent = 'Менять трек может только хост';
        searchResultsEl.classList.remove('visible');
        return;
    }
    logEvent('ui:pickTrackFromSearch', { index, total: results.length, track: results[index] });
    playlist = results.slice();
    playlistIndex = index;
    playlistMode = 'search';
    waveSessionId = null;
    updateQueueLabel();

    searchResultsEl.classList.remove('visible');
    await playCurrent('search-pick');
}

// --- Волна ---
async function startWave() {
    try {
        logEvent('ui:startWave');
        statusEl.textContent = '📻 Запускаем Волну...';
        searchResultsEl.classList.remove('visible');

        waveSeenIds = new Set();

        const { sessionId, tracks } = await ipcRenderer.invoke('radio-start');
        logEvent('wave:started', { sessionId, tracksLen: tracks.length });
        if (!tracks.length) {
            statusEl.textContent = '📻 Волна пустая, попробуй ещё раз';
            return;
        }

        playlist = tracks.slice();
        playlistIndex = 0;
        playlistMode = 'wave';
        waveSessionId = sessionId;

        tracks.forEach(t => {
            if (t?.id) waveSeenIds.add(String(t.id));
        });

        updateQueueLabel();
        await playCurrent('wave-start');
    } catch (err) {
        logEvent('wave:start:error', { error: errText(err) });
        statusEl.textContent = '📻 Ошибка Волны: ' + errText(err);
    }
}

async function fetchMoreWave() {
    if (isLoadingNext) return false;
    if (playlistMode !== 'wave' || !waveSessionId) return false;
    isLoadingNext = true;
    logEvent('wave:fetchMore:start', {
        waveSessionId,
        currentLen: playlist.length,
        seenCount: waveSeenIds.size
    });
    try {
        statusEl.textContent = '📻 Загружаем следующую порцию...';
        const excludeIds = Array.from(waveSeenIds);
        const more = await ipcRenderer.invoke('radio-next', waveSessionId, excludeIds);
        if (!more.length) {
            logEvent('wave:fetchMore:empty');
            statusEl.textContent = '📻 Волна не вернула новых треков';
            return false;
        }

        more.forEach(t => {
            if (t?.id) waveSeenIds.add(String(t.id));
        });

        // подстраховка: не добавляем то, что уже есть в очереди
        const existing = new Set(playlist.map(t => String(t.id)));
        const fresh = more.filter(t => t?.id && !existing.has(String(t.id)));

        if (!fresh.length) {
            logEvent('wave:fetchMore:all-duplicates', { received: more.length });
            statusEl.textContent = '📻 Новых треков пока нет, попробуй ещё';
            return false;
        }

        playlist = playlist.concat(fresh);
        updateQueueLabel();
        broadcastPlaylist();
        logEvent('wave:fetchMore:done', { added: fresh.length, total: playlist.length, seenTotal: waveSeenIds.size });
        return true;
    } catch (err) {
        logEvent('wave:fetchMore:error', { error: errText(err) });
        statusEl.textContent = '📻 Ошибка: ' + errText(err);
        return false;
    } finally {
        isLoadingNext = false;
    }
}

// --- Лайк / дизлайк ---
async function fetchLikedIds() {
    try {
        const ids = await ipcRenderer.invoke('get-liked-ids');
        likedIds = new Set((ids || []).map(String));
        logEvent('liked-ids:loaded', { count: likedIds.size });
        refreshLikeButtons();
    } catch (err) {
        logEvent('liked-ids:error', { error: errText(err) });
    }
}

function refreshLikeButtons() {
    document.querySelectorAll('.trackLikeBtn').forEach((btn) => {
        const id = btn.dataset.trackId;
        setLikeButtonState(btn, likedIds.has(id));
    });
}

function setLikeButtonState(btn, isLiked) {
    btn.textContent = isLiked ? '❤️' : '🤍';
    btn.classList.toggle('liked', isLiked);
    btn.title = isLiked ? 'Убрать из избранного' : 'Добавить в избранное';
    btn.setAttribute('aria-pressed', String(isLiked));
}

function makeLikeButton(trackId) {
    const id = String(trackId || '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'trackLikeBtn';
    btn.dataset.trackId = id;
    setLikeButtonState(btn, likedIds.has(id));

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleLike(id, btn);
    });

    return btn;
}

async function toggleLike(trackId, btn) {
    const id = String(trackId || '');
    if (!id || likedIdsPending.has(id)) return;

    const wasLiked = likedIds.has(id);
    likedIdsPending.add(id);
    if (btn) btn.disabled = true;

    likedIds[wasLiked ? 'delete' : 'add'](id);
    refreshLikeButtons();

    try {
        logEvent('ui:toggleLike', { trackId: id, wasLiked });
        await ipcRenderer.invoke(wasLiked ? 'unlike-track' : 'like-track', id);
        logEvent('liked:toggled', { trackId: id, liked: !wasLiked });
    } catch (err) {
        logEvent('liked:toggle-error', { trackId: id, error: err.message });
        likedIds[wasLiked ? 'add' : 'delete'](id);
        refreshLikeButtons();
        statusEl.textContent = '❤️ Ошибка: ' + errText(err);
    } finally {
        likedIdsPending.delete(id);
        if (btn) btn.disabled = false;
    }
}

// --- Избранное ---
async function startLiked(force = false) {
    if (!isHost) {
        logEvent('liked:blocked', { reason: 'not host' });
        statusEl.textContent = '❤️ Избранное может включить только хост';
        return;
    }
    if (likedLoading) return;

    likedLoading = true;
    likedBtn.disabled = true;
    const started = Date.now();

    try {
        logEvent('ui:startLiked', { force });
        statusEl.textContent = force ? '❤️ Обновляем избранное...' : '❤️ Загружаем избранное...';
        searchResultsEl.classList.remove('visible');

        const res = await ipcRenderer.invoke('get-liked-tracks', { force });
        const tracks = res?.tracks || [];
        const totalLiked = res?.totalLiked || 0;

        logEvent('liked:loaded', {
            tracksLen: tracks.length,
            totalLiked,
            truncated: !!res?.truncated,
            mainMs: res?.elapsedMs,
            elapsedMs: Date.now() - started
        });

        if (!totalLiked) {
            statusEl.textContent = '❤️ У тебя нет лайкнутых треков';
            return;
        }
        if (!tracks.length) {
            statusEl.textContent = '❤️ Лайки есть, но ни один трек сейчас недоступен';
            return;
        }

        likedTotal = totalLiked;
        playlist = tracks.slice();
        playlistIndex = 0;
        playlistMode = 'liked';
        waveSessionId = null;
        tracks.forEach(t => likedIds.add(String(t.id)));
        updateQueueLabel();

        await playCurrent('liked-start');
    } catch (err) {
        logEvent('liked:error', { error: errText(err) });
        statusEl.textContent = '❤️ Ошибка: ' + errText(err);
    } finally {
        likedLoading = false;
        likedBtn.disabled = false;
    }
}

ipcRenderer.on('liked-progress', (_e, p) => {
    if (!likedLoading) return;
    statusEl.textContent = `❤️ Загружаем избранное: ${p.loaded}/${p.total}...`;
});

// --- Воспроизведение ---
async function playCurrent(caller = 'unknown') {
    if (isPlayCurrentBusy) {
        logEvent('playCurrent:blocked', { caller });
        return;
    }
    isPlayCurrentBusy = true;
    try {
        const track = playlist[playlistIndex];
        logEvent('playCurrent', { caller, playlistIndex, track: track ? { id: track.id, title: track.title } : null, state: snapshotState() });
        if (!track) return;

        broadcastPlaylist();
        dcSend({ type: 'load', track });
        await loadTrack(track, caller);
        updateQueueLabel();

        if (isHost) {
            void fetchLyricsForHost(track);
            pendingAutoplay = true;
            setTimeout(() => {
                if (pendingAutoplay) {
                    pendingAutoplay = false;
                    sendCommand('play', 0, 'autoplay-after-load');
                }
            }, 1500);
        }
    } finally {
        setTimeout(() => { isPlayCurrentBusy = false; }, 500);
    }
}

async function nextTrack(caller = 'unknown') {
    logEvent('nextTrack:enter', { caller, isHost, isAdvancing, state: snapshotState() });
    if (!isHost) return;
    if (playlist.length === 0) return;

    // Feedback "skip" — если это ручное переключение (не автопереход по окончании)
    if (playlistMode === 'wave' && waveSessionId && caller !== 'ended') {
        const track = playlist[playlistIndex];
        if (track?.id) {
            ipcRenderer.invoke('radio-feedback', waveSessionId, 'skip', String(track.id))
                .catch(e => logEvent('wave:feedback:skip:error', { error: errText(e) }));
        }
    }

    if (isAdvancing) {
        logEvent('nextTrack:blocked', { reason: 'isAdvancing' });
        return;
    }
    isAdvancing = true;
    try {
        // Есть следующий трек в очереди
        if (playlistIndex + 1 < playlist.length) {
            playlistIndex++;
            await playCurrent('next:' + caller);
            return;
        }

        // Конец очереди. Если это Волна — догружаем порцию.
        if (playlistMode === 'wave') {
            const ok = await fetchMoreWave();
            if (ok && playlistIndex + 1 < playlist.length) {
                playlistIndex++;
                await playCurrent('next:wave-extend:' + caller);
            } else {
                logEvent('nextTrack:wave-ended');
                statusEl.textContent = '📻 Волна закончилась';
            }
            return;
        }

        // Конец очереди в любом другом режиме — запускаем Волну
        logEvent('nextTrack:autoWave', { previousMode: playlistMode });
        statusEl.textContent = '📻 Очередь закончилась — включаем Волну...';
        await startWave();
    } finally {
        setTimeout(() => { isAdvancing = false; }, 800);
    }
}

async function prevTrack(caller = 'unknown') {
    logEvent('prevTrack:enter', { caller, state: snapshotState() });
    if (!isHost) return;
    if (playlist.length === 0) return;
    if (playlistIndex - 1 < 0) {
        sendCommand('seek', 0, 'prev-restart');
        return;
    }
    playlistIndex--;
    await playCurrent('prev:' + caller);
}

function setLyricsButtonVisible(visible) {
    if (!lyricsBtn) return;
    lyricsBtn.hidden = !visible;
    if (!visible) lyricsBtn.classList.remove('active');

    if (!isHost) {
        playRow.classList.toggle('visible', Boolean(visible));
        playRow.classList.toggle('listener-mode', Boolean(visible));
    }
}

function closeLyricsPanel() {
    if (!lyricsPanel) return;
    lyricsPanel.hidden = true;
    lyricsBtn?.classList.remove('active');
    document.body.classList.remove('lyrics-open');
}

function setLyricsState(text, type = '') {
    if (!lyricsStateEl) return;
    lyricsStateEl.textContent = text;
    lyricsStateEl.className = 'lyricsState' + (type ? ` ${type}` : '');
}

let karaokeLines = [];
let karaokeActiveIndex = -1;
let karaokeSynced = false;
let karaokeReady = false;

function resetKaraoke() {
    karaokeLines = [];
    karaokeActiveIndex = -1;
    karaokeSynced = false;
    karaokeReady = false;
    if (lyricsContentEl) lyricsContentEl.innerHTML = '';
}

function parseTimeTag(mm, ss) {
    const minutes = Number(mm);
    const seconds = Number(ss);
    if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
    return minutes * 60 + seconds;
}

function parseLrc(lrcText) {
    const lines = [];
    const input = String(lrcText || '').replace(/\r/g, '').split('\n');

    for (const rawLine of input) {
        if (!rawLine.trim()) continue;

        const tags = [...rawLine.matchAll(/\[(\d{1,3}):(\d{2}(?:\.\d+)?)\]/g)];
        if (!tags.length) continue;

        const firstTagEnd = tags.at(-1).index + tags.at(-1)[0].length;
        let lineText = rawLine.slice(firstTagEnd).trim();

        const wordRegex = /<(\d{1,3}):(\d{2}(?:\.\d+)?)>/g;
        const wordTags = [...lineText.matchAll(wordRegex)];
        let words = [];

        if (wordTags.length) {
            words = wordTags.map((tag, i) => {
                const start = parseTimeTag(tag[1], tag[2]);
                const from = tag.index + tag[0].length;
                const to = i + 1 < wordTags.length ? wordTags[i + 1].index : lineText.length;
                return {
                    start,
                    text: lineText.slice(from, to).trim()
                };
            }).filter(word => Number.isFinite(word.start) && word.text);

            lineText = words.map(word => word.text).join(' ');
        }

        for (const tag of tags) {
            const start = parseTimeTag(tag[1], tag[2]);
            if (!Number.isFinite(start)) continue;

            lines.push({
                start,
                text: lineText || '♪',
                words: words.map(word => ({ ...word }))
            });
        }
    }

    lines.sort((a, b) => a.start - b.start);
    return lines;
}

function renderPlainLyrics(text) {
    resetKaraoke();

    const lines = String(text || '').split(/\n+/).map(line => line.trim()).filter(Boolean);
    karaokeLines = lines.map((text, index) => ({
        start: index,
        text,
        words: []
    }));

    karaokeSynced = false;
    karaokeReady = lines.length > 0;

    if (!lyricsContentEl) return;

    const fragment = document.createDocumentFragment();
    karaokeLines.forEach((line, index) => {
        const el = document.createElement('div');
        el.className = 'karaokeLine plainLine';
        el.dataset.index = String(index);
        el.textContent = line.text;
        fragment.appendChild(el);
    });

    lyricsContentEl.appendChild(fragment);
}

function renderKaraokeLyrics(lrcText) {
    resetKaraoke();

    karaokeLines = parseLrc(lrcText);
    karaokeSynced = karaokeLines.length > 0;
    karaokeReady = karaokeLines.length > 0;

    if (!lyricsContentEl) return;

    const fragment = document.createDocumentFragment();

    karaokeLines.forEach((line, index) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'karaokeLine';
        el.dataset.index = String(index);
        el.dataset.start = String(line.start);
        el.setAttribute('role', 'option');
        el.setAttribute('aria-label', line.text);

        if (line.words?.length) {
            line.words.forEach((word, wordIndex) => {
                const span = document.createElement('span');
                span.className = 'karaokeWord';
                span.dataset.wordIndex = String(wordIndex);
                span.dataset.start = String(word.start);
                span.textContent = word.text + (wordIndex < line.words.length - 1 ? ' ' : '');
                el.appendChild(span);
            });
        } else {
            el.textContent = line.text;
        }

        el.addEventListener('click', () => {
            if (!isHost || !audioReady) return;
            sendCommand('seek', line.start, 'lyrics-line');
        });

        fragment.appendChild(el);
    });

    lyricsContentEl.appendChild(fragment);
}

function updateKaraokeUI(currentTime = audio.currentTime) {
    if (!karaokeReady || !lyricsContentEl) return;
    if (!karaokeSynced) return;

    let active = -1;
    for (let i = 0; i < karaokeLines.length; i++) {
        if (karaokeLines[i].start <= currentTime + 0.02) active = i;
        else break;
    }

    if (active < 0) {
        if (karaokeActiveIndex !== -1) karaokeActiveIndex = -1;
        return;
    }

    if (active !== karaokeActiveIndex) {
        const previous = karaokeActiveIndex;
        karaokeActiveIndex = active;

        if (previous >= 0) {
            const prevEl = lyricsContentEl.querySelector(`.karaokeLine[data-index="${previous}"]`);
            prevEl?.classList.remove('active');
        }

        const activeEl = lyricsContentEl.querySelector(`.karaokeLine[data-index="${active}"]`);
        activeEl?.classList.add('active');

        const previousEl = active > 0
            ? lyricsContentEl.querySelector(`.karaokeLine[data-index="${active - 1}"]`)
            : null;
        previousEl?.classList.add('past');

        if (active > 1) {
            const oldEl = lyricsContentEl.querySelector(`.karaokeLine[data-index="${active - 2}"]`);
            oldEl?.classList.remove('past');
            oldEl?.classList.add('faded');
        }

        if (activeEl) {
            activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    const line = karaokeLines[active];
    const lineEl = lyricsContentEl.querySelector(`.karaokeLine[data-index="${active}"]`);
    if (!lineEl || !line.words?.length) return;

    const words = [...lineEl.querySelectorAll('.karaokeWord')];
    words.forEach((wordEl, index) => {
        const start = line.words[index]?.start ?? line.start;
        const nextStart = line.words[index + 1]?.start ?? Infinity;
        wordEl.classList.toggle('sung', currentTime >= start);
        wordEl.classList.toggle('singing', currentTime >= start && currentTime < nextStart);
    });
}

function resetLyricsForTrack(track) {
    currentTrackForLyrics = track || null;
    currentLyricsResult = null;
    lyricsRequestId++;
    resetKaraoke();

    if (lyricsTrackNameEl) {
        lyricsTrackNameEl.textContent = track
            ? `${track.artists || ''} — ${track.title || ''}`.replace(/^\s*—\s*|\s*—\s*$/g, '')
            : '—';
    }

    closeLyricsPanel();
    setLyricsState('Нажми «Текст», чтобы открыть караоке.', '');
    setLyricsButtonVisible(Boolean(track));
}

function applyLyricsResult(result) {
    currentLyricsResult = result || null;

    if (!result?.available || !result.text?.trim()) {
        setLyricsState('У этого трека нет доступного текста в Яндекс Музыке.', 'error');
        return false;
    }

    if (result.synced || result.format === 'lrc') {
        renderKaraokeLyrics(result.text);
        if (karaokeReady) {
            setLyricsState('Караоке', 'success');
            updateKaraokeUI(audio.currentTime);
        } else {
            renderPlainLyrics(result.text);
            setLyricsState('Синхронизированный текст недоступен, показан обычный текст.', '');
        }
    } else {
        renderPlainLyrics(result.text);
        setLyricsState('Синхронизация текста недоступна — показан обычный текст.', '');
    }

    return true;
}

async function fetchLyricsForHost(track) {
    if (!isHost || !track?.id) return null;

    const key = String(track.id);
    if (remoteLyricsCache.has(key)) {
        const cached = remoteLyricsCache.get(key);
        dcSend({ type: 'lyrics-update', trackId: key, result: cached });
        return cached;
    }

    try {
        const result = await ipcRenderer.invoke('get-track-lyrics', track.id);
        const normalizedResult = result || { available: false, synced: false };
        remoteLyricsCache.set(key, normalizedResult);

        if (currentTrackForLyrics?.id && String(currentTrackForLyrics.id) === key) {
            currentLyricsResult = normalizedResult;
        }

        dcSend({ type: 'lyrics-update', trackId: key, result: normalizedResult });
        logEvent('lyrics:broadcast', { trackId: key, available: Boolean(normalizedResult?.available), synced: Boolean(normalizedResult?.synced) });
        return normalizedResult;
    } catch (err) {
        const result = { available: false, synced: false, error: errText(err) };
        remoteLyricsCache.set(key, result);
        dcSend({ type: 'lyrics-update', trackId: key, result });
        logEvent('lyrics:host-fetch:error', { trackId: key, error: err.message });
        return result;
    }
}

function sendLyricsRequestToHost(track) {
    if (!track?.id) return false;
    const sent = dcSend({ type: 'lyrics-request', trackId: String(track.id) });
    if (sent) logEvent('lyrics:request-sent', { trackId: String(track.id) });
    return sent;
}

async function openLyricsForCurrentTrack() {
    const track = currentTrackForLyrics;
    if (!track?.id || !lyricsBtn || !lyricsPanel) return;

    const requestId = ++lyricsRequestId;
    lyricsBtn.classList.add('active');
    lyricsPanel.hidden = false;
    document.body.classList.add('lyrics-open');

    if (lyricsTrackNameEl) {
        lyricsTrackNameEl.textContent = `${track.artists || ''} — ${track.title || ''}`.replace(/^\s*—\s*|\s*—\s*$/g, '');
    }

    if (lyricsContentEl) lyricsContentEl.innerHTML = '';

    const cached = remoteLyricsCache.get(String(track.id));
    if (cached) {
        applyLyricsResult(cached);
        return;
    }

    if (!isHost) {
        setLyricsState('Запрашиваем караоке у хоста…');
        sendLyricsRequestToHost(track);
        return;
    }

    setLyricsState('Загружаем караоке…');

    try {
        const result = await fetchLyricsForHost(track);
        if (requestId !== lyricsRequestId || currentTrackForLyrics?.id !== track.id) return;
        applyLyricsResult(result);
    } catch (err) {
        logEvent('lyrics:load:error', { trackId: track.id, error: err.message });
        if (requestId !== lyricsRequestId || currentTrackForLyrics?.id !== track.id) return;
        setLyricsState('Не удалось получить текст: ' + errText(err), 'error');
    }
}

if (lyricsBtn) lyricsBtn.addEventListener('click', openLyricsForCurrentTrack);
if (lyricsCloseBtn) lyricsCloseBtn.addEventListener('click', closeLyricsPanel);
if (lyricsPanel) {
    lyricsPanel.addEventListener('click', (event) => {
        if (event.target === lyricsPanel) closeLyricsPanel();
    });
}
window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && lyricsPanel && !lyricsPanel.hidden) {
        event.preventDefault();
        closeLyricsPanel();
    }
});

// --- Загрузка трека ---
async function loadTrack(track, caller = 'unknown') {
    isReloading = true;
    logEvent('loadTrack:start', { caller, track: { id: track.id, title: track.title, artists: track.artists } });
    try {
        audioReady = false;
        seekBar.disabled = true;
        audio.pause();
        updatePlaybackUI(false);
        updateCurrentTrackArtwork(track);
        resetLyricsForTrack(track);
        if (seekBar) {
            seekBar.style.setProperty('--progress', '0%');
            seekBar.value = 0;
        }

        statusEl.textContent = 'Загружаем трек...';
        trackTitleEl.textContent = `Загрузка: ${track.artists} — ${track.title}`;

        const directUrl = await ipcRenderer.invoke('get-audio-url', String(track.id));
        logEvent('loadTrack:got-url', { trackId: track.id, urlHead: String(directUrl).slice(0, 80) });
        audio.src = directUrl;

        await new Promise((resolve, reject) => {
            const onReady = () => { cleanup(); resolve(); };
            const onError = () => { cleanup(); reject(new Error('audio error: ' + (audio.error?.code || 'unknown'))); };
            const cleanup = () => {
                audio.removeEventListener('canplaythrough', onReady);
                audio.removeEventListener('error', onError);
            };
            audio.addEventListener('canplaythrough', onReady, { once: true });
            audio.addEventListener('error', onError, { once: true });
            audio.load();
        });

        audioReady = true;
        logEvent('loadTrack:ready', { duration: audio.duration, currentTime: audio.currentTime });
        waveLoadFails = 0;

        // Гарантия автозапуска: если трек загрузился позже фиксированного таймера
        // (команда play уже промахнулась по audioReady=false) — запускаем сейчас
        if (isHost && pendingAutoplay && audio.paused) {
            setTimeout(() => {
                if (pendingAutoplay && audioReady && audio.paused) {
                    pendingAutoplay = false;
                    logEvent('loadTrack:autoplay-guarantee', {});
                    sendCommand('play', 0, 'autoplay-guarantee');
                }
            }, 300);
        }

        // Отложенные команды от хоста (play/seek прилетели, пока трек грузился)
        if (pendingSeekPosition !== null || pendingPlayPosition !== null) {
            const seekTo = pendingSeekPosition;
            const doPlay = pendingPlayPosition !== null;
            pendingSeekPosition = null;
            pendingPlayPosition = null;
            logEvent('loadTrack:apply-deferred', { seekTo, doPlay });
            setTimeout(() => {
                if (!audioReady) return;
                if (seekTo !== null && seekTo !== undefined) {
                    try { audio.currentTime = seekTo; } catch (e) { }
                }
                if (doPlay) {
                    audio.play()
                        .then(() => { updatePlaybackUI(true); startPositionTimer(); })
                        .catch((e) => logEvent('loadTrack:deferred-play-failed', { error: errText(e) }));
                }
            }, 200);
        }

        if (playlistMode === 'wave' && waveSessionId && track?.id) {
            const id = String(track.id);
            if (!waveSeenIds.has(id)) waveSeenIds.add(id);
            ipcRenderer.invoke('radio-feedback', waveSessionId, 'start', id)
                .catch(e => logEvent('wave:feedback:start:error', { error: errText(e) }));
        }

        trackTitleEl.textContent = `${track.artists} — ${track.title} • ${formatTime(audio.duration)}`;
        seekBar.max = audio.duration;
        seekBar.disabled = !isHost;
        updateTrackProgressUI(0);
        seekRow.classList.add('visible');
        volumeRow.style.display = 'flex';

        document.title = `${track.artists} — ${track.title} | Sync Player`;
        statusEl.textContent = playlistMode === 'wave'
            ? '📻 Волна играет'
            : (playlistMode === 'liked' ? '❤️ Избранное играет' : 'Трек готов');
    } catch (err) {
        logEvent('loadTrack:error', { error: errText(err) });
        statusEl.textContent = 'Ошибка загрузки: ' + errText(err);
        trackTitleEl.textContent = 'Не удалось загрузить';
        setLyricsButtonVisible(false);
        closeLyricsPanel();

        // В волне недоступный трек — не остановка, а авточskip (до 3 подряд)
        if (isHost && playlistMode === 'wave' && playlist.length > 0) {
            waveLoadFails++;
            if (waveLoadFails <= 3 && playlistIndex + 1 < playlist.length) {
                statusEl.textContent = '📻 Трек недоступен, пропускаем...';
                logEvent('loadTrack:wave-skip', { fails: waveLoadFails, index: playlistIndex });
                setTimeout(() => nextTrack('load-error'), 1200);
            } else {
                statusEl.textContent = '📻 Волна: несколько треков подряд недоступны';
                waveLoadFails = 0;
            }
        }
    } finally {
        setTimeout(() => {
            isReloading = false;
            logEvent('loadTrack:isReloading-clear');
        }, 500);
    }
}

// --- Сеть ---
function handleMessage(msg) {
    if (msg.type === 'ping') {
        const t1 = Date.now();
        dcSend({ type: 'pong', t0: msg.t0, t1, t2: Date.now() });
        return;
    }

    if (msg.type === 'pong') {
        const t3 = Date.now();
        const rtt = t3 - msg.t0;
        const offset = ((msg.t1 - msg.t0) + (msg.t2 - t3)) / 2;
        pingSamples.push({ rtt, offset });
        if (pingSamples.length >= PING_SAMPLE_COUNT) finishClockSync();
        else setTimeout(sendPing, 200);
        return;
    }

    if (msg.type === 'command') {
        logEvent('handle:command', { action: msg.action, position: msg.position, scheduledAt: msg.scheduledAt, now: Date.now(), clockOffset });
        scheduleCommand(msg.action, msg.position, msg.scheduledAt);
        return;
    }

    if (msg.type === 'load') {
        logEvent('handle:load', { track: msg.track });
        loadTrack(msg.track, 'remote-load');
        return;
    }

    if (msg.type === 'playlist-chunk') {
        if (!incomingPlaylist) incomingPlaylist = [];
        incomingPlaylist.push(...(msg.tracks || []));
        return;
    }

    if (msg.type === 'playlist-end') {
        playlist = incomingPlaylist || [];
        incomingPlaylist = null;
        playlistIndex = msg.playlistIndex ?? -1;
        playlistMode = msg.playlistMode || null;
        waveSessionId = msg.waveSessionId || null;
        logEvent('handle:playlist-end', { len: playlist.length, idx: playlistIndex, mode: playlistMode });
        updateQueueLabel();
        return;
    }

    if (msg.type === 'lyrics-update') {
        const trackId = String(msg.trackId || '');
        if (!trackId) return;

        const result = msg.result || { available: false, synced: false };
        remoteLyricsCache.set(trackId, result);

        logEvent('handle:lyrics-update', { trackId, available: Boolean(result.available), synced: Boolean(result.synced) });

        if (currentTrackForLyrics?.id && String(currentTrackForLyrics.id) === trackId) {
            currentLyricsResult = result;
            if (!lyricsPanel.hidden) {
                applyLyricsResult(result);
            } else if (result.available) {
                setLyricsState(result.synced ? 'Караоке готово.' : 'Текст готов.');
            }
        }
        return;
    }

    if (msg.type === 'lyrics-request') {
        if (!isHost) return;

        const trackId = String(msg.trackId || '');
        if (!trackId) return;

        const track = currentTrackForLyrics?.id && String(currentTrackForLyrics.id) === trackId
            ? currentTrackForLyrics
            : playlist.find(t => String(t?.id) === trackId);

        if (!track) {
            dcSend({ type: 'lyrics-update', trackId, result: { available: false, synced: false } });
            return;
        }

        void fetchLyricsForHost(track);
        return;
    }

    if (msg.type === 'host-changed') {
        logEvent('handle:host-changed', { newHostRole: msg.newHostRole, myRole: role });
        // v2: host-changed приходит только от бывшего хоста — получатель становится хостом
        isHost = true;
        role = 'host';

        if (msg.playlist) {
            playlist = msg.playlist;
            playlistIndex = msg.playlistIndex ?? -1;
            playlistMode = msg.playlistMode || null;
            waveSessionId = msg.waveSessionId || null;
            updateQueueLabel();
        }

        if (msg.lyricsTrackId && msg.lyricsResult) {
            remoteLyricsCache.set(String(msg.lyricsTrackId), msg.lyricsResult);
            if (currentTrackForLyrics?.id && String(currentTrackForLyrics.id) === String(msg.lyricsTrackId)) {
                currentLyricsResult = msg.lyricsResult;
            }
        }

        updateUIForRole();
        statusEl.textContent = isHost ? '👑 Ты теперь хост' : '🎧 Ты слушатель';
        return;
    }

    logEvent('handle:unknown', { msg });
}

function runClockSync() {
    pingSamples.length = 0;
    sendPing();
}

function sendPing() {
    dcSend({ type: 'ping', t0: Date.now() });
}

function finishClockSync() {
    const sorted = [...pingSamples].sort((a, b) => a.rtt - b.rtt);
    const best = sorted.slice(0, Math.ceil(sorted.length / 2));
    clockOffset = best.reduce((sum, s) => sum + s.offset, 0) / best.length;
    const avgRtt = best.reduce((sum, s) => sum + s.rtt, 0) / best.length;
    logEvent('clockSync:done', { clockOffset, avgRtt, samples: pingSamples.length });
    statusEl.textContent = `Синхронизация: RTT ${avgRtt.toFixed(0)}мс`;
}

// --- Команды ---
function sendCommand(action, extraPosition, caller = 'unknown') {
    if (!isHost) {
        logEvent('sendCommand:blocked', { reason: 'not host', caller });
        return;
    }
    if (!audioReady) {
        // play по кнопке до загрузки — не теряем, а запускаем после готовности
        if (action === 'play') {
            pendingPlayPosition = 0;
            statusEl.textContent = 'Запустим после загрузки трека...';
            logEvent('sendCommand:deferred-play', { caller });
            return;
        }
        if (action === 'seek') {
            // seek уйдёт по расписанию — scheduleCommand отложит его до готовности
            const pos = extraPosition !== undefined ? extraPosition : 0;
            const scheduledAt = Date.now() + LEAD_TIME_MS;
            dcSend({ type: 'command', action, position: pos, scheduledAt });
            scheduleCommand(action, pos, scheduledAt, true);
            return;
        }
        logEvent('sendCommand:skip', { action, caller, reason: 'audioReady=false' });
        statusEl.textContent = 'Сначала выбери трек';
        return;
    }
    if (action === 'pause') {
        // пауза отменяет гарантированный автозапуск (иначе трек сам возобновится)
        pendingAutoplay = false;
    }
    const position = extraPosition !== undefined ? extraPosition : audio.currentTime;
    const scheduledAt = Date.now() + LEAD_TIME_MS;
    const msg = { type: 'command', action, position, scheduledAt };
    logEvent('sendCommand', { caller, action, position, scheduledAt, state: snapshotState() });
    dcSend(msg);
    scheduleCommand(action, position, scheduledAt, true);
}

function scheduleCommand(action, position, hostScheduledAt, isLocalHost = false) {
    const localTargetTime = isLocalHost ? hostScheduledAt : hostScheduledAt - clockOffset;
    const delay = localTargetTime - Date.now();

    logEvent('scheduleCommand', { action, position, delay: Number(delay.toFixed(1)), isLocalHost });

    setTimeout(async () => {
        logEvent('scheduleCommand:fire', { action, position, audioReady, state: snapshotState() });
        if (!audioReady) {
            // трек ещё грузится — не теряем команду, а откладываем до готовности
            if (action === 'play') {
                pendingPlayPosition = position;
                if (position > 0) pendingSeekPosition = position;
                logEvent('scheduleCommand:deferred', { action: 'play', position });
            } else if (action === 'seek') {
                pendingSeekPosition = position;
                logEvent('scheduleCommand:deferred', { action: 'seek', position });
            } else {
                logEvent('scheduleCommand:skipped', { action, reason: 'audioReady=false' });
            }
            return;
        }

        if (action === 'play') {
            pendingPlayPosition = null;
            pendingSeekPosition = null;
            audio.currentTime = position;
            try {
                await audio.play();
                logEvent('scheduleCommand:played', { position });
                updatePlaybackUI(true);
                startPositionTimer();
            } catch (e) {
                logEvent('scheduleCommand:play-failed', { error: e.message });
            }
        } else if (action === 'pause') {
            audio.pause();
            updatePlaybackUI(false);
            stopPositionTimer();
            logEvent('scheduleCommand:paused');
        } else if (action === 'seek') {
            pendingSeekPosition = null;
            audio.currentTime = position;
            if (!audio.paused) startPositionTimer();
            logEvent('scheduleCommand:seeked', { position });
        }
    }, Math.max(0, delay));
}

function startPositionTimer() {
    stopPositionTimer();
    positionTimer = setInterval(() => {
        virtualPosition = audio.currentTime;
        if (!isSeeking) updateTrackProgressUI(audio.currentTime);
        updateKaraokeUI(audio.currentTime);
    }, 100);
}

function stopPositionTimer() {
    if (positionTimer) clearInterval(positionTimer);
    positionTimer = null;
    updateTrackProgressUI(audio.currentTime);
    updateKaraokeUI(audio.currentTime);
}

// --- Аудио-события ---
audio.addEventListener('play', () => {
    updatePlaybackUI(true);
    startPositionTimer();
    logEvent('audio:play', { currentTime: audio.currentTime, state: snapshotState() });
});
audio.addEventListener('timeupdate', () => {
    if (!isSeeking) updateTrackProgressUI(audio.currentTime);
    updateKaraokeUI(audio.currentTime);
});
audio.addEventListener('pause', () => {
    updatePlaybackUI(false);
    stopPositionTimer();
    logEvent('audio:pause', { currentTime: audio.currentTime, state: snapshotState() });
});
audio.addEventListener('waiting', () => logEvent('audio:waiting', { currentTime: audio.currentTime }));
audio.addEventListener('stalled', () => logEvent('audio:stalled', { currentTime: audio.currentTime }));
audio.addEventListener('canplay', () => logEvent('audio:canplay', { currentTime: audio.currentTime, duration: audio.duration }));
audio.addEventListener('seeking', () => logEvent('audio:seeking', { currentTime: audio.currentTime }));
audio.addEventListener('seeked', () => logEvent('audio:seeked', { currentTime: audio.currentTime }));
audio.addEventListener('error', () => {
    const e = audio.error;
    logEvent('audio:error', { code: e?.code, message: e?.message });
});

audio.addEventListener('ended', () => {
    logEvent('audio:ended', { currentTime: audio.currentTime, duration: audio.duration, state: snapshotState() });

    if (playlistMode === 'wave' && waveSessionId) {
        const track = playlist[playlistIndex];
        if (track?.id) {
            ipcRenderer.invoke('radio-feedback', waveSessionId, 'end', String(track.id))
                .catch(e => logEvent('wave:feedback:end:error', { error: errText(e) }));
        }
    }

    if (isReloading) {
        logEvent('audio:ended:ignored', { reason: 'isReloading' });
        return;
    }
    if (isHost) {
        nextTrack('ended');
    } else {
        logEvent('audio:ended:not-host-ignore');
    }
});

// --- Громкость ---
let lastVolume = 1;

function updateVolumeUI() {
    const v = audio.muted ? 0 : audio.volume;
    volumeBar.value = v;
    volumeLabel.textContent = Math.round(v * 100) + '%';
    if (audio.muted || audio.volume === 0) muteBtn.textContent = '🔇';
    else if (audio.volume < 0.34) muteBtn.textContent = '🔈';
    else if (audio.volume < 0.67) muteBtn.textContent = '🔉';
    else muteBtn.textContent = '🔊';
}

volumeBar.addEventListener('input', () => {
    const v = parseFloat(volumeBar.value);
    audio.muted = false;
    audio.volume = v;
    if (v > 0) lastVolume = v;
    updateVolumeUI();
});

muteBtn.addEventListener('click', () => {
    if (audio.muted || audio.volume === 0) {
        audio.muted = false;
        audio.volume = lastVolume > 0 ? lastVolume : 1;
    } else {
        lastVolume = audio.volume;
        audio.muted = true;
    }
    updateVolumeUI();
});

updateVolumeUI();

// --- Очередь ---
function updateQueueLabel() {
    if (playlist.length === 0 || playlistIndex < 0) {
        trackQueueEl.textContent = '';
        queuePanel.classList.remove('visible');
        closeQueueContextMenu();
        return;
    }
    let mode = '';
    if (playlistMode === 'wave') mode = '📻 ';
    else if (playlistMode === 'liked') mode = '❤️ ';
    const extra = (playlistMode === 'liked' && likedTotal > playlist.length)
        ? ` из ${likedTotal}`
        : '';
    trackQueueEl.textContent = `${mode}${playlistIndex + 1} / ${playlist.length}${extra}`;
    queuePanel.classList.add('visible');
    renderQueue();
}

function updateQueueLabelTextOnly() {
    if (!trackQueueEl || playlistIndex < 0 || playlist.length === 0) return;
    let mode = '';
    if (playlistMode === 'wave') mode = '📻 ';
    else if (playlistMode === 'liked') mode = '❤️ ';
    const extra = (playlistMode === 'liked' && likedTotal > playlist.length)
        ? ` из ${likedTotal}`
        : '';
    trackQueueEl.textContent = `${mode}${playlistIndex + 1} / ${playlist.length}${extra}`;
}

function renderQueue() {
    if (playlist.length === 0) {
        queueList.innerHTML = '<div class="queueEmpty">Пусто</div>';
        return;
    }

    queueList.innerHTML = '';
    playlist.forEach((t, idx) => {
        const item = document.createElement('div');
        item.className = 'queueItem' + (idx === playlistIndex ? ' current' : '');
        item.dataset.index = String(idx);

        // Drag & drop — только хост; ПКМ-меню (треки исполнителя) — всем
        if (isHost) {
            item.draggable = true;
            item.addEventListener('dragstart', onQueueDragStart);
            item.addEventListener('dragover', onQueueDragOver);
            item.addEventListener('dragleave', onQueueDragLeave);
            item.addEventListener('drop', onQueueDrop);
            item.addEventListener('dragend', onQueueDragEnd);
        }
        item.addEventListener('contextmenu', onQueueContextMenu);

        const cover = document.createElement('img');
        cover.className = 'queueCover';
        cover.loading = 'lazy';
        cover.decoding = 'async';
        if (t.cover) cover.src = t.cover;
        item.appendChild(cover);

        const info = document.createElement('div');
        info.className = 'queueInfo';

        const title = document.createElement('div');
        title.className = 'queueTitle';
        title.textContent = t.title + (t.version ? ` (${t.version})` : '');

        const artist = document.createElement('div');
        artist.className = 'queueArtist';
        artist.textContent = t.artists;

        info.appendChild(title);
        info.appendChild(artist);
        item.appendChild(info);

        const idxEl = document.createElement('div');
        idxEl.className = 'queueIndex';
        idxEl.textContent = idx + 1;
        item.appendChild(idxEl);

        item.appendChild(makeLikeButton(t.id));

        item.addEventListener('click', () => jumpToTrack(idx));
        queueList.appendChild(item);
    });

    requestAnimationFrame(() => {
        const current = queueList.querySelector('.queueItem.current');
        if (current) current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
}

// --- Drag & Drop в очереди ---
function onQueueDragStart(e) {
    const item = e.currentTarget;
    const idx = Number(item.dataset.index);
    if (!Number.isFinite(idx)) return;
    dragSrcIndex = idx;
    item.classList.add('dragging');
    try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(idx));
    } catch (err) { /* некоторые среды могут ругаться — это не критично */ }
}

function onQueueDragOver(e) {
    if (dragSrcIndex === -1) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch (err) { }

    const item = e.currentTarget;
    const idx = Number(item.dataset.index);
    if (!Number.isFinite(idx) || idx === dragSrcIndex) {
        item.classList.remove('drop-before', 'drop-after');
        return;
    }

    const rect = item.getBoundingClientRect();
    const isBefore = (e.clientY - rect.top) < rect.height / 2;

    queueList.querySelectorAll('.queueItem').forEach(el => {
        el.classList.remove('drop-before', 'drop-after');
    });
    item.classList.add(isBefore ? 'drop-before' : 'drop-after');
}

function onQueueDragLeave(e) {
    e.currentTarget.classList.remove('drop-before', 'drop-after');
}

function onQueueDrop(e) {
    e.preventDefault();
    const item = e.currentTarget;
    const idx = Number(item.dataset.index);
    item.classList.remove('drop-before', 'drop-after');

    if (!Number.isFinite(idx) || dragSrcIndex === -1) return;

    const rect = item.getBoundingClientRect();
    const isBefore = (e.clientY - rect.top) < rect.height / 2;

    let targetIdx = isBefore ? idx : idx + 1;
    if (dragSrcIndex < targetIdx) targetIdx--;
    if (targetIdx === dragSrcIndex) return;

    reorderPlaylist(dragSrcIndex, targetIdx);
}

function onQueueDragEnd() {
    dragSrcIndex = -1;
    queueList.querySelectorAll('.queueItem').forEach(el => {
        el.classList.remove('dragging', 'drop-before', 'drop-after');
    });
}

// Перенос элемента и FLIP-анимация
function reorderPlaylist(fromIdx, toIdx) {
    if (fromIdx === toIdx) return;
    if (fromIdx < 0 || toIdx < 0) return;
    if (fromIdx >= playlist.length || toIdx >= playlist.length) return;

    // FIRST: замеряем позиции ДО
    const beforeItems = [...queueList.querySelectorAll('.queueItem')];
    const firstRects = beforeItems.map(el => el.getBoundingClientRect());

    // Меняем массив
    const [moved] = playlist.splice(fromIdx, 1);
    playlist.splice(toIdx, 0, moved);

    // Корректируем текущий индекс
    if (playlistIndex === fromIdx) {
        playlistIndex = toIdx;
    } else if (fromIdx < playlistIndex && toIdx >= playlistIndex) {
        playlistIndex--;
    } else if (fromIdx > playlistIndex && toIdx <= playlistIndex) {
        playlistIndex++;
    }

    logEvent('ui:reorderPlaylist', { from: fromIdx, to: toIdx, newPlaylistIndex: playlistIndex });

    // Перерисовываем
    renderQueue();
    updateQueueLabelTextOnly();

    // LAST + INVERT + PLAY: анимируем
    const afterItems = [...queueList.querySelectorAll('.queueItem')];
    afterItems.forEach((el, i) => {
        const first = firstRects[i];
        if (!first) return;
        const last = el.getBoundingClientRect();
        const dx = first.left - last.left;
        const dy = first.top - last.top;
        if (dx === 0 && dy === 0) return;

        el.style.transition = 'none';
        el.style.transform = `translate(${dx}px, ${dy}px)`;

        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                el.style.transition = 'transform 340ms cubic-bezier(.22,.61,.36,1)';
                el.style.transform = '';
                const cleanup = () => {
                    el.style.transition = '';
                    el.style.transform = '';
                    el.removeEventListener('transitionend', cleanup);
                };
                el.addEventListener('transitionend', cleanup, { once: true });
            });
        });
    });

    // Синхронизируем с партнёром
    broadcastPlaylist();
}

// --- Контекстное меню (ПКМ) — универсальное ---
function openContextMenu(x, y, items) {
    closeQueueContextMenu();
    if (!items.length) return;

    contextMenuEl = document.createElement('div');
    contextMenuEl.id = 'queueContextMenu';
    contextMenuEl.innerHTML = items
        .map((it, i) => `
            <button type="button" data-idx="${i}">
                <span class="menuIcon">${it.icon}</span>
                <span>${it.label}</span>
            </button>
        `)
        .join('');
    document.body.appendChild(contextMenuEl);

    // Позиционируем, не вылезая за экран
    const rect = contextMenuEl.getBoundingClientRect();
    const maxX = window.innerWidth - rect.width - 8;
    const maxY = window.innerHeight - rect.height - 8;
    contextMenuEl.style.left = `${Math.min(x, maxX)}px`;
    contextMenuEl.style.top = `${Math.min(y, maxY)}px`;

    contextMenuEl.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-idx]');
        if (!btn) return;
        const item = items[Number(btn.dataset.idx)];
        closeQueueContextMenu();
        item.onClick();
    });

    // Закрытие по клику вне и Escape
    setTimeout(() => {
        window.addEventListener('mousedown', onDocClickCloseCtxMenu, { once: true });
        window.addEventListener('keydown', onEscCloseCtxMenu, { once: true });
    }, 0);
}

function artistMenuItems(track) {
    if (!track) return [];
    // у трека может быть несколько исполнителей — по пункту на каждого
    const list = Array.isArray(track.artistsList)
        ? track.artistsList.filter(a => a && a.id)
        : [];
    if (list.length > 1) {
        return list.map(a => ({
            icon: '🎤',
            label: `Смотреть треки: ${a.name || a.id}`,
            onClick: () => openArtist(a.id, a.name)
        }));
    }
    if (list.length === 1) {
        return [{
            icon: '🎤',
            label: 'Смотреть треки исполнителя',
            onClick: () => openArtist(list[0].id, list[0].name)
        }];
    }
    // fallback: только основной исполнитель
    if (track.artistId) {
        return [{
            icon: '🎤',
            label: 'Смотреть треки исполнителя',
            onClick: () => openArtist(track.artistId, track.artistName)
        }];
    }
    return [];
}

// --- Контекстное меню очереди (ПКМ) ---
function onQueueContextMenu(e) {
    e.preventDefault();
    const idx = Number(e.currentTarget.dataset.index);
    if (!Number.isFinite(idx)) return;
    const track = playlist[idx];
    if (!track) return;

    const items = [...artistMenuItems(track)];
    if (isHost) {
        items.push(
            { icon: '⏭', label: 'Играть следующим', onClick: () => moveTrackToPlayNext(idx) },
            { icon: '⬆', label: 'В начало очереди', onClick: () => moveTrackToStart(idx) },
            { icon: '⬇', label: 'В конец очереди', onClick: () => moveTrackToEnd(idx) }
        );
    }
    openContextMenu(e.clientX, e.clientY, items);
}

function closeQueueContextMenu() {
    if (contextMenuEl) {
        contextMenuEl.remove();
        contextMenuEl = null;
    }
}

function onDocClickCloseCtxMenu(e) {
    if (contextMenuEl && contextMenuEl.contains(e.target)) return;
    closeQueueContextMenu();
}

function onEscCloseCtxMenu(e) {
    if (e.key === 'Escape') closeQueueContextMenu();
}

function moveTrackToStart(idx) {
    if (!isHost) return;
    if (idx <= 0 || idx >= playlist.length) return;
    logEvent('ui:moveTrackToStart', { from: idx });
    reorderPlaylist(idx, 0);
}

function moveTrackToEnd(idx) {
    if (!isHost) return;
    if (idx < 0 || idx >= playlist.length - 1) return;
    logEvent('ui:moveTrackToEnd', { from: idx, to: playlist.length - 1 });
    reorderPlaylist(idx, playlist.length - 1);
}

// «Играть следующим»: ставим трек сразу после текущего
// (только для треков, которые ещё не играли)
function moveTrackToPlayNext(idx) {
    if (!isHost) return;
    const target = playlistIndex + 1;
    if (idx <= playlistIndex || idx >= playlist.length) return;
    if (idx === target) return; // уже следующий
    logEvent('ui:moveTrackToPlayNext', { from: idx, to: target, currentIndex: playlistIndex });
    reorderPlaylist(idx, target);
}

// Закрываем ПКМ-меню при скролле и ресайзе
queueList.addEventListener('scroll', closeQueueContextMenu, { passive: true });
window.addEventListener('resize', closeQueueContextMenu);

// --- Прыжок к треку ---
async function jumpToTrack(index) {
    logEvent('ui:jumpToTrack', { index, isHost });
    if (!isHost) {
        statusEl.textContent = 'Менять трек может только хост';
        return;
    }
    if (index < 0 || index >= playlist.length) return;
    if (index === playlistIndex && audioReady) {
        sendCommand('seek', 0, 'jump-restart');
        return;
    }
    playlistIndex = index;
    await playCurrent('jump');
}

// --- Передача хоста (только host-режим) ---
function transferHost() {
    if (ROOM_MODE === 'equal') {
        logEvent('transferHost:blocked', { reason: 'equal mode' });
        return;
    }
    if (!isHost) {
        logEvent('transferHost:blocked', { reason: 'not host' });
        return;
    }
    if (!dataChannel || dataChannel.readyState !== 'open') {
        statusEl.textContent = 'Партнёр не подключён';
        return;
    }

    const newHostRole = 'host'; // v2: получатель host-changed всегда становится хостом
    logEvent('transferHost:send', { newHostRole, playlistLen: playlist.length, idx: playlistIndex });

    dcSend({
        type: 'host-changed',
        newHostRole,
        lyricsTrackId: currentTrackForLyrics?.id ? String(currentTrackForLyrics.id) : null,
        lyricsResult: currentLyricsResult || null
    });
    // плейлист уходит отдельно, кусками (679 треков одним сообщением не влезут)
    broadcastPlaylist();

    // уведомляем signaling-сервер, чтобы при обрыве promote ушёл правильному
    wsSendSafe({ type: 'host-transfer', to: partnerId });

    isHost = false;
    role = 'listener';
    updateUIForRole();
    statusEl.textContent = '👑 Ты передал права хоста партнёру';
}

// --- UI события ---
searchBtn.addEventListener('click', doSearch);
searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
});

waveBtn.addEventListener('click', startWave);
likedBtn.addEventListener('click', (e) => startLiked(e.shiftKey));
transferHostBtn.addEventListener('click', transferHost);

seekBar.addEventListener('input', () => {
    if (!isHost) return;
    isSeeking = true;
    updateTrackProgressUI(parseFloat(seekBar.value));
});

seekBar.addEventListener('change', () => {
    if (!isHost) return;
    const newPos = parseFloat(seekBar.value);
    logEvent('ui:seek', { newPos });
    isSeeking = false;
    updateTrackProgressUI(newPos);
    sendCommand('seek', newPos, 'seek-bar');
});

playBtn.addEventListener('click', () => sendCommand('play', undefined, 'play-btn'));
pauseBtn.addEventListener('click', () => sendCommand('pause', undefined, 'pause-btn'));
prevBtn.addEventListener('click', () => prevTrack('button'));
nextBtn.addEventListener('click', () => nextTrack('button'));

window.addEventListener('keydown', (e) => {
    const inInput = e.target.tagName === 'INPUT';
    if (e.code === 'Space' && audioReady && !inInput && isHost) {
        e.preventDefault();
        if (audio.paused) sendCommand('play', undefined, 'space-hotkey');
        else sendCommand('pause', undefined, 'space-hotkey');
    } else if (e.code === 'ArrowRight' && !inInput && isHost) {
        e.preventDefault();
        nextTrack('hotkey-right');
    } else if (e.code === 'ArrowLeft' && !inInput && isHost) {
        e.preventDefault();
        prevTrack('hotkey-left');
    }
});

function updateRoomModeUI() {
    roomModeHostBtn?.classList.toggle('active', ROOM_MODE !== 'equal');
    roomModeEqualBtn?.classList.toggle('active', ROOM_MODE === 'equal');
}

if (roomModeHostBtn) {
    roomModeHostBtn.addEventListener('click', () => {
        ROOM_MODE = 'host';
        updateRoomModeUI();
    });
}
if (roomModeEqualBtn) {
    roomModeEqualBtn.addEventListener('click', () => {
        ROOM_MODE = 'equal';
        updateRoomModeUI();
    });
}

// --- Согласование смены режима ---
function modeLabel(mode) {
    return mode === 'equal' ? '🤝 Равноправные' : '👑 Хост';
}

function closeModeRequestModal() {
    if (modeRequestModal) modeRequestModal.classList.remove('visible');
}

if (modeRequestAcceptBtn) {
    modeRequestAcceptBtn.addEventListener('click', () => {
        wsSendSafe({ type: 'mode-response', approved: true });
        closeModeRequestModal();
    });
}
if (modeRequestRejectBtn) {
    modeRequestRejectBtn.addEventListener('click', () => {
        wsSendSafe({ type: 'mode-response', approved: false });
        closeModeRequestModal();
    });
}

function handleModeChanged(msg) {
    const changed = ROOM_MODE !== (msg.mode === 'equal' ? 'equal' : 'host');
    ROOM_MODE = msg.mode === 'equal' ? 'equal' : 'host';
    if (typeof msg.isHost === 'boolean') {
        isHost = msg.isHost;
        role = isHost ? 'host' : 'listener';
    }
    updateRoomModeUI();
    updateUIForRole();
    closeModeRequestModal();
    statusEl.textContent = changed ? `Режим комнаты: ${modeLabel(ROOM_MODE)}` : statusEl.textContent;
    logEvent('room:mode-changed', { mode: ROOM_MODE, isHost });
    if (pendingReloadAfterMode) {
        pendingReloadAfterMode = false;
        window.location.reload();
    }
}

// --- Настройки ---
settingsBtn.addEventListener('click', async () => {
    try {
        const config = await ipcRenderer.invoke('settings-load');
        if (config) {
            ymTokenInput.value = config.ymToken || '';
            ymUidInput.value = config.ymUid || '';
            signalingUrlInput.value = config.signalingUrl || 'ws://localhost:8080';
            roomNameInput.value = config.roomName || 'test-room-1';
            ROOM_MODE = config.roomMode === 'equal' ? 'equal' : 'host';
        }
    } catch (err) {
        logEvent('settings:load:error', { error: errText(err) });
    }
    updateRoomModeUI();
    settingsModal.classList.add('visible');
});

settingsCancelBtn.addEventListener('click', () => {
    settingsModal.classList.remove('visible');
});

settingsSaveBtn.addEventListener('click', async () => {
    const config = {
        ymToken: ymTokenInput.value.trim(),
        ymUid: ymUidInput.value.trim(),
        signalingUrl: signalingUrlInput.value.trim() || 'ws://localhost:8080',
        roomName: roomNameInput.value.trim() || 'test-room-1',
        roomMode: ROOM_MODE === 'equal' ? 'equal' : 'host',
        searchMode: SEARCH_MODE
    };

    // режим ДО сохранения — чтобы понять, меняем ли мы его на лету
    let previousRoomMode = null;
    try {
        const before = await ipcRenderer.invoke('settings-load');
        if (before) previousRoomMode = before.roomMode === 'equal' ? 'equal' : 'host';
    } catch (e) { /* нет файла — считаем host */ }

    logEvent('settings:save', { hasToken: !!config.ymToken, ymUid: config.ymUid, signalingUrl: config.signalingUrl, roomName: config.roomName, roomMode: config.roomMode, searchMode: config.searchMode });

    try {
        const result = await ipcRenderer.invoke('settings-save', config);
        if (result.success) {
            logEvent('settings:saved:reloading');
            settingsModal.classList.remove('visible');

            const modeChanged = previousRoomMode !== null && previousRoomMode !== config.roomMode;
            const connected = ws && ws.readyState === WebSocket.OPEN && Boolean(myId);

            if (modeChanged && connected) {
                // живая смена режима — через согласование партнёра, без перезагрузки
                pendingReloadAfterMode = true;
                updateRoomModeUI();
                wsSendSafe({ type: 'set-mode', mode: config.roomMode });
                statusEl.textContent = `⏳ Ожидаем согласие партнёра на режим ${modeLabel(config.roomMode)}...`;
                logEvent('room:set-mode', { mode: config.roomMode, from: previousRoomMode });
                return;
            }

            window.location.reload();
        } else {
            alert('Ошибка сохранения: ' + result.error);
        }
    } catch (err) {
        logEvent('settings:save:error', { error: errText(err) });
        alert('Ошибка сохранения: ' + errText(err));
    }
});

settingsModal.addEventListener('click', (e) => {
    if (e.target === settingsModal) {
        settingsModal.classList.remove('visible');
    }
});

if (logBtn) {
    logBtn.addEventListener('click', async () => {
        const p = await ipcRenderer.invoke('log-open');
        logEvent('ui:log-open', { path: p });
    });
}

if (oauthLoginBtn) {
    oauthLoginBtn.addEventListener('click', async () => {
        try {
            logEvent('ui:oauth-login:start');
            statusEl.textContent = 'Открываем окно авторизации Яндекса...';

            const result = await ipcRenderer.invoke('oauth-login');

            if (result.success) {
                logEvent('ui:oauth-login:success', { hasToken: true, expiresIn: result.expiresIn, uid: result.uid || null });
                statusEl.textContent = result.uid
                    ? `Авторизация успешна! Токен и UID (${result.uid}) сохранены.`
                    : 'Авторизация успешна! Токен сохранён.';

                // подтягиваем актуальные настройки из бэкенда (там уже токен + авто-UID),
                // НЕ пересохраняем форму — иначе пустой ymUid из-input затрёт автоопределённый
                try {
                    const cfg = await ipcRenderer.invoke('settings-load');
                    if (cfg) {
                        ymTokenInput.value = cfg.ymToken || '';
                        ymUidInput.value = cfg.ymUid || '';
                        signalingUrlInput.value = cfg.signalingUrl || 'ws://localhost:8080';
                        roomNameInput.value = cfg.roomName || 'test-room-1';
                        ROOM_MODE = cfg.roomMode === 'equal' ? 'equal' : 'host';
                    }
                } catch (e) {
                    logEvent('ui:oauth-login:reload-settings', { error: errText(e) });
                }

                settingsModal.classList.remove('visible');
                window.location.reload();
            } else {
                logEvent('ui:oauth-login:failed', { error: result.error });
                statusEl.textContent = 'Ошибка авторизации: ' + result.error;
                alert('Не удалось войти через Яндекс: ' + result.error);
            }
        } catch (err) {
            logEvent('ui:oauth-login:error', { error: errText(err) });
            alert('Ошибка: ' + errText(err));
        }
    });
}

// --- Init ---
(async () => {
    try {
        const config = await ipcRenderer.invoke('settings-load');
        if (config) {
            if (config.signalingUrl) SIGNALING_URL = config.signalingUrl;
            if (config.roomName) ROOM = config.roomName;
            if (config.searchMode) SEARCH_MODE = config.searchMode;
            ROOM_MODE = config.roomMode === 'equal' ? 'equal' : 'host';
        }
    } catch (err) {
        logEvent('init:settings-load-error', { error: errText(err) });
    }
    logEvent('init:session-start', { room: ROOM, url: SIGNALING_URL });
    updatePlaybackUI(false);
    updateUIForRole();
    try {
        const isMaximized = await ipcRenderer.invoke('window-is-maximized');
        setMaximizeButtonState(Boolean(isMaximized));
    } catch (err) {
        logEvent('window:state:error', { error: errText(err) });
    }
    connectSignaling();
    void fetchLikedIds();
})();

// Аккуратно закрываем signaling при выходе
window.addEventListener('beforeunload', () => {
    intentionalWsClose = true;
    stopHeartbeat();
    clearTimeout(wsReconnectTimer);
    if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'leave' })); } catch (e) { }
    }
    try { ws?.close(); } catch (e) { }
});