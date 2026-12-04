import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTeams, scoreTeam, selectBestXI } from '../server/scoring.js';

function makePlayer(id, name, category, tier, origin = 'Indian', soldPriceLakh = 100) {
  return { id, name, category, tier, origin, soldPriceLakh };
}

test('Best XI picks 11 players, respects <=4 overseas, >=1 WK, >=5 bowling, >=4 batting', () => {
  const squad = [
    makePlayer('p1', 'OS Bat 1', 'Batter', 'Elite', 'Overseas', 500),
    makePlayer('p2', 'OS Bat 2', 'Batter', 'Elite', 'Overseas', 400),
    makePlayer('p3', 'OS Bat 3', 'Batter', 'Platinum', 'Overseas', 300),
    makePlayer('p4', 'OS Pace 1', 'Pacer', 'Platinum', 'Overseas', 300),
    makePlayer('p5', 'OS Pace 2', 'Pacer', 'Platinum', 'Overseas', 300),
    makePlayer('p6', 'Ind Bat 1', 'Batter', 'Platinum', 'Indian', 300),
    makePlayer('p7', 'Ind Bat 2', 'Batter', 'Gold', 'Indian', 200),
    makePlayer('p8', 'Ind AR 1', 'AR', 'Gold', 'Indian', 200),
    makePlayer('p9', 'Ind AR 2', 'AR', 'Gold', 'Indian', 200),
    makePlayer('p10', 'Ind Pace 1', 'Pacer', 'Gold', 'Indian', 200),
    makePlayer('p11', 'Ind Spin 1', 'Spinner', 'Gold', 'Indian', 200),
    makePlayer('p12', 'Ind WK 1', 'WK', 'Silver', 'Indian', 75),
    makePlayer('p13', 'Ind Pace 2', 'Pacer', 'Silver', 'Indian', 75),
  ];

  const { xi, incompletePenalty } = selectBestXI(squad);
  assert.equal(xi.length, 11);
  assert.equal(incompletePenalty, 0);

  const overseas = xi.filter((p) => p.origin === 'Overseas').length;
  const wks = xi.filter((p) => p.category === 'WK').length;
  const bowling = xi.filter((p) => ['Pacer', 'Spinner', 'AR'].includes(p.category)).length;
  const batting = xi.filter((p) => ['Batter', 'WK'].includes(p.category)).length;

  assert.ok(overseas <= 4, `Expected <=4 overseas, got ${overseas}`);
  assert.ok(wks >= 1, `Expected >=1 WK, got ${wks}`);
  assert.ok(bowling >= 5, `Expected >=5 bowling options, got ${bowling}`);
  assert.ok(batting >= 4, `Expected >=4 batting options, got ${batting}`);
});

test('Hand-computed Pace score [100, 100, 82] = 94.0 and single Platinum Spinner = 41.0', () => {
  const miSquad = [
    makePlayer('m1', 'Bumrah', 'Pacer', 'Elite', 'Indian', 1800),
    makePlayer('m2', 'Boult', 'Pacer', 'Elite', 'Overseas', 1250),
    makePlayer('m3', 'Archer', 'Pacer', 'Platinum', 'Overseas', 1200),
    makePlayer('m4', 'Raghu Sharma', 'Spinner', 'Platinum', 'Indian', 200),
    makePlayer('m5', 'SKY', 'Batter', 'Elite', 'Indian', 1600),
    makePlayer('m6', 'Rohit', 'Batter', 'Platinum', 'Indian', 1600),
    makePlayer('m7', 'Tilak', 'Batter', 'Platinum', 'Indian', 800),
    makePlayer('m8', 'Rickelton', 'WK', 'Platinum', 'Overseas', 400),
    makePlayer('m9', 'Hardik', 'AR', 'Elite', 'Indian', 1600),
    makePlayer('m10', 'Santner', 'AR', 'Platinum', 'Overseas', 200),
    makePlayer('m11', 'Naman Dhir', 'AR', 'Platinum', 'Indian', 525),
  ];

  const miScore = scoreTeam('MI', miSquad, 1000, 12000);
  assert.equal(miScore.scores.pace, 94.0);
  assert.equal(miScore.scores.spin, 41.0);
  assert.equal(miScore.incompletePenalty, 0);
});

test('Incomplete squad applies -10 penalty and head-to-head produces reasons', () => {
  const smallA = [
    makePlayer('a1', 'Bumrah', 'Pacer', 'Elite', 'Indian', 1000),
    makePlayer('a2', 'Boult', 'Pacer', 'Elite', 'Overseas', 1000),
    makePlayer('a3', 'Archer', 'Pacer', 'Platinum', 'Overseas', 1000),
    makePlayer('a4', 'WK A', 'WK', 'Elite', 'Indian', 500),
  ];
  const smallB = [
    makePlayer('b1', 'Ngidi', 'Pacer', 'Platinum', 'Overseas', 500),
    makePlayer('b2', 'Mukesh', 'Pacer', 'Gold', 'Indian', 400),
    makePlayer('b3', 'Spin B1', 'Spinner', 'Platinum', 'Indian', 500),
    makePlayer('b4', 'Spin B2', 'Spinner', 'Platinum', 'Overseas', 500),
  ];

  const scoreA = scoreTeam('MI', smallA, 8500, 12000);
  const scoreB = scoreTeam('DC', smallB, 10100, 12000);

  assert.equal(scoreA.incompletePenalty, 10);
  assert.equal(scoreB.incompletePenalty, 10);

  const h2h = compareTeams(scoreA, scoreB);
  const paceDept = h2h.departments.find((d) => d.key === 'pace');
  const spinDept = h2h.departments.find((d) => d.key === 'spin');

  assert.equal(paceDept.winner, 'MI');
  assert.match(paceDept.reason, /^Pace: MI win/);
  assert.equal(spinDept.winner, 'DC');
  assert.match(spinDept.reason, /^Spin: DC win/);
  assert.match(h2h.overallSummary, /^Overall: MI /);
  assert.match(h2h.verdict, /^Verdict:/);
});
