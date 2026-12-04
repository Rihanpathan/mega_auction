# IPL Auction Room

Real-time multiplayer IPL Auction simulator built with Node.js, Express, Socket.IO, and vanilla ES modules.

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:3000`. (`npm start` automatically builds `data/players.json` from `data/source/IPL_500_Tier_List.md` if missing.)

To rebuild player data manually and run all tests + live socket simulation:

```bash
npm run build:data
npm test
```

## How It Works

1. **Create a Room**: Pick one of the 10 IPL franchises, enter your display name, and click **Create Auction Room**.
2. **Share the Invite Link**: Copy the `/r/<CODE>` link from the lobby and send it to friends. They can claim open teams or spectate.
3. **Configure & Start**: The host sets the bid timer (5–25s), purse, squad caps, reserve-purse rule, and accelerated unsold round, then starts the auction.
4. **Live Bidding**: 500 players run in 25 tier-by-category sets (`Elite` → `Bronze`), shuffled uniquely per room. Server owns the authoritative timer (`endsAt`) and snapshots room state to `data/rooms/`.
5. **Results & Head-to-Head**: When the auction ends, compare all teams via Best XI selection, 6 department scores, leaderboard rankings, awards, JSON export, and printable PDF layout.

## Deploy & Share Online

### Option A: Render (Web Service)
1. Push this repo to GitHub.
2. Create a new **Web Service** on Render.
3. Build command: `npm install`
4. Start command: `npm start`
5. The server automatically reads `process.env.PORT` and exposes `/healthz`. (Note: Render free tier sleeps on inactivity; wake the URL before inviting friends.)

### Option B: Local Tunnel
Run `npm start`, then expose port 3000 in a second terminal:
```bash
npx cloudflared tunnel --url http://localhost:3000
```
Share the generated HTTPS URL; invite links use `window.location.origin` automatically.
