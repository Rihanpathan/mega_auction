import { escapeHtml, formatLakh, teamBadgeHtml, tierBadgeHtml } from './ui.js';

const CATEGORY_ORDER = ['Batter', 'WK', 'Pacer', 'Spinner', 'AR'];
const CATEGORY_TITLE = {
  Batter: 'Batters',
  WK: 'Wicketkeepers',
  Pacer: 'Pacers',
  Spinner: 'Spinners',
  AR: 'All-rounders',
};

export function renderResultsView({ state, playersById }) {
  const results = state.results;
  if (!results) return;

  const teamsMap = state.teams || {};
  renderLeaderboard(results.leaderboard, teamsMap);
  renderSquads(results.leaderboard, teamsMap, playersById);
  renderHeadToHead(results, teamsMap);
  renderAwards(results.awards, teamsMap);
  wireExportActions(state, playersById);
}

function renderLeaderboard(leaderboard, teamsMap) {
  const container = document.getElementById('res-panel-leaderboard');
  if (!container) return;

  if (!leaderboard || leaderboard.length === 0) {
    container.innerHTML = '<div class="glass-card panel">No claimed teams to rank.</div>';
    return;
  }

  const rows = leaderboard
    .map((entry) => {
      const team = teamsMap[entry.teamId];
      const s = entry.scores;
      return `
        <div class="glass-card panel" style="margin-bottom: 12px">
          <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px">
            <div style="display:flex; align-items:center; gap:12px">
              <div style="font-size:22px; font-weight:800; width:34px" class="tabular">#${entry.rank}</div>
              ${teamBadgeHtml(team, 'md')}
              <div>
                <div style="font-weight:700; font-size:16px">${escapeHtml(entry.teamName)}</div>
                <div style="font-size:13px; color:var(--text-muted)">
                  ${escapeHtml(entry.reason)} · ${entry.squadSize} players (${entry.overseasCount} OS) · Spent ${formatLakh(
        entry.totalSpentLakh
      )}
                </div>
              </div>
            </div>
            <div style="text-align:right">
              <div style="font-size:11px; color:var(--text-muted); text-transform:uppercase">Overall Score</div>
              <div style="font-size:28px; font-weight:800; color:var(--gold)" class="tabular">${entry.overall.toFixed(
                1
              )}</div>
            </div>
          </div>
          <div class="dept-bars">
            <div class="dept-mini"><strong class="tabular">${s.batting.toFixed(1)}</strong>Bat</div>
            <div class="dept-mini"><strong class="tabular">${s.pace.toFixed(1)}</strong>Pace</div>
            <div class="dept-mini"><strong class="tabular">${s.spin.toFixed(1)}</strong>Spin</div>
            <div class="dept-mini"><strong class="tabular">${s.wk.toFixed(1)}</strong>WK</div>
            <div class="dept-mini"><strong class="tabular">${s.ar.toFixed(1)}</strong>AR</div>
            <div class="dept-mini"><strong class="tabular">${s.depth.toFixed(1)}</strong>Depth</div>
          </div>
        </div>
      `;
    })
    .join('');

  container.innerHTML = rows;
}

function renderSquads(leaderboard, teamsMap, playersById) {
  const container = document.getElementById('res-panel-squads');
  if (!container) return;

  const cards = leaderboard
    .map((entry) => {
      const team = teamsMap[entry.teamId];
      const bestXIIds = new Set((entry.bestXI || []).map((p) => p.id));
      const squadEntries = (team?.squad || [])
        .map((s) => {
          const p = playersById.get(s.playerId);
          return p ? { ...p, soldPriceLakh: s.soldPriceLakh } : null;
        })
        .filter(Boolean);

      const groupedHtml = CATEGORY_ORDER.map((cat) => {
        const list = squadEntries.filter((p) => p.category === cat);
        if (list.length === 0) return '';
        const items = list
          .map(
            (p) => `
            <div class="set-player-row">
              <span>
                ${escapeHtml(p.name)}
                ${bestXIIds.has(p.id) ? '<span class="chip" style="padding:1px 6px;font-size:10px">XI</span>' : ''}
                ${p.origin === 'Overseas' ? '<span class="chip chip-overseas" style="padding:1px 6px;font-size:10px">OS</span>' : ''}
              </span>
              <span style="display:flex;align-items:center;gap:6px">
                ${tierBadgeHtml(p.tier)}
                <strong class="tabular">${formatLakh(p.soldPriceLakh)}</strong>
              </span>
            </div>
          `
          )
          .join('');
        return `<div style="margin-top:10px"><div style="font-size:12px;color:var(--text-muted);font-weight:700;margin-bottom:4px">${CATEGORY_TITLE[cat]} (${list.length})</div>${items}</div>`;
      }).join('');

      const mix = entry.tierMix;
      return `
        <div class="glass-card panel">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px">
            <div style="display:flex;align-items:center;gap:10px">
              ${teamBadgeHtml(team, 'md')}
              <div>
                <div style="font-weight:700">${escapeHtml(entry.teamName)}</div>
                <div style="font-size:12px;color:var(--text-muted)">
                  ${entry.squadSize} players · Spent ${formatLakh(entry.totalSpentLakh)} · Left ${formatLakh(
        entry.purseLeftLakh
      )}
                </div>
              </div>
            </div>
            <div class="chip tabular">${entry.overall.toFixed(1)}</div>
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:8px">
            Tier mix: E ${mix.Elite} · P ${mix.Platinum} · G ${mix.Gold} · S ${mix.Silver} · B ${mix.Bronze} · Avg ${formatLakh(
        entry.avgPriceLakh
      )}
          </div>
          ${groupedHtml || '<div style="color:var(--text-muted);font-size:13px">No players signed.</div>'}
        </div>
      `;
    })
    .join('');

  container.innerHTML = `<div class="results-grid">${cards}</div>`;
}

function renderHeadToHead(results, teamsMap) {
  const container = document.getElementById('res-panel-h2h');
  if (!container) return;

  const list = results.leaderboard || [];
  if (list.length < 2) {
    container.innerHTML = '<div class="glass-card panel">Need at least 2 claimed teams for head-to-head.</div>';
    return;
  }

  const options = list
    .map((t) => `<option value="${escapeHtml(t.teamId)}">${escapeHtml(t.teamId)} — ${escapeHtml(t.teamName)}</option>`)
    .join('');

  container.innerHTML = `
    <div class="glass-card panel">
      <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin-bottom:16px">
        <select id="h2h-team-a" class="select" aria-label="First team">${options}</select>
        <span style="font-weight:700;color:var(--text-muted)">vs</span>
        <select id="h2h-team-b" class="select" aria-label="Second team">${options}</select>
      </div>
      <div id="h2h-output"></div>
    </div>
  `;

  const selA = document.getElementById('h2h-team-a');
  const selB = document.getElementById('h2h-team-b');
  selA.value = list[0].teamId;
  selB.value = list[1].teamId;

  function drawComparison() {
    const out = document.getElementById('h2h-output');
    if (selA.value === selB.value) {
      out.innerHTML = '<p style="color:var(--text-muted)">Select two different teams to compare.</p>';
      return;
    }
    const cmp = results.h2hPairs?.[`${selA.value}__${selB.value}`];
    if (!cmp) {
      out.innerHTML = '<p style="color:var(--text-muted)">Comparison unavailable.</p>';
      return;
    }

    const teamA = teamsMap[cmp.teamA];
    const teamB = teamsMap[cmp.teamB];

    const rows = cmp.departments
      .map((d) => {
        const winLabel =
          d.winner === 'LEVEL'
            ? '<span class="chip">Level</span>'
            : `<span class="chip chip-sold">${escapeHtml(d.winner)} (+${d.margin.toFixed(1)})</span>`;
        return `
          <tr>
            <td><strong>${escapeHtml(d.label)}</strong></td>
            <td class="tabular ${d.winner === cmp.teamA ? 'h2h-win' : ''}">${d.scoreA.toFixed(1)}</td>
            <td class="tabular ${d.winner === cmp.teamB ? 'h2h-win' : ''}">${d.scoreB.toFixed(1)}</td>
            <td>${winLabel}</td>
          </tr>
        `;
      })
      .join('');

    const reasonsHtml = cmp.departments
      .map((d) => `<p style="margin:6px 0;font-size:13px;color:var(--text-soft);line-height:1.45">${escapeHtml(d.reason)}</p>`)
      .join('');

    out.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px">
        <div style="display:flex;align-items:center;gap:10px">${teamBadgeHtml(teamA, 'sm')} <strong>${escapeHtml(cmp.teamA)}</strong> (${cmp.overallA.toFixed(1)})</div>
        <div class="chip">${escapeHtml(cmp.verdict)}</div>
        <div style="display:flex;align-items:center;gap:10px">${teamBadgeHtml(teamB, 'sm')} <strong>${escapeHtml(cmp.teamB)}</strong> (${cmp.overallB.toFixed(1)})</div>
      </div>
      <div style="overflow-x:auto">
        <table class="data-table">
          <thead>
            <tr>
              <th>Department</th>
              <th>${escapeHtml(cmp.teamA)}</th>
              <th>${escapeHtml(cmp.teamB)}</th>
              <th>Edge</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div style="margin-top:16px;padding:14px;border-radius:14px;background:rgba(255,255,255,0.04)">
        <p style="margin:0 0 10px;font-weight:700;color:var(--gold)">${escapeHtml(cmp.overallSummary)}</p>
        ${reasonsHtml}
      </div>
    `;
  }

  selA.addEventListener('change', drawComparison);
  selB.addEventListener('change', drawComparison);
  drawComparison();
}

function renderAwards(awards, teamsMap) {
  const container = document.getElementById('res-panel-awards');
  if (!container) return;
  if (!awards) {
    container.innerHTML = '';
    return;
  }

  const cards = [
    {
      title: 'Best Buy (Value)',
      body: awards.bestBuy
        ? `${escapeHtml(awards.bestBuy.name)} (${escapeHtml(awards.bestBuy.tier)}) → ${escapeHtml(
            awards.bestBuy.teamId
          )} for ${formatLakh(awards.bestBuy.soldPriceLakh)} (${awards.bestBuy.ratingPerCrore} pts/cr)`
        : 'No Silver+ players sold yet',
      team: awards.bestBuy ? teamsMap[awards.bestBuy.teamId] : null,
    },
    {
      title: 'Biggest Splurge',
      body: awards.biggestSplurge
        ? `${escapeHtml(awards.biggestSplurge.name)} → ${escapeHtml(
            awards.biggestSplurge.teamId
          )} for ${formatLakh(awards.biggestSplurge.soldPriceLakh)}`
        : 'No players sold',
      team: awards.biggestSplurge ? teamsMap[awards.biggestSplurge.teamId] : null,
    },
    {
      title: 'Strongest Bowling Attack',
      body: awards.strongestAttack
        ? `${escapeHtml(awards.strongestAttack.teamId)} (Pace + Spin avg ${awards.strongestAttack.score.toFixed(1)})`
        : 'N/A',
      team: awards.strongestAttack ? teamsMap[awards.strongestAttack.teamId] : null,
    },
    {
      title: 'Strongest Batting Line-up',
      body: awards.strongestBatting
        ? `${escapeHtml(awards.strongestBatting.teamId)} (Batting ${awards.strongestBatting.score.toFixed(1)})`
        : 'N/A',
      team: awards.strongestBatting ? teamsMap[awards.strongestBatting.teamId] : null,
    },
  ];

  container.innerHTML = `<div class="results-grid">${cards
    .map(
      (c) => `
      <div class="glass-card panel">
        <div style="font-size:12px;color:var(--text-muted);text-transform:uppercase;margin-bottom:8px">${escapeHtml(
          c.title
        )}</div>
        <div style="display:flex;align-items:center;gap:12px">
          ${c.team ? teamBadgeHtml(c.team, 'md') : ''}
          <div style="font-weight:700;font-size:15px">${c.body}</div>
        </div>
      </div>
    `
    )
    .join('')}</div>`;
}

function wireExportActions(state, playersById) {
  const dlBtn = document.getElementById('download-results-btn');
  const printBtn = document.getElementById('print-results-btn');

  if (dlBtn) {
    dlBtn.onclick = () => {
      const exportPayload = {
        roomCode: state.code,
        exportedAt: new Date().toISOString(),
        settings: state.settings,
        results: state.results,
        squads: Object.values(state.teams).map((t) => ({
          id: t.id,
          name: t.name,
          ownerName: t.ownerName,
          purseRemainingLakh: t.purseLakh,
          squad: t.squad.map((s) => ({
            ...s,
            player: playersById.get(s.playerId) || null,
          })),
        })),
      };
      const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ipl-auction-${state.code}.json`;
      a.click();
      URL.revokeObjectURL(url);
    };
  }

  if (printBtn) {
    printBtn.onclick = () => window.print();
  }
}
