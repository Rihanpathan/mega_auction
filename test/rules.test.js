import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SETTINGS } from '../config/rules.js';
import { getNextBid, validateBid } from '../server/rules.js';

function makeBaseContext(overrides = {}) {
  return {
    roomState: 'LIVE',
    subPhase: 'BIDDING',
    endsAt: Date.now() + 10000,
    now: Date.now(),
    teamId: 'MI',
    teamState: {
      id: 'MI',
      purseLakh: 12000,
      overseasCount: 0,
      squad: [],
    },
    currentBidderTeamId: null,
    currentBidLakh: 0,
    player: {
      id: 'p001',
      name: 'Test Player',
      category: 'Batter',
      tier: 'Elite',
      origin: 'Indian',
      basePriceLakh: 200,
    },
    amount: 200,
    settings: { ...DEFAULT_SETTINGS },
    recentBidTimestamps: [],
    ...overrides,
  };
}

test('getNextBid matches IPL increment brackets and opening bid', () => {
  assert.equal(getNextBid(0, 50), 50);
  assert.equal(getNextBid(null, 200), 200);
  assert.equal(getNextBid(50, 50), 55);
  assert.equal(getNextBid(95, 50), 100);
  assert.equal(getNextBid(100, 50), 110);
  assert.equal(getNextBid(190, 50), 200);
  assert.equal(getNextBid(200, 200), 220);
  assert.equal(getNextBid(480, 200), 500);
  assert.equal(getNextBid(500, 200), 525);
});

test('validateBid enforces all 9 rules in order with exact error codes', () => {
  // 1. PAUSED
  const r1 = validateBid(makeBaseContext({ roomState: 'PAUSED' }));
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'PAUSED');

  // 2. NO_TEAM
  const r2 = validateBid(makeBaseContext({ teamId: null, teamState: null }));
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'NO_TEAM');

  // 3. LEADING
  const r3 = validateBid(
    makeBaseContext({ currentBidderTeamId: 'MI', currentBidLakh: 200, amount: 220 })
  );
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'LEADING');

  // 4. STALE
  const r4 = validateBid(
    makeBaseContext({ currentBidderTeamId: 'CSK', currentBidLakh: 200, amount: 200 })
  );
  assert.equal(r4.ok, false);
  assert.equal(r4.code, 'STALE');

  // 5. SQUAD_FULL
  const fullSquad = Array.from({ length: 25 }, (_, i) => ({ playerId: `p${i}`, soldPriceLakh: 50 }));
  const r5 = validateBid(
    makeBaseContext({
      teamState: { id: 'MI', purseLakh: 5000, overseasCount: 0, squad: fullSquad },
    })
  );
  assert.equal(r5.ok, false);
  assert.equal(r5.code, 'SQUAD_FULL');

  // 6. OVERSEAS_LIMIT
  const r6 = validateBid(
    makeBaseContext({
      player: {
        id: 'p010',
        name: 'OS Star',
        category: 'Pacer',
        tier: 'Elite',
        origin: 'Overseas',
        basePriceLakh: 200,
      },
      teamState: { id: 'MI', purseLakh: 5000, overseasCount: 8, squad: [] },
    })
  );
  assert.equal(r6.ok, false);
  assert.equal(r6.code, 'OVERSEAS_LIMIT');

  // 7. NO_PURSE
  const r7 = validateBid(
    makeBaseContext({
      teamState: { id: 'MI', purseLakh: 150, overseasCount: 0, squad: [] },
    })
  );
  assert.equal(r7.ok, false);
  assert.equal(r7.code, 'NO_PURSE');

  // 8. RESERVE_RULE: minSquad 18, squad size 10 -> 7 remaining mandatory slots -> 350 L reserved
  const tenPlayers = Array.from({ length: 10 }, (_, i) => ({ playerId: `p${i}`, soldPriceLakh: 50 }));
  const r8Fail = validateBid(
    makeBaseContext({
      amount: 200,
      teamState: { id: 'MI', purseLakh: 500, overseasCount: 0, squad: tenPlayers },
    })
  );
  assert.equal(r8Fail.ok, false);
  assert.equal(r8Fail.code, 'RESERVE_RULE');

  const r8Pass = validateBid(
    makeBaseContext({
      amount: 200,
      teamState: { id: 'MI', purseLakh: 550, overseasCount: 0, squad: tenPlayers },
    })
  );
  assert.equal(r8Pass.ok, true);

  // 9. RATE_LIMIT
  const now = Date.now();
  const r9 = validateBid(
    makeBaseContext({
      now,
      endsAt: now + 5000,
      recentBidTimestamps: [now - 500, now - 400, now - 300, now - 200, now - 100],
    })
  );
  assert.equal(r9.ok, false);
  assert.equal(r9.code, 'RATE_LIMIT');
});
