# IPL Auction Room — Architecture & Implementation Plan

## 1. Overview
Real-time multiplayer IPL auction simulator built on Node.js 18+, Express, and Socket.IO with a zero-build vanilla HTML/CSS/ES-module frontend. In-memory state with atomic JSON snapshots in `data/rooms/` ensures server restarts preserve active rooms without needing a database.

## 2. Phase-by-Phase Plan

### Phase A: Data Pipeline (`scripts/build-players.js` -> `data/players.json`)
- Input: `data/source/IPL_500_Tier_List.md` (primary), `data/source/IPL_500_Players_List.md` (optional cross-check; warn if absent or mismatched without crashing).
- Parsing rules:
  - Track `## <Category>` (`Batters`, `Wicketkeepers`, `Pacers`, `Spinners`, `All-rounders`) mapped to singular codes (`Batter`, `WK`, `Pacer`, `Spinner`, `AR`).
  - Track `### <Category> – <Tier> (<Count>)` (note en-dash `–`; tiers `Elite`, `Platinum`, `Gold`, `Silver`, `Bronze`).
  - For `Elite`–`Silver`, parse Markdown table rows (`| Player | Indian/Overseas | Country | Team |`).
  - For `Bronze`, parse the single comma-separated line (`, `): trailing `(Country)` sets `origin = "Overseas"` and `country = Country`; otherwise `origin = "Indian"`, `country = "India"`. Team is `"Auction pool"`.
  - Assign deterministic IDs (`p001`..`p500`) and `basePriceLakh` from `config/rules.js`.
- Validation: assert exactly 500 players, zero duplicate names (case-insensitive check), all required fields populated, and print the 5x5 Category x Tier count matrix matching expected totals (Elite 28, Platinum 87, Gold 121, Silver 106, Bronze 158; Batter 97, WK 57, Pacer 136, Spinner 54, AR 156).

### Phase B: Server, State Machine, Timer Authority & Socket Protocol
- **Config (`config/rules.js`, `config/teams.js`)**: Single source of truth for base prices, tier ratings, scoring weights, bid increments, rule defaults/bounds, and the 10 IPL franchises with primary/secondary hex colors.
- **Pure Rules (`server/rules.js`)**:
  - `getNextBid(currentBidLakh, basePriceLakh)` using IPL-style brackets (<100: +5, 100–199: +10, 200–499: +20, >=500: +25; first bid = basePriceLakh).
  - `validateBid(context)` executing all 9 checks in strict order:
    1. Room state is `LIVE` (and not `PAUSED`)
    2. Participant owns a claimed team
    3. Team is not already leading (`LEADING`)
    4. Exact amount match (`STALE` if outdated/mismatched)
    5. Squad size < `maxSquad` (`SQUAD_FULL`)
    6. Overseas cap check for Overseas players (`OVERSEAS_LIMIT`)
    7. Purse >= amount (`NO_PURSE`)
    8. Reserve rule when enabled: `purse - amount >= Math.max(0, minSquad - squadSize - 1) * MIN_BASE_PRICE_LAKH` (`RESERVE_RULE`)
    9. Per-socket rate limit: <= 5 bid attempts/sec (`RATE_LIMIT`)
- **Sets & Seeded Randomisation (`server/sets.js`)**:
  - Deterministic PRNG (Mulberry32 seeded via FNV-1a hash of `${roomCode}:${createdAt}`).
  - Build up to 25 sets in tier order (`Elite` -> `Platinum` -> `Gold` -> `Silver` -> `Bronze`) x category order (`Batter`, `WK`, `Pacer`, `Spinner`, `AR`), skipping empty sets.
  - Optionally shuffle category order within each tier if host toggles `shuffleCategoriesInTier`.
  - Shuffle players within each set using Fisher–Yates.
  - Support Accelerated Round after all regular sets when `reauctionUnsold` is ON: gather all `UNSOLD` players, shuffle, cap timer to `min(timerSec, 10)`.
- **Room Store & Snapshots (`server/rooms.js`)**:
  - Generate 6-char room codes excluding look-alikes (`0/O`, `1/I/L`).
  - Persist JSON snapshots atomically (write temp file + rename) to `data/rooms/<CODE>.json` on state transitions and periodic ticks, and reload on startup.
  - Cleanup rooms idle for > 12 hours (`IDLE_TTL_MS`).
- **Auction Engine (`server/auction.js`)**:
  - States: `LOBBY -> LIVE <-> PAUSED -> ENDED`.
  - Player states: `UPCOMING`, `ON_BLOCK`, `SOLD`, `UNSOLD`.
  - Transition timings: 3 s intro (`INTRO` sub-phase before timer ticks, or `ON_BLOCK` with `introEndsAt`), live countdown to `endsAt`, 2.5 s `SOLD` / 2 s `UNSOLD` reveal banner before advancing.
  - Host controls authenticated via `hostToken`: start, pause/resume (exact `remainingMs` preserved), skip, forceSold, undoLastSale (allowed only before a bid is placed on the next player), change timer (applies from next player), kick (reverts leader if kicked user held highest bid and restarts timer), transferHost, lock/unlock room, endAuction.
- **Timer Authority**:
  - Server stores `endsAt` (epoch ms) and computes sale/unsold timeouts server-side.
  - On socket connect / `time:ping`, server replies with `serverNow` so clients compute `serverOffset = serverNow - localNow` and render smooth countdowns from `endsAt - (Date.now() + serverOffset)`.
- **Socket Protocol (`server/index.js` + `server/auction.js`)**:
  - Client -> Server: `room:create`, `room:join`, `room:claimTeam`, `room:spectate`, `room:updateSettings`, `auction:start`, `auction:pause`, `auction:resume`, `auction:bid`, `auction:skip`, `auction:forceSold`, `auction:undoLastSale`, `auction:end`, `host:kick`, `host:transfer`, `host:lock`, `time:ping`.
  - Server -> Client: `state:full`, `state:patch`, `auction:newPlayer`, `auction:bidPlaced`, `auction:timer`, `auction:sold`, `auction:unsold`, `auction:ended`, `error:action`, `toast`.

### Phase C: UI (`public/`)
- `index.html`: Home page with 10 IPL team cards (monogram badges with primary/secondary team colors), name input, Create Room CTA, Join-by-code bar, and Player Browser link.
- `room.html`: Unified responsive view switching between Lobby, Live Auction Room (3-column desktop, single-column mobile-first >= 360 px), and Results tabs (`Squads`, `Leaderboard`, `Head-to-Head`, `Awards`). Includes SOLD/UNSOLD overlay, WebAudio gavel beep with mute toggle, and printable stylesheet.
- `players.html`: Searchable/filterable browser for all 500 players; if opened with `?room=CODE`, overlays live SOLD status, buyer team, and price.
- JS modules: `socket.js` (Socket.IO wrapper + `localStorage` reconnect + clock sync), `timer.js` (`requestAnimationFrame` countdown + "Going once / Going twice"), `ui.js` (DOM helpers, safe HTML escaping, toasts, team monograms, WebAudio sound), `results.js` (Results tabs, JSON export, print), `app.js` (screen orchestration).

### Phase D: Scoring Engine (`server/scoring.js`)
- Pure, deterministic scoring based solely on `TIER_RATING` (Elite 100, Platinum 82, Gold 66, Silver 50, Bronze 35).
- Best XI greedy + constraint-repair algorithm (>=1 WK, <=4 Overseas, >=5 bowling options, >=4 batting options; -10 penalty if squad < 11).
- 6 department scores (0–100): Batting (weighted mean top 6 in XI: Batter/WK 1.0, AR 0.8), Pace (top 3 Pacers), Spin (top 2 Spinners), WK (best WK), AR (top 3 ARs), Depth (best 18 in squad).
- Weighted overall score, Best Buy, Biggest Splurge, Leaderboard rank reasons, and templated Head-to-Head comparisons with <1.0 margin "Level" ties and tie-breakers.

### Phase E: Verification & Tests
- Node `node:test` suites for `rules.js`, `sets.js`, `scoring.js`.
- End-to-end Socket.IO simulation (`scripts/simulate.js`) verifying 3 clients, invariants, pause/resume timing, kick-of-leader revert, undo last sale, and token reconnect.
- Manual UI & responsiveness verification via headless browser / live server check.

## 3. Risks & Mitigations
1. **Simultaneous Bid Race Conditions**: Node's single-threaded event loop processes `auction:bid` events sequentially; validating `amount === nextValidBid` and `now < endsAt` synchronously ensures the first arrival wins and any concurrent click for the same amount receives `STALE`.
2. **Timer Drift & Client Clock Skew**: Server owns `endsAt` and executes transitions; clients measure `serverOffset` on connect and resync on every `auction:timer` event.
3. **Host Disconnect / Abandonment**: If the host socket disconnects during `LIVE`, the room auto-pauses and notifies participants (`"Host disconnected"`), preserving exact `remainingMs`. Reconnecting with `hostToken` restores host powers and allows resuming.
4. **Participant Reconnect / Refresh**: Clients persist `{ roomCode, clientId, token }` in `localStorage`. On reconnect, `room:join` authenticates `token` and returns `state:full`. Disconnected team owners keep their team for 10 minutes unless kicked.
5. **Server Restart Losing Live Rooms**: Every significant state mutation writes a JSON snapshot to `data/rooms/<CODE>.json`. On boot, `rooms.js` restores active rooms; if a room was `LIVE`, it restores into `PAUSED` (preserving `remainingMs`) so players aren't unfairly sold while the server was restarting.
6. **XSS / Input Safety**: All participant names and room codes are trimmed, length-capped (<=20 chars), and rendered through a strict HTML-escaping helper (`escapeHtml`) or `textContent`—never raw `innerHTML` interpolation of user text.
