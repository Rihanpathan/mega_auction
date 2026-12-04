// Client-side countdown display synced to server endsAt + serverOffset.

export function createAuctionTimer({ getServerNow, secEl, barEl, goingEl }) {
  let endsAt = null;
  let totalDurationMs = 15000;
  let pausedRemainingMs = null;
  let mode = 'IDLE'; // IDLE | INTRO | BIDDING | PAUSED | REVEAL
  let rafId = null;

  function renderFrame() {
    if (!secEl || !barEl || !goingEl) return;

    if (mode === 'IDLE' || mode === 'REVEAL') {
      secEl.textContent = '--';
      secEl.classList.remove('urgent');
      barEl.style.width = '0%';
      barEl.classList.remove('urgent');
      goingEl.textContent = '';
      return;
    }

    let remainingMs = 0;
    if (mode === 'PAUSED') {
      remainingMs = Math.max(0, pausedRemainingMs || 0);
    } else if (endsAt) {
      remainingMs = Math.max(0, endsAt - getServerNow());
    }

    const secs = remainingMs / 1000;
    const displaySec = Math.ceil(secs);
    const pct = totalDurationMs > 0 ? Math.min(100, Math.max(0, (remainingMs / totalDurationMs) * 100)) : 0;

    if (mode === 'INTRO') {
      secEl.textContent = `Next in ${displaySec}s`;
      secEl.classList.remove('urgent');
      barEl.style.width = `${pct}%`;
      barEl.classList.remove('urgent');
      goingEl.textContent = 'Get ready to bid...';
    } else {
      secEl.textContent = `${displaySec}s`;
      barEl.style.width = `${pct}%`;

      const isUrgent = secs <= 5 && mode === 'BIDDING';
      secEl.classList.toggle('urgent', isUrgent);
      barEl.classList.toggle('urgent', isUrgent);

      if (mode === 'PAUSED') {
        goingEl.textContent = 'Paused';
      } else if (secs > 0 && secs <= 1.5) {
        goingEl.textContent = 'Going twice...';
      } else if (secs > 1.5 && secs <= 3.0) {
        goingEl.textContent = 'Going once...';
      } else {
        goingEl.textContent = '';
      }
    }

    if (mode === 'BIDDING' || mode === 'INTRO') {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function sync({ roomState, subPhase, endsAt: nextEndsAt, remainingMs, timerSec }) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    if (roomState === 'PAUSED') {
      mode = 'PAUSED';
      pausedRemainingMs = remainingMs || 0;
      totalDurationMs = subPhase === 'INTRO' ? 3000 : (timerSec || 15) * 1000;
      renderFrame();
      return;
    }

    if (roomState !== 'LIVE' || !subPhase || subPhase === 'REVEAL') {
      mode = 'IDLE';
      renderFrame();
      return;
    }

    mode = subPhase; // INTRO | BIDDING
    endsAt = nextEndsAt;
    totalDurationMs = subPhase === 'INTRO' ? 3000 : (timerSec || 15) * 1000;
    renderFrame();
  }

  function destroy() {
    if (rafId) cancelAnimationFrame(rafId);
  }

  return { sync, destroy };
}
