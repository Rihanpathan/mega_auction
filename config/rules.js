// Single source of truth for auction rules, base prices, increments, and scoring config.

export const TIERS = ['Elite', 'Platinum', 'Gold', 'Silver', 'Bronze'];

export const CATEGORIES = ['Batter', 'WK', 'Pacer', 'Spinner', 'AR'];

export const CATEGORY_PLURAL_MAP = {
  Batters: 'Batter',
  Wicketkeepers: 'WK',
  Pacers: 'Pacer',
  Spinners: 'Spinner',
  'All-rounders': 'AR',
};

export const CATEGORY_LABELS = {
  Batter: 'Batters',
  WK: 'Wicketkeepers',
  Pacer: 'Pacers',
  Spinner: 'Spinners',
  AR: 'All-rounders',
};

export const BASE_PRICE_LAKH = {
  Elite: 200,
  Platinum: 150,
  Gold: 100,
  Silver: 75,
  Bronze: 50,
};

export const MIN_BASE_PRICE_LAKH = 50;

export const TIER_RATING = {
  Elite: 100,
  Platinum: 82,
  Gold: 66,
  Silver: 50,
  Bronze: 35,
};

export const DEFAULT_SETTINGS = {
  purseCr: 120,
  timerSec: 15,
  timerResetMode: 'full', // 'full' | 'extend3'
  maxSquad: 25,
  minSquad: 18,
  maxOverseas: 8,
  reserveRule: true,
  reauctionUnsold: true,
  shuffleCategoriesInTier: false,
};

export const SETTING_BOUNDS = {
  purseCr: { min: 50, max: 200 },
  timerSec: { min: 5, max: 25 },
  maxSquad: { min: 15, max: 25 },
  minSquad: { min: 11, max: 25 },
  maxOverseas: { min: 4, max: 8 },
};

export const BID_INCREMENTS = [
  { maxExclusive: 100, step: 5 },
  { maxExclusive: 200, step: 10 },
  { maxExclusive: 500, step: 20 },
  { maxExclusive: Infinity, step: 25 },
];

export const AUCTION_TIMINGS = {
  INTRO_MS: 3000,
  SOLD_BANNER_MS: 2500,
  UNSOLD_BANNER_MS: 2000,
  ACCELERATED_MAX_TIMER_SEC: 10,
  DISCONNECT_GRACE_MS: 10 * 60 * 1000,
  ROOM_IDLE_TTL_MS: 12 * 60 * 60 * 1000,
  RATE_LIMIT_PER_SEC: 5,
};

export const SCORING_CONFIG = {
  XI_SIZE: 11,
  XI_MIN_WK: 1,
  XI_MAX_OVERSEAS: 4,
  XI_MIN_BOWLING: 5,
  XI_MIN_BATTING: 4,
  INCOMPLETE_SQUAD_PENALTY: 10,
  BATTING_AR_WEIGHT: 0.8,
  BATTING_TOP_N: 6,
  PACE_TOP_N: 3,
  SPIN_TOP_N: 2,
  AR_TOP_N: 3,
  DEPTH_TOP_N: 18,
  WEIGHTS: {
    batting: 0.30,
    pace: 0.20,
    spin: 0.15,
    wk: 0.10,
    ar: 0.15,
    depth: 0.10,
  },
  H2H_TIE_MARGIN: 1.0,
};

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;
