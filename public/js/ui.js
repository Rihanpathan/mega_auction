// UI formatting, safe HTML escaping, toasts, badges, and optional WebAudio gavel sound.

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatLakh(lakh) {
  const val = Number(lakh) || 0;
  if (val >= 100) {
    return `₹${(val / 100).toFixed(2)} cr`;
  }
  return `₹${val} L`;
}

export function teamBadgeHtml(team, size = 'md') {
  if (!team) return '';
  const style = `--team-primary:${escapeHtml(team.primary)};--team-secondary:${escapeHtml(
    team.secondary
  )};--team-text:${escapeHtml(team.textOnPrimary || '#fff')}`;
  return `<span class="team-badge team-badge-${size}" style="${style}" aria-label="${escapeHtml(
    team.name
  )}">${escapeHtml(team.shortName)}</span>`;
}

export function tierBadgeHtml(tier) {
  return `<span class="tier-badge tier-${escapeHtml(tier)}">${escapeHtml(tier)}</span>`;
}

export function showToast(message, tone = 'info') {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${tone}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

const SOUND_KEY = 'ipl_auction_sound_muted';
let audioCtx = null;

export function isSoundMuted() {
  return localStorage.getItem(SOUND_KEY) === '1';
}

export function toggleSoundMute() {
  const next = !isSoundMuted();
  localStorage.setItem(SOUND_KEY, next ? '1' : '0');
  return next;
}

export function playGavelSound(type = 'sold') {
  if (isSoundMuted()) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }

    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);

    if (type === 'bid') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, now);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      osc.start(now);
      osc.stop(now + 0.09);
    } else if (type === 'sold') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.08);
      osc.frequency.setValueAtTime(783.99, now + 0.16);
      gain.gain.setValueAtTime(0.11, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
      osc.start(now);
      osc.stop(now + 0.34);
    } else {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(240, now);
      osc.frequency.exponentialRampToValueAtTime(160, now + 0.18);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
      osc.start(now);
      osc.stop(now + 0.21);
    }
  } catch {
    // Ignore autoplay / audio context restrictions
  }
}
