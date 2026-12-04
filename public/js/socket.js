// Socket.IO connection, localStorage token persistence, and server clock offset sync.

const SESSION_PREFIX = 'ipl_auction_session_';

export function getSavedSession(roomCode) {
  if (!roomCode) return null;
  try {
    const raw = localStorage.getItem(`${SESSION_PREFIX}${roomCode.toUpperCase()}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSession(roomCode, data) {
  if (!roomCode) return;
  try {
    const existing = getSavedSession(roomCode) || {};
    localStorage.setItem(
      `${SESSION_PREFIX}${roomCode.toUpperCase()}`,
      JSON.stringify({ ...existing, ...data, roomCode: roomCode.toUpperCase() })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function clearSession(roomCode) {
  if (!roomCode) return;
  try {
    localStorage.removeItem(`${SESSION_PREFIX}${roomCode.toUpperCase()}`);
  } catch {
    // Ignore
  }
}

export function createRoomSocket() {
  if (typeof window.io !== 'function') {
    throw new Error('Socket.IO client library failed to load.');
  }

  const socket = window.io({
    transports: ['websocket', 'polling'],
  });

  let serverOffsetMs = 0;

  function syncClock() {
    socket.emit('time:ping', Date.now());
  }

  socket.on('connect', () => {
    syncClock();
  });

  socket.on('time:pong', ({ clientSentAt, serverNow }) => {
    const rtt = Date.now() - clientSentAt;
    const estimatedServerNow = serverNow + rtt / 2;
    serverOffsetMs = estimatedServerNow - Date.now();
  });

  function updateOffsetFromServerNow(serverNow) {
    if (typeof serverNow === 'number') {
      serverOffsetMs = serverNow - Date.now();
    }
  }

  function getServerNow() {
    return Date.now() + serverOffsetMs;
  }

  return {
    socket,
    syncClock,
    updateOffsetFromServerNow,
    getServerNow,
  };
}
