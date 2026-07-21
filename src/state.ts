// State loading, migration, selectors, and pure state mutations.
// Everything here is free of DOM and (apart from loadState) free of Chrome API calls,
// so it can be unit-tested. Type definitions live in types.ts.

import {
  AppState,
  COLOR_CYCLE,
  MAX_DONE_TASKS,
  MAX_LINKS_PER_TASK,
  STALE_TAB_DAYS,
  STORAGE_KEY,
  Task,
  TaskLink,
} from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// Migrations for data saved by older versions are centralized here.
// The panel also normalizes on every read, but only the background's
// writes persist the migrated shape.
export async function loadState(): Promise<AppState> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const state: AppState = stored[STORAGE_KEY] ?? { tasks: [], activeTaskId: null };
  state.templates ??= [];
  for (const task of state.tasks) task.memo ??= '';
  return state;
}

export function getActiveTask(state: AppState): Task | undefined {
  return state.tasks.find((t) => t.id === state.activeTaskId && t.status === 'active');
}

export function linksByRecency(task: Task): TaskLink[] {
  return [...task.links].sort((a, b) => b.lastSeen - a.lastSeen);
}

export function isUnassigned(tab: chrome.tabs.Tab): boolean {
  return tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE && !tab.pinned && tab.id != null;
}

export function isTrackableUrl(url: string | undefined): url is string {
  if (!url) return false;
  return /^(https?|file):/i.test(url) && !url.startsWith('chrome://newtab');
}

export function isStaleTab(tab: chrome.tabs.Tab, now = Date.now()): boolean {
  return staleDays(tab, now) >= STALE_TAB_DAYS;
}

export function staleDays(tab: chrome.tabs.Tab, now = Date.now()): number {
  if (tab.lastAccessed == null) return 0;
  return Math.floor((now - tab.lastAccessed) / DAY_MS);
}

export function newTask(state: AppState, name: string): Task {
  const activeCount = state.tasks.filter((t) => t.status === 'active').length;
  const task: Task = {
    id: crypto.randomUUID(),
    name: name.trim() || 'Untitled task',
    color: COLOR_CYCLE[activeCount % COLOR_CYCLE.length],
    status: 'active',
    groupId: null,
    createdAt: Date.now(),
    completedAt: null,
    links: [],
    memo: '',
  };
  state.tasks.push(task);
  state.activeTaskId = task.id;
  return task;
}

export function recordLink(task: Task, tab: chrome.tabs.Tab): void {
  const url = tab.url ?? tab.pendingUrl;
  if (!isTrackableUrl(url)) return;
  const existing = task.links.find((l) => l.url === url);
  if (existing) {
    existing.lastSeen = Date.now();
    if (tab.title) existing.title = tab.title;
    return;
  }
  task.links.push({ url, title: tab.title ?? url, lastSeen: Date.now() });
  if (task.links.length > MAX_LINKS_PER_TASK) {
    task.links = linksByRecency(task).slice(0, MAX_LINKS_PER_TASK);
  }
}

export function pruneArchive(state: AppState): void {
  const done = state.tasks
    .filter((t) => t.status === 'done')
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0));
  if (done.length <= MAX_DONE_TASKS) return;
  const drop = new Set(done.slice(MAX_DONE_TASKS).map((t) => t.id));
  state.tasks = state.tasks.filter((t) => !drop.has(t.id));
}

export interface ArchiveHit {
  task: Task;
  /** Links to display. All of them when the task name or memo matched. */
  links: TaskLink[];
  matched: boolean;
}

export function searchArchive(tasks: Task[], rawQuery: string): ArchiveHit[] {
  const query = rawQuery.trim().toLowerCase();
  const done = tasks
    .filter((t) => t.status === 'done')
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0));
  if (!query) {
    return done.map((task) => ({ task, links: linksByRecency(task), matched: false }));
  }
  const hits: ArchiveHit[] = [];
  for (const task of done) {
    const links = linksByRecency(task);
    const wholeHit =
      task.name.toLowerCase().includes(query) || task.memo.toLowerCase().includes(query);
    const matchedLinks = wholeHit
      ? links
      : links.filter(
          (l) => l.url.toLowerCase().includes(query) || l.title.toLowerCase().includes(query),
        );
    if (wholeHit || matchedLinks.length > 0) {
      hits.push({ task, links: matchedLinks, matched: true });
    }
  }
  return hits;
}
