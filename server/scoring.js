import { SCORING_CONFIG, TIER_RATING, TIERS } from '../config/rules.js';
import { TEAM_BY_ID } from '../config/teams.js';

const BOWLING_CATEGORIES = new Set(['Pacer', 'Spinner', 'AR']);
const BATTING_CATEGORIES = new Set(['Batter', 'WK']);

function round1(num) {
  return Math.round(num * 10) / 10;
}

export function getPlayerRating(player) {
  return TIER_RATING[player.tier] ?? 0;
}

function isBattingContributor(p) {
  return p.category === 'Batter' || p.category === 'WK' || p.category === 'AR';
}

function getConstraintCounts(players) {
  let wk = 0;
  let overseas = 0;
  let bowling = 0;
  let batting = 0;
  for (const p of players) {
    if (p.category === 'WK') wk += 1;
    if (p.origin === 'Overseas') overseas += 1;
    if (BOWLING_CATEGORIES.has(p.category)) bowling += 1;
    if (BATTING_CATEGORIES.has(p.category)) batting += 1;
  }
  return { wk, overseas, bowling, batting };
}

function countConstraintViolations(players) {
  const c = getConstraintCounts(players);
  let violations = 0;
  if (c.wk < SCORING_CONFIG.XI_MIN_WK) violations += SCORING_CONFIG.XI_MIN_WK - c.wk;
  if (c.overseas > SCORING_CONFIG.XI_MAX_OVERSEAS) {
    violations += c.overseas - SCORING_CONFIG.XI_MAX_OVERSEAS;
  }
  if (c.bowling < SCORING_CONFIG.XI_MIN_BOWLING) {
    violations += SCORING_CONFIG.XI_MIN_BOWLING - c.bowling;
  }
  if (c.batting < SCORING_CONFIG.XI_MIN_BATTING) {
    violations += SCORING_CONFIG.XI_MIN_BATTING - c.batting;
  }
  return violations;
}

/**
 * Reasoning: Best XI maximizes total tier rating while respecting T20 balance rules
 * (>=1 WK, <=4 Overseas, >=5 bowling options, >=4 batting options). We sort by rating
 * desc, pick greedily while honoring the overseas cap, and then perform targeted
 * single-player swaps from the bench to repair any unmet role constraints.
 */
export function selectBestXI(squad) {
  if (!squad || squad.length === 0) {
    return { xi: [], incompletePenalty: SCORING_CONFIG.INCOMPLETE_SQUAD_PENALTY };
  }

  const rated = squad
    .map((p) => ({ ...p, rating: getPlayerRating(p) }))
    .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));

  if (rated.length <= SCORING_CONFIG.XI_SIZE) {
    const penalty =
      rated.length < SCORING_CONFIG.XI_SIZE ? SCORING_CONFIG.INCOMPLETE_SQUAD_PENALTY : 0;
    return { xi: rated, incompletePenalty: penalty };
  }

  const xi = [];
  const bench = [];
  let overseasInXI = 0;

  // Step 2: greedy pick respecting max 4 overseas
  for (const p of rated) {
    if (xi.length < SCORING_CONFIG.XI_SIZE) {
      if (p.origin === 'Overseas' && overseasInXI >= SCORING_CONFIG.XI_MAX_OVERSEAS) {
        bench.push(p);
      } else {
        xi.push(p);
        if (p.origin === 'Overseas') overseasInXI += 1;
      }
    } else {
      bench.push(p);
    }
  }

  // If fewer than 7 Indians existed, fill remaining XI slots from bench
  while (xi.length < SCORING_CONFIG.XI_SIZE && bench.length > 0) {
    xi.push(bench.shift());
  }

  // Step 3: repair any unmet role constraints by swapping lowest-rated violating pick
  // with the highest-rated eligible bench player that strictly reduces violations.
  for (let iter = 0; iter < SCORING_CONFIG.XI_SIZE; iter += 1) {
    const currentViolations = countConstraintViolations(xi);
    if (currentViolations === 0) break;

    let bestSwap = null;
    for (let xiIdx = xi.length - 1; xiIdx >= 0; xiIdx -= 1) {
      const outPlayer = xi[xiIdx];
      for (let bIdx = 0; bIdx < bench.length; bIdx += 1) {
        const inPlayer = bench[bIdx];
        const candidateXI = [...xi];
        candidateXI[xiIdx] = inPlayer;

        const nextViolations = countConstraintViolations(candidateXI);
        if (nextViolations < currentViolations) {
          const ratingDelta = inPlayer.rating - outPlayer.rating;
          if (
            !bestSwap ||
            nextViolations < bestSwap.nextViolations ||
            (nextViolations === bestSwap.nextViolations && ratingDelta > bestSwap.ratingDelta)
          ) {
            bestSwap = { xiIdx, bIdx, nextViolations, ratingDelta };
          }
        }
      }
    }

    if (!bestSwap) break;
    const removed = xi[bestSwap.xiIdx];
    const added = bench[bestSwap.bIdx];
    xi[bestSwap.xiIdx] = added;
    bench[bestSwap.bIdx] = removed;
    bench.sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));
  }

  xi.sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));
  return { xi, incompletePenalty: 0 };
}

function meanTopN(players, n) {
  if (n <= 0) return 0;
  const top = [...players]
    .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id))
    .slice(0, n);
  const sum = top.reduce((acc, p) => acc + p.rating, 0);
  return sum / n;
}

/**
 * Reasoning: Department scores reflect how IPL squads actually perform: Batting uses
 * the Best XI's top 6 batting contributors (All-rounders weighted 0.8 vs specialists 1.0);
 * Pace/Spin/WK/AR measure top-tier specialist availability across the squad with zero
 * padding for empty slots; Depth measures the top 18 players.
 */
export function scoreTeam(teamId, squad, purseLeftLakh, startingPurseLakh) {
  const ratedSquad = (squad || [])
    .map((p) => ({ ...p, rating: getPlayerRating(p) }))
    .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));

  const { xi, incompletePenalty } = selectBestXI(ratedSquad);

  // Batting: weighted mean of top 6 batting contributors in the XI
  const battingPool = xi
    .filter(isBattingContributor)
    .map((p) => ({
      ...p,
      weight: p.category === 'AR' ? SCORING_CONFIG.BATTING_AR_WEIGHT : 1.0,
    }))
    .sort((a, b) => b.rating * b.weight - a.rating * a.weight || a.id.localeCompare(b.id))
    .slice(0, SCORING_CONFIG.BATTING_TOP_N);

  const battingWeightSum = battingPool.reduce((acc, p) => acc + p.weight, 0);
  const battingRaw =
    battingWeightSum > 0
      ? battingPool.reduce((acc, p) => acc + p.rating * p.weight, 0) / battingWeightSum
      : 0;

  const pacers = ratedSquad.filter((p) => p.category === 'Pacer');
  const spinners = ratedSquad.filter((p) => p.category === 'Spinner');
  const wks = ratedSquad.filter((p) => p.category === 'WK');
  const ars = ratedSquad.filter((p) => p.category === 'AR');

  const paceRaw = meanTopN(pacers, SCORING_CONFIG.PACE_TOP_N);
  const spinRaw = meanTopN(spinners, SCORING_CONFIG.SPIN_TOP_N);
  const wkRaw = wks.length > 0 ? wks[0].rating : 0;
  const arRaw = meanTopN(ars, SCORING_CONFIG.AR_TOP_N);

  const depthPool = ratedSquad.slice(0, SCORING_CONFIG.DEPTH_TOP_N);
  const depthRaw =
    depthPool.length > 0
      ? depthPool.reduce((acc, p) => acc + p.rating, 0) / depthPool.length
      : 0;

  const scores = {
    batting: round1(battingRaw),
    pace: round1(paceRaw),
    spin: round1(spinRaw),
    wk: round1(wkRaw),
    ar: round1(arRaw),
    depth: round1(depthRaw),
  };

  const w = SCORING_CONFIG.WEIGHTS;
  const weightedSum =
    w.batting * battingRaw +
    w.pace * paceRaw +
    w.spin * spinRaw +
    w.wk * wkRaw +
    w.ar * arRaw +
    w.depth * depthRaw;

  const overall = round1(Math.max(0, weightedSum - incompletePenalty));

  // Extra stats
  const totalSpentLakh = ratedSquad.reduce((acc, p) => acc + (p.soldPriceLakh || 0), 0);
  const avgPriceLakh = ratedSquad.length > 0 ? Math.round(totalSpentLakh / ratedSquad.length) : 0;
  const overseasCount = ratedSquad.filter((p) => p.origin === 'Overseas').length;
  const tierMix = Object.fromEntries(TIERS.map((t) => [t, 0]));
  for (const p of ratedSquad) {
    if (tierMix[p.tier] !== undefined) tierMix[p.tier] += 1;
  }

  let bestBuy = null;
  for (const p of ratedSquad) {
    if (p.rating >= TIER_RATING.Silver && p.soldPriceLakh > 0) {
      const value = round1(p.rating / (p.soldPriceLakh / 100));
      if (!bestBuy || value > bestBuy.ratingPerCrore) {
        bestBuy = {
          id: p.id,
          name: p.name,
          tier: p.tier,
          category: p.category,
          soldPriceLakh: p.soldPriceLakh,
          ratingPerCrore: value,
        };
      }
    }
  }

  let biggestSplurge = null;
  for (const p of ratedSquad) {
    if (!biggestSplurge || (p.soldPriceLakh || 0) > biggestSplurge.soldPriceLakh) {
      biggestSplurge = {
        id: p.id,
        name: p.name,
        tier: p.tier,
        category: p.category,
        soldPriceLakh: p.soldPriceLakh || 0,
      };
    }
  }

  return {
    teamId,
    teamName: TEAM_BY_ID[teamId]?.name || teamId,
    squadSize: ratedSquad.length,
    overseasCount,
    totalSpentLakh,
    purseLeftLakh:
      purseLeftLakh !== undefined ? purseLeftLakh : Math.max(0, (startingPurseLakh || 12000) - totalSpentLakh),
    avgPriceLakh,
    tierMix,
    elitePlatinumCount: tierMix.Elite + tierMix.Platinum,
    incompletePenalty,
    bestXI: xi,
    scores,
    overall,
    bestBuy,
    biggestSplurge,
    topContributors: {
      batting: battingPool,
      pace: pacers.slice(0, SCORING_CONFIG.PACE_TOP_N),
      spin: spinners.slice(0, SCORING_CONFIG.SPIN_TOP_N),
      wk: wks.slice(0, 1),
      ar: ars.slice(0, SCORING_CONFIG.AR_TOP_N),
      depthCount: depthPool.length,
    },
  };
}

function formatPlayerList(players, slotCount, nounSingular) {
  if (players.length === 0) {
    return `no specialist ${nounSingular}s`;
  }
  const names = players.map((p) => `${p.name} (${p.tier})`);
  const listed =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  if (players.length < slotCount) {
    const missing = slotCount - players.length;
    return `only ${players.length} specialist ${nounSingular}${players.length === 1 ? '' : 's'} (${listed}), leaving ${missing} slot${missing === 1 ? '' : 's'} empty`;
  }
  return listed;
}

const DEPT_META = [
  { key: 'batting', label: 'Batting', slotCount: 6, noun: 'batter' },
  { key: 'pace', label: 'Pace', slotCount: 3, noun: 'pacer' },
  { key: 'spin', label: 'Spin', slotCount: 2, noun: 'spinner' },
  { key: 'wk', label: 'Wicketkeeper', slotCount: 1, noun: 'wicketkeeper' },
  { key: 'ar', label: 'All-rounders', slotCount: 3, noun: 'all-rounder' },
  { key: 'depth', label: 'Depth', slotCount: 18, noun: 'squad player' },
];

function buildDeptReason(meta, teamA, teamB, winner, scoreA, scoreB) {
  const aPlayers = teamA.topContributors[meta.key] || [];
  const bPlayers = teamB.topContributors[meta.key] || [];

  if (meta.key === 'depth') {
    if (winner === 'LEVEL') {
      return `Depth: Level at ${scoreA.toFixed(1)} vs ${scoreB.toFixed(1)} (${teamA.teamId} best ${teamA.topContributors.depthCount}, ${teamB.teamId} best ${teamB.topContributors.depthCount}).`;
    }
    const lead = winner === teamA.teamId ? teamA : teamB;
    const trail = winner === teamA.teamId ? teamB : teamA;
    return `Depth: ${lead.teamId} win ${lead.scores.depth.toFixed(1)} to ${trail.scores.depth.toFixed(1)} across their top ${lead.topContributors.depthCount} players (${lead.squadSize} total in squad vs ${trail.squadSize}).`;
  }

  if (meta.key === 'wk') {
    const aWk = aPlayers[0] ? `${aPlayers[0].name} (${aPlayers[0].tier})` : 'no specialist WK';
    const bWk = bPlayers[0] ? `${bPlayers[0].name} (${bPlayers[0].tier})` : 'no specialist WK';
    if (winner === 'LEVEL') {
      return `Wicketkeeper: Level at ${scoreA.toFixed(1)} to ${scoreB.toFixed(1)} (${teamA.teamId}: ${aWk}; ${teamB.teamId}: ${bWk}).`;
    }
    const lead = winner === teamA.teamId ? teamA : teamB;
    const trail = winner === teamA.teamId ? teamB : teamA;
    const leadWk = winner === teamA.teamId ? aWk : bWk;
    const trailWk = winner === teamA.teamId ? bWk : aWk;
    return `Wicketkeeper: ${lead.teamId} win ${lead.scores.wk.toFixed(1)} to ${trail.scores.wk.toFixed(1)}, led by ${leadWk} against ${trail.teamId}'s ${trailWk}.`;
  }

  const aDesc = formatPlayerList(aPlayers, meta.slotCount, meta.noun);
  const bDesc = formatPlayerList(bPlayers, meta.slotCount, meta.noun);

  if (winner === 'LEVEL') {
    return `${meta.label}: Level (${scoreA.toFixed(1)} vs ${scoreB.toFixed(1)}). ${teamA.teamId} have ${aDesc}, matching ${teamB.teamId}'s ${bDesc}.`;
  }
  const lead = winner === teamA.teamId ? teamA : teamB;
  const trail = winner === teamA.teamId ? teamB : teamA;
  const leadDesc = winner === teamA.teamId ? aDesc : bDesc;
  const trailDesc = winner === teamA.teamId ? bDesc : aDesc;

  return `${meta.label}: ${lead.teamId} win ${lead.scores[meta.key].toFixed(1)} to ${trail.scores[meta.key].toFixed(1)}. ${lead.teamId} feature ${leadDesc}, while ${trail.teamId} have ${trailDesc}.`;
}

/**
 * Reasoning: Compare two scored teams department-by-department with a <1.0 margin
 * treated as "Level" so minor fractional noise does not manufacture fake winners.
 * Generates human-readable template sentences referencing the exact players behind
 * each score gap.
 */
export function compareTeams(teamA, teamB) {
  const departments = [];
  let winsA = 0;
  let winsB = 0;

  for (const meta of DEPT_META) {
    const scoreA = teamA.scores[meta.key];
    const scoreB = teamB.scores[meta.key];
    const diff = round1(scoreA - scoreB);
    let winner = 'LEVEL';
    if (Math.abs(diff) >= SCORING_CONFIG.H2H_TIE_MARGIN) {
      winner = diff > 0 ? teamA.teamId : teamB.teamId;
      if (winner === teamA.teamId) winsA += 1;
      else winsB += 1;
    }

    departments.push({
      key: meta.key,
      label: meta.label,
      scoreA,
      scoreB,
      margin: round1(Math.abs(diff)),
      signedDiffForA: diff,
      winner,
      reason: buildDeptReason(meta, teamA, teamB, winner, scoreA, scoreB),
    });
  }

  const overallDiff = round1(teamA.overall - teamB.overall);
  let overallWinner = 'LEVEL';
  if (teamA.overall > teamB.overall) overallWinner = teamA.teamId;
  else if (teamB.overall > teamA.overall) overallWinner = teamB.teamId;
  else if (teamA.elitePlatinumCount !== teamB.elitePlatinumCount) {
    overallWinner =
      teamA.elitePlatinumCount > teamB.elitePlatinumCount ? teamA.teamId : teamB.teamId;
  } else if (teamA.totalSpentLakh !== teamB.totalSpentLakh) {
    overallWinner = teamA.totalSpentLakh < teamB.totalSpentLakh ? teamA.teamId : teamB.teamId;
  }

  const leader = overallWinner === teamB.teamId ? teamB : teamA;
  const trailer = overallWinner === teamB.teamId ? teamA : teamB;
  const sortedDrivers = [...departments].sort((x, y) => {
    const xDiff = leader.teamId === teamA.teamId ? x.signedDiffForA : -x.signedDiffForA;
    const yDiff = leader.teamId === teamA.teamId ? y.signedDiffForA : -y.signedDiffForA;
    return yDiff - xDiff;
  });

  const positives = sortedDrivers
    .filter((d) => (leader.teamId === teamA.teamId ? d.signedDiffForA : -d.signedDiffForA) >= 1)
    .slice(0, 2)
    .map((d) => {
      const val = leader.teamId === teamA.teamId ? d.signedDiffForA : -d.signedDiffForA;
      return `${d.label} (+${val.toFixed(1)})`;
    });

  const negatives = [...sortedDrivers]
    .reverse()
    .filter((d) => (leader.teamId === teamA.teamId ? d.signedDiffForA : -d.signedDiffForA) <= -1)
    .slice(0, 1)
    .map((d) => {
      const val = leader.teamId === teamA.teamId ? d.signedDiffForA : -d.signedDiffForA;
      return `${d.label} (${val.toFixed(1)})`;
    });

  let overallSummary = `Overall: ${teamA.teamId} ${teamA.overall.toFixed(1)} vs ${teamB.teamId} ${teamB.overall.toFixed(1)}. `;
  if (Math.abs(overallDiff) < 0.1) {
    overallSummary +=
      overallWinner === 'LEVEL'
        ? 'Both squads finish dead level overall.'
        : `${overallWinner} edge the tie-breaker on elite stars / lower spend.`;
  } else {
    const gap = Math.abs(overallDiff).toFixed(1);
    overallSummary += `${leader.teamId} are ahead by ${gap}`;
    if (positives.length > 0) {
      overallSummary += `, driven mainly by ${positives.join(' and ')}`;
    }
    if (negatives.length > 0) {
      overallSummary += `, partly offset by ${negatives[0]}`;
    }
    overallSummary += '.';
  }

  let verdict;
  if (winsA === winsB) {
    verdict =
      overallWinner === 'LEVEL'
        ? `Verdict: Dead heat (${winsA} departments each).`
        : `Verdict: ${winsA} departments each; ${overallWinner} take the overall edge (${leader.overall.toFixed(1)} vs ${trailer.overall.toFixed(1)}).`;
  } else {
    const deptLeaderId = winsA > winsB ? teamA.teamId : teamB.teamId;
    const maxW = Math.max(winsA, winsB);
    const minW = Math.min(winsA, winsB);
    verdict = `Verdict: ${deptLeaderId} win the head-to-head ${maxW} department${maxW === 1 ? '' : 's'} to ${minW}.`;
  }

  return {
    teamA: teamA.teamId,
    teamB: teamB.teamId,
    winsA,
    winsB,
    overallA: teamA.overall,
    overallB: teamB.overall,
    overallWinner,
    departments,
    overallSummary,
    verdict,
  };
}

const RANK_REASON_BY_DEPT = {
  batting: 'best batting line-up',
  pace: 'strongest pace attack',
  spin: 'best spin unit',
  wk: 'elite wicketkeeping core',
  ar: 'most dynamic all-rounders',
  depth: 'deepest overall squad',
};

/**
 * Reasoning: Rank all claimed teams by overall score, breaking ties via Elite+Platinum
 * count then lower total spend, and tag each team with the department where it beats
 * the field average by the widest margin.
 */
export function buildLeaderboard(teamScores) {
  if (!teamScores || teamScores.length === 0) return [];

  const fieldAvg = {};
  for (const meta of DEPT_META) {
    fieldAvg[meta.key] =
      teamScores.reduce((acc, t) => acc + t.scores[meta.key], 0) / teamScores.length;
  }

  const ranked = [...teamScores].sort(
    (a, b) =>
      b.overall - a.overall ||
      b.elitePlatinumCount - a.elitePlatinumCount ||
      a.totalSpentLakh - b.totalSpentLakh ||
      a.teamId.localeCompare(b.teamId)
  );

  return ranked.map((team, idx) => {
    let bestDept = 'depth';
    let bestLead = -Infinity;
    let minSpread = Infinity;
    let maxSpread = -Infinity;

    for (const meta of DEPT_META) {
      const lead = team.scores[meta.key] - fieldAvg[meta.key];
      if (lead > bestLead) {
        bestLead = lead;
        bestDept = meta.key;
      }
      if (team.scores[meta.key] < minSpread) minSpread = team.scores[meta.key];
      if (team.scores[meta.key] > maxSpread) maxSpread = team.scores[meta.key];
    }

    let reason = RANK_REASON_BY_DEPT[bestDept] || 'most balanced squad';
    if (team.squadSize === 0) {
      reason = 'no players signed';
    } else if (team.incompletePenalty > 0) {
      reason = `${reason} (incomplete squad -10)`;
    } else if (maxSpread - minSpread <= 12 && bestLead < 5) {
      reason = 'most balanced squad';
    }

    return {
      rank: idx + 1,
      ...team,
      reason,
    };
  });
}

export function buildAuctionResults(room, playersById) {
  const startingPurseLakh = (room.settings?.purseCr || 120) * 100;
  const claimedTeams = Object.values(room.teams).filter((t) => t.ownerClientId);
  const scoredTeams = claimedTeams.map((t) => {
    const squadPlayers = t.squad
      .map((entry) => {
        const p = playersById.get(entry.playerId);
        return p ? { ...p, soldPriceLakh: entry.soldPriceLakh } : null;
      })
      .filter(Boolean);
    return scoreTeam(t.id, squadPlayers, t.purseLakh, startingPurseLakh);
  });

  const leaderboard = buildLeaderboard(scoredTeams);

  let overallBestBuy = null;
  let overallBiggestSplurge = null;
  let bestBowlingTeam = null;
  let bestBattingTeam = null;

  for (const t of scoredTeams) {
    if (t.bestBuy && (!overallBestBuy || t.bestBuy.ratingPerCrore > overallBestBuy.ratingPerCrore)) {
      overallBestBuy = { ...t.bestBuy, teamId: t.teamId };
    }
    if (
      t.biggestSplurge &&
      (!overallBiggestSplurge || t.biggestSplurge.soldPriceLakh > overallBiggestSplurge.soldPriceLakh)
    ) {
      overallBiggestSplurge = { ...t.biggestSplurge, teamId: t.teamId };
    }
    const bowlingAvg = (t.scores.pace + t.scores.spin) / 2;
    if (!bestBowlingTeam || bowlingAvg > bestBowlingTeam.score) {
      bestBowlingTeam = { teamId: t.teamId, score: round1(bowlingAvg) };
    }
    if (!bestBattingTeam || t.scores.batting > bestBattingTeam.score) {
      bestBattingTeam = { teamId: t.teamId, score: t.scores.batting };
    }
  }

  const h2hPairs = {};
  for (const a of scoredTeams) {
    for (const b of scoredTeams) {
      if (a.teamId !== b.teamId) {
        h2hPairs[`${a.teamId}__${b.teamId}`] = compareTeams(a, b);
      }
    }
  }

  return {
    leaderboard,
    teamsById: Object.fromEntries(scoredTeams.map((t) => [t.teamId, t])),
    h2hPairs,
    awards: {
      bestBuy: overallBestBuy,
      biggestSplurge: overallBiggestSplurge,
      strongestAttack: bestBowlingTeam,
      strongestBatting: bestBattingTeam,
    },
  };
}
