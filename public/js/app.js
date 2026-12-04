import { renderResultsView } from './results.js';
import {
  clearSession,
  createRoomSocket,
  getSavedSession,
  saveSession,
} from './socket.js';
import { createAuctionTimer } from './timer.js';
import {
  escapeHtml,
  formatLakh,
  isSoundMuted,
  playGavelSound,
  showToast,
  teamBadgeHtml,
  tierBadgeHtml,
  toggleSoundMute,
} from './ui.js';

const page = document.body.dataset.page;

if (page === 'home') initHomePage();
else if (page === 'room') initRoomPage();
else if (page === 'players') initPlayersPage();

/* -------------------------------------------------------------------------- */
/* HOME PAGE                                                                  */
/* -------------------------------------------------------------------------- */
async function initHomePage() {
  const grid = document.getElementById('home-team-grid');
  const nameInput = document.getElementById('host-name-input');
  const createBtn = document.getElementById('create-room-btn');
  const selectedPill = document.getElementById('selected-team-pill');
  const joinForm = document.getElementById('join-code-form');
  const joinInput = document.getElementById('join-code-input');

  let selectedTeamId = null;
  let teams = [];

  try {
    const res = await fetch('/api/config');
    const cfg = await res.json();
    teams = cfg.teams || [];
  } catch {
    showToast('Failed to load teams config.', 'error');
    return;
  }

  function refreshCreateState() {
    const nameOk = nameInput.value.trim().length > 0;
    createBtn.disabled = !(selectedTeamId && nameOk);
    if (selectedTeamId) {
      const t = teams.find((x) => x.id === selectedTeamId);
      selectedPill.innerHTML = `${teamBadgeHtml(t, 'sm')} <strong>${escapeHtml(t.name)}</strong>`;
    } else {
      selectedPill.textContent = 'Select a team below';
    }
  }

  grid.innerHTML = teams
    .map(
      (t) => `
      <button
        type="button"
        class="team-card"
        data-team-id="${escapeHtml(t.id)}"
        style="--team-primary:${escapeHtml(t.primary)}"
      >
        <div style="display:flex;align-items:center;justify-content:space-between;width:100%">
          ${teamBadgeHtml(t, 'lg')}
          <span class="chip">${escapeHtml(t.shortName)}</span>
        </div>
        <div class="team-card-name">${escapeHtml(t.name)}</div>
        <div class="team-card-owner">Click to select</div>
      </button>
    `
    )
    .join('');

  grid.addEventListener('click', (e) => {
    const card = e.target.closest('.team-card');
    if (!card) return;
    selectedTeamId = card.dataset.teamId;
    grid.querySelectorAll('.team-card').forEach((el) => {
      el.classList.toggle('selected', el.dataset.teamId === selectedTeamId);
    });
    refreshCreateState();
  });

  nameInput.addEventListener('input', refreshCreateState);

  createBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim().slice(0, 20);
    if (!name || !selectedTeamId) return;
    createBtn.disabled = true;
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, teamId: selectedTeamId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.message || 'Could not create room.', 'error');
        refreshCreateState();
        return;
      }
      saveSession(data.roomCode, {
        clientId: data.clientId,
        token: data.token,
        hostToken: data.hostToken,
        name,
      });
      window.location.href = `/r/${encodeURIComponent(data.roomCode)}`;
    } catch {
      showToast('Network error creating room.', 'error');
      refreshCreateState();
    }
  });

  joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = joinInput.value.trim().toUpperCase();
    if (code.length < 4) {
      showToast('Enter a valid 6-character room code.', 'warn');
      return;
    }
    window.location.href = `/r/${encodeURIComponent(code)}`;
  });
}

/* -------------------------------------------------------------------------- */
/* ROOM PAGE (JOIN + LOBBY + AUCTION + RESULTS)                               */
/* -------------------------------------------------------------------------- */
async function initRoomPage() {
  const pathParts = window.location.pathname.split('/').filter(Boolean);
  const roomCode = (pathParts[1] || '').toUpperCase();
  if (!roomCode) {
    window.location.href = '/';
    return;
  }

  document.getElementById('top-room-code').textContent = roomCode;
  document.getElementById('join-room-label').textContent = roomCode;
  document.getElementById('lobby-room-code').textContent = roomCode;
  document.getElementById('players-link').href = `/players.html?room=${encodeURIComponent(roomCode)}`;

  const soundBtn = document.getElementById('sound-toggle-btn');
  function updateSoundBtn() {
    soundBtn.textContent = isSoundMuted() ? 'Sound: OFF' : 'Sound: ON';
  }
  updateSoundBtn();
  soundBtn.addEventListener('click', () => {
    toggleSoundMute();
    updateSoundBtn();
  });

  // Load 500 players once for names/details
  let players = [];
  let playersById = new Map();
  let ruleBounds = {};
  try {
    const [pRes, cRes] = await Promise.all([fetch('/api/players'), fetch('/api/config')]);
    const pJson = await pRes.json();
    const cJson = await cRes.json();
    players = pJson.players || [];
    playersById = new Map(players.map((p) => [p.id, p]));
    ruleBounds = cJson.rules?.SETTING_BOUNDS || {};
  } catch {
    showToast('Failed to load player database.', 'error');
    return;
  }

  const conn = createRoomSocket();
  const { socket, getServerNow, updateOffsetFromServerNow } = conn;

  const timer = createAuctionTimer({
    getServerNow,
    secEl: document.getElementById('stage-timer-sec'),
    barEl: document.getElementById('stage-timer-bar'),
    goingEl: document.getElementById('going-text'),
  });

  let roomState = null;
  let hostToken = getSavedSession(roomCode)?.hostToken || null;
  let joinSelectedTeamId = null;
  let openSetIndex = null;
  let rightTab = 'log';
  let activeResultsTab = 'leaderboard';

  // Right panel tabs
  const rightTabLog = document.getElementById('right-tab-log');
  const rightTabSets = document.getElementById('right-tab-sets');
  const bidLogPanel = document.getElementById('bid-log-panel');
  const setsPanel = document.getElementById('sets-panel');

  rightTabLog.addEventListener('click', () => {
    rightTab = 'log';
    rightTabLog.classList.add('active');
    rightTabSets.classList.remove('active');
    bidLogPanel.classList.remove('hidden');
    setsPanel.classList.add('hidden');
  });

  rightTabSets.addEventListener('click', () => {
    rightTab = 'sets';
    rightTabSets.classList.add('active');
    rightTabLog.classList.remove('active');
    setsPanel.classList.remove('hidden');
    bidLogPanel.classList.add('hidden');
    renderSets();
  });

  // Results tabs
  document.getElementById('results-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-res-tab]');
    if (!btn) return;
    activeResultsTab = btn.dataset.resTab;
    document.querySelectorAll('#results-tabs .tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.resTab === activeResultsTab);
    });
    for (const tabName of ['leaderboard', 'squads', 'h2h', 'awards']) {
      document.getElementById(`res-panel-${tabName}`).classList.toggle('hidden', tabName !== activeResultsTab);
    }
  });

  // Squad Modal
  const squadModal = document.getElementById('squad-modal');
  document.getElementById('squad-modal-close').addEventListener('click', () => {
    squadModal.classList.add('hidden');
  });
  squadModal.addEventListener('click', (e) => {
    if (e.target === squadModal) squadModal.classList.add('hidden');
  });

  function openSquadModal(teamId) {
    if (!roomState || !roomState.teams[teamId]) return;
    const team = roomState.teams[teamId];
    const title = document.getElementById('squad-modal-title');
    const body = document.getElementById('squad-modal-body');
    title.innerHTML = `<span style="display:flex;align-items:center;gap:10px">${teamBadgeHtml(
      team,
      'sm'
    )} ${escapeHtml(team.name)}</span>`;

    const items = team.squad
      .map((s) => {
        const p = playersById.get(s.playerId);
        if (!p) return '';
        return `
          <div class="set-player-row" style="font-size:14px;padding:8px 0">
            <span>
              <strong>${escapeHtml(p.name)}</strong>
              <span style="color:var(--text-muted)"> · ${escapeHtml(p.category)} · ${escapeHtml(p.origin)}</span>
            </span>
            <span style="display:flex;align-items:center;gap:8px">
              ${tierBadgeHtml(p.tier)}
              <strong class="tabular">${formatLakh(s.soldPriceLakh)}</strong>
            </span>
          </div>
        `;
      })
      .join('');

    body.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:14px">
        <span class="chip tabular">Purse left: ${formatLakh(team.purseLakh)}</span>
        <span class="chip tabular">Squad: ${team.squad.length}/${roomState.settings.maxSquad}</span>
        <span class="chip tabular">Overseas: ${team.overseasCount}/${roomState.settings.maxOverseas}</span>
      </div>
      ${items || '<p style="color:var(--text-muted)">No players signed yet.</p>'}
    `;
    squadModal.classList.remove('hidden');
  }

  // Join gate
  const joinGate = document.getElementById('join-gate');
  const joinNameInput = document.getElementById('join-name-input');
  const joinTeamBtn = document.getElementById('join-team-btn');
  const joinSpectateBtn = document.getElementById('join-spectate-btn');
  const joinTeamGrid = document.getElementById('join-team-grid');

  function renderJoinPreview(previewState) {
    joinGate.classList.remove('hidden');
    document.getElementById('view-lobby').classList.add('hidden');
    document.getElementById('view-auction').classList.add('hidden');
    document.getElementById('view-results').classList.add('hidden');

    const teamsList = Object.values(previewState.teams || {});
    joinTeamGrid.innerHTML = teamsList
      .map((t) => {
        const taken = Boolean(t.ownerClientId);
        const selected = !taken && joinSelectedTeamId === t.id;
        return `
          <button
            type="button"
            class="team-card ${taken ? 'taken' : ''} ${selected ? 'selected' : ''}"
            data-team-id="${escapeHtml(t.id)}"
            style="--team-primary:${escapeHtml(t.primary)}"
            ${taken ? 'disabled' : ''}
          >
            <div style="display:flex;align-items:center;justify-content:space-between;width:100%">
              ${teamBadgeHtml(t, 'md')}
              <span class="chip">${taken ? 'Taken' : 'Open'}</span>
            </div>
            <div class="team-card-name">${escapeHtml(t.name)}</div>
            <div class="team-card-owner">${taken ? escapeHtml(t.ownerName) : 'Click to claim'}</div>
          </button>
        `;
      })
      .join('');

    const nameOk = joinNameInput.value.trim().length > 0;
    joinTeamBtn.disabled = !(nameOk && joinSelectedTeamId);
  }

  let latestPreview = null;
  joinTeamGrid.addEventListener('click', (e) => {
    const card = e.target.closest('.team-card');
    if (!card || card.disabled) return;
    joinSelectedTeamId = card.dataset.teamId;
    if (latestPreview) renderJoinPreview(latestPreview);
  });

  joinNameInput.addEventListener('input', () => {
    const nameOk = joinNameInput.value.trim().length > 0;
    joinTeamBtn.disabled = !(nameOk && joinSelectedTeamId);
  });

  function submitJoin(teamId) {
    const name = joinNameInput.value.trim().slice(0, 20);
    if (!name) {
      showToast('Enter your display name first.', 'warn');
      return;
    }
    socket.emit('room:join', { roomCode, name, teamId }, (ack) => {
      if (!ack?.ok) {
        showToast(ack?.message || 'Failed to join room.', 'error');
        return;
      }
      saveSession(roomCode, {
        clientId: ack.clientId,
        token: ack.token,
        hostToken: ack.hostToken || hostToken,
        name,
      });
      if (ack.hostToken) hostToken = ack.hostToken;
      joinGate.classList.add('hidden');
      roomState = ack.state;
      renderAll();
    });
  }

  joinTeamBtn.addEventListener('click', () => submitJoin(joinSelectedTeamId));
  joinSpectateBtn.addEventListener('click', () => submitJoin(null));

  // Connect / Auto-Rejoin flow
  async function attemptInitialJoin() {
    const saved = getSavedSession(roomCode);
    if (saved && saved.token) {
      socket.emit(
        'room:join',
        { roomCode, token: saved.token, clientId: saved.clientId, name: saved.name },
        async (ack) => {
          if (ack?.ok) {
            if (ack.hostToken) hostToken = ack.hostToken;
            saveSession(roomCode, {
              clientId: ack.clientId,
              token: ack.token,
              hostToken,
            });
            joinGate.classList.add('hidden');
            roomState = ack.state;
            renderAll();
            return;
          }
          if (ack?.code === 'KICKED') {
            clearSession(roomCode);
            showToast(ack.message, 'error');
            return;
          }
          clearSession(roomCode);
          await loadPreviewForJoin();
        }
      );
    } else {
      await loadPreviewForJoin();
    }
  }

  async function loadPreviewForJoin() {
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}`);
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.message || `Room ${roomCode} not found.`, 'error');
        document.getElementById('top-set-progress').textContent = 'Room not found';
        return;
      }
      latestPreview = data.room;
      renderJoinPreview(latestPreview);
    } catch {
      showToast('Failed to load room details.', 'error');
    }
  }

  socket.on('connect', () => {
    attemptInitialJoin();
  });

  // Invite link & share
  const copyInviteBtn = document.getElementById('copy-invite-btn');
  const nativeShareBtn = document.getElementById('native-share-btn');
  const inviteUrl = `${window.location.origin}/r/${roomCode}`;

  if (navigator.share) {
    nativeShareBtn.classList.remove('hidden');
    nativeShareBtn.addEventListener('click', () => {
      navigator
        .share({
          title: `Join IPL Auction Room ${roomCode}`,
          text: `Claim an IPL team and bid live in room ${roomCode}`,
          url: inviteUrl,
        })
        .catch(() => {});
    });
  }

  copyInviteBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      showToast('Invite link copied!');
    } catch {
      window.prompt('Copy invite link:', inviteUrl);
    }
  });

  document.getElementById('lobby-spectate-btn').addEventListener('click', () => {
    socket.emit('room:spectate');
  });

  document.getElementById('start-auction-btn').addEventListener('click', () => {
    socket.emit('auction:start', { hostToken });
  });

  // Host bar controls
  document.getElementById('host-pause-btn').addEventListener('click', () => {
    socket.emit('auction:pause', { hostToken });
  });
  document.getElementById('host-resume-btn').addEventListener('click', () => {
    socket.emit('auction:resume', { hostToken });
  });
  document.getElementById('banner-resume-btn').addEventListener('click', () => {
    socket.emit('auction:resume', { hostToken });
  });
  document.getElementById('host-skip-btn').addEventListener('click', () => {
    socket.emit('auction:skip', { hostToken });
  });
  document.getElementById('host-forcesold-btn').addEventListener('click', () => {
    socket.emit('auction:forceSold', { hostToken });
  });
  document.getElementById('host-undo-btn').addEventListener('click', () => {
    socket.emit('auction:undoLastSale', { hostToken });
  });
  document.getElementById('host-lock-btn').addEventListener('click', () => {
    if (!roomState) return;
    socket.emit('host:lock', { hostToken, locked: !roomState.locked });
  });
  document.getElementById('host-end-btn').addEventListener('click', () => {
    socket.emit('auction:end', { hostToken });
  });

  const midSlider = document.getElementById('mid-timer-slider');
  const midVal = document.getElementById('mid-timer-val');
  midSlider.addEventListener('input', () => {
    midVal.textContent = `${midSlider.value}s`;
  });
  midSlider.addEventListener('change', () => {
    socket.emit('room:updateSettings', { hostToken, timerSec: Number(midSlider.value) });
  });

  // BID Button
  document.getElementById('bid-btn').addEventListener('click', () => {
    if (!roomState || !roomState.nextValidBidLakh) return;
    socket.emit('auction:bid', { amount: roomState.nextValidBidLakh });
  });

  // Socket event listeners
  socket.on('state:full', (state) => {
    updateOffsetFromServerNow(state.serverNow);
    roomState = state;
    renderAll();
  });

  socket.on('state:patch', (patch) => {
    if (!roomState) return;
    updateOffsetFromServerNow(patch.serverNow);
    roomState = { ...roomState, ...patch };
    renderAll();
  });

  socket.on('auction:newPlayer', (ev) => {
    if (!roomState) return;
    updateOffsetFromServerNow(ev.serverNow);
    roomState.currentPlayer = ev.player;
    roomState.currentSet = ev.set;
    roomState.subPhase = ev.subPhase;
    roomState.endsAt = ev.endsAt;
    roomState.lastReveal = null;
    renderAll();
  });

  socket.on('auction:bidPlaced', (ev) => {
    if (!roomState) return;
    roomState.currentBidLakh = ev.currentBidLakh;
    roomState.currentBidderTeamId = ev.currentBidderTeamId;
    roomState.nextValidBidLakh = ev.nextValidBidLakh;
    roomState.bidLog = ev.bidLog;
    roomState.canUndoLastSale = ev.canUndoLastSale;
    playGavelSound('bid');
    renderStage();
    renderBidLog();
    renderTeamsList();
    renderHostBar();
  });

  socket.on('auction:timer', (ev) => {
    if (!roomState) return;
    updateOffsetFromServerNow(ev.serverNow);
    roomState.endsAt = ev.endsAt;
    roomState.remainingMs = ev.remainingMs;
    timer.sync({
      roomState: roomState.state,
      subPhase: roomState.subPhase,
      endsAt: roomState.endsAt,
      remainingMs: roomState.remainingMs,
      timerSec: roomState.currentEffectiveTimerSec || roomState.settings.timerSec,
    });
  });

  socket.on('auction:sold', (ev) => {
    playGavelSound('sold');
    showToast(`${ev.playerName} SOLD to ${ev.teamShortName} for ${ev.formattedPrice}!`);
  });

  socket.on('auction:unsold', (ev) => {
    playGavelSound('unsold');
    showToast(`${ev.playerName} went UNSOLD.`, 'warn');
  });

  socket.on('auction:ended', (ev) => {
    if (!roomState) return;
    roomState.state = 'ENDED';
    roomState.results = ev.results;
    renderAll();
  });

  socket.on('host:granted', (ev) => {
    if (ev?.hostToken) {
      hostToken = ev.hostToken;
      saveSession(roomCode, { hostToken });
      showToast('You are now the room host!');
    }
  });

  socket.on('error:action', (err) => {
    showToast(err?.message || 'Action rejected.', 'error');
    if (err?.code === 'KICKED') {
      clearSession(roomCode);
    }
  });

  socket.on('toast', (t) => {
    showToast(t?.message || '', t?.tone || 'info');
  });

  /* Renderers */
  function getMyParticipant() {
    if (!roomState || !roomState.youClientId) return null;
    return roomState.participants.find((p) => p.clientId === roomState.youClientId) || null;
  }

  function isHost() {
    const me = getMyParticipant();
    return Boolean(me?.isHost || (roomState && roomState.youClientId === roomState.hostClientId));
  }

  function renderAll() {
    if (!roomState) return;

    const topSet = document.getElementById('top-set-progress');
    const topRem = document.getElementById('top-remaining');
    if (roomState.state === 'LOBBY') {
      topSet.textContent = 'Lobby — Waiting for host to start';
      topRem.classList.add('hidden');
    } else if (roomState.state === 'ENDED') {
      topSet.textContent = 'Auction Complete';
      topRem.classList.add('hidden');
    } else {
      topSet.textContent = roomState.currentSet?.displayName || 'Live Auction';
      topRem.textContent = `${roomState.totalRemainingOverall} players left`;
      topRem.classList.remove('hidden');
    }

    document.getElementById('view-lobby').classList.toggle('hidden', roomState.state !== 'LOBBY');
    document
      .getElementById('view-auction')
      .classList.toggle('hidden', roomState.state !== 'LIVE' && roomState.state !== 'PAUSED');
    document.getElementById('view-results').classList.toggle('hidden', roomState.state !== 'ENDED');

    if (roomState.state === 'LOBBY') {
      timer.sync({ roomState: 'LOBBY' });
      renderLobby();
    } else if (roomState.state === 'LIVE' || roomState.state === 'PAUSED') {
      renderHostBar();
      renderTeamsList();
      renderStage();
      renderBidLog();
      if (rightTab === 'sets') renderSets();
      timer.sync({
        roomState: roomState.state,
        subPhase: roomState.subPhase,
        endsAt: roomState.endsAt,
        remainingMs: roomState.remainingMs,
        timerSec: roomState.currentEffectiveTimerSec || roomState.settings.timerSec,
      });
    } else if (roomState.state === 'ENDED') {
      timer.sync({ roomState: 'ENDED' });
      renderResultsView({ state: roomState, playersById });
    }
  }

  function renderLobby() {
    const me = getMyParticipant();
    const host = isHost();
    const teams = Object.values(roomState.teams);

    const lobbyGrid = document.getElementById('lobby-team-grid');
    lobbyGrid.innerHTML = teams
      .map((t) => {
        const taken = Boolean(t.ownerClientId);
        const isMine = me && t.ownerClientId === me.clientId;
        const disabled = taken && !isMine;
        return `
          <button
            type="button"
            class="team-card ${taken && !isMine ? 'taken' : ''} ${isMine ? 'selected' : ''}"
            data-claim-team="${escapeHtml(t.id)}"
            style="--team-primary:${escapeHtml(t.primary)}"
            ${disabled ? 'disabled' : ''}
          >
            <div style="display:flex;align-items:center;justify-content:space-between;width:100%">
              ${teamBadgeHtml(t, 'md')}
              <span class="chip">${isMine ? 'Yours' : taken ? 'Taken' : 'Open'}</span>
            </div>
            <div class="team-card-name">${escapeHtml(t.name)}</div>
            <div class="team-card-owner">${taken ? escapeHtml(t.ownerName) : 'Click to claim'}</div>
          </button>
        `;
      })
      .join('');

    lobbyGrid.querySelectorAll('[data-claim-team]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        socket.emit('room:claimTeam', { teamId: btn.dataset.claimTeam });
      });
    });

    document.getElementById('lobby-spectate-btn').disabled = !me?.teamId;

    // Participants
    document.getElementById('participant-count').textContent = String(roomState.participants.length);
    const pList = document.getElementById('lobby-participants');
    pList.innerHTML = roomState.participants
      .map((p) => {
        const team = p.teamId ? roomState.teams[p.teamId] : null;
        const hostActions =
          host && p.clientId !== me?.clientId
            ? `
              <button class="btn btn-sm" data-transfer="${escapeHtml(p.clientId)}" type="button">Make Host</button>
              <button class="btn btn-sm btn-danger" data-kick="${escapeHtml(p.clientId)}" type="button">Kick</button>
            `
            : '';
        return `
          <div class="participant-row">
            <div style="display:flex;align-items:center;gap:10px">
              ${team ? teamBadgeHtml(team, 'sm') : '<span class="chip">Spec</span>'}
              <div>
                <div style="font-weight:600;font-size:14px">
                  ${escapeHtml(p.name)}
                  ${p.isHost ? '<span class="chip" style="margin-left:6px;padding:2px 7px;font-size:10px">Host</span>' : ''}
                  ${!p.connected ? '<span class="chip" style="margin-left:4px;padding:2px 7px;font-size:10px">Offline</span>' : ''}
                </div>
                <div style="font-size:12px;color:var(--text-muted)">${team ? escapeHtml(team.name) : 'Spectating'}</div>
              </div>
            </div>
            <div style="display:flex;gap:6px">${hostActions}</div>
          </div>
        `;
      })
      .join('');

    pList.querySelectorAll('[data-kick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        socket.emit('host:kick', { hostToken, targetClientId: btn.dataset.kick });
      });
    });
    pList.querySelectorAll('[data-transfer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        socket.emit('host:transfer', { hostToken, targetClientId: btn.dataset.transfer });
      });
    });

    // Settings
    const s = roomState.settings;
    document.getElementById('host-badge').classList.toggle('hidden', !host);
    const disAttr = host ? '' : 'disabled';
    const b = ruleBounds;
    const settingsEl = document.getElementById('lobby-settings');
    settingsEl.innerHTML = `
      <div class="setting-row">
        <label for="set-timer">Bid timer (<strong id="lbl-timer" class="tabular">${s.timerSec}s</strong>)</label>
        <input id="set-timer" type="range" min="${b.timerSec?.min || 5}" max="${b.timerSec?.max || 25}" step="1" value="${s.timerSec}" ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-reset-mode">On new bid</label>
        <select id="set-reset-mode" class="select" ${disAttr}>
          <option value="full" ${s.timerResetMode === 'full' ? 'selected' : ''}>Reset to full timer</option>
          <option value="extend3" ${s.timerResetMode === 'extend3' ? 'selected' : ''}>min(remaining + 3s, timer)</option>
        </select>
      </div>
      <div class="setting-row">
        <label for="set-purse">Purse per team (<strong id="lbl-purse" class="tabular">₹${s.purseCr} cr</strong>)</label>
        <input id="set-purse" type="range" min="${b.purseCr?.min || 50}" max="${b.purseCr?.max || 200}" step="5" value="${s.purseCr}" ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-max-squad">Max squad (<strong id="lbl-max-squad" class="tabular">${s.maxSquad}</strong>)</label>
        <input id="set-max-squad" type="range" min="${b.maxSquad?.min || 15}" max="${b.maxSquad?.max || 25}" step="1" value="${s.maxSquad}" ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-min-squad">Min squad (<strong id="lbl-min-squad" class="tabular">${s.minSquad}</strong>)</label>
        <input id="set-min-squad" type="range" min="${b.minSquad?.min || 11}" max="${b.minSquad?.max || 25}" step="1" value="${s.minSquad}" ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-max-os">Max overseas (<strong id="lbl-max-os" class="tabular">${s.maxOverseas}</strong>)</label>
        <input id="set-max-os" type="range" min="${b.maxOverseas?.min || 4}" max="${b.maxOverseas?.max || 8}" step="1" value="${s.maxOverseas}" ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-reserve">Reserve purse for min squad</label>
        <input id="set-reserve" type="checkbox" ${s.reserveRule ? 'checked' : ''} ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-reauction">Accelerated round (unsold)</label>
        <input id="set-reauction" type="checkbox" ${s.reauctionUnsold ? 'checked' : ''} ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-shuffle-cat">Shuffle categories inside tier</label>
        <input id="set-shuffle-cat" type="checkbox" ${s.shuffleCategoriesInTier ? 'checked' : ''} ${disAttr} />
      </div>
      <div class="setting-row">
        <label for="set-lock-room">Lock room (block new joiners)</label>
        <input id="set-lock-room" type="checkbox" ${roomState.locked ? 'checked' : ''} ${disAttr} />
      </div>
    `;

    if (host) {
      const wireRange = (id, lblId, key, fmt) => {
        const el = document.getElementById(id);
        const lbl = document.getElementById(lblId);
        el.addEventListener('input', () => {
          lbl.textContent = fmt(el.value);
        });
        el.addEventListener('change', () => {
          socket.emit('room:updateSettings', { hostToken, [key]: Number(el.value) });
        });
      };
      wireRange('set-timer', 'lbl-timer', 'timerSec', (v) => `${v}s`);
      wireRange('set-purse', 'lbl-purse', 'purseCr', (v) => `₹${v} cr`);
      wireRange('set-max-squad', 'lbl-max-squad', 'maxSquad', (v) => v);
      wireRange('set-min-squad', 'lbl-min-squad', 'minSquad', (v) => v);
      wireRange('set-max-os', 'lbl-max-os', 'maxOverseas', (v) => v);

      document.getElementById('set-reset-mode').addEventListener('change', (e) => {
        socket.emit('room:updateSettings', { hostToken, timerResetMode: e.target.value });
      });
      document.getElementById('set-reserve').addEventListener('change', (e) => {
        socket.emit('room:updateSettings', { hostToken, reserveRule: e.target.checked });
      });
      document.getElementById('set-reauction').addEventListener('change', (e) => {
        socket.emit('room:updateSettings', { hostToken, reauctionUnsold: e.target.checked });
      });
      document.getElementById('set-shuffle-cat').addEventListener('change', (e) => {
        socket.emit('room:updateSettings', { hostToken, shuffleCategoriesInTier: e.target.checked });
      });
      document.getElementById('set-lock-room').addEventListener('change', (e) => {
        socket.emit('host:lock', { hostToken, locked: e.target.checked });
      });
    }

    const claimedCount = teams.filter((t) => t.ownerClientId).length;
    const startBtn = document.getElementById('start-auction-btn');
    const startHint = document.getElementById('start-hint');
    startBtn.classList.toggle('hidden', !host);
    startBtn.disabled = claimedCount < 2;
    startHint.textContent = host
      ? claimedCount < 2
        ? 'Need at least 2 claimed franchises to start.'
        : `${claimedCount} franchises ready.`
      : 'Waiting for the host to start the auction...';
  }

  function renderHostBar() {
    const host = isHost();
    const paused = roomState.state === 'PAUSED';
    const banner = document.getElementById('paused-banner');
    const bannerText = document.getElementById('paused-banner-text');
    const bannerResume = document.getElementById('banner-resume-btn');

    banner.classList.toggle('hidden', !paused);
    bannerText.textContent =
      roomState.pausedReason === 'HOST_DISCONNECTED'
        ? 'Host disconnected — auction paused until host returns.'
        : 'Auction paused by host.';
    bannerResume.classList.toggle('hidden', !(paused && host));

    const hostBar = document.getElementById('host-bar');
    hostBar.classList.toggle('hidden', !host);
    if (!host) return;

    document.getElementById('host-pause-btn').classList.toggle('hidden', paused);
    document.getElementById('host-resume-btn').classList.toggle('hidden', !paused);
    document.getElementById('host-forcesold-btn').disabled = !roomState.currentBidderTeamId;
    document.getElementById('host-undo-btn').disabled = !roomState.canUndoLastSale;
    document.getElementById('host-lock-btn').textContent = roomState.locked ? 'Unlock Room' : 'Lock Room';
    midSlider.value = String(roomState.settings.timerSec);
    midVal.textContent = `${roomState.settings.timerSec}s`;
  }

  function renderTeamsList() {
    const me = getMyParticipant();
    const maxPurseLakh = (roomState.settings.purseCr || 120) * 100;
    const list = document.getElementById('auction-teams-list');

    list.innerHTML = Object.values(roomState.teams)
      .map((t) => {
        const isMine = me?.teamId === t.id;
        const isLeading = roomState.currentBidderTeamId === t.id;
        const pct = Math.max(0, Math.min(100, (t.purseLakh / maxPurseLakh) * 100));
        return `
          <button
            type="button"
            class="team-purse-row ${isMine ? 'is-mine' : ''} ${isLeading ? 'is-leading' : ''}"
            data-open-squad="${escapeHtml(t.id)}"
            style="--team-primary:${escapeHtml(t.primary)}"
          >
            ${teamBadgeHtml(t, 'sm')}
            <div style="min-width:0">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                <strong style="font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(
                  t.shortName
                )} ${t.ownerName ? `· ${escapeHtml(t.ownerName)}` : '(Unclaimed)'}</strong>
              </div>
              <div class="purse-bar-track"><div class="purse-bar-fill" style="width:${pct}%"></div></div>
              <div style="font-size:11px;color:var(--text-muted);margin-top:3px" class="tabular">
                Squad ${t.squad.length}/${roomState.settings.maxSquad} · OS ${t.overseasCount}/${roomState.settings.maxOverseas}
              </div>
            </div>
            <div style="font-weight:700;font-size:13px" class="tabular">${formatLakh(t.purseLakh)}</div>
          </button>
        `;
      })
      .join('');

    list.querySelectorAll('[data-open-squad]').forEach((btn) => {
      btn.addEventListener('click', () => openSquadModal(btn.dataset.openSquad));
    });
  }

  function computeClientBidBlockReason(me, player) {
    if (!me || !me.teamId) return { spectating: true, disabled: true, reason: '' };
    if (roomState.state === 'PAUSED') return { disabled: true, reason: 'Auction is paused.' };
    if (roomState.subPhase !== 'BIDDING' || !player) {
      return { disabled: true, reason: roomState.subPhase === 'INTRO' ? 'Bidding opens shortly...' : 'Waiting...' };
    }
    if (roomState.currentBidderTeamId === me.teamId) {
      return { disabled: true, reason: 'You hold the highest bid.' };
    }
    const team = roomState.teams[me.teamId];
    const nextBid = roomState.nextValidBidLakh;
    if (team.squad.length >= roomState.settings.maxSquad) {
      return { disabled: true, reason: 'Squad full.' };
    }
    if (player.origin === 'Overseas' && team.overseasCount >= roomState.settings.maxOverseas) {
      return { disabled: true, reason: `Overseas limit (${roomState.settings.maxOverseas}) reached.` };
    }
    if (team.purseLakh < nextBid) {
      return { disabled: true, reason: 'Insufficient purse.' };
    }
    if (roomState.settings.reserveRule) {
      const remSlots = Math.max(0, roomState.settings.minSquad - team.squad.length - 1);
      const reserved = remSlots * 50;
      if (team.purseLakh - nextBid < reserved) {
        return {
          disabled: true,
          reason: `Reserve rule: keep ${formatLakh(reserved)} for ${remSlots} more slots.`,
        };
      }
    }
    return { disabled: false, reason: '' };
  }

  function renderStage() {
    const p = roomState.currentPlayer;
    const stageCard = document.getElementById('stage-card');
    const setChip = document.getElementById('stage-set-chip');
    const metaEl = document.getElementById('stage-player-meta');
    const nameEl = document.getElementById('stage-player-name');
    const bidLabelEl = document.getElementById('bid-label');
    const bidAmountEl = document.getElementById('stage-bid-amount');
    const leaderEl = document.getElementById('stage-leader');
    const bidControls = document.getElementById('bid-controls');
    const specPill = document.getElementById('spectator-pill');
    const bidBtn = document.getElementById('bid-btn');
    const bidReasonEl = document.getElementById('bid-reason');
    const revealOverlay = document.getElementById('reveal-overlay');

    setChip.textContent = roomState.currentSet?.displayName || 'Auction';

    if (p) {
      nameEl.textContent = p.name;
      metaEl.innerHTML = `
        ${tierBadgeHtml(p.tier)}
        <span class="chip">${escapeHtml(p.category)}</span>
        <span class="chip ${p.origin === 'Overseas' ? 'chip-overseas' : ''}">${escapeHtml(
        p.origin
      )} · ${escapeHtml(p.country)}</span>
        <span class="chip">Prev: ${escapeHtml(p.team)}</span>
        <span class="chip tabular">Base: ${formatLakh(p.basePriceLakh)}</span>
      `;
    }

    const leaderTeam = roomState.currentBidderTeamId
      ? roomState.teams[roomState.currentBidderTeamId]
      : null;

    if (leaderTeam) {
      stageCard.classList.add('leading-glow');
      stageCard.style.setProperty('--lead-color', leaderTeam.primary);
      bidLabelEl.textContent = 'Current Bid';
      bidAmountEl.textContent = formatLakh(roomState.currentBidLakh);
      leaderEl.innerHTML = `${teamBadgeHtml(leaderTeam, 'sm')} <strong>${escapeHtml(
        leaderTeam.name
      )}</strong> <span style="color:var(--text-muted)">(${escapeHtml(leaderTeam.ownerName || '')})</span>`;
    } else {
      stageCard.classList.remove('leading-glow');
      bidLabelEl.textContent = 'Opening Bid';
      bidAmountEl.textContent = p ? formatLakh(p.basePriceLakh) : '₹0 L';
      leaderEl.innerHTML = '<span style="color:var(--text-muted)">No bids yet</span>';
    }

    const me = getMyParticipant();
    const check = computeClientBidBlockReason(me, p);
    if (check.spectating) {
      bidControls.classList.add('hidden');
      specPill.classList.remove('hidden');
    } else {
      bidControls.classList.remove('hidden');
      specPill.classList.add('hidden');
      bidBtn.textContent = roomState.nextValidBidLakh
        ? `Bid ${formatLakh(roomState.nextValidBidLakh)}`
        : 'Bid';
      bidBtn.disabled = check.disabled;
      bidReasonEl.textContent = check.reason;
    }

    // Reveal overlay (SOLD / UNSOLD)
    if (roomState.subPhase === 'REVEAL' && roomState.lastReveal) {
      const r = roomState.lastReveal;
      revealOverlay.classList.remove('hidden');
      const stamp = document.getElementById('reveal-stamp');
      const rTitle = document.getElementById('reveal-title');
      const rSub = document.getElementById('reveal-sub');
      if (r.type === 'SOLD') {
        stamp.textContent = 'SOLD';
        stamp.style.background = r.teamPrimary;
        stamp.style.color = '#ffffff';
        stamp.style.border = `2px solid ${r.teamSecondary}`;
        rTitle.textContent = r.playerName;
        rSub.textContent = `to ${r.teamName} for ${formatLakh(r.priceLakh)}`;
      } else {
        stamp.textContent = 'UNSOLD';
        stamp.style.background = 'rgba(255,77,79,0.22)';
        stamp.style.color = '#fecaca';
        stamp.style.border = '2px solid #ff4d4f';
        rTitle.textContent = r.playerName;
        rSub.textContent = 'No bids placed';
      }
    } else {
      revealOverlay.classList.add('hidden');
    }
  }

  function renderBidLog() {
    const logs = roomState.bidLog || [];
    if (logs.length === 0) {
      bidLogPanel.innerHTML = '<div style="color:var(--text-muted);font-size:13px">No bids placed yet.</div>';
      return;
    }
    bidLogPanel.innerHTML = logs
      .slice(0, 10)
      .map((b) => {
        const team = roomState.teams[b.teamId];
        return `
          <div class="bid-log-item">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              ${teamBadgeHtml(team, 'sm')}
              <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(
                b.playerName
              )}</span>
            </div>
            <strong class="tabular" style="color:var(--gold)">${formatLakh(b.amount)}</strong>
          </div>
        `;
      })
      .join('');
  }

  function renderSets() {
    if (!roomState.sets) return;
    const activeIdx = roomState.currentSet?.index ?? 0;
    if (openSetIndex === null) openSetIndex = activeIdx;

    setsPanel.innerHTML = roomState.sets
      .map((s) => {
        const isCurrent = s.index === activeIdx;
        const isOpen = openSetIndex === s.index;
        const playersHtml = isOpen
          ? `<div class="set-players">${s.players
              .map((sp) => {
                const p = playersById.get(sp.playerId);
                if (!p) return '';
                let badge = '<span style="color:var(--text-muted)">Upcoming</span>';
                if (sp.status === 'ON_BLOCK') badge = '<span style="color:var(--gold);font-weight:700">On Block</span>';
                else if (sp.status === 'SOLD') {
                  badge = `<span class="chip chip-sold" style="padding:1px 7px;font-size:11px">${escapeHtml(
                    sp.soldToTeamId
                  )} · ${formatLakh(sp.soldPriceLakh)}</span>`;
                } else if (sp.status === 'UNSOLD') {
                  badge = '<span class="chip chip-unsold" style="padding:1px 7px;font-size:11px">Unsold</span>';
                }
                return `
                  <div class="set-player-row">
                    <span>${escapeHtml(p.name)}</span>
                    ${badge}
                  </div>
                `;
              })
              .join('')}</div>`
          : '';

        return `
          <div class="set-item ${isCurrent ? 'current' : ''}">
            <button type="button" class="set-header" data-toggle-set="${s.index}">
              <span>${escapeHtml(s.name)}</span>
              <span class="tabular" style="color:var(--text-muted);font-size:12px">
                ${s.counts.sold}/${s.counts.total} sold
              </span>
            </button>
            ${playersHtml}
          </div>
        `;
      })
      .join('');

    setsPanel.querySelectorAll('[data-toggle-set]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.toggleSet);
        openSetIndex = openSetIndex === idx ? -1 : idx;
        renderSets();
      });
    });
  }
}

/* -------------------------------------------------------------------------- */
/* PLAYER BROWSER PAGE                                                        */
/* -------------------------------------------------------------------------- */
async function initPlayersPage() {
  const params = new URLSearchParams(window.location.search);
  let roomCode = (params.get('room') || '').trim().toUpperCase();

  const roomForm = document.getElementById('browser-room-form');
  const roomInput = document.getElementById('browser-room-input');
  const subtitleEl = document.getElementById('browser-subtitle');
  const searchEl = document.getElementById('filter-search');
  const tierEl = document.getElementById('filter-tier');
  const catEl = document.getElementById('filter-category');
  const originEl = document.getElementById('filter-origin');
  const countryEl = document.getElementById('filter-country');
  const teamEl = document.getElementById('filter-team');
  const sortEl = document.getElementById('filter-sort');
  const countEl = document.getElementById('browser-count');
  const tbody = document.getElementById('players-tbody');

  roomInput.value = roomCode;

  let allPlayers = [];
  let soldMap = null;
  const TIER_ORDER = { Elite: 0, Platinum: 1, Gold: 2, Silver: 3, Bronze: 4 };

  async function fetchPlayers(code) {
    const qs = code ? `?room=${encodeURIComponent(code)}` : '';
    const res = await fetch(`/api/players${qs}`);
    const data = await res.json();
    allPlayers = data.players || [];
    soldMap = data.soldMap || null;
    if (code && !data.roomCode) {
      showToast(`Room ${code} not found; showing base pool.`, 'warn');
      subtitleEl.textContent = 'All 500 players';
    } else if (data.roomCode) {
      subtitleEl.textContent = `All 500 players · Synced with room ${data.roomCode}`;
    } else {
      subtitleEl.textContent = 'All 500 players';
    }
  }

  try {
    await fetchPlayers(roomCode);
  } catch {
    showToast('Failed to load players.', 'error');
    return;
  }

  const countries = [...new Set(allPlayers.map((p) => p.country))].sort();
  countryEl.innerHTML += countries
    .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
    .join('');

  const prevTeams = [...new Set(allPlayers.map((p) => p.team))].sort();
  teamEl.innerHTML += prevTeams
    .map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`)
    .join('');

  function renderTable() {
    const q = searchEl.value.trim().toLowerCase();
    const tier = tierEl.value;
    const cat = catEl.value;
    const origin = originEl.value;
    const country = countryEl.value;
    const prevTeam = teamEl.value;
    const sortBy = sortEl.value;

    const filtered = allPlayers.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q)) return false;
      if (tier && p.tier !== tier) return false;
      if (cat && p.category !== cat) return false;
      if (origin && p.origin !== origin) return false;
      if (country && p.country !== country) return false;
      if (prevTeam && p.team !== prevTeam) return false;
      return true;
    });

    filtered.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'price') return b.basePriceLakh - a.basePriceLakh || a.name.localeCompare(b.name);
      return TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || a.name.localeCompare(b.name);
    });

    countEl.textContent = `Showing ${filtered.length} of ${allPlayers.length} players`;

    tbody.innerHTML = filtered
      .map((p) => {
        const st = soldMap ? soldMap[p.id] : null;
        let statusHtml = '<span style="color:var(--text-muted)">Available</span>';
        if (st?.status === 'SOLD') {
          statusHtml = `<span class="chip chip-sold">${escapeHtml(st.soldToTeamId)} · ${formatLakh(
            st.soldPriceLakh
          )}</span>`;
        } else if (st?.status === 'UNSOLD') {
          statusHtml = '<span class="chip chip-unsold">Unsold</span>';
        }
        return `
          <tr>
            <td><strong>${escapeHtml(p.name)}</strong></td>
            <td>${tierBadgeHtml(p.tier)}</td>
            <td>${escapeHtml(p.category)}</td>
            <td>${escapeHtml(p.origin)} (${escapeHtml(p.country)})</td>
            <td>${escapeHtml(p.team)}</td>
            <td class="tabular">${formatLakh(p.basePriceLakh)}</td>
            <td>${statusHtml}</td>
          </tr>
        `;
      })
      .join('');
  }

  for (const el of [searchEl, tierEl, catEl, originEl, countryEl, teamEl, sortEl]) {
    el.addEventListener('input', renderTable);
    el.addEventListener('change', renderTable);
  }

  roomForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    roomCode = roomInput.value.trim().toUpperCase();
    await fetchPlayers(roomCode);
    renderTable();
  });

  renderTable();
}
