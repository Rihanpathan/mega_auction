import { CATEGORIES, CATEGORY_LABELS, TIERS } from '../config/rules.js';

/**
 * Reasoning: FNV-1a string hash + Mulberry32 PRNG produces fast, reproducible,
 * well-distributed shuffles from `${roomCode}:${createdAt}` so rooms get distinct
 * player orders while remaining deterministically testable for a given seed.
 */
export function hashSeed(seedStr) {
  let h = 2166136261;
  const str = String(seedStr);
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function createRng(seedStr) {
  let state = hashSeed(seedStr) || 1;
  return function nextRandom() {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle(items, rng) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Reasoning: Real IPL auctions group players by tier first (marquee/Elite down to
 * uncapped/Bronze) and role within each tier so franchises balance budgets across
 * stars before filling depth. Empty sets are skipped and numbered over the active
 * set count. Within each set, players are Fisher-Yates shuffled to preserve suspense.
 */
export function buildAuctionSets(players, { seed, shuffleCategoriesInTier = false } = {}) {
  const rng = createRng(seed ?? `${Date.now()}`);
  const rawSets = [];

  for (const tier of TIERS) {
    const tierCategories = shuffleCategoriesInTier
      ? seededShuffle(CATEGORIES, rng)
      : [...CATEGORIES];

    for (const category of tierCategories) {
      const matching = players.filter((p) => p.tier === tier && p.category === category);
      if (matching.length === 0) continue;
      const shuffledIds = seededShuffle(
        matching.map((p) => p.id),
        rng
      );
      rawSets.push({
        tier,
        category,
        categoryLabel: CATEGORY_LABELS[category],
        playerIds: shuffledIds,
      });
    }
  }

  const totalSets = rawSets.length;
  return rawSets.map((set, idx) => ({
    index: idx,
    number: idx + 1,
    totalSets,
    tier: set.tier,
    category: set.category,
    name: `${set.tier} · ${set.categoryLabel}`,
    displayName: `${set.tier} · ${set.categoryLabel} (Set ${idx + 1} of ${totalSets})`,
    isAccelerated: false,
    playerIds: set.playerIds,
  }));
}

/**
 * Reasoning: When re-auctioning unsold players, all remaining unsold players are
 * pooled into one Accelerated Round and shuffled so teams can pick up bargains quickly.
 */
export function buildAcceleratedSet(unsoldPlayerIds, seed, prevSetCount) {
  if (!unsoldPlayerIds || unsoldPlayerIds.length === 0) {
    return null;
  }
  const rng = createRng(`${seed}:accelerated`);
  const shuffledIds = seededShuffle(unsoldPlayerIds, rng);
  return {
    index: prevSetCount,
    number: prevSetCount + 1,
    totalSets: prevSetCount + 1,
    tier: 'Mixed',
    category: 'Mixed',
    name: 'Accelerated Round',
    displayName: 'Accelerated Round (Unsold Players)',
    isAccelerated: true,
    playerIds: shuffledIds,
  };
}
