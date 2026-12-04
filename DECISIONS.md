# Design & Implementation Decisions

1. **Source File Location & Missing Master List**:
   - `IPL_500_Tier_List.md` was present in the project root; it was copied into `data/source/IPL_500_Tier_List.md` so `scripts/build-players.js` reads from the specified `data/source/` path.
   - `IPL_500_Players_List.md` was not present in the workspace. Per Section 2 ("Use `IPL_500_Players_List.md` only to cross-check the count and names (warn on mismatch, do not crash)"), `scripts/build-players.js` logs a warning if `IPL_500_Players_List.md` is missing and proceeds with `IPL_500_Tier_List.md`.

2. **Base Prices Mapping**:
   - Kept the prompt's explicit mapping in `config/rules.js`: Elite = 200 L (2.00 cr), Platinum = 150 L (1.50 cr), Gold = 100 L (1.00 cr), Silver = 75 L (75 L), Bronze = 50 L (50 L).

3. **Room Code Alphabet**:
   - 6 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (omits `0, O, 1, I, L` to prevent visual ambiguity).

4. **Server Restart Recovery for Live Rooms**:
   - When loading snapshots from `data/rooms/` on server boot, any room that was `LIVE` with an active timer is restored into `PAUSED` with its remaining milliseconds computed against snapshot save time (clamped to `[1000, timerSec * 1000]`), preventing unexpected instant sales after downtime.

5. **Intro & Reveal Transition Gaps**:
   - During the 3 s "next player" intro (`INTRO`) and the 2.5 s `SOLD` / 2 s `UNSOLD` reveal banners, bidding is closed so players have time to see the incoming player and outcome. Undo last sale is permitted during the intro or before any bid is placed on the new player.

6. **Kicked Participant Handling**:
   - Kicked `clientId` / `token` entries are recorded in `room.kickedClientIds` and `room.kickedTokens` so they cannot rejoin that room with the same identity. If the kicked user held the highest bid on the active player, the engine reverts to the previous highest bid in `currentPlayerBids` (or resets to no bid) and restarts the full bid timer.

7. **In-Set Visibility Without Spoiling Order**:
   - To satisfy "anyone can see which players are in the current and upcoming sets, but not the order they will appear in", `state:full` sorts `UPCOMING` players in each set alphabetically by name before sending to clients, while the server retains the true seeded Fisher–Yates `queue` order internally.

8. **Scoring Edge Cases**:
   - Best XI greedy selection sorts by `TIER_RATING` descending, then swaps out the lowest-rated violating picks if constraints (`>=1 WK`, `<=4 Overseas`, `>=5 Bowling`, `>=4 Batting`) are not yet met.
   - If a team has fewer than 11 players, Best XI uses all available players and applies `-10` to the overall score (clamped at `0.0`).
   - Best Buy considers players rated `>= Silver` (`TIER_RATING >= 50`) and picks the highest `rating / (soldPriceLakh / 100)` (rating per crore).
   - `IPL_500_Tier_List.md` contains one player named `Harsh Raj` under Pacers – Bronze and no duplicate names across all 500 entries; Nitish Rana appears once under Batters – Silver.
