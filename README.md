# Draft Coach for Dota 2

A small desktop app that reads the draft from your screen and suggests heroes, then shows a tiny stats strip and objective pop-ups during the match.

**Just want to try it?** Download `DraftCoach.exe` from the [Releases](../../releases) page and double-click it. No install needed.

## What it does

- **Draft:** reads both teams' picks from the top of the screen, reads your position from the ranked role labels, and suggests the top 5 heroes with the main reason for each (counter, synergy, patch winrate, position or your own results). You choose what matters most in Settings. Once you have picked, hero suggestions stop: it shows how your hero matches up against theirs, the items to plan for, and heroes for each teammate who hasn't picked. Click a hero to copy its name.
- **In game:** a small see-through strip with GPM, XPM, last hits, denies and KDA, plus pop-ups before runes, lotus, Shrine of Wisdom, Tormentor, day/night and (for supports) stacking; you set how many seconds ahead. Roshan and Aegis timers start by themselves from Dota's game events (restart Dota once after installing so it sends them), or when Aegis, Cheese, Refresher Shard or Roshan's Banner shows up on your hero. Reminders: no TP, no buyback gold, unplaced ward, items in stash, empty neutral slot, unreliable gold. Urgent prompts: low HP, and silence/disarm only when an item you have can remove it. Your towers and Ancient under attack. When you are dead or in base (or press Ctrl+Alt+I) it shows what players on your hero buy next, rank/pro item timings, counter items and the skills most players take.
- **After the match:** A–F grades for gold, XP, last hits and damage, what to work on next game, your goals checked, a gold-over-time chart, last hits compared with players of your rank and position, and a death review (where, how fast, disables, which item was ready, what would have saved you).
- **Progress tab:** up to 3 goals for every match, their results, and trends across your games (form, deaths, where you die, habits that repeat).
- **Personal:** the app picks up your account from Dota and uses your OpenDota history: your own record on each suggested hero, ▲/▼ against your usual GPM/XPM in game, an after-match report (your numbers vs your usual and vs other players on the hero, lane, item timings, deaths), and a Players tab with everyone you've met, their playstyle and 30-day hero pool. Needs **Expose Public Match Data** on in Dota (Options > Social).
- **Profile and MMR:** a bar at the top with your name, Friend ID (click to copy), rank medal and MMR, plus your 30-day ranked win rate and today's wins/losses. Click it for an MMR graph of your last 40 ranked games. Valve does not share MMR, so enter yours once and the app adds/removes a set amount per ranked game; until then it shows the OpenDota estimate.
- **Test mode (🧪 button):** try everything without playing a real match. A test draft picks heroes one by one and waits for you to click a suggestion; a test match runs the in-game windows from the start, or jumps straight to a death, Roshan, a tower under attack, low HP + silence, late-game buybacks or the end (1×, 2× or 5× speed). In the desktop app a pretend game screen sits behind them, with Dota's top bar drawn where Dota draws it, so you can line up the enemy timer row. Nothing from a test is saved (no report, no match history, no MMR change), and a real draft or match takes over by itself.
- **Daily data update:** once a day the app pulls the newest Legend+ ranked matches from OpenDota and drops matches older than 30 days. The Data tab shows when it last updated, how many matches each update added, and has an Update now button.
- Thai and English.

## Using it

1. Open the app before you queue. On first run it adds one config file to Dota 2; restart Dota once after that.
2. Set Dota to **Borderless Window** (Settings > Video), otherwise the app cannot sit on top of the game.
3. Windows may warn that the app is unsigned: click **More info** > **Run anyway**.

## Limits

- Tuned on a 1920x1080 screen. Other resolutions or aspect ratios may read picks wrongly.
- During a match the app saves a few pictures of Dota's top bar (data/topbar, newest 30, never uploaded) to build automatic enemy-buyback detection.
- Dota only tells the app about your own hero, so it cannot see enemy positions, or when the enemy uses glyph or buys back. The enemy timer row starts an 8:00 buyback timer when you click a hero or press Ctrl+Alt+F1–F5, and a 5:00 glyph timer on 🛡 or Ctrl+Alt+G. On a 1920x1080 screen it starts just under Dota's respawn times; if it is off, drag ⋮⋮ (and − / + for the spacing) once for each side, for example on the test screen.
- Bans are not read. Role labels only exist in ranked role queue; otherwise choose your position yourself.
- Counter items are hand-written rules, not statistics. Objective times are for patch 7.41f (`assets/timings.json`).
- It only reads the screen and Dota's official Game State Integration. It does not touch the game's memory or click anything in the game.

## Running from source

```
npm install
npm start
```

`node collect.js` pulls more ranked matches from OpenDota into `data/matches.jsonl`. Test mode can also be driven without the window: `POST /test` with `{"action":"draft"}` or `{"action":"game","at":395}` (see `testmode.js`). `npm run server` runs without the desktop window. To build the single exe: `npx electron-builder --win portable --x64`.
