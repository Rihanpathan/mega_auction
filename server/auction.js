import { AUCTION_TIMINGS } from '../config/rules.js';
import {
  formatLakh,
  getNextBid,
  sanitizeSettings,
  validateBid,
} from './rules.js';
import { buildAuctionResults } from './scoring.js';
import { buildAcceleratedSet, buildAuctionSets } from './sets.js';
import { sanitizeDisplayName, generateToken } from './rooms.js';

export class AuctionEngine {
  constructor(io, roomStore) {
    this.io = io;
    this.store = roomStore;
    this.socketToIdentity = new Map(); // socketId -> { roomCode, clientId }
    this.socketBidTimestamps = new Map(); // socketId -> number[]
  }

  touch(room) {
    room.lastActivityAt = Date.now();
  }

  clearTimer(roomCode) {
    const existing = this.store.timers.get(roomCode);
    if (existing) {
      clearTimeout(existing);
      this.store.timers.delete(roomCode);
    }
  }

  scheduleTimer(room, delayMs, handler) {
    this.clearTimer(room.code);
    const safeDelay = Math.max(20, Math.ceil(delayMs));
    const handle = setTimeout(() => {
      this.store.timers.delete(room.code);
      handler();
    }, safeDelay);
    this.store.timers.set(room.code, handle);
  }

  emitError(socket, code, message) {
    socket.emit('error:action', { code, message });
  }

  emitToast(roomCode, message, tone = 'info') {
    this.io.to(roomCode).emit('toast', { message, tone });
  }

  buildPublicRoomState(room, viewerClientId = null) {
    const currentSet = room.sets[room.currentSetIndex] || null;
    const currentPlayer = room.currentPlayerId
      ? this.store.playersById.get(room.currentPlayerId) || null
      : null;

    // Mask UPCOMING shuffle order in sets by sorting UPCOMING players alphabetically
    const publicSets = room.sets.map((set) => {
      const revealedIds = [];
      const upcomingIds = [];
      for (const pid of set.playerIds) {
        const st = room.playerStatus[pid]?.status || 'UPCOMING';
        if (st === 'UPCOMING') upcomingIds.push(pid);
        else revealedIds.push(pid);
      }
      upcomingIds.sort((a, b) => {
        const pa = this.store.playersById.get(a);
        const pb = this.store.playersById.get(b);
        return (pa?.name || a).localeCompare(pb?.name || b);
      });

      const orderedForClient = [...revealedIds, ...upcomingIds].map((pid) => {
        const st = room.playerStatus[pid] || { status: 'UPCOMING' };
        return {
          playerId: pid,
          status: st.status,
          soldToTeamId: st.soldToTeamId,
          soldPriceLakh: st.soldPriceLakh,
        };
      });

      const counts = {
        total: set.playerIds.length,
        upcoming: upcomingIds.length,
        sold: 0,
        unsold: 0,
      };
      for (const pid of set.playerIds) {
        const st = room.playerStatus[pid]?.status;
        if (st === 'SOLD') counts.sold += 1;
        else if (st === 'UNSOLD') counts.unsold += 1;
      }

      return {
        index: set.index,
        number: set.number,
        totalSets: set.totalSets,
        tier: set.tier,
        category: set.category,
        name: set.name,
        displayName: set.displayName,
        isAccelerated: set.isAccelerated,
        counts,
        players: orderedForClient,
      };
    });

    const participants = Object.values(room.participants).map((p) => ({
      clientId: p.clientId,
      name: p.name,
      teamId: p.teamId,
      isHost: p.isHost,
      connected: p.connected,
      disconnectedAt: p.disconnectedAt,
    }));

    const soldMap = {};
    for (const [pid, st] of Object.entries(room.playerStatus)) {
      if (st.status === 'SOLD') {
        soldMap[pid] = {
          soldToTeamId: st.soldToTeamId,
          soldPriceLakh: st.soldPriceLakh,
        };
      }
    }

    const totalRemainingInSet = currentSet
      ? currentSet.playerIds.filter((pid) => room.playerStatus[pid]?.status === 'UPCOMING').length
      : 0;
    const totalRemainingOverall = Object.values(room.playerStatus).filter(
      (st) => st.status === 'UPCOMING'
    ).length;

    const results =
      room.state === 'ENDED' ? buildAuctionResults(room, this.store.playersById) : null;

    return {
      code: room.code,
      state: room.state,
      subPhase: room.subPhase,
      pausedReason: room.pausedReason,
      locked: room.locked,
      hostClientId: room.hostClientId,
      youClientId: viewerClientId,
      settings: room.settings,
      teams: room.teams,
      participants,
      sets: publicSets,
      currentSet: currentSet
        ? {
            index: currentSet.index,
            number: currentSet.number,
            totalSets: room.sets.length,
            name: currentSet.name,
            displayName: currentSet.displayName,
            isAccelerated: currentSet.isAccelerated,
            remainingInSet: totalRemainingInSet,
          }
        : null,
      totalRemainingOverall,
      currentPlayer,
      currentEffectiveTimerSec: room.currentEffectiveTimerSec,
      currentBidLakh: room.currentBidLakh,
      nextValidBidLakh: currentPlayer
        ? getNextBid(room.currentBidLakh, currentPlayer.basePriceLakh)
        : null,
      currentBidderTeamId: room.currentBidderTeamId,
      bidLog: room.bidLog.slice(0, 10),
      endsAt: room.endsAt,
      remainingMs: room.remainingMs,
      serverNow: Date.now(),
      lastReveal: room.lastReveal,
      canUndoLastSale: Boolean(room.lastSale) && room.currentPlayerBids.length === 0,
      soldMap,
      results,
    };
  }

  broadcastFullState(room) {
    const socketsInRoom = this.io.sockets.adapter.rooms.get(room.code);
    if (!socketsInRoom) return;
    for (const sid of socketsInRoom) {
      const identity = this.socketToIdentity.get(sid);
      const sock = this.io.sockets.sockets.get(sid);
      if (sock) {
        sock.emit('state:full', this.buildPublicRoomState(room, identity?.clientId || null));
      }
    }
  }

  broadcastPatch(room, patch) {
    this.io.to(room.code).emit('state:patch', {
      ...patch,
      serverNow: Date.now(),
    });
  }

  authenticateHost(socket, payload) {
    const identity = this.socketToIdentity.get(socket.id);
    if (!identity) {
      this.emitError(socket, 'NOT_IN_ROOM', 'Join a room first.');
      return null;
    }
    const room = this.store.getRoom(identity.roomCode);
    if (!room) {
      this.emitError(socket, 'ROOM_NOT_FOUND', 'Room does not exist.');
      return null;
    }
    const participant = room.participants[identity.clientId];
    const tokenOk = payload?.hostToken && payload.hostToken === room.hostToken;
    if (!participant || (!participant.isHost && !tokenOk)) {
      this.emitError(socket, 'NOT_HOST', 'Only the room host can perform this action.');
      return null;
    }
    return { room, participant };
  }

  handleSocket(socket) {
    socket.on('time:ping', (clientSentAt) => {
      socket.emit('time:pong', {
        clientSentAt,
        serverNow: Date.now(),
      });
    });

    socket.on('room:create', (payload, ack) => {
      try {
        const name = sanitizeDisplayName(payload?.name);
        const teamId = payload?.teamId;
        if (!name) {
          const err = { code: 'INVALID_NAME', message: 'Enter a display name.' };
          this.emitError(socket, err.code, err.message);
          if (typeof ack === 'function') ack({ ok: false, ...err });
          return;
        }
        const { room, clientId, token, hostToken } = this.store.createRoom({
          hostName: name,
          hostTeamId: teamId,
        });
        room.participants[clientId].connected = true;
        this.bindSocketToParticipant(socket, room.code, clientId);
        this.store.saveSnapshot(room);

        const state = this.buildPublicRoomState(room, clientId);
        socket.emit('state:full', state);
        if (typeof ack === 'function') {
          ack({ ok: true, roomCode: room.code, clientId, token, hostToken, state });
        }
      } catch (err) {
        const msg = err.message || 'Could not create room.';
        this.emitError(socket, 'CREATE_FAILED', msg);
        if (typeof ack === 'function') ack({ ok: false, code: 'CREATE_FAILED', message: msg });
      }
    });

    socket.on('room:join', (payload, ack) => {
      const code = String(payload?.roomCode || '').trim().toUpperCase();
      const room = this.store.getRoom(code);
      if (!room) {
        const err = { code: 'ROOM_NOT_FOUND', message: `Room ${code} was not found.` };
        this.emitError(socket, err.code, err.message);
        if (typeof ack === 'function') ack({ ok: false, ...err });
        return;
      }

      const incomingToken = payload?.token;
      const incomingClientId = payload?.clientId;

      if (
        (incomingToken && room.kickedTokens.includes(incomingToken)) ||
        (incomingClientId && room.kickedClientIds.includes(incomingClientId))
      ) {
        const err = { code: 'KICKED', message: 'You were removed from this room by the host.' };
        this.emitError(socket, err.code, err.message);
        if (typeof ack === 'function') ack({ ok: false, ...err });
        return;
      }

      // Check existing participant by token
      let participant = null;
      if (incomingToken) {
        participant = Object.values(room.participants).find((p) => p.token === incomingToken) || null;
      }

      if (participant) {
        participant.connected = true;
        participant.disconnectedAt = null;
        if (payload?.name) {
          const clean = sanitizeDisplayName(payload.name);
          if (clean) {
            participant.name = clean;
            if (participant.teamId && room.teams[participant.teamId]) {
              room.teams[participant.teamId].ownerName = clean;
            }
          }
        }
        this.bindSocketToParticipant(socket, room.code, participant.clientId);
        this.touch(room);

        // Resume automatically if paused solely due to host disconnect
        if (
          participant.isHost &&
          room.state === 'PAUSED' &&
          room.pausedReason === 'HOST_DISCONNECTED'
        ) {
          this.resumeAuctionInternal(room, 'Host reconnected — auction resumed.');
        } else {
          this.store.saveSnapshot(room);
          this.broadcastFullState(room);
        }

        if (typeof ack === 'function') {
          ack({
            ok: true,
            roomCode: room.code,
            clientId: participant.clientId,
            token: participant.token,
            hostToken: participant.isHost ? room.hostToken : null,
            state: this.buildPublicRoomState(room, participant.clientId),
          });
        }
        return;
      }

      // New joiner
      if (room.locked) {
        const err = { code: 'ROOM_LOCKED', message: 'Room is locked by the host.' };
        this.emitError(socket, err.code, err.message);
        if (typeof ack === 'function') ack({ ok: false, ...err });
        return;
      }

      const name = sanitizeDisplayName(payload?.name);
      if (!name) {
        // Allow previewing lobby as temporary spectator? No, require name on join or use "Guest" if previewing.
        const err = { code: 'NEED_NAME', message: 'Enter your name to join the room.' };
        if (typeof ack === 'function') {
          ack({ ok: false, ...err, preview: this.buildPublicRoomState(room, null) });
        }
        return;
      }

      const clientId = generateToken(8);
      const token = generateToken(16);
      participant = {
        clientId,
        token,
        name,
        teamId: null,
        isHost: false,
        connected: true,
        disconnectedAt: null,
        joinedAt: Date.now(),
      };
      room.participants[clientId] = participant;

      // Optional immediate team claim on join
      if (payload?.teamId && room.teams[payload.teamId]) {
        const claimRes = this.tryClaimTeam(room, participant, payload.teamId);
        if (!claimRes.ok) {
          this.emitToast(room.code, claimRes.message, 'warn');
        }
      }

      this.bindSocketToParticipant(socket, room.code, clientId);
      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastFullState(room);
      this.emitToast(room.code, `${name} joined the room.`);

      if (typeof ack === 'function') {
        ack({
          ok: true,
          roomCode: room.code,
          clientId,
          token,
          hostToken: null,
          state: this.buildPublicRoomState(room, clientId),
        });
      }
    });

    socket.on('room:claimTeam', (payload) => {
      const ctx = this.getParticipantContext(socket);
      if (!ctx) return;
      const { room, participant } = ctx;
      const res = this.tryClaimTeam(room, participant, payload?.teamId);
      if (!res.ok) {
        this.emitError(socket, res.code, res.message);
        return;
      }
      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastFullState(room);
    });

    socket.on('room:spectate', () => {
      const ctx = this.getParticipantContext(socket);
      if (!ctx) return;
      const { room, participant } = ctx;
      if (!participant.teamId) return;

      const team = room.teams[participant.teamId];
      if (
        room.state !== 'LOBBY' &&
        (room.currentBidderTeamId === participant.teamId || (team && team.squad.length > 0))
      ) {
        this.emitError(
          socket,
          'CANNOT_LEAVE_TEAM',
          'Cannot switch to spectator while holding bids or signed players.'
        );
        return;
      }

      if (team && team.ownerClientId === participant.clientId) {
        team.ownerClientId = null;
        team.ownerName = null;
      }
      participant.teamId = null;
      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastFullState(room);
    });

    socket.on('room:updateSettings', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;

      if (room.state === 'ENDED') {
        this.emitError(socket, 'ENDED', 'Auction has already ended.');
        return;
      }

      if (room.state !== 'LOBBY') {
        // Mid-auction only timerSec can be updated cleanly (applies from next player)
        if (payload?.timerSec !== undefined) {
          room.settings = sanitizeSettings({ timerSec: payload.timerSec }, room.settings);
          this.touch(room);
          this.store.saveSnapshot(room);
          this.broadcastPatch(room, { settings: room.settings });
          this.emitToast(
            room.code,
            `Bid timer updated to ${room.settings.timerSec}s (applies from next player).`
          );
        }
        return;
      }

      const prevShuffle = room.settings.shuffleCategoriesInTier;
      const prevPurse = room.settings.purseCr;
      room.settings = sanitizeSettings(payload || {}, room.settings);

      if (room.settings.purseCr !== prevPurse) {
        const newPurseLakh = room.settings.purseCr * 100;
        for (const t of Object.values(room.teams)) {
          t.purseLakh = newPurseLakh;
        }
      }
      if (room.settings.shuffleCategoriesInTier !== prevShuffle) {
        room.sets = buildAuctionSets(this.store.players, {
          seed: room.seed,
          shuffleCategoriesInTier: room.settings.shuffleCategoriesInTier,
        });
      }

      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastFullState(room);
    });

    socket.on('auction:start', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      if (room.state !== 'LOBBY') {
        this.emitError(socket, 'ALREADY_STARTED', 'Auction has already started.');
        return;
      }
      const claimedCount = Object.values(room.teams).filter((t) => t.ownerClientId).length;
      if (claimedCount < 2) {
        this.emitError(socket, 'NEED_TWO_TEAMS', 'Need at least 2 claimed teams to start.');
        return;
      }
      this.touch(room);
      this.startNextPlayer(room);
    });

    socket.on('auction:pause', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      if (room.state !== 'LIVE') return;
      this.pauseAuctionInternal(room, 'HOST_PAUSED', 'Auction paused by host.');
    });

    socket.on('auction:resume', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      if (room.state !== 'PAUSED') return;
      this.resumeAuctionInternal(room, 'Auction resumed by host.');
    });

    socket.on('auction:bid', (payload) => {
      const ctx = this.getParticipantContext(socket);
      if (!ctx) return;
      const { room, participant } = ctx;
      const now = Date.now();

      const timestamps = this.socketBidTimestamps.get(socket.id) || [];
      const recent = timestamps.filter((ts) => ts > now - 1000);

      const player = room.currentPlayerId
        ? this.store.playersById.get(room.currentPlayerId)
        : null;
      const teamState = participant.teamId ? room.teams[participant.teamId] : null;

      const check = validateBid({
        roomState: room.state,
        subPhase: room.subPhase,
        endsAt: room.endsAt,
        now,
        teamId: participant.teamId,
        teamState,
        currentBidderTeamId: room.currentBidderTeamId,
        currentBidLakh: room.currentBidLakh,
        player,
        amount: Number(payload?.amount),
        settings: room.settings,
        recentBidTimestamps: recent,
      });

      recent.push(now);
      this.socketBidTimestamps.set(socket.id, recent);

      if (!check.ok) {
        this.emitError(socket, check.code, check.message);
        return;
      }

      // Apply valid bid
      room.currentBidLakh = check.expectedBid;
      room.currentBidderTeamId = participant.teamId;
      const bidEntry = {
        teamId: participant.teamId,
        teamName: teamState.shortName,
        playerId: player.id,
        playerName: player.name,
        amount: check.expectedBid,
        at: now,
      };
      room.currentPlayerBids.push(bidEntry);
      room.bidLog.unshift(bidEntry);
      if (room.bidLog.length > 25) room.bidLog.length = 25;

      // Timer reset rule
      const fullMs = room.currentEffectiveTimerSec * 1000;
      const prevRemaining = Math.max(0, (room.endsAt || now) - now);
      const nextDurationMs =
        room.settings.timerResetMode === 'extend3'
          ? Math.min(prevRemaining + 3000, fullMs)
          : fullMs;
      room.endsAt = now + nextDurationMs;
      room.remainingMs = nextDurationMs;

      this.touch(room);
      this.store.saveSnapshot(room);

      this.io.to(room.code).emit('auction:bidPlaced', {
        bid: bidEntry,
        currentBidLakh: room.currentBidLakh,
        currentBidderTeamId: room.currentBidderTeamId,
        nextValidBidLakh: getNextBid(room.currentBidLakh, player.basePriceLakh),
        bidLog: room.bidLog.slice(0, 10),
        canUndoLastSale: false,
      });
      this.io.to(room.code).emit('auction:timer', {
        endsAt: room.endsAt,
        remainingMs: nextDurationMs,
        serverNow: now,
      });

      this.scheduleTimer(room, nextDurationMs, () => this.resolveCurrentPlayer(room.code));
    });

    socket.on('auction:skip', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      if ((room.state !== 'LIVE' && room.state !== 'PAUSED') || !room.currentPlayerId) return;
      if (room.subPhase === 'REVEAL') return;

      this.clearTimer(room.code);
      room.state = 'LIVE';
      room.pausedReason = null;
      room.currentBidLakh = 0;
      room.currentBidderTeamId = null;
      room.currentPlayerBids = [];
      this.markUnsold(room, room.currentPlayerId);
    });

    socket.on('auction:forceSold', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      if ((room.state !== 'LIVE' && room.state !== 'PAUSED') || !room.currentPlayerId) return;
      if (!room.currentBidderTeamId || room.currentBidLakh <= 0) {
        this.emitError(socket, 'NO_BIDS', 'Cannot force sell a player with no bids.');
        return;
      }
      this.clearTimer(room.code);
      room.state = 'LIVE';
      room.pausedReason = null;
      this.markSold(room, room.currentPlayerId, room.currentBidderTeamId, room.currentBidLakh);
    });

    socket.on('auction:undoLastSale', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      if (!room.lastSale) {
        this.emitError(socket, 'NOTHING_TO_UNDO', 'No recent sale available to undo.');
        return;
      }
      if (room.state === 'ENDED') {
        this.emitError(socket, 'ENDED', 'Cannot undo after auction has ended.');
        return;
      }
      if (room.currentPlayerBids.length > 0) {
        this.emitError(
          socket,
          'UNDO_BLOCKED',
          'Cannot undo last sale after a bid has been placed on the current player.'
        );
        return;
      }

      this.clearTimer(room.code);

      const sale = room.lastSale;
      const player = this.store.playersById.get(sale.playerId);
      const team = room.teams[sale.teamId];
      if (!player || !team) return;

      // Put current on-block player (if different) back to UPCOMING
      if (room.currentPlayerId && room.currentPlayerId !== sale.playerId) {
        room.playerStatus[room.currentPlayerId] = {
          status: 'UPCOMING',
          soldToTeamId: null,
          soldPriceLakh: null,
        };
      }

      // Restore team purse and squad
      team.purseLakh += sale.priceLakh;
      team.squad = team.squad.filter((s) => s.playerId !== sale.playerId);
      if (player.origin === 'Overseas') {
        team.overseasCount = Math.max(0, team.overseasCount - 1);
      }

      // Restore sold player back onto the block with prior bids cleared
      room.currentSetIndex = sale.setIndex;
      room.currentPlayerIndex = sale.playerIndexInSet;
      room.currentPlayerId = sale.playerId;
      room.playerStatus[sale.playerId] = {
        status: 'ON_BLOCK',
        soldToTeamId: null,
        soldPriceLakh: null,
      };
      room.currentBidLakh = 0;
      room.currentBidderTeamId = null;
      room.currentPlayerBids = [];
      room.lastReveal = null;
      room.lastSale = null;

      // Remove sold bid entries for that sale from bidLog
      room.bidLog = room.bidLog.filter((b) => b.playerId !== sale.playerId);

      const set = room.sets[room.currentSetIndex];
      const timerSec = set?.isAccelerated
        ? Math.min(room.settings.timerSec, AUCTION_TIMINGS.ACCELERATED_MAX_TIMER_SEC)
        : room.settings.timerSec;
      room.currentEffectiveTimerSec = timerSec;
      room.subPhase = 'BIDDING';

      const now = Date.now();
      const durationMs = timerSec * 1000;
      if (room.state === 'PAUSED') {
        room.endsAt = null;
        room.remainingMs = durationMs;
      } else {
        room.state = 'LIVE';
        room.endsAt = now + durationMs;
        room.remainingMs = durationMs;
        this.scheduleTimer(room, durationMs, () => this.resolveCurrentPlayer(room.code));
      }

      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastFullState(room);
      this.emitToast(room.code, `Undid sale of ${player.name}; back on the block.`, 'warn');
    });

    socket.on('auction:end', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      this.endAuctionInternal(room, 'Auction ended by host.');
    });

    socket.on('host:kick', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room, participant } = auth;
      const targetId = payload?.targetClientId;
      const target = room.participants[targetId];
      if (!target || target.clientId === participant.clientId) {
        this.emitError(socket, 'INVALID_TARGET', 'Cannot kick this participant.');
        return;
      }

      room.kickedClientIds.push(target.clientId);
      room.kickedTokens.push(target.token);

      const kickedTeamId = target.teamId;
      if (kickedTeamId && room.teams[kickedTeamId]) {
        room.teams[kickedTeamId].ownerClientId = null;
        room.teams[kickedTeamId].ownerName = null;
      }
      delete room.participants[targetId];

      // Disconnect target sockets
      for (const [sid, idInfo] of this.socketToIdentity.entries()) {
        if (idInfo.roomCode === room.code && idInfo.clientId === targetId) {
          const targetSock = this.io.sockets.sockets.get(sid);
          if (targetSock) {
            targetSock.emit('error:action', {
              code: 'KICKED',
              message: 'You have been removed from the room by the host.',
            });
            targetSock.leave(room.code);
            targetSock.disconnect(true);
          }
          this.socketToIdentity.delete(sid);
        }
      }

      // If kicked participant's team holds the current highest bid, revert to previous valid bidder
      if (
        kickedTeamId &&
        room.currentBidderTeamId === kickedTeamId &&
        (room.state === 'LIVE' || room.state === 'PAUSED') &&
        room.subPhase === 'BIDDING'
      ) {
        room.currentPlayerBids = room.currentPlayerBids.filter((b) => b.teamId !== kickedTeamId);
        const prevBid = room.currentPlayerBids[room.currentPlayerBids.length - 1] || null;
        room.currentBidLakh = prevBid ? prevBid.amount : 0;
        room.currentBidderTeamId = prevBid ? prevBid.teamId : null;

        const durationMs = room.currentEffectiveTimerSec * 1000;
        if (room.state === 'LIVE') {
          room.endsAt = Date.now() + durationMs;
          room.remainingMs = durationMs;
          this.scheduleTimer(room, durationMs, () => this.resolveCurrentPlayer(room.code));
        } else {
          room.endsAt = null;
          room.remainingMs = durationMs;
        }
      }

      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastFullState(room);
      this.emitToast(room.code, `${target.name} was removed by the host.`, 'warn');
    });

    socket.on('host:transfer', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room, participant } = auth;
      const target = room.participants[payload?.targetClientId];
      if (!target || target.clientId === participant.clientId) {
        this.emitError(socket, 'INVALID_TARGET', 'Select another participant to transfer host.');
        return;
      }

      participant.isHost = false;
      target.isHost = true;
      room.hostClientId = target.clientId;
      room.hostToken = generateToken(16);

      // Send new hostToken exclusively to the new host's socket(s)
      for (const [sid, idInfo] of this.socketToIdentity.entries()) {
        if (idInfo.roomCode === room.code && idInfo.clientId === target.clientId) {
          const targetSock = this.io.sockets.sockets.get(sid);
          if (targetSock) {
            targetSock.emit('host:granted', { hostToken: room.hostToken });
          }
        }
      }

      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastFullState(room);
      this.emitToast(room.code, `Host role transferred to ${target.name}.`);
    });

    socket.on('host:lock', (payload) => {
      const auth = this.authenticateHost(socket, payload);
      if (!auth) return;
      const { room } = auth;
      room.locked = Boolean(payload?.locked);
      this.touch(room);
      this.store.saveSnapshot(room);
      this.broadcastPatch(room, { locked: room.locked });
      this.emitToast(room.code, room.locked ? 'Room locked.' : 'Room unlocked.');
    });

    socket.on('disconnect', () => {
      this.socketBidTimestamps.delete(socket.id);
      const identity = this.socketToIdentity.get(socket.id);
      this.socketToIdentity.delete(socket.id);
      if (!identity) return;

      const room = this.store.getRoom(identity.roomCode);
      if (!room) return;
      const participant = room.participants[identity.clientId];
      if (!participant) return;

      // Check if another socket is still active for the same participant
      const hasOtherSocket = [...this.socketToIdentity.values()].some(
        (idInfo) => idInfo.roomCode === room.code && idInfo.clientId === participant.clientId
      );
      if (hasOtherSocket) return;

      participant.connected = false;
      participant.disconnectedAt = Date.now();

      if (participant.isHost && room.state === 'LIVE') {
        this.pauseAuctionInternal(
          room,
          'HOST_DISCONNECTED',
          'Host disconnected — auction paused until host returns.'
        );
      } else {
        this.store.saveSnapshot(room);
        this.broadcastPatch(room, {
          participants: Object.values(room.participants).map((p) => ({
            clientId: p.clientId,
            name: p.name,
            teamId: p.teamId,
            isHost: p.isHost,
            connected: p.connected,
            disconnectedAt: p.disconnectedAt,
          })),
        });
      }
    });
  }

  bindSocketToParticipant(socket, roomCode, clientId) {
    const prev = this.socketToIdentity.get(socket.id);
    if (prev && prev.roomCode !== roomCode) {
      socket.leave(prev.roomCode);
    }
    this.socketToIdentity.set(socket.id, { roomCode, clientId });
    socket.join(roomCode);
  }

  getParticipantContext(socket) {
    const identity = this.socketToIdentity.get(socket.id);
    if (!identity) {
      this.emitError(socket, 'NOT_IN_ROOM', 'Join a room first.');
      return null;
    }
    const room = this.store.getRoom(identity.roomCode);
    if (!room) {
      this.emitError(socket, 'ROOM_NOT_FOUND', 'Room no longer exists.');
      return null;
    }
    const participant = room.participants[identity.clientId];
    if (!participant) {
      this.emitError(socket, 'UNAUTHORIZED', 'Participant record not found.');
      return null;
    }
    return { room, participant };
  }

  tryClaimTeam(room, participant, teamId) {
    const team = room.teams[teamId];
    if (!team) {
      return { ok: false, code: 'INVALID_TEAM', message: 'Invalid team selected.' };
    }

    const now = Date.now();
    if (team.ownerClientId && team.ownerClientId !== participant.clientId) {
      const owner = room.participants[team.ownerClientId];
      const graceExpired =
        !owner ||
        (!owner.connected &&
          owner.disconnectedAt &&
          now - owner.disconnectedAt > AUCTION_TIMINGS.DISCONNECT_GRACE_MS);

      if (!graceExpired) {
        return { ok: false, code: 'TEAM_TAKEN', message: 'Team just taken.' };
      }
      if (owner) owner.teamId = null;
    }

    // Release previous team if switching
    if (participant.teamId && participant.teamId !== teamId) {
      const prevTeam = room.teams[participant.teamId];
      if (
        room.state !== 'LOBBY' &&
        (room.currentBidderTeamId === participant.teamId ||
          (prevTeam && prevTeam.squad.length > 0))
      ) {
        return {
          ok: false,
          code: 'CANNOT_SWITCH',
          message: 'Cannot switch teams mid-auction after bidding or signing players.',
        };
      }
      if (prevTeam && prevTeam.ownerClientId === participant.clientId) {
        prevTeam.ownerClientId = null;
        prevTeam.ownerName = null;
      }
    }

    team.ownerClientId = participant.clientId;
    team.ownerName = participant.name;
    participant.teamId = teamId;
    return { ok: true };
  }

  pauseAuctionInternal(room, reason, toastMsg) {
    this.clearTimer(room.code);
    const now = Date.now();
    const fallbackMs =
      room.subPhase === 'INTRO'
        ? AUCTION_TIMINGS.INTRO_MS
        : room.subPhase === 'REVEAL'
          ? AUCTION_TIMINGS.SOLD_BANNER_MS
          : room.currentEffectiveTimerSec * 1000;

    room.remainingMs = room.endsAt ? Math.max(100, room.endsAt - now) : fallbackMs;
    room.endsAt = null;
    room.state = 'PAUSED';
    room.pausedReason = reason;

    this.touch(room);
    this.store.saveSnapshot(room);
    this.broadcastFullState(room);
    if (toastMsg) this.emitToast(room.code, toastMsg, 'warn');
  }

  resumeAuctionInternal(room, toastMsg) {
    const now = Date.now();
    const remainingMs = Math.max(
      100,
      room.remainingMs || room.currentEffectiveTimerSec * 1000
    );
    room.state = 'LIVE';
    room.pausedReason = null;
    room.endsAt = now + remainingMs;
    room.remainingMs = remainingMs;

    this.touch(room);
    this.store.saveSnapshot(room);
    this.broadcastFullState(room);
    this.io.to(room.code).emit('auction:timer', {
      endsAt: room.endsAt,
      remainingMs,
      serverNow: now,
    });
    if (toastMsg) this.emitToast(room.code, toastMsg);

    if (room.subPhase === 'INTRO') {
      this.scheduleTimer(room, remainingMs, () => this.beginBiddingPhase(room.code));
    } else if (room.subPhase === 'REVEAL') {
      this.scheduleTimer(room, remainingMs, () => {
        const latest = this.store.getRoom(room.code);
        if (latest && latest.state === 'LIVE') this.startNextPlayer(latest);
      });
    } else {
      this.scheduleTimer(room, remainingMs, () => this.resolveCurrentPlayer(room.code));
    }
  }

  findNextPlayerLocation(room) {
    for (let sIdx = room.currentSetIndex; sIdx < room.sets.length; sIdx += 1) {
      const set = room.sets[sIdx];
      const startP = sIdx === room.currentSetIndex ? room.currentPlayerIndex + 1 : 0;
      for (let pIdx = startP; pIdx < set.playerIds.length; pIdx += 1) {
        const pid = set.playerIds[pIdx];
        if (room.playerStatus[pid]?.status === 'UPCOMING') {
          return { setIndex: sIdx, playerIndex: pIdx, playerId: pid };
        }
      }
    }
    return null;
  }

  startNextPlayer(room) {
    let next = this.findNextPlayerLocation(room);

    // Check Accelerated Round if all regular sets are complete
    if (!next && room.settings.reauctionUnsold && !room.acceleratedAdded) {
      room.acceleratedAdded = true;
      const unsoldIds = Object.entries(room.playerStatus)
        .filter(([, st]) => st.status === 'UNSOLD')
        .map(([pid]) => pid);

      if (unsoldIds.length > 0) {
        const accSet = buildAcceleratedSet(unsoldIds, room.seed, room.sets.length);
        // Reset unsold players back to UPCOMING for the accelerated round
        for (const pid of accSet.playerIds) {
          room.playerStatus[pid] = {
            status: 'UPCOMING',
            soldToTeamId: null,
            soldPriceLakh: null,
          };
        }
        room.sets.push(accSet);
        for (const s of room.sets) s.totalSets = room.sets.length;
        room.currentSetIndex = accSet.index;
        room.currentPlayerIndex = -1;
        this.emitToast(
          room.code,
          `Accelerated Round starting with ${accSet.playerIds.length} unsold players!`
        );
        next = this.findNextPlayerLocation(room);
      }
    }

    if (!next) {
      this.endAuctionInternal(room, 'All sets completed!');
      return;
    }

    room.currentSetIndex = next.setIndex;
    room.currentPlayerIndex = next.playerIndex;
    room.currentPlayerId = next.playerId;
    room.playerStatus[next.playerId] = {
      status: 'ON_BLOCK',
      soldToTeamId: null,
      soldPriceLakh: null,
    };

    const set = room.sets[next.setIndex];
    const effectiveSec = set.isAccelerated
      ? Math.min(room.settings.timerSec, AUCTION_TIMINGS.ACCELERATED_MAX_TIMER_SEC)
      : room.settings.timerSec;
    room.currentEffectiveTimerSec = effectiveSec;
    room.currentBidLakh = 0;
    room.currentBidderTeamId = null;
    room.currentPlayerBids = [];
    room.lastReveal = null;

    const now = Date.now();
    room.state = 'LIVE';
    room.subPhase = 'INTRO';
    room.pausedReason = null;
    room.endsAt = now + AUCTION_TIMINGS.INTRO_MS;
    room.remainingMs = AUCTION_TIMINGS.INTRO_MS;

    this.touch(room);
    this.store.saveSnapshot(room);

    const player = this.store.playersById.get(next.playerId);
    this.io.to(room.code).emit('auction:newPlayer', {
      player,
      set: {
        index: set.index,
        number: set.number,
        totalSets: room.sets.length,
        name: set.name,
        displayName: set.displayName,
        isAccelerated: set.isAccelerated,
      },
      subPhase: 'INTRO',
      endsAt: room.endsAt,
      serverNow: now,
    });
    this.broadcastFullState(room);

    this.scheduleTimer(room, AUCTION_TIMINGS.INTRO_MS, () => this.beginBiddingPhase(room.code));
  }

  beginBiddingPhase(roomCode) {
    const room = this.store.getRoom(roomCode);
    if (!room || room.state !== 'LIVE' || !room.currentPlayerId) return;

    const now = Date.now();
    const durationMs = room.currentEffectiveTimerSec * 1000;
    room.subPhase = 'BIDDING';
    room.endsAt = now + durationMs;
    room.remainingMs = durationMs;

    this.touch(room);
    this.store.saveSnapshot(room);
    this.broadcastPatch(room, {
      subPhase: 'BIDDING',
      endsAt: room.endsAt,
      remainingMs: durationMs,
    });
    this.io.to(room.code).emit('auction:timer', {
      endsAt: room.endsAt,
      remainingMs: durationMs,
      serverNow: now,
    });

    this.scheduleTimer(room, durationMs, () => this.resolveCurrentPlayer(room.code));
  }

  resolveCurrentPlayer(roomCode) {
    const room = this.store.getRoom(roomCode);
    if (!room || room.state !== 'LIVE' || room.subPhase !== 'BIDDING' || !room.currentPlayerId) {
      return;
    }

    if (room.currentBidderTeamId && room.currentBidLakh > 0) {
      this.markSold(room, room.currentPlayerId, room.currentBidderTeamId, room.currentBidLakh);
    } else {
      this.markUnsold(room, room.currentPlayerId);
    }
  }

  markSold(room, playerId, teamId, priceLakh) {
    const player = this.store.playersById.get(playerId);
    const team = room.teams[teamId];
    if (!player || !team) return;

    team.purseLakh -= priceLakh;
    team.squad.push({ playerId, soldPriceLakh: priceLakh });
    if (player.origin === 'Overseas') {
      team.overseasCount += 1;
    }

    room.playerStatus[playerId] = {
      status: 'SOLD',
      soldToTeamId: teamId,
      soldPriceLakh: priceLakh,
    };

    room.lastSale = {
      playerId,
      teamId,
      priceLakh,
      setIndex: room.currentSetIndex,
      playerIndexInSet: room.currentPlayerIndex,
    };
    room.currentPlayerBids = [];
    room.lastReveal = {
      type: 'SOLD',
      playerId,
      playerName: player.name,
      teamId,
      teamName: team.name,
      teamShortName: team.shortName,
      teamPrimary: team.primary,
      teamSecondary: team.secondary,
      priceLakh,
    };

    const now = Date.now();
    room.subPhase = 'REVEAL';
    room.endsAt = now + AUCTION_TIMINGS.SOLD_BANNER_MS;
    room.remainingMs = AUCTION_TIMINGS.SOLD_BANNER_MS;

    this.touch(room);
    this.store.saveSnapshot(room);

    this.io.to(room.code).emit('auction:sold', {
      ...room.lastReveal,
      formattedPrice: formatLakh(priceLakh),
    });
    this.broadcastFullState(room);

    this.scheduleTimer(room, AUCTION_TIMINGS.SOLD_BANNER_MS, () => {
      const latest = this.store.getRoom(room.code);
      if (latest && latest.state === 'LIVE') {
        this.startNextPlayer(latest);
      }
    });
  }

  markUnsold(room, playerId) {
    const player = this.store.playersById.get(playerId);
    room.playerStatus[playerId] = {
      status: 'UNSOLD',
      soldToTeamId: null,
      soldPriceLakh: null,
    };
    room.lastReveal = {
      type: 'UNSOLD',
      playerId,
      playerName: player?.name || playerId,
    };

    const now = Date.now();
    room.subPhase = 'REVEAL';
    room.endsAt = now + AUCTION_TIMINGS.UNSOLD_BANNER_MS;
    room.remainingMs = AUCTION_TIMINGS.UNSOLD_BANNER_MS;

    this.touch(room);
    this.store.saveSnapshot(room);

    this.io.to(room.code).emit('auction:unsold', room.lastReveal);
    this.broadcastFullState(room);

    this.scheduleTimer(room, AUCTION_TIMINGS.UNSOLD_BANNER_MS, () => {
      const latest = this.store.getRoom(room.code);
      if (latest && latest.state === 'LIVE') {
        this.startNextPlayer(latest);
      }
    });
  }

  endAuctionInternal(room, reasonMsg) {
    this.clearTimer(room.code);
    if (room.currentPlayerId && room.playerStatus[room.currentPlayerId]?.status === 'ON_BLOCK') {
      room.playerStatus[room.currentPlayerId] = {
        status: 'UNSOLD',
        soldToTeamId: null,
        soldPriceLakh: null,
      };
    }

    room.state = 'ENDED';
    room.subPhase = null;
    room.pausedReason = null;
    room.endsAt = null;
    room.remainingMs = null;

    this.touch(room);
    this.store.saveSnapshot(room);

    const results = buildAuctionResults(room, this.store.playersById);
    this.io.to(room.code).emit('auction:ended', { results, message: reasonMsg });
    this.broadcastFullState(room);
    if (reasonMsg) this.emitToast(room.code, reasonMsg);
  }
}
