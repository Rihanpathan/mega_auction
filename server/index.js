import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import {
  BASE_PRICE_LAKH,
  BID_INCREMENTS,
  CATEGORIES,
  DEFAULT_SETTINGS,
  SCORING_CONFIG,
  SETTING_BOUNDS,
  TIER_RATING,
  TIERS,
} from '../config/rules.js';
import { TEAMS } from '../config/teams.js';
import { buildPlayers } from '../scripts/build-players.js';
import { AuctionEngine } from './auction.js';
import { RoomStore, sanitizeDisplayName } from './rooms.js';
import { compareTeams } from './scoring.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PLAYERS_PATH = path.join(ROOT, 'data', 'players.json');

export function loadPlayersData() {
  if (!fs.existsSync(PLAYERS_PATH)) {
    console.log('[server] data/players.json missing; running build-players...');
    buildPlayers();
  }
  const raw = fs.readFileSync(PLAYERS_PATH, 'utf8');
  return JSON.parse(raw);
}

export function createAppServer({ roomsDir } = {}) {
  const players = loadPlayersData();
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  // Same-origin CORS policy (reflect only same-origin requests)
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && host) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host === host) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
        }
      } catch {
        // Ignore malformed Origin header
      }
    }
    next();
  });

  const server = http.createServer(app);
  const io = new SocketIOServer(server, {
    cors: {
      origin: (origin, callback) => {
        // Same-origin socket connections pass without wildcard CORS
        callback(null, origin ? true : false);
      },
      credentials: false,
    },
  });

  const store = new RoomStore(players, roomsDir);
  const loadedCount = store.loadSnapshots();
  if (loadedCount > 0) {
    console.log(`[server] Restored ${loadedCount} room snapshot(s) from disk.`);
  }

  const engine = new AuctionEngine(io, store);

  io.on('connection', (socket) => {
    engine.handleSocket(socket);
  });

  const cleanupInterval = setInterval(() => {
    store.cleanupIdleRooms();
  }, 15 * 60 * 1000);
  cleanupInterval.unref();

  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      players: players.length,
      activeRooms: store.rooms.size,
    });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      teams: TEAMS,
      rules: {
        TIERS,
        CATEGORIES,
        BASE_PRICE_LAKH,
        TIER_RATING,
        DEFAULT_SETTINGS,
        SETTING_BOUNDS,
        BID_INCREMENTS,
        SCORING_CONFIG,
      },
    });
  });

  app.get('/api/players', (req, res) => {
    const roomCode = req.query.room ? String(req.query.room).trim().toUpperCase() : null;
    const room = roomCode ? store.getRoom(roomCode) : null;
    let soldMap = null;
    if (room) {
      soldMap = {};
      for (const [pid, st] of Object.entries(room.playerStatus)) {
        if (st.status === 'SOLD' || st.status === 'UNSOLD') {
          soldMap[pid] = {
            status: st.status,
            soldToTeamId: st.soldToTeamId,
            soldPriceLakh: st.soldPriceLakh,
          };
        }
      }
    }
    res.json({ players, roomCode: room ? room.code : null, soldMap });
  });

  app.post('/api/rooms', (req, res) => {
    try {
      const hostName = sanitizeDisplayName(req.body?.name);
      const teamId = req.body?.teamId;
      if (!hostName) {
        res.status(400).json({ ok: false, code: 'INVALID_NAME', message: 'Enter a display name.' });
        return;
      }
      const { room, clientId, token, hostToken } = store.createRoom({
        hostName,
        hostTeamId: teamId,
      });
      res.status(201).json({
        ok: true,
        roomCode: room.code,
        clientId,
        token,
        hostToken,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        code: 'CREATE_FAILED',
        message: err.message || 'Failed to create room.',
      });
    }
  });

  app.get('/api/rooms/:code', (req, res) => {
    const room = store.getRoom(req.params.code);
    if (!room) {
      res.status(404).json({ ok: false, code: 'ROOM_NOT_FOUND', message: 'Room not found.' });
      return;
    }
    res.json({
      ok: true,
      room: engine.buildPublicRoomState(room, null),
    });
  });

  app.get('/api/rooms/:code/h2h', (req, res) => {
    const room = store.getRoom(req.params.code);
    if (!room || room.state !== 'ENDED') {
      res.status(404).json({ ok: false, message: 'Results not available yet.' });
      return;
    }
    const { teamA, teamB } = req.query;
    const state = engine.buildPublicRoomState(room, null);
    const a = state.results?.teamsById?.[teamA];
    const b = state.results?.teamsById?.[teamB];
    if (!a || !b) {
      res.status(400).json({ ok: false, message: 'Select two claimed teams.' });
      return;
    }
    res.json({ ok: true, comparison: compareTeams(a, b) });
  });

  app.get('/r/:code', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'room.html'));
  });

  app.get('/players', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'players.html'));
  });

  app.use(express.static(PUBLIC_DIR));

  return { app, server, io, store, engine, players };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createAppServer();
  server.listen(port, () => {
    console.log(`[server] IPL Auction Room listening on http://localhost:${port}`);
  });
}
