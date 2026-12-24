// --- Signaling-сервер v2.1 для Sync YND Music ---
//
// Протокол:
//   → { type: 'join', room, name?, mode? }   mode: 'host' (по умолчанию) | 'equal'
//   ← { type: 'joined', self: {id, isHost, name, pairRole}, peers: [...], mode }
//     * isHost  — права управления (equal: все true; host: первый вошедший)
//     * pairRole — кто инициирует P2P-соединение (по порядку входа, всегда: первый = offerer)
//   ← { type: 'peer-joined', peer } / peer-left / host-promoted (только host-режим)
//   → { type: 'signal', to, data }  — адресная доставка offer/answer/ice
//   → { type: 'host-transfer', to } — только для host-режима
//   → { type: 'hb' } → ← { type: 'hb-ack' }
//
// Режим комнаты задаёт создатель (первый вошедший); остальные подключаются к готовому режиму.
//
// Запуск: PORT=8080 node server.js

const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 8080);
const MAX_ROOM_SIZE = Number(process.env.MAX_ROOM_SIZE || 8);
const HB_INTERVAL_MS = Number(process.env.HB_INTERVAL_MS || 15000);
const STALE_MS = Number(process.env.STALE_MS || 45000);
const MAX_MSG_BYTES = 256 * 1024;
const CLOUDFLARED_URL =
  'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function shortId() {
  return Math.random().toString(36).slice(2, 10);
}

// roomName -> { mode: 'host'|'equal', members: Map<clientId, member>, pending: null|{...} }
const rooms = new Map();

const MODE_REQUEST_TIMEOUT_MS = 30000;

function roomPeers(room) {
  return [...room.members.values()].map((m) => ({
    id: m.id,
    name: m.name,
    isHost: m.isHost
  }));
}

function send(member, msg) {
  if (!member || member.ws.readyState !== member.ws.OPEN) return false;
  try {
    member.ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    log(`send error to ${member.id}:`, e.message);
    return false;
  }
}

function broadcast(room, msg, exceptId = null) {
  for (const m of room.members.values()) {
    if (exceptId && m.id === exceptId) continue;
    send(m, msg);
  }
}

function promoteNewHost(room, roomName, reason) {
  if (room.members.size === 0) return;
  const members = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  const next = members[0];
  next.isHost = true;
  broadcast(room, {
    type: 'host-promoted',
    host: { id: next.id, name: next.name },
    reason
  });
  log(`room "${roomName}": host promoted -> ${next.id} (${next.name}) [${reason}]`);
}

// Применяем новый режим: раздаём права и уведомляем каждого его ролью
function applyRoomMode(room, roomName, mode) {
  room.mode = mode;
  const members = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  members.forEach((m, i) => {
    m.isHost = mode === 'equal' ? true : i === 0;
  });
  for (const m of members) {
    send(m, { type: 'mode-changed', mode, isHost: m.isHost });
  }
  log(`room "${roomName}": mode changed -> ${mode}`);
}

// Завершаем запрос смены режима: approved=true — применяем, false — отказ
function resolveModeRequest(room, roomName, approved, rejectedBy, reason) {
  if (!room.pending) return;
  clearTimeout(room.pending.timer);
  const pending = room.pending;
  room.pending = null;

  // остальным закрываем всплывающее окно
  broadcast(room, { type: 'mode-request-cancelled' }, pending.fromId);

  if (approved) {
    applyRoomMode(room, roomName, pending.mode);
  } else {
    const requester = room.members.get(pending.fromId);
    if (requester) {
      send(requester, { type: 'mode-rejected', mode: pending.mode, by: rejectedBy, reason });
    }
    log(`room "${roomName}": mode request rejected (${reason})`);
  }
}

function cancelModeRequest(room, roomName, reason) {
  if (!room.pending) return;
  clearTimeout(room.pending.timer);
  const fromId = room.pending.fromId;
  room.pending = null;
  broadcast(room, { type: 'mode-request-cancelled' }, fromId);
  log(`room "${roomName}": mode request cancelled (${reason})`);
}

function leaveRoom(member, reason) {
  const roomName = member.room;
  if (!roomName) return;
  member.room = null;

  const room = rooms.get(roomName);
  if (!room) return;

  room.members.delete(member.id);
  const wasHost = member.isHost;
  member.isHost = false;

  log(`room "${roomName}": peer-left ${member.id} (${member.name}) [${reason}], left: ${room.members.size}`);

  if (room.members.size === 0) {
    if (room.pending) {
      clearTimeout(room.pending.timer);
      room.pending = null;
    }
    rooms.delete(roomName);
    log(`room "${roomName}": removed (empty)`);
    return;
  }

  // активный запрос смены режима: ушёл запросчик или голосовавший
  if (room.pending) {
    if (room.pending.fromId === member.id) {
      cancelModeRequest(room, roomName, 'requester-left');
    } else {
      room.pending.required = Math.max(0, room.pending.required - 1);
      if ((room.pending.approvals || 0) >= room.pending.required) {
        resolveModeRequest(room, roomName, true, null, null);
      }
    }
  }

  broadcast(room, {
    type: 'peer-left',
    peerId: member.id,
    wasHost,
    reason
  });

  if (room.mode === 'host' && wasHost) {
    promoteNewHost(room, roomName, reason);
  }

  // если ушёл инициатор P2P (offerer) — переназначаем роль самому раннему оставшемуся
  if (member.pairRole === 'offerer' && room.members.size > 0) {
    const members = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    const next = members[0];
    if (next.pairRole !== 'offerer') {
      next.pairRole = 'offerer';
      send(next, { type: 'pair-role-changed', pairRole: 'offerer' });
      log(`room "${roomName}": pairRole offerer -> ${next.id} (${next.name})`);
    }
  }
}

const wss = new WebSocketServer({ port: PORT });

wss.on('connection', (ws, req) => {
  const member = {
    ws,
    id: shortId(),
    name: null,
    room: null,
    isHost: false,
    pairRole: 'answerer',
    joinedAt: 0,
    lastSeen: Date.now()
  };

  log(`connection ${member.id} from ${req.socket.remoteAddress || 'unknown'}`);

  send(member, { type: 'hello', id: member.id });

  ws.on('message', (raw) => {
    member.lastSeen = Date.now();

    if (raw.length > MAX_MSG_BYTES) {
      send(member, { type: 'error', code: 'msg-too-large', message: 'Сообщение слишком большое' });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      send(member, { type: 'error', code: 'bad-json', message: 'Некорректный JSON' });
      return;
    }

    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      send(member, { type: 'error', code: 'bad-msg', message: 'Ожидается объект с полем type' });
      return;
    }

    try {
      handleMessage(member, msg);
    } catch (e) {
      // любое исключение в обработке не должно ронять сервер
      log(`handle error (${msg.type}) from ${member.id}:`, e.stack || e.message);
      send(member, { type: 'error', code: 'internal', message: 'Внутренняя ошибка сервера' });
    }
  });

  ws.on('pong', () => {
    member.lastSeen = Date.now();
  });

  ws.on('close', () => {
    leaveRoom(member, 'disconnect');
  });

  ws.on('error', (err) => {
    log(`socket error ${member.id}:`, err.message);
    try { ws.terminate(); } catch (e) { }
  });
});

function handleMessage(member, msg) {
  switch (msg.type) {
    //Heartbeat от клиента — подтверждаем отдельным типом, чтобы не было ping-pong эха
    case 'hb': {
      send(member, { type: 'hb-ack' });
      return;
    }

    case 'join': {
      // уже в комнате — выходим из старой (реконнект в другую комнату)
      if (member.room) leaveRoom(member, 'rejoin');

      const roomName = String(msg.room || '').trim().slice(0, 64);
      if (!/^[A-Za-z0-9_.\-:]{1,64}$/.test(roomName)) {
        send(member, {
          type: 'error',
          code: 'bad-room',
          message: 'Некорректное имя комнаты (разрешены латиница, цифры, _ . - :)'
        });
        return;
      }

      let room = rooms.get(roomName);
      if (!room) {
        // комнату создаёт первый вошедший — он же задаёт режим
        const mode = msg.mode === 'equal' ? 'equal' : 'host';
        room = { mode, members: new Map() };
        rooms.set(roomName, room);
        log(`room "${roomName}": created (mode: ${mode})`);
      }

      if (room.members.size >= MAX_ROOM_SIZE) {
        send(member, {
          type: 'error',
          code: 'room-full',
          message: `Комната "${roomName}" заполнена (макс. ${MAX_ROOM_SIZE})`
        });
        log(`room "${roomName}": join rejected (full)`);
        return;
      }

      member.name = String(msg.name || '').trim().slice(0, 32) || member.id;
      member.room = roomName;
      // equal: права у всех; host: права у первого вошедшего
      member.isHost = room.mode === 'equal' ? true : room.members.size === 0;
      // pairRole — кто инициирует P2P: всегда по порядку входа
      member.pairRole = room.members.size === 0 ? 'offerer' : 'answerer';
      member.joinedAt = Date.now();
      room.members.set(member.id, member);

      send(member, {
        type: 'joined',
        mode: room.mode,
        self: {
          id: member.id,
          isHost: member.isHost,
          name: member.name,
          pairRole: member.pairRole
        },
        peers: roomPeers(room).filter((p) => p.id !== member.id)
      });

      broadcast(
        room,
        { type: 'peer-joined', peer: { id: member.id, name: member.name, isHost: member.isHost } },
        member.id
      );

      log(`room "${roomName}": joined ${member.id} (${member.name}) as ${member.isHost ? 'HOST' : 'listener'} / pair=${member.pairRole}, mode=${room.mode}, total: ${room.members.size}`);
      return;
    }

    case 'leave': {
      const roomName = member.room;
      leaveRoom(member, 'leave');
      send(member, { type: 'left' });
      if (roomName) log(`room "${roomName}": leave ok ${member.id}`);
      return;
    }

    case 'signal': {
      if (!member.room) {
        send(member, { type: 'error', code: 'not-in-room', message: 'Сначала войди в комнату' });
        return;
      }
      const room = rooms.get(member.room);
      if (!room) return;

      const to = String(msg.to || '');
      const target = room.members.get(to);
      if (!target) {
        send(member, { type: 'error', code: 'peer-not-found', message: `Участник ${to} не найден` });
        return;
      }

      const data = msg.data;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') {
        send(member, { type: 'error', code: 'bad-signal', message: 'Ожидается data.type' });
        return;
      }

      send(target, { type: 'signal', from: member.id, data });
      return;
    }

    case 'host-transfer': {
      if (!member.room) return;
      const room = rooms.get(member.room);
      if (!room) return;
      if (room.mode !== 'host') {
        // в равноправной комнате передача хоста не имеет смысла
        send(member, { type: 'error', code: 'not-allowed', message: 'В равноправной комнате все хосты' });
        return;
      }
      const to = String(msg.to || '');
      const target = room.members.get(to);
      if (!target) {
        send(member, { type: 'error', code: 'peer-not-found', message: `Участник ${to} не найден` });
        return;
      }

      member.isHost = false;
      target.isHost = true;
      broadcast(room, { type: 'host-promoted', host: { id: target.id, name: target.name }, reason: 'transfer' });
      log(`room "${member.room}": host transferred ${member.id} -> ${target.id}`);
      return;
    }

    case 'set-mode': {
      if (!member.room) {
        send(member, { type: 'error', code: 'not-in-room', message: 'Сначала войди в комнату' });
        return;
      }
      const room = rooms.get(member.room);
      if (!room) return;

      const requested = msg.mode === 'equal' ? 'equal' : 'host';
      const roomName = member.room;

      // режим не меняется — просто подтверждаем текущее состояние
      if (requested === room.mode) {
        send(member, { type: 'mode-changed', mode: room.mode, isHost: member.isHost });
        return;
      }

      const others = [...room.members.values()].filter((m) => m.id !== member.id);

      // никого нет в комнате — применяем сразу
      if (others.length === 0) {
        applyRoomMode(room, roomName, requested);
        send(member, { type: 'mode-changed', mode: room.mode, isHost: member.isHost });
        return;
      }

      // уже есть активный запрос — новый отклоняем
      if (room.pending) {
        send(member, { type: 'error', code: 'mode-pending', message: 'Запрос смены режима уже рассматривается' });
        return;
      }

      // отправляем запрос на согласие остальным
      room.pending = {
        mode: requested,
        fromId: member.id,
        fromName: member.name,
        required: others.length,
        approvals: 0,
        timer: null
      };
      room.pending.timer = setTimeout(() => {
        resolveModeRequest(room, roomName, false, null, 'timeout');
      }, MODE_REQUEST_TIMEOUT_MS);

      for (const o of others) {
        send(o, { type: 'mode-request', mode: requested, from: member.id, fromName: member.name });
      }
      log(`room "${roomName}": mode request ${requested} from ${member.id} (${member.name}), ожидаем ${others.length} голос(ов)`);
      return;
    }

    case 'mode-response': {
      if (!member.room) return;
      const room = rooms.get(member.room);
      if (!room || !room.pending) return;
      if (member.id === room.pending.fromId) return; // запросчик не голосует

      const approved = msg.approved === true;
      if (!approved) {
        resolveModeRequest(room, member.room, false, member.name, 'declined');
        return;
      }

      room.pending.approvals = (room.pending.approvals || 0) + 1;
      log(`room "${member.room}": mode vote YES from ${member.id} (${room.pending.approvals}/${room.pending.required})`);
      if (room.pending.approvals >= room.pending.required) {
        resolveModeRequest(room, member.room, true, null, null);
      }
      return;
    }

    default:
      // неизвестные типы игнорируем молча (совместимость вперёд)
      log(`unknown msg type "${msg.type}" from ${member.id}`);
  }
}

//Heartbeat: сервер пингует всех и отсекает мёртвых
setInterval(() => {
  const now = Date.now();
  for (const [roomName, room] of rooms) {
    for (const m of [...room.members.values()]) {
      if (now - m.lastSeen > STALE_MS) {
        log(`room "${roomName}": stale peer ${m.id}, terminating`);
        try { m.ws.terminate(); } catch (e) { }
        leaveRoom(m, 'stale');
      } else if (m.ws.readyState === m.ws.OPEN) {
        // приложение-level hb — клиент отвечает типом hb
        send(m, { type: 'hb' });
        // транспортный ping для fast-path детекта
        try { m.ws.ping(); } catch (e) { }
      }
    }
  }
}, HB_INTERVAL_MS);

// Статистика раз в минуту
setInterval(() => {
  const totalMembers = [...rooms.values()].reduce((acc, r) => acc + r.members.size, 0);
  log(`stats: rooms=${rooms.size} members=${totalMembers}`);
}, 60000);

// Сервер не должен падать из-за необработанных исключений
process.on('uncaughtException', (err) => {
  log('uncaughtException:', err.stack || err.message);
});
process.on('unhandledRejection', (err) => {
  log('unhandledRejection:', err instanceof Error ? err.stack : String(err));
});

wss.on('error', (err) => {
  log('wss error:', err.message);
});

// --- Cloudflared-туннель: публичная ссылка для друга ---

// директория, куда можно писать (рядом с exe или со скриптом в dev-режиме)
function writableDir() {
  const arg1 = process.argv[1] || '';
  if (arg1 && arg1.toLowerCase().endsWith('.js')) {
    return path.dirname(path.resolve(arg1));
  }
  return path.dirname(process.execPath);
}

function findCloudflared() {
  const local = path.join(writableDir(), 'cloudflared.exe');
  if (fs.existsSync(local)) return local;
  return null;
}

async function ensureCloudflared() {
  let p = findCloudflared();
  if (p) return p;
  if (process.env.CLOUDFLARED_DISABLE === '1') return null;

  console.log('☁️  cloudflared не найден — скачиваю (~18 МБ, один раз)...');
  try {
    const res = await fetch(CLOUDFLARED_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(path.join(writableDir(), 'cloudflared.exe'), buf);
    console.log('✅ cloudflared скачан');
    return findCloudflared();
  } catch (e) {
    console.log('⚠️ Не смог скачать cloudflared: ' + e.message);
    return null;
  }
}

function startTunnel(port) {
  return (async () => {
    if (process.env.TUNNEL === '0') {
      console.log('☁️  Туннель отключён (TUNNEL=0)');
      return;
    }
    const cf = await ensureCloudflared();
    if (!cf) {
      console.log('');
      console.log('ℹ️  Для публичной ссылки другу:');
      console.log('    скачай cloudflared.exe и положи рядом с сервером, затем перезапусти');
      console.log('    ' + CLOUDFLARED_URL);
      return;
    }

    console.log('☁️  Поднимаю cloudflared-туннель...');
    const child = spawn(cf, ['tunnel', '--url', 'http://localhost:' + port, '--no-autoupdate'], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let printed = false;
    const scan = (data) => {
      const m = String(data).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && !printed) {
        printed = true;
        console.log('');
        console.log('==========================================================');
        console.log('🔗 ССЫЛКА ДЛЯ ДРУГА — в настройках клиента, поле');
        console.log('   «Адрес Signaling-сервера»:');
        console.log('');
        console.log('   ' + m[0].replace('https://', 'wss://'));
        console.log('');
        console.log('   Название комнаты должно совпадать у вас обоих.');
        console.log('==========================================================');
        console.log('');
      }
    };
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('exit', (code) => {
      printed = false;
      console.log('cloudflared завершился (код ' + code + '), ссылка больше не действительна');
    });
  })();
}

log(`Signaling v2.1 запущен на порту ${PORT} (max room size: ${MAX_ROOM_SIZE})`);
startTunnel(PORT);
