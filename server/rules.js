import {
  AUCTION_TIMINGS,
  BID_INCREMENTS,
  MIN_BASE_PRICE_LAKH,
  SETTING_BOUNDS,
} from '../config/rules.js';

/**
 * Reasoning: IPL auctions scale bid increments with price brackets so low-budget
 * bidding stays granular (+5 L) while marquee bidding moves briskly (+20/+25 L).
 * When no team has bid yet (currentBidLakh == 0), any team may open at basePriceLakh.
 */
export function getNextBid(currentBidLakh, basePriceLakh) {
  if (!currentBidLakh || currentBidLakh <= 0) {
    return basePriceLakh;
  }
  const bracket = BID_INCREMENTS.find((b) => currentBidLakh < b.maxExclusive);
  const step = bracket ? bracket.step : 25;
  return currentBidLakh + step;
}

/**
 * Reasoning: Reserve rule guarantees every franchise can still afford the cheapest
 * players (50 L Bronze base price) for the remaining slots needed to reach minSquad.
 * After winning the current bid, a team will have (squadSize + 1) players, leaving
 * max(0, minSquad - squadSize - 1) mandatory slots at 50 L each.
 */
export function getMaxAllowedBid({ purseLakh, squadSize, minSquad, reserveRule }) {
  if (!reserveRule) {
    return purseLakh;
  }
  const remainingMandatorySlots = Math.max(0, minSquad - squadSize - 1);
  const reservedLakh = remainingMandatorySlots * MIN_BASE_PRICE_LAKH;
  return Math.max(0, purseLakh - reservedLakh);
}

/**
 * Reasoning: Single authoritative validation pipeline executed in strict order so
 * concurrent bids, stale UI clicks, budget/squad constraints, and spam bursts all
 * produce deterministic, user-friendly error codes.
 */
export function validateBid({
  roomState,
  subPhase = 'BIDDING',
  endsAt = Infinity,
  now = Date.now(),
  teamId,
  teamState,
  currentBidderTeamId,
  currentBidLakh,
  player,
  amount,
  settings,
  recentBidTimestamps = [],
}) {
  // 1. Auction must be LIVE, not paused, and actively accepting bids
  if (roomState === 'PAUSED') {
    return { ok: false, code: 'PAUSED', message: 'Auction is currently paused.' };
  }
  if (roomState !== 'LIVE' || subPhase !== 'BIDDING' || !player) {
    return { ok: false, code: 'PAUSED', message: 'Bidding is not open right now.' };
  }
  if (now >= endsAt) {
    return { ok: false, code: 'STALE', message: 'Timer expired for this player.' };
  }

  // 2. Bidder must own a claimed team in this room
  if (!teamId || !teamState) {
    return { ok: false, code: 'NO_TEAM', message: 'Claim a team before placing a bid.' };
  }

  // 3. Bidder's team cannot outbid itself
  if (currentBidderTeamId === teamId) {
    return { ok: false, code: 'LEADING', message: 'Your team already holds the highest bid.' };
  }

  // 4. Amount must match the exact next valid bid (rejects simultaneous stale clicks)
  const expectedBid = getNextBid(currentBidLakh, player.basePriceLakh);
  if (amount !== expectedBid) {
    return {
      ok: false,
      code: 'STALE',
      message: `Bid is stale; next valid bid is ${formatLakh(expectedBid)}.`,
      expectedBid,
    };
  }

  // 5. Squad cap check
  const squadSize = teamState.squad.length;
  if (squadSize >= settings.maxSquad) {
    return {
      ok: false,
      code: 'SQUAD_FULL',
      message: `Squad full (${settings.maxSquad}/${settings.maxSquad}).`,
    };
  }

  // 6. Overseas cap check for Overseas players
  if (player.origin === 'Overseas' && teamState.overseasCount >= settings.maxOverseas) {
    return {
      ok: false,
      code: 'OVERSEAS_LIMIT',
      message: `Overseas limit reached (${settings.maxOverseas}/${settings.maxOverseas}).`,
    };
  }

  // 7. Available purse check
  if (teamState.purseLakh < amount) {
    return {
      ok: false,
      code: 'NO_PURSE',
      message: `Insufficient purse (${formatLakh(teamState.purseLakh)} remaining).`,
    };
  }

  // 8. Reserve-purse rule check
  if (settings.reserveRule) {
    const remainingMandatorySlots = Math.max(0, settings.minSquad - squadSize - 1);
    const reservedLakh = remainingMandatorySlots * MIN_BASE_PRICE_LAKH;
    if (teamState.purseLakh - amount < reservedLakh) {
      return {
        ok: false,
        code: 'RESERVE_RULE',
        message: `Must reserve ${formatLakh(reservedLakh)} for ${remainingMandatorySlots} more squad slots.`,
      };
    }
  }

  // 9. Per-socket rate limit (> 5 attempts in trailing 1000 ms)
  const oneSecAgo = now - 1000;
  const recentCount = recentBidTimestamps.filter((ts) => ts > oneSecAgo).length;
  if (recentCount >= AUCTION_TIMINGS.RATE_LIMIT_PER_SEC) {
    return {
      ok: false,
      code: 'RATE_LIMIT',
      message: 'Too many bid attempts; please slow down.',
    };
  }

  return { ok: true, expectedBid };
}

export function sanitizeSettings(patch, currentSettings) {
  const next = { ...currentSettings };
  const clamp = (val, { min, max }) => Math.min(max, Math.max(min, Math.round(Number(val))));

  if (patch.purseCr !== undefined && !Number.isNaN(Number(patch.purseCr))) {
    next.purseCr = clamp(patch.purseCr, SETTING_BOUNDS.purseCr);
  }
  if (patch.timerSec !== undefined && !Number.isNaN(Number(patch.timerSec))) {
    next.timerSec = clamp(patch.timerSec, SETTING_BOUNDS.timerSec);
  }
  if (patch.timerResetMode === 'full' || patch.timerResetMode === 'extend3') {
    next.timerResetMode = patch.timerResetMode;
  }
  if (patch.maxSquad !== undefined && !Number.isNaN(Number(patch.maxSquad))) {
    next.maxSquad = clamp(patch.maxSquad, SETTING_BOUNDS.maxSquad);
  }
  if (patch.minSquad !== undefined && !Number.isNaN(Number(patch.minSquad))) {
    next.minSquad = clamp(patch.minSquad, SETTING_BOUNDS.minSquad);
  }
  if (next.minSquad > next.maxSquad) {
    next.minSquad = next.maxSquad;
  }
  if (patch.maxOverseas !== undefined && !Number.isNaN(Number(patch.maxOverseas))) {
    next.maxOverseas = clamp(patch.maxOverseas, SETTING_BOUNDS.maxOverseas);
  }
  for (const flag of ['reserveRule', 'reauctionUnsold', 'shuffleCategoriesInTier']) {
    if (typeof patch[flag] === 'boolean') {
      next[flag] = patch[flag];
    }
  }
  return next;
}

export function formatLakh(lakh) {
  const val = Number(lakh) || 0;
  if (val >= 100) {
    return `₹${(val / 100).toFixed(2)} cr`;
  }
  return `₹${val} L`;
}
