# TaskDeck

A Chrome extension that turns the browser into a task-execution tool. Tabs belonging to one task — the GitHub PR, the product screen, the articles you looked up — are grouped as **one task = one Chrome tab group**, and completing the task closes all of its tabs at once. Designed for AI-era multitasking, where you juggle several tasks in parallel.

## Features

- **Task list (side panel)** — Toggle with the toolbar icon. Create, switch, complete, and delete tasks. Each task card expands to show its tabs: click a title to jump to the tab, hit ✕ to close it.
- **One task = one tab group** — Creating a task creates a native colored Chrome tab group. Renaming or recoloring the group by hand syncs back to the task.
- **Auto-assignment to the active task** — Pick the task you're working on, and new tabs (Ctrl+T etc.) are pulled into its group automatically. Tabs opened from links inherit the opener's group via Chrome's native behavior.
- **Task switching** — Expands the target group, focuses the tab you last used, and collapses the other task groups.
- **Complete = close all + archive** — Completing a task saves the URLs you visited, then closes every tab in the group. Reopen restores the 15 most recent tabs as a fresh group.
- **Ungrouped tab triage** — Tabs that belong to no task are listed and can be moved to the active task individually or all at once.
- **Task memos** — A notes field per task ("next step: …") that survives completion into the archive.
- **Archive search** — Search completed tasks by name, memo, URL, or page title.
- **Task templates** — Save a task's current tab set as a template, edit it freely (one URL per line), and start a pre-populated task with one click.
- **Stale tab detection** — Tabs untouched for 3+ days get a 💤 badge and can be closed per task in one action.

## Install

```bash
npm install
npm run build        # tsc --noEmit + esbuild → dist/
# during development: npm run watch (watches src/ and public/)
```

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select the `dist/` folder
4. Click the TaskDeck toolbar icon to open the side panel

## Architecture

- `src/background.ts` — Service worker and **sole writer of persisted state**. Tracks tab/group events, auto-assigns tabs, handles completion, and relinks groups after a browser restart (group IDs don't survive restarts, so it falls back to title matching).
- `src/sidepanel.ts` — The side panel UI, a pure view. It only reads `chrome.storage.local`; every mutation is a message to the background. In-progress edits (memos etc.) and focus are kept outside the DOM so re-renders never lose them.
- `src/state.ts` — State loading, **data migrations**, selectors, and pure state mutations. Free of DOM access, so it is unit-tested.
- `src/types.ts` — Pure type definitions and constants (`Task`, `AppState`, `Msg`).
- `public/` — manifest.json, sidepanel.html/css, icons (copied into `dist/` at build time).

State persists under the `taskdeck_state_v1` key in `chrome.storage.local` (10 MB quota). To keep growth bounded, link records are trimmed to the 100 most recent on completion, and the archive keeps at most 500 completed tasks, dropping the oldest (tune via `MAX_ARCHIVE_LINKS` / `MAX_DONE_TASKS` in `src/types.ts`).

## Privacy

TaskDeck records the URLs and titles of tabs inside task groups (that is the archive feature). **All data stays in `chrome.storage.local` on your machine — nothing is ever sent to any server**, and the extension requests no host permissions and makes no network requests. Deleting a task or archive entry erases its recorded URLs.

## Tests

```bash
npm test
```

Unit tests cover the pure state logic in `src/state.ts` (migration, link recording and capping, archive pruning, search, staleness) using Node's built-in test runner.

## License

MIT
