# Slack Poker 🃏🌟

A serverless Slack leaderboard — give and track stickers with `/poke`.

## Commands

| Command | Description |
|---|---|
| `/poke start` | Start a game: a popup asks for the players and the money |
| `/poke @user +1` | Give 🌟 sticker(s) |
| `/poke @user -1` | Remove 🌟 sticker(s) |
| `/poke leaderboard` | Show stickers, kills, money and titles of this season 🏆 |
| `/poke reset` | Close the season: a popup asks first, then the board is archived and starts again from 0 |
| `/poke history` | List closed seasons |
| `/poke history <n>` | Show the full board of season `n` |
| `/poke help` | Show usage |

## Setup

### 1. Create a Slack App

1. Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From scratch**
2. Under **Slash Commands**, create a new command:
   - Command: `/poke`
   - Request URL: `https://slack-poker.<your-account>.workers.dev` (update after deploy)
   - Short Description: `Give and track stickers`
   - Turn on **Escape channels, users, and links sent to your app**. Without it `/poke @user +1` saves a username while games save user IDs, and one person shows up twice on the board
3. Under **OAuth & Permissions**, add the `chat:write` and `users:read` bot scopes (`users:read` gives the dropdowns people's names)
4. Under **Interactivity & Shortcuts**, turn on **Interactivity** and set its **Request URL** to the same URL as the command. The popups and all buttons need it
5. **Install App** to your workspace

### 2. Deploy the Worker

```bash
# Install dependencies
npm install

# Create KV namespace
npx wrangler kv namespace create LEADERBOARD
# Copy the `id` output into wrangler.toml

npx wrangler kv namespace create LEADERBOARD --preview
# Copy the `preview_id` output into wrangler.toml

# Create the archive namespace (closed seasons are stored here)
npx wrangler kv namespace create ARCHIVE
# Copy the `id` output into wrangler.toml (binding ARCHIVE)

npx wrangler kv namespace create ARCHIVE --preview
# Copy the `preview_id` output into wrangler.toml (binding ARCHIVE)

# Create the database for games, copy the `database_id` into wrangler.toml, then create its tables
npx wrangler d1 create slack-poker-games
npx wrangler d1 migrations apply GAMES --remote

# Set your Slack signing secret (from Slack App → Basic Information → App Credentials)
npx wrangler secret put SLACK_SIGNING_SECRET

# Set your Slack bot token (from Slack App → OAuth & Permissions → Bot User OAuth Token)
npx wrangler secret put SLACK_BOT_TOKEN

# Deploy
npm run deploy
```

### 3. Update Slack

Go back to your Slack app settings and update both **Request URLs** (the `/poke` command and **Interactivity**) to your deployed Worker URL.

## Games

`/poke start` posts one message that follows the game. Anyone in the channel can press its buttons.

- **Ghi kill**: who knocked out whom. **Mua thêm mạng**: buy one more life, as often as wanted. A winner who used more than 2 lives gets the money but no sticker. Lines can be written down in any order.
- The **⋯** menu: **End**, **Sửa diễn biến** (change or remove any line), **Thêm người** (someone who came late), **Hủy ván** (nothing counts).
- **End** works once everyone but one person has lost all their lives; until then it says what is missing. It asks to confirm the winner and who came second, then posts the summary in the thread, gives the winner 1 sticker (see the 2 lives rule above) and announces kill milestones (10, 25, 50, then every 100, over all seasons). After that the game cannot be changed.
- People who played in the channel before can be ticked in the popup; anyone else is searched by name.
- **Money**: every life goes into the pot. Each kill pays the kill reward, the runner-up gets their lives back, and the winner takes the rest. The kill reward is at most half the price of a life, so the pot always covers it.
- **Limits**: 2 to 20 players, one running game per channel. Poke does not know the blind level, so the deadline for buying a life is up to the players.
- **Storage**: games are in a D1 database (`GAMES`), stickers stay in KV. Season stats are counted from the games finished between two season closings, so a reset or an undo needs no change to the games.

## Seasons: reset and undo

`/poke reset` opens a popup with the top 3. Pressing **Chốt mùa** closes the season: the whole board is saved to the separate `ARCHIVE` KV namespace and the live board (`LEADERBOARD`) is cleared, so everyone starts again from 0.

- **Only allowed people can do it.** `/poke reset` and the undo button work only for the Slack user IDs in `RESET_ALLOWED_USERS` in `wrangler.toml` (comma-separated; empty means nobody). To add someone, copy their ID from their Slack profile (**⋮** → **Copy member ID**), add it there and deploy again. Everyone can use `/poke history`.
- **Stored by end time.** Each season is one key in `ARCHIVE`, named after the moment it was closed in Vietnam time (UTC+7), e.g. `2026-12-21T10:15:00+07:00`. Only the end date is kept: no start date and no season name. Season numbers (`#1`, `#2`, ...) come from the order of the keys, skipping seasons that were undone. Resets are manual, there is no schedule.
- **Never deleted.** Keys in `ARCHIVE` are never removed. An undone season is only marked with `restoredAt` / `restoredBy`.
- **Undo any time.** The **Hoàn tác** button under the announcement restores that season. It only works for the latest season that was not undone. Each user's archived points are **added** to their current points (`updatedAt` keeps the newer value), except for users whose points a failed reset never cleared: those are already on the board and stay as they are. To go back one more season, press the button under the announcement before it. There is no undo command: if the announcement was deleted, the season can only be restored by hand from `ARCHIVE`.
- **Posted to the channel.** The close and undo messages are posted in the channel where the command was typed, like `/poke @user +1`. If the bot cannot post there, the person gets them as a direct message.
- **If a reset fails halfway.** The season may already be saved while some scores are still on the board. Wait about a minute, then run `/poke reset` again: it finishes clearing that same season instead of creating a new one. Points given after the failure stay on the board, so it is not necessarily empty afterwards. Undoing that season does not count the leftover scores twice.

Things to know:

- KV is eventually consistent. For about a minute after a reset, other edges may still read the old scores, so a `+1` given then builds on the old number, and an undo in that window can merge wrongly. Wait about a minute after a reset before running undo.
- A `-1` given right after a reset is lost on undo: scores do not go below 0, so there is nothing recorded to subtract and the archived points come back in full.
- A reset or undo touches every user on the board with one KV operation each, and a Worker request is limited to 1000 KV operations. That caps the board at roughly 400 people.

### Manual backup before the first reset

Export the current board once before the first `/poke reset`. With wrangler 3:

```bash
# List the keys of the LEADERBOARD namespace
npx wrangler kv key list --binding LEADERBOARD

# Read each key
npx wrangler kv key get --binding LEADERBOARD <key>
```

Put the results in one JSON file as an array of `{ "key", "value" }` objects, where `value` is the string stored for that key:

```json
[
  { "key": "U12345", "value": "{\"count\":5,\"updatedAt\":1760000000000}" }
]
```

Check the flags (for example whether `--remote` is needed to reach the deployed namespace) with `npx wrangler kv key list --help`.

### Manual restore from a backup

Only use this if the board itself is damaged. It **overwrites** the stored value of every key in the file:

```bash
npx wrangler kv bulk put --binding LEADERBOARD <file>
```

Check the flags with `npx wrangler kv bulk put --help`. For a normal mistaken reset, use the **Hoàn tác** button instead.

## Local Development

```bash
# Copy env template
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your actual signing secret

npx wrangler d1 migrations apply GAMES --local
npm run dev
```

`npm test` runs the rules and whole games against a local Worker with a fake Slack (needs Node 22.18 or newer).

## Architecture

```
src/
├── index.ts       # Worker entry point & request routing
├── verify.ts      # Slack signature verification (HMAC-SHA256)
├── commands.ts    # Slash command parser
├── slack.ts       # Slack API calls and shared types
├── give.ts        # Give stickers and post about it
├── game.ts        # Game rules: ranking, money, titles
├── games-db.ts    # D1-backed game storage
├── game-handlers.ts   # /poke start, popups and buttons of a game
├── game-formatter.ts  # Messages and popups of a game
├── stickers.ts    # KV-backed sticker storage
├── archive.ts     # Closed seasons: close, list, restore (ARCHIVE namespace)
└── formatter.ts   # Slack Block Kit message formatting
```

Built on **Cloudflare Workers** + **KV** + **D1** — zero servers, globally distributed.
