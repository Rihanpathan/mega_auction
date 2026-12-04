import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../server/index.js';

/**
 * Minimal Engine.IO v4 / Socket.IO v4 HTTP long-polling client using Node 18+ built-in fetch.
 * Avoids adding external client dependencies while testing real Socket.IO wire behavior.
 */
class MiniSocketClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.sid = null;
    this.connected = false;
    this.closed = false;
    this.ackSeq = 0;
    this.pendingAcks = new Map();
    this.listeners = new Map();
    this.state = null;
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(fn);
  }

  emitLocal(event, payload) {
    const list = this.listeners.get(event) || [];
    for (const fn of list) fn(payload);
  }

  async connect() {
    this.closed = false;
    const url = `${this.baseUrl}/socket.io/?EIO=4&transport=polling&t=${Date.now()}`;
    const res = await fetch(url);
    const text = await res.text();
    // Engine.IO open packet starts with '0'
    assert.ok(text.startsWith('0'), `Expected EIO open packet, got: ${text}`);
    const handshake = JSON.parse(text.slice(1));
    this.sid = handshake.sid;

    // Send Socket.IO CONNECT packet '40'
    await this.sendRaw('40');
    this.pollLoop();
    await this.waitForEvent('connect', 5000);
  }

  async sendRaw(packet) {
    const res = await fetch(
      `${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(this.sid)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: packet,
      }
    );
    if (!res.ok) throw new Error(`POST failed: ${res.status}`);
  }

  async pollLoop() {
    while (!this.closed && this.sid) {
      try {
        const res = await fetch(
          `${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(
            this.sid
          )}&t=${Date.now()}`
        );
        if (!res.ok) break;
        const body = await res.text();
        if (this.closed) break;
        const packets = body.split('\x1e').filter(Boolean);
        for (const pkt of packets) {
          this.handlePacket(pkt);
        }
      } catch {
        if (!this.closed) await delay(50);
      }
    }
  }

  handlePacket(pkt) {
    if (pkt === '2') {
      // EIO ping -> respond with pong '3'
      this.sendRaw('3').catch(() => {});
      return;
    }
    if (pkt === '6') return; // noop
    if (pkt.startsWith('40')) {
      this.connected = true;
      this.emitLocal('connect');
      return;
    }
    if (pkt.startsWith('41')) {
      this.connected = false;
      this.closed = true;
      this.emitLocal('disconnect');
      return;
    }
    if (pkt.startsWith('42')) {
      const [event, data] = JSON.parse(pkt.slice(2));
      if (event === 'state:full') this.state = data;
      else if (event === 'state:patch' && this.state) this.state = { ...this.state, ...data };
      else if (event === 'auction:bidPlaced' && this.state) {
        this.state = {
          ...this.state,
          currentBidLakh: data.currentBidLakh,
          currentBidderTeamId: data.currentBidderTeamId,
          nextValidBidLakh: data.nextValidBidLakh,
          bidLog: data.bidLog,
          canUndoLastSale: data.canUndoLastSale,
        };
      } else if (event === 'auction:timer' && this.state) {
        this.state = {
          ...this.state,
          endsAt: data.endsAt,
          remainingMs: data.remainingMs,
        };
      }
      this.emitLocal(event, data);
      return;
    }
    if (pkt.startsWith('43')) {
      const m = pkt.match(/^43(\d+)([\s\S]*)$/);
      if (m) {
        const ackId = Number(m[1]);
        const args = JSON.parse(m[2]);
        const resolver = this.pendingAcks.get(ackId);
        if (resolver) {
          this.pendingAcks.delete(ackId);
          resolver(args[0]);
        }
      }
    }
  }

  emit(event, payload, expectAck = false) {
    if (!expectAck) {
      return this.sendRaw(`42${JSON.stringify([event, payload])}`);
    }
    const id = (this.ackSeq += 1);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pendingAcks.delete(id);
        reject(new Error(`Ack timeout for ${event}`));
      }, 5000);
      this.pendingAcks.set(id, (res) => {
        clearTimeout(t);
        resolve(res);
      });
      this.sendRaw(`42${id}${JSON.stringify([event, payload])}`).catch((err) => {
        clearTimeout(t);
        this.pendingAcks.delete(id);
        reject(err);
      });
    });
  }

  waitForEvent(event, timeoutMs = 8000, predicate = null) {
    const stackErr = new Error(`Timed out waiting for ${event}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(stackErr);
      }, timeoutMs);
      const handler = (data) => {
        if (!predicate || predicate(data)) {
          clearTimeout(timer);
          // remove handler
          const arr = this.listeners.get(event) || [];
          const idx = arr.indexOf(handler);
          if (idx >= 0) arr.splice(idx, 1);
          resolve(data);
        }
      };
      this.on(event, handler);
    });
  }

  disconnect() {
    this.closed = true;
    this.connected = false;
    if (this.sid) {
      this.sendRaw('41').catch(() => {});
      this.sid = null;
    }
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assertRoomInvariants(roomState) {
  const startingPurse = roomState.settings.purseCr * 100;
  const seenPlayers = new Set();

  for (const team of Object.values(roomState.teams)) {
    assert.ok(team.purseLakh >= 0, `Negative purse for ${team.id}: ${team.purseLakh}`);
    assert.ok(
      team.squad.length <= roomState.settings.maxSquad,
      `Squad overflow for ${team.id}: ${team.squad.length}`
    );
    assert.ok(
      team.overseasCount <= roomState.settings.maxOverseas,
      `Overseas overflow for ${team.id}: ${team.overseasCount}`
    );

    const spent = team.squad.reduce((acc, s) => acc + s.soldPriceLakh, 0);
    assert.equal(
      spent + team.purseLakh,
      startingPurse,
      `Purse accounting mismatch for ${team.id}`
    );

    for (const s of team.squad) {
      assert.ok(!seenPlayers.has(s.playerId), `Duplicate sold player ${s.playerId}`);
      seenPlayers.add(s.playerId);
    }
  }
}

async function runSimulation() {
  const tmpRoomsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipl-sim-'));
  const { server, io } = createAppServer({ roomsDir: tmpRoomsDir });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`[simulate] Ephemeral server listening on ${baseUrl}`);

  const ravi = new MiniSocketClient(baseUrl);
  const amit = new MiniSocketClient(baseUrl);
  const sam = new MiniSocketClient(baseUrl);

  try {
    await Promise.all([ravi.connect(), amit.connect(), sam.connect()]);

    // 1. Ravi creates room as MI
    const createAck = await ravi.emit('room:create', { name: 'Ravi', teamId: 'MI' }, true);
    assert.equal(createAck.ok, true);
    const { roomCode, hostToken } = createAck;
    console.log(`[simulate] Room ${roomCode} created by Ravi (MI)`);

    // 2. Amit (CSK) & Sam (RCB) join
    const amitJoin = await amit.emit(
      'room:join',
      { roomCode, name: 'Amit', teamId: 'CSK' },
      true
    );
    const samJoin = await sam.emit(
      'room:join',
      { roomCode, name: 'Sam', teamId: 'RCB' },
      true
    );
    assert.equal(amitJoin.ok, true);
    assert.equal(samJoin.ok, true);

    // 3. Configure timer to 5s
    await ravi.emit('room:updateSettings', { hostToken, timerSec: 5 });
    await ravi.waitForEvent('state:full', 4000, (s) => s.settings.timerSec === 5);

    // 4. Start auction
    const biddingStartP = ravi.waitForEvent(
      'state:patch',
      6000,
      (p) => p.subPhase === 'BIDDING'
    );
    await ravi.emit('auction:start', { hostToken });
    await biddingStartP;

    const firstPlayer = ravi.state.currentPlayer;
    const baseBid = ravi.state.nextValidBidLakh;
    console.log(`[simulate] Player 1 on block: ${firstPlayer.name} (base ${baseBid} L)`);

    // 5. Simultaneous bid test: Amit & Sam both click baseBid -> one wins, one gets STALE
    const stalePromise = new Promise((resolve) => {
      const checkErr = (who) => (err) => {
        if (err.code === 'STALE') resolve(who);
      };
      amit.on('error:action', checkErr('Amit'));
      sam.on('error:action', checkErr('Sam'));
    });

    const bidPlacedP = ravi.waitForEvent('auction:bidPlaced', 4000);
    await Promise.all([
      amit.emit('auction:bid', { amount: baseBid }),
      sam.emit('auction:bid', { amount: baseBid }),
    ]);

    const [staleWho] = await Promise.all([stalePromise, bidPlacedP]);
    assert.ok(staleWho === 'Amit' || staleWho === 'Sam');
    assert.equal(ravi.state.currentBidLakh, baseBid);
    console.log(`[simulate] Simultaneous bid resolved cleanly (${staleWho} got STALE)`);

    // 6. Pause / Resume preserves remainingMs within 200ms
    await delay(400);
    const expectedRemainingBeforePause = ravi.state.endsAt - Date.now();
    const pausedP = ravi.waitForEvent('state:full', 4000, (s) => s.state === 'PAUSED');
    await ravi.emit('auction:pause', { hostToken });
    const pausedState = await pausedP;
    assert.ok(
      Math.abs(pausedState.remainingMs - expectedRemainingBeforePause) <= 200,
      `Pause drift too large: ${pausedState.remainingMs} vs ${expectedRemainingBeforePause}`
    );
    await delay(300);
    const resumedP = ravi.waitForEvent('state:full', 4000, (s) => s.state === 'LIVE');
    await ravi.emit('auction:resume', { hostToken });
    const resumedState = await resumedP;
    assert.ok(
      Math.abs(resumedState.remainingMs - pausedState.remainingMs) <= 200,
      'Resume should preserve remainingMs within 200ms'
    );
    console.log('[simulate] Pause/resume preserved remainingMs within 200ms');

    // 7. Force sell Player 1 -> verify undoLastSale restores purse, squad, player status
    const sold1P = ravi.waitForEvent('auction:sold', 4000);
    await ravi.emit('auction:forceSold', { hostToken });
    const sold1 = await sold1P;
    assertRoomInvariants(ravi.state);

    const undoP = ravi.waitForEvent('state:full', 4000, (s) => s.subPhase === 'BIDDING' && s.currentBidLakh === 0);
    await ravi.emit('auction:undoLastSale', { hostToken });
    const afterUndo = await undoP;
    assert.equal(afterUndo.currentPlayer.id, firstPlayer.id);
    assert.equal(afterUndo.teams[sold1.teamId].squad.length, 0);
    assert.equal(afterUndo.teams[sold1.teamId].purseLakh, 12000);
    assertRoomInvariants(afterUndo);
    console.log('[simulate] Undo last sale restored purse, squad, and player block');

    // 8. Test kick of leading bidder reverts bid to previous bidder
    const b1 = afterUndo.nextValidBidLakh;
    await amit.emit('auction:bid', { amount: b1 });
    await ravi.waitForEvent('auction:bidPlaced', 3000);
    const b2 = ravi.state.nextValidBidLakh;
    await sam.emit('auction:bid', { amount: b2 });
    await ravi.waitForEvent('auction:bidPlaced', 3000);
    assert.equal(ravi.state.currentBidderTeamId, 'RCB');

    const kickStateP = ravi.waitForEvent('state:full', 4000, (s) => s.currentBidderTeamId === 'CSK');
    await ravi.emit('host:kick', { hostToken, targetClientId: samJoin.clientId });
    const afterKick = await kickStateP;
    assert.equal(afterKick.currentBidderTeamId, 'CSK');
    assert.equal(afterKick.currentBidLakh, b1);
    assert.equal(afterKick.teams.RCB.ownerClientId, null);
    console.log('[simulate] Kicking leading bidder reverted bid to previous bidder (CSK)');

    // 9. Reconnect with token restores Amit's session
    amit.disconnect();
    await delay(100);
    const amit2 = new MiniSocketClient(baseUrl);
    await amit2.connect();
    const rejoinAck = await amit2.emit(
      'room:join',
      { roomCode, token: amitJoin.token, clientId: amitJoin.clientId },
      true
    );
    assert.equal(rejoinAck.ok, true);
    assert.equal(rejoinAck.clientId, amitJoin.clientId);
    assert.equal(rejoinAck.state.teams.CSK.ownerClientId, amitJoin.clientId);
    console.log('[simulate] Token reconnect restored CSK ownership');

    // 10. Play through first 2 sets (natural timer sell on player 1, then quick bid/forceSold & skip)
    // Let player 1 expire naturally on the 5s timer to verify server timer resolution
    const naturalSoldP = ravi.waitForEvent('auction:sold', 8000);
    await naturalSoldP;
    assertRoomInvariants(ravi.state);
    console.log('[simulate] Natural 5s timer expiration sold player 1');

    // Complete remaining players across sets 1 & 2 quickly
    let playersHandled = 1;
    while (playersHandled < 11) {
      await ravi.waitForEvent('state:patch', 9000, (p) => p.subPhase === 'BIDDING');
      if (ravi.state.currentSet.number > 2) break;
      if (playersHandled % 2 === 1) {
        const nextAmt = ravi.state.nextValidBidLakh;
        await ravi.emit('auction:bid', { amount: nextAmt });
        await ravi.waitForEvent('auction:bidPlaced', 3000);
        await ravi.emit('auction:forceSold', { hostToken });
        await ravi.waitForEvent('auction:sold', 3000);
      } else {
        await ravi.emit('auction:skip', { hostToken });
        await ravi.waitForEvent('auction:unsold', 3000);
      }
      assertRoomInvariants(ravi.state);
      playersHandled += 1;
    }

    // 11. End auction and verify scoring results
    const endedP = ravi.waitForEvent('auction:ended', 4000);
    await ravi.emit('auction:end', { hostToken });
    const ended = await endedP;
    assert.ok(ended.results.leaderboard.length >= 2);
    assert.ok(ended.results.h2hPairs['MI__CSK']);
    assertRoomInvariants(ravi.state);

    amit2.disconnect();
    console.log('[simulate] ALL SIMULATION ASSERTIONS PASSED');
  } finally {
    ravi.disconnect();
    amit.disconnect();
    sam.disconnect();
    await delay(50);
    await new Promise((resolve) => io.close(() => resolve()));
    server.close();
    server.closeAllConnections?.();
    fs.rmSync(tmpRoomsDir, { recursive: true, force: true });
  }
}

runSimulation().catch((err) => {
  console.error('[simulate] FAILED:', err);
  process.exit(1);
});
