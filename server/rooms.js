import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUCTION_TIMINGS,
  DEFAULT_SETTINGS,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
} from '../config/rules.js';
import { TEAMS } from '../config/teams.js';
import { buildAuctionSets } from './sets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ROOMS_DIR = path.join(ROOT, 'data', 'rooms');

export function generateCode(existingCodes) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let code = '';
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    }
    if (!existingCodes.has(code)) return code;
  }
  throw new Error('Failed to generate unique room code');
}

export function generateToken(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function createInitialTeams(purseCr) {
  const purseLakh = purseCr * 100;
  const teams = {};
  for (const t of TEAMS) {
    teams[t.id] = {
      id: t.id,
      name: t.name,
      shortName: t.shortName,
      primary: t.primary,
      secondary: t.secondary,
      textOnPrimary: t.textOnPrimary,
      ownerClientId: null,
      ownerName: null,
      purseLakh,
      overseasCount: 0,
      squad: [], // [{ playerId, soldPriceLakh }]
    };
  }
  return teams;
}

export class RoomStore {
  constructor(players, roomsDir = ROOMS_DIR) {
    this.players = players;
    this.playersById = new Map(players.map((p) => [p.id, p]));
    this.roomsDir = roomsDir;
    this.rooms = new Map();
    this.timers = new Map(); // roomCode -> Timeout
    fs.mkdirSync(this.roomsDir, { recursive: true });
  }

  createRoom({ hostName, hostTeamId }) {
    const cleanName = sanitizeDisplayName(hostName) || 'Host';
    const code = generateCode(this.rooms);
    const createdAt = Date.now();
    const clientId = generateToken(8);
    const token = generateToken(16);
    const hostToken = generateToken(16);
    const settings = { ...DEFAULT_SETTINGS };
    const teams = createInitialTeams(settings.purseCr);

    if (!teams[hostTeamId]) {
      throw new Error('Invalid team selection');
    }

    teams[hostTeamId].ownerClientId = clientId;
    teams[hostTeamId].ownerName = cleanName;

    const sets = buildAuctionSets(this.players, {
      seed: `${code}:${createdAt}`,
      shuffleCategoriesInTier: settings.shuffleCategoriesInTier,
    });

    const playerStatus = {};
    for (const p of this.players) {
      playerStatus[p.id] = {
        status: 'UPCOMING',
        soldToTeamId: null,
        soldPriceLakh: null,
      };
    }

    const room = {
      code,
      createdAt,
      lastActivityAt: createdAt,
      seed: `${code}:${createdAt}`,
      state: 'LOBBY', // LOBBY | LIVE | PAUSED | ENDED
      subPhase: null, // INTRO | BIDDING | REVEAL | null
      pausedReason: null, // HOST_PAUSED | HOST_DISCONNECTED | null
      locked: false,
      hostClientId: clientId,
      hostToken,
      settings,
      teams,
      participants: {
        [clientId]: {
          clientId,
          token,
          name: cleanName,
          teamId: hostTeamId,
          isHost: true,
          connected: false,
          disconnectedAt: null,
          joinedAt: createdAt,
        },
      },
      kickedClientIds: [],
      kickedTokens: [],
      sets,
      acceleratedAdded: false,
      currentSetIndex: 0,
      currentPlayerIndex: -1,
      currentPlayerId: null,
      currentEffectiveTimerSec: settings.timerSec,
      currentBidLakh: 0,
      currentBidderTeamId: null,
      currentPlayerBids: [], // [{ teamId, amount, at }]
      bidLog: [], // recent bids across room (latest first, capped at 25)
      endsAt: null,
      remainingMs: null,
      lastReveal: null, // { type: 'SOLD'|'UNSOLD', playerId, teamId, priceLakh }
      lastSale: null, // for undoLastSale
      playerStatus,
    };

    this.rooms.set(code, room);
    this.saveSnapshot(room);
    return { room, clientId, token, hostToken };
  }

  getRoom(code) {
    if (!code) return null;
    return this.rooms.get(String(code).trim().toUpperCase()) || null;
  }

  saveSnapshot(room) {
    if (!room) return;
    const filePath = path.join(this.roomsDir, `${room.code}.json`);
    const tmpPath = `${filePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(room), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      console.error(`[rooms] Snapshot write failed for ${room.code}:`, err.message);
    }
  }

  loadSnapshots() {
    if (!fs.existsSync(this.roomsDir)) return 0;
    const files = fs.readdirSync(this.roomsDir).filter((f) => f.endsWith('.json'));
    const now = Date.now();
    let loaded = 0;

    for (const file of files) {
      const fullPath = path.join(this.roomsDir, file);
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const room = JSON.parse(raw);
        if (!room || !room.code) continue;

        if (now - (room.lastActivityAt || room.createdAt || 0) > AUCTION_TIMINGS.ROOM_IDLE_TTL_MS) {
          fs.unlinkSync(fullPath);
          continue;
        }

        // Mark all participants disconnected until sockets reconnect
        for (const p of Object.values(room.participants || {})) {
          p.connected = false;
          if (!p.disconnectedAt) p.disconnectedAt = now;
        }

        // Freeze any LIVE room into PAUSED across a server restart
        if (room.state === 'LIVE') {
          const fallbackMs = (room.currentEffectiveTimerSec || room.settings.timerSec) * 1000;
          const remaining = room.endsAt
            ? Math.max(1000, Math.min(fallbackMs, room.endsAt - (room.lastActivityAt || now)))
            : fallbackMs;
          room.state = 'PAUSED';
          room.pausedReason = 'HOST_PAUSED';
          room.subPhase = room.subPhase === 'REVEAL' ? 'BIDDING' : room.subPhase || 'BIDDING';
          if (room.subPhase === 'INTRO') {
            room.remainingMs = AUCTION_TIMINGS.INTRO_MS;
          } else {
            room.remainingMs = remaining;
          }
          room.endsAt = null;
        }

        this.rooms.set(room.code, room);
        loaded += 1;
      } catch (err) {
        console.error(`[rooms] Failed to load snapshot ${file}:`, err.message);
      }
    }
    return loaded;
  }

  deleteRoom(code) {
    const timer = this.timers.get(code);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(code);
    }
    this.rooms.delete(code);
    const filePath = path.join(this.roomsDir, `${code}.json`);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  cleanupIdleRooms(now = Date.now()) {
    let removed = 0;
    for (const [code, room] of this.rooms.entries()) {
      if (now - (room.lastActivityAt || room.createdAt) > AUCTION_TIMINGS.ROOM_IDLE_TTL_MS) {
        this.deleteRoom(code);
        removed += 1;
      }
    }
    return removed;
  }
}

export function sanitizeDisplayName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 20);
}
