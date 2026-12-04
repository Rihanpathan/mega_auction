import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BASE_PRICE_LAKH,
  CATEGORIES,
  CATEGORY_PLURAL_MAP,
  TIERS,
} from '../config/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(ROOT, 'data', 'source');
const TIER_FILE = path.join(SOURCE_DIR, 'IPL_500_Tier_List.md');
const MASTER_FILE = path.join(SOURCE_DIR, 'IPL_500_Players_List.md');
const OUTPUT_FILE = path.join(ROOT, 'data', 'players.json');

const EXPECTED_TIER_TOTALS = {
  Elite: 28,
  Platinum: 87,
  Gold: 121,
  Silver: 106,
  Bronze: 158,
};

const EXPECTED_CATEGORY_TOTALS = {
  Batter: 97,
  WK: 57,
  Pacer: 136,
  Spinner: 54,
  AR: 156,
};

function parseBronzeEntry(rawEntry, category) {
  const trimmed = rawEntry.trim();
  const overseasMatch = trimmed.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (overseasMatch) {
    return {
      name: overseasMatch[1].trim(),
      category,
      tier: 'Bronze',
      origin: 'Overseas',
      country: overseasMatch[2].trim(),
      team: 'Auction pool',
      basePriceLakh: BASE_PRICE_LAKH.Bronze,
    };
  }
  return {
    name: trimmed,
    category,
    tier: 'Bronze',
    origin: 'Indian',
    country: 'India',
    team: 'Auction pool',
    basePriceLakh: BASE_PRICE_LAKH.Bronze,
  };
}

export function parseTierMarkdown(markdownText) {
  const lines = markdownText.split(/\r?\n/);
  const rawPlayers = [];
  let currentCategory = null;
  let currentTier = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Category heading: ## Batters | Wicketkeepers | Pacers | Spinners | All-rounders
    const catMatch = line.match(/^##\s+(Batters|Wicketkeepers|Pacers|Spinners|All-rounders)\s*$/);
    if (catMatch) {
      currentCategory = CATEGORY_PLURAL_MAP[catMatch[1]];
      currentTier = null;
      continue;
    }

    // Tier heading: ### Batters – Elite (6)
    const tierMatch = line.match(
      /^###\s+(?:Batters|Wicketkeepers|Pacers|Spinners|All-rounders)\s+[–-]\s+(Elite|Platinum|Gold|Silver|Bronze)\s+\(\d+\)\s*$/
    );
    if (tierMatch) {
      if (!currentCategory) {
        throw new Error(`Found tier heading "${line}" before category heading`);
      }
      currentTier = tierMatch[1];
      continue;
    }

    if (!currentCategory || !currentTier) continue;

    if (currentTier === 'Bronze') {
      // Single comma-separated line
      if (line.startsWith('|') || line.startsWith('#')) continue;
      const entries = line.split(', ').filter((s) => s.trim().length > 0);
      for (const entry of entries) {
        rawPlayers.push(parseBronzeEntry(entry, currentCategory));
      }
      // Bronze section has one line; clear currentTier so trailing notes aren't parsed
      currentTier = null;
      continue;
    }

    // Table row for Elite..Silver
    if (line.startsWith('|')) {
      if (line.startsWith('| Player |') || line.startsWith('|---')) continue;
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells.length !== 4) {
        throw new Error(`Malformed table row under ${currentCategory} ${currentTier}: ${line}`);
      }
      const [name, origin, country, team] = cells;
      rawPlayers.push({
        name,
        category: currentCategory,
        tier: currentTier,
        origin,
        country,
        team,
        basePriceLakh: BASE_PRICE_LAKH[currentTier],
      });
    }
  }

  return rawPlayers.map((player, index) => ({
    id: `p${String(index + 1).padStart(3, '0')}`,
    ...player,
  }));
}

function crossCheckMasterList(players) {
  if (!fs.existsSync(MASTER_FILE)) {
    console.warn(
      `[build:data] Warning: ${path.relative(ROOT, MASTER_FILE)} not found; skipping master list cross-check.`
    );
    return;
  }

  const masterText = fs.readFileSync(MASTER_FILE, 'utf8');
  const masterNames = new Set();
  for (const rawLine of masterText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('|') && !line.startsWith('|---') && !line.includes('| Player |')) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells[0] && !/^\d+$/.test(cells[0])) {
        masterNames.add(cells[0].toLowerCase());
      } else if (cells[1]) {
        masterNames.add(cells[1].toLowerCase());
      }
    }
  }

  if (masterNames.size === 0) {
    console.warn('[build:data] Warning: Could not extract player names from IPL_500_Players_List.md.');
    return;
  }

  const tierNames = new Set(players.map((p) => p.name.toLowerCase()));
  const missingInMaster = [...tierNames].filter((n) => !masterNames.has(n));
  const missingInTier = [...masterNames].filter((n) => !tierNames.has(n));

  if (missingInMaster.length > 0 || missingInTier.length > 0 || masterNames.size !== players.length) {
    console.warn(
      `[build:data] Warning: Master list mismatch (master=${masterNames.size}, tier=${players.length}, ` +
        `onlyInTier=${missingInMaster.length}, onlyInMaster=${missingInTier.length}).`
    );
  } else {
    console.log(`[build:data] Cross-check passed against IPL_500_Players_List.md (${masterNames.size} names).`);
  }
}

function validateAndSummarize(players) {
  if (players.length !== 500) {
    throw new Error(`Expected exactly 500 players, got ${players.length}`);
  }

  const seen = new Set();
  const matrix = {};
  const tierTotals = Object.fromEntries(TIERS.map((t) => [t, 0]));
  const catTotals = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));

  for (const cat of CATEGORIES) {
    matrix[cat] = Object.fromEntries(TIERS.map((t) => [t, 0]));
  }

  for (const p of players) {
    if (!p.name || !TIERS.includes(p.tier) || !CATEGORIES.includes(p.category) || !p.origin) {
      throw new Error(`Invalid player record: ${JSON.stringify(p)}`);
    }
    if (p.origin !== 'Indian' && p.origin !== 'Overseas') {
      throw new Error(`Invalid origin "${p.origin}" for ${p.name}`);
    }
    const key = p.name.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate player name detected: ${p.name}`);
    }
    seen.add(key);

    matrix[p.category][p.tier] += 1;
    tierTotals[p.tier] += 1;
    catTotals[p.category] += 1;
  }

  for (const tier of TIERS) {
    if (tierTotals[tier] !== EXPECTED_TIER_TOTALS[tier]) {
      throw new Error(
        `Tier "${tier}" count mismatch: expected ${EXPECTED_TIER_TOTALS[tier]}, got ${tierTotals[tier]}`
      );
    }
  }

  for (const cat of CATEGORIES) {
    if (catTotals[cat] !== EXPECTED_CATEGORY_TOTALS[cat]) {
      throw new Error(
        `Category "${cat}" count mismatch: expected ${EXPECTED_CATEGORY_TOTALS[cat]}, got ${catTotals[cat]}`
      );
    }
  }

  console.log('\nCategory x Tier Summary:');
  const header = ['Category'.padEnd(10), ...TIERS.map((t) => t.padStart(9)), 'Total'.padStart(8)].join(' ');
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const cat of CATEGORIES) {
    const row = [
      cat.padEnd(10),
      ...TIERS.map((t) => String(matrix[cat][t]).padStart(9)),
      String(catTotals[cat]).padStart(8),
    ].join(' ');
    console.log(row);
  }
  console.log('-'.repeat(header.length));
  const totalRow = [
    'Total'.padEnd(10),
    ...TIERS.map((t) => String(tierTotals[t]).padStart(9)),
    String(players.length).padStart(8),
  ].join(' ');
  console.log(totalRow + '\n');
}

export function buildPlayers() {
  if (!fs.existsSync(TIER_FILE)) {
    throw new Error(`Missing source file: ${TIER_FILE}`);
  }
  const markdown = fs.readFileSync(TIER_FILE, 'utf8');
  const players = parseTierMarkdown(markdown);
  validateAndSummarize(players);
  crossCheckMasterList(players);

  fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(players, null, 2), 'utf8');
  console.log(`[build:data] Wrote ${players.length} players to ${path.relative(ROOT, OUTPUT_FILE)}`);
  return players;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPlayers();
}
