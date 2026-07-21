// TaskDeck service worker — the sole writer of persisted state.
// The side panel only reads storage; every mutation arrives here as a message.

import { AppState, MAX_ARCHIVE_LINKS, Msg, STORAGE_KEY, Task, Template } from './types.js';
import {
  getActiveTask,
  isStaleTab,
  isTrackableUrl,
  linksByRecency,
  loadState,
  newTask,
  pruneArchive,
  recordLink,
} from './state.js';

const NO_GROUP = chrome.tabGroups.TAB_GROUP_ID_NONE;
const MAX_REOPEN_TABS = 15;

// ---- State transactions ----

let queue: Promise<unknown> = Promise.resolve();

// This service worker is the sole writer, so an in-process cache is authoritative.
// Transactions are serialized to prevent read-modify-write races between event
// handlers, and unchanged state is not written back: every storage write
// triggers a re-render in the panel. If a handler throws after mutating, the
// cache is rolled back to the last committed snapshot so it never diverges
// from storage.
let cached: AppState | undefined;

function withState<T>(fn: (state: AppState) => Promise<T> | T): Promise<T> {
  const run = async () => {
    const state = (cached ??= await loadState());
    const before = JSON.stringify(state);
    try {
      const result = await fn(state);
      if (JSON.stringify(state) !== before) {
        await chrome.storage.local.set({ [STORAGE_KEY]: state });
      }
      return result;
    } catch (e) {
      cached = JSON.parse(before) as AppState;
      throw e;
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

// ---- Helpers ----

// Tabs opened by the extension itself; exempt from auto-assignment.
const ownTabIds = new Set<number>();

async function createTab(props: chrome.tabs.CreateProperties): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.create(props);
  if (tab.id != null) ownTabIds.add(tab.id);
  return tab;
}

/** Create tabs in parallel, tolerating individual failures (e.g. unopenable URLs). */
async function createTabs(urls: string[]): Promise<number[]> {
  const results = await Promise.allSettled(urls.map((url) => createTab({ url, active: false })));
  return results
    .filter((r): r is PromiseFulfilledResult<chrome.tabs.Tab> => r.status === 'fulfilled')
    .map((r) => r.value.id!);
}

function requireTask(state: AppState, taskId: string, status?: Task['status']): Task {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task || (status && task.status !== status)) {
    throw new Error(`task not found: ${taskId}`);
  }
  return task;
}

function requireTemplate(state: AppState, templateId: string): Template {
  const template = state.templates.find((t) => t.id === templateId);
  if (!template) throw new Error(`template not found: ${templateId}`);
  return template;
}

function findTaskByGroup(state: AppState, groupId: number): Task | undefined {
  if (groupId === NO_GROUP) return undefined;
  return state.tasks.find((t) => t.groupId === groupId);
}

async function getGroup(groupId: number | null): Promise<chrome.tabGroups.TabGroup | null> {
  if (groupId == null) return null;
  try {
    return await chrome.tabGroups.get(groupId);
  } catch {
    return null;
  }
}

/**
 * Ensure the task has a live group and put seedTabIds into it.
 * If no group exists, one is created from seedTabIds (or a fresh blank tab).
 * All tab-into-group moves are funneled through here — grouping a tab from
 * another window moves it to the group's window, so callers that must not
 * move tabs across windows check first.
 */
async function ensureGroup(task: Task, seedTabIds: number[] = []): Promise<number> {
  if (await getGroup(task.groupId)) {
    if (seedTabIds.length > 0) {
      await chrome.tabs.group({ tabIds: seedTabIds, groupId: task.groupId! });
    }
    return task.groupId!;
  }
  const tabIds = seedTabIds.length > 0 ? seedTabIds : [(await createTab({ active: false })).id!];
  const groupId = await chrome.tabs.group({ tabIds });
  await chrome.tabGroups.update(groupId, { title: task.name, color: task.color });
  task.groupId = groupId;
  return groupId;
}

/**
 * Expand the group, focus its most recent tab, and collapse sibling task
 * groups in the window. Focusing is cosmetic: if the group or window vanishes
 * mid-flight, the operation is abandoned rather than failing the transaction.
 */
async function focusGroup(groupId: number, state: AppState) {
  const group = await getGroup(groupId);
  if (!group) return;
  try {
    const taskGroupIds = new Set(state.tasks.map((t) => t.groupId));
    const siblings = await chrome.tabGroups.query({ windowId: group.windowId });
    await Promise.allSettled(
      siblings
        .filter((g) => taskGroupIds.has(g.id))
        .map((g) => chrome.tabGroups.update(g.id, { collapsed: g.id !== groupId })),
    );
    const tabs = await chrome.tabs.query({ groupId });
    const target = tabs.find((t) => t.active) ?? tabs.at(-1);
    if (target?.id != null) await chrome.tabs.update(target.id, { active: true });
    await chrome.windows.update(group.windowId, { focused: true });
  } catch {
    // group or window closed mid-switch
  }
}

/** Close tabs, opening a blank tab first if that would close the window's last tabs. */
async function removeTabsPreservingWindow(tabs: chrome.tabs.Tab[]) {
  if (tabs.length === 0) return;
  try {
    const winTabs = await chrome.tabs.query({ windowId: tabs[0].windowId });
    if (winTabs.length === tabs.length) {
      await createTab({ windowId: tabs[0].windowId });
    }
  } catch {
    // window already gone
  }
  // Remove individually: a single already-closed tab must not abort the rest.
  await Promise.allSettled(tabs.map((t) => chrome.tabs.remove(t.id!)));
}

// ---- Message handlers ----

const handlers: {
  [K in Msg['type']]: (msg: Extract<Msg, { type: K }>, state: AppState) => Promise<void> | void;
} = {
  async createTask(msg, state) {
    const task = newTask(state, msg.name);
    await focusGroup(await ensureGroup(task), state);
  },

  async switchTask(msg, state) {
    const task = requireTask(state, msg.taskId, 'active');
    state.activeTaskId = task.id;
    await focusGroup(await ensureGroup(task), state);
  },

  async completeTask(msg, state) {
    const task = requireTask(state, msg.taskId);
    const groupId = task.groupId;
    task.status = 'done';
    task.completedAt = Date.now();
    task.groupId = null;
    if (state.activeTaskId === task.id) state.activeTaskId = null;
    if (groupId != null) {
      const tabs = await chrome.tabs.query({ groupId });
      for (const tab of tabs) recordLink(task, tab);
      await removeTabsPreservingWindow(tabs);
    }
    task.links = linksByRecency(task).slice(0, MAX_ARCHIVE_LINKS);
    pruneArchive(state);
  },

  async reopenTask(msg, state) {
    const task = requireTask(state, msg.taskId);
    task.status = 'active';
    task.completedAt = null;
    state.activeTaskId = task.id;
    let groupId = (await getGroup(task.groupId))?.id;
    if (groupId == null) {
      task.groupId = null;
      const links = linksByRecency(task).slice(0, MAX_REOPEN_TABS).reverse();
      const tabIds = await createTabs(links.map((l) => l.url));
      groupId = await ensureGroup(task, tabIds);
    }
    await focusGroup(groupId, state);
  },

  async deleteTask(msg, state) {
    const task = state.tasks.find((t) => t.id === msg.taskId);
    if (!task) return;
    if (task.groupId != null) {
      const tabs = await chrome.tabs.query({ groupId: task.groupId });
      if (tabs.length > 0) await chrome.tabs.ungroup(tabs.map((t) => t.id!));
    }
    state.tasks = state.tasks.filter((t) => t.id !== msg.taskId);
    if (state.activeTaskId === msg.taskId) state.activeTaskId = null;
  },

  // With beforeTabId (drag & drop), the tab is first moved next to the anchor,
  // then grouped — chrome.tabs.group keeps a tab already positioned inside the
  // group's range in place, while grouping alone would append it at the end.
  async assignTab(msg, state) {
    const task = requireTask(state, msg.taskId, 'active');
    if (msg.beforeTabId != null) {
      try {
        const before = await chrome.tabs.get(msg.beforeTabId);
        await chrome.tabs.move(msg.tabId, { windowId: before.windowId, index: before.index });
      } catch {
        // anchor tab closed mid-drag; fall through to a plain append
      }
    }
    await ensureGroup(task, [msg.tabId]);
    recordLink(task, await chrome.tabs.get(msg.tabId));
  },

  // Scoped to the task group's window (or the last-focused one): moving
  // ungrouped tabs out of every other window would be far too destructive.
  async assignAllUnassigned(msg, state) {
    const task = requireTask(state, msg.taskId, 'active');
    const group = await getGroup(task.groupId);
    const windowId =
      group?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
    const tabs = await chrome.tabs.query({ windowId, pinned: false, groupId: NO_GROUP });
    if (tabs.length === 0) return;
    await ensureGroup(
      task,
      tabs.map((t) => t.id!),
    );
    for (const tab of tabs) recordLink(task, tab);
  },

  async ungroupTab(msg) {
    await chrome.tabs.ungroup(msg.tabId);
  },

  async focusTab(msg) {
    const tab = await chrome.tabs.update(msg.tabId, { active: true });
    if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  },

  async closeTabs(msg) {
    await chrome.tabs.remove(msg.tabIds);
  },

  // Staleness is evaluated at execution time, not render time: the panel's
  // view may be outdated, so it sends the intent rather than a tab-id snapshot.
  async closeStaleTabs(msg, state) {
    const task = requireTask(state, msg.taskId);
    if (task.groupId == null) return;
    const now = Date.now();
    const stale = (await chrome.tabs.query({ groupId: task.groupId })).filter((t) =>
      isStaleTab(t, now),
    );
    for (const tab of stale) recordLink(task, tab);
    await removeTabsPreservingWindow(stale);
  },

  async openLink(msg) {
    if (!isTrackableUrl(msg.url)) return;
    await createTab({ url: msg.url });
  },

  setMemo(msg, state) {
    requireTask(state, msg.taskId).memo = msg.memo;
  },

  async saveTemplate(msg, state) {
    const task = requireTask(state, msg.taskId);
    const tabs = task.groupId != null ? await chrome.tabs.query({ groupId: task.groupId }) : [];
    const urls = tabs.map((t) => t.url ?? t.pendingUrl).filter(isTrackableUrl);
    state.templates.push({ id: crypto.randomUUID(), name: task.name, urls });
  },

  updateTemplate(msg, state) {
    const template = requireTemplate(state, msg.templateId);
    template.name = msg.name.trim() || template.name;
    template.urls = msg.urls.filter(isTrackableUrl);
  },

  deleteTemplate(msg, state) {
    requireTemplate(state, msg.templateId);
    state.templates = state.templates.filter((t) => t.id !== msg.templateId);
  },

  async createTaskFromTemplate(msg, state) {
    const template = requireTemplate(state, msg.templateId);
    const task = newTask(state, template.name);
    const tabIds = await createTabs(template.urls);
    await focusGroup(await ensureGroup(task, tabIds), state);
  },
};

chrome.runtime.onMessage.addListener((msg: Msg, _sender, sendResponse) => {
  // Object.hasOwn guards against inherited keys ('constructor' etc.) resolving
  // to a callable.
  const handler = msg && Object.hasOwn(handlers, msg.type) ? handlers[msg.type] : undefined;
  if (!handler) {
    sendResponse({ ok: false, error: `unknown message: ${msg?.type}` });
    return;
  }
  withState((state) => handler(msg as never, state))
    .then(() => sendResponse({ ok: true }))
    .catch((e: unknown) => sendResponse({ ok: false, error: String(e) }));
  return true; // keep the channel open for the async sendResponse
});

// ---- Auto-assignment to the active task ----
// Tabs with an opener are left alone: Chrome makes them inherit the opener's
// group natively. Everything else (Ctrl+T etc.) is assigned to the active task
// if it is still ungrouped at its first onUpdated event. autoAssign re-reads
// the tab inside the queued transaction: the event snapshot may be stale by
// the time the transaction runs (the user may have grouped or pinned the tab,
// or it may have been created by the extension itself — ownTabIds is also
// checked there, after the creating chrome.tabs.create call has resolved).

const pendingAssign = new Set<number>();

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id == null || tab.openerTabId != null) return;
  pendingAssign.add(tab.id);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingAssign.delete(tabId);
  ownTabIds.delete(tabId);
});

async function autoAssign(state: AppState, tabId: number) {
  const task = getActiveTask(state);
  if (!task || ownTabIds.has(tabId)) return;
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return; // already closed
  }
  if (tab.groupId !== NO_GROUP || tab.pinned) return;
  const group = await getGroup(task.groupId);
  if (group && group.windowId !== tab.windowId) return; // never yank tabs across windows
  try {
    await ensureGroup(task, [tabId]);
  } catch {
    // tab closed mid-grouping
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (pendingAssign.has(tabId)) {
    pendingAssign.delete(tabId);
    if (tab.groupId === NO_GROUP && !tab.pinned) {
      void withState((state) => autoAssign(state, tabId));
    }
    return;
  }
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  if (tab.groupId === NO_GROUP || !isTrackableUrl(tab.url ?? tab.pendingUrl)) return;
  void withState((state) => {
    const task = findTaskByGroup(state, tab.groupId);
    if (task) recordLink(task, tab);
  });
});

chrome.tabGroups.onRemoved.addListener((group) => {
  void withState((state) => {
    const task = findTaskByGroup(state, group.id);
    if (task) task.groupId = null;
  });
});

// Manual edits to a group's title or color are treated as edits to the task.
chrome.tabGroups.onUpdated.addListener((group) => {
  void withState((state) => {
    const task = findTaskByGroup(state, group.id);
    if (!task) return;
    if (group.title && group.title !== task.name) task.name = group.title;
    task.color = group.color;
  });
});

// ---- Startup reconciliation ----
// A live group ID is authoritative (title drift is absorbed as a rename).
// IDs lost to a browser restart are relinked by title match as a fallback.
// The group snapshot is taken inside the transaction so it cannot predate
// queued transactions that create groups.

function reconcile(): Promise<void> {
  return withState(async (state) => {
    const groups = await chrome.tabGroups.query({});
    const used = new Set<number>();
    for (const task of state.tasks) {
      if (task.status !== 'active') {
        task.groupId = null;
        continue;
      }
      const live = groups.find((g) => g.id === task.groupId);
      if (live) {
        if (live.title) task.name = live.title;
        task.color = live.color;
        used.add(live.id);
      } else {
        task.groupId = null;
      }
    }
    for (const task of state.tasks) {
      if (task.status !== 'active' || task.groupId != null) continue;
      const byTitle = groups.find((g) => g.title === task.name && !used.has(g.id));
      if (byTitle) {
        task.groupId = byTitle.id;
        used.add(byTitle.id);
      }
    }
  });
}

chrome.runtime.onStartup.addListener(() => void reconcile());
chrome.runtime.onInstalled.addListener(() => {
  void reconcile();
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});
