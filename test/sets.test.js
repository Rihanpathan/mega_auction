import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, TIERS } from '../config/rules.js';
import { buildAuctionSets } from '../server/sets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const playersPath = path.resolve(__dirname, '..', 'data', 'players.json');
const players = JSON.parse(fs.readFileSync(playersPath, 'utf8'));

test('players.json contains 500 unique players with Nitish Rana once', () => {
  assert.equal(players.length, 500);
  const names = players.map((p) => p.name.toLowerCase());
  assert.equal(new Set(names).size, 500);
  assert.equal(players.filter((p) => p.name === 'Nitish Rana').length, 1);
});

test('buildAuctionSets preserves tier-by-category order and sums to 500 players', () => {
  const sets = buildAuctionSets(players, { seed: 'ROOM01:1000', shuffleCategoriesInTier: false });
  assert.equal(sets.length, 25);

  const totalPlayers = sets.reduce((sum, s) => sum + s.playerIds.length, 0);
  assert.equal(totalPlayers, 500);

  let expectedIdx = 0;
  for (const tier of TIERS) {
    for (const category of CATEGORIES) {
      assert.equal(sets[expectedIdx].tier, tier);
      assert.equal(sets[expectedIdx].category, category);
      assert.ok(sets[expectedIdx].playerIds.length > 0);
      expectedIdx += 1;
    }
  }
});

test('seeded shuffle is deterministic for same seed and varies across rooms', () => {
  const setsA1 = buildAuctionSets(players, { seed: 'AAAAAA:1700000001' });
  const setsA2 = buildAuctionSets(players, { seed: 'AAAAAA:1700000001' });
  const setsB = buildAuctionSets(players, { seed: 'BBBBBB:1700000002' });

  assert.deepEqual(setsA1[0].playerIds, setsA2[0].playerIds);
  assert.notDeepEqual(setsA1[0].playerIds, setsB[0].playerIds);
});

test('buildAuctionSets skips empty sets when subset has missing categories', () => {
  const miniPool = players.filter((p) => p.tier === 'Elite' && p.category !== 'WK');
  const sets = buildAuctionSets(miniPool, { seed: 'MINI:1' });
  assert.equal(sets.length, 4);
  assert.ok(sets.every((s) => s.playerIds.length > 0));
});
