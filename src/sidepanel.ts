// TaskDeck side panel — a pure view. It reads storage to render and asks the
// background to perform every mutation via messages. In-progress edits and
// focus live outside the DOM (drafts / captureFocus) so re-renders never lose them.

import { AppState, Msg, MsgResponse, STALE_TAB_DAYS, STORAGE_KEY, Task } from './types.js';
import {
  getActiveTask,
  isStaleTab,
  isUnassigned,
  loadState,
  searchArchive,
  staleDays,
} from './state.js';

const NO_GROUP = chrome.tabGroups.TAB_GROUP_ID_NONE;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

let archiveQuery = '';

// ---- Requests to the background ----

let statusTimer: ReturnType<typeof setTimeout> | undefined;

function showError(reason: string) {
  const bar = $('#status');
  bar.textContent = `Error: ${reason} — try reloading the extension at chrome://extensions`;
  bar.hidden = false;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    bar.hidden = true;
  }, 6000);
}

async function send(msg: Msg): Promise<boolean> {
  try {
    const res: MsgResponse = await chrome.runtime.sendMessage(msg);
    if (!res?.ok) {
      showError(res?.error ?? 'no response');
      return false;
    }
    return true;
  } catch (e) {
    showError(String(e));
    return false;
  }
}

// ---- DOM helpers ----

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className, label);
  b.addEventListener('click', (e) => {
    e.preventDefault(); // don't toggle the enclosing <details> when inside a <summary>
    e.stopPropagation();
    onClick();
  });
  return b;
}

function confirmButton(
  label: string,
  className: string,
  message: string,
  msg: Msg,
): HTMLButtonElement {
  return button(label, className, () => {
    if (confirm(`${message}. OK?`)) void send(msg);
  });
}

// Card open/close state, kept across re-renders. Only summary clicks (= user
// intent) are recorded, to distinguish them from programmatic force-opens
// (e.g. search hits). A click arrives before the toggle applies, so the new
// state is !open.
const openCards = new Map<string, boolean>();

function detailsCard(key: string, className: string, defaultOpen: boolean) {
  const card = el('details', className);
  card.open = openCards.get(key) ?? defaultOpen;
  const summary = el('summary', 'task-head');
  summary.addEventListener('click', () => openCards.set(key, !card.open));
  const body = el('div', 'task-body');
  card.append(summary, body);
  return { card, summary, body };
}

// In-progress edits, kept outside the DOM so re-renders can rebuild the field
// without losing the user's typing.
const drafts = new Map<string, string>();

function draftField<K extends 'input' | 'textarea'>(
  tag: K,
  key: string,
  className: string,
  saved: string,
): HTMLElementTagNameMap[K] {
  if (drafts.get(key) === saved) drafts.delete(key); // drop the draft once saved catches up
  const field = el(tag, className);
  field.value = drafts.get(key) ?? saved;
  field.dataset.key = key;
  field.addEventListener('input', () => drafts.set(key, field.value));
  return field;
}

interface FocusSnapshot {
  key: string;
  start: number | null;
  end: number | null;
}

function captureFocus(): FocusSnapshot | null {
  const a = document.activeElement;
  if (!(a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement)) return null;
  if (!a.dataset.key) return null;
  return { key: a.dataset.key, start: a.selectionStart, end: a.selectionEnd };
}

function restoreFocus(snapshot: FocusSnapshot | null) {
  if (!snapshot) return;
  const field = document.querySelector(`[data-key="${CSS.escape(snapshot.key)}"]`);
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
  field.focus();
  if (snapshot.start != null && snapshot.end != null) {
    field.setSelectionRange(snapshot.start, snapshot.end);
  }
}

// ---- Drag & drop ----
// Renders are deferred while a drag is in flight: rebuilding the rows would
// destroy the dragged element and silently cancel the drag.

let dragTabId: number | null = null;
let dragDeferredRender = false;

function setDragging(tabId: number | null) {
  dragTabId = tabId;
  document.body.classList.toggle('dragging', tabId != null);
  if (tabId == null && dragDeferredRender) {
    dragDeferredRender = false;
    scheduleRender('tabs');
  }
}

function makeDropTarget(target: HTMLElement, toMsg: (tabId: number) => Msg | null) {
  target.addEventListener('dragover', (e) => {
    if (dragTabId == null) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'move';
    target.classList.add('drag-over');
  });
  target.addEventListener('dragleave', (e) => {
    if (!target.contains(e.relatedTarget as Node)) target.classList.remove('drag-over');
  });
  target.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    target.classList.remove('drag-over');
    if (dragTabId == null) return;
    const msg = toMsg(dragTabId);
    if (msg) void send(msg);
  });
}

function fmtDate(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

// ---- Building blocks ----

function favicon(tab: chrome.tabs.Tab): HTMLElement {
  const box = el('span', 'tab-favicon');
  if (tab.favIconUrl && /^(https?|data):/.test(tab.favIconUrl)) {
    const img = el('img', '');
    img.src = tab.favIconUrl;
    img.alt = '';
    img.addEventListener('error', () => img.remove());
    box.append(img);
  }
  return box;
}

function tabRow(tab: chrome.tabs.Tab, extra?: HTMLElement, taskId?: string): HTMLElement {
  const stale = isStaleTab(tab);
  const row = el('div', `tab-row${tab.active ? ' is-current' : ''}${stale ? ' is-stale' : ''}`);
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    e.dataTransfer!.effectAllowed = 'move';
    e.dataTransfer!.setData('text/plain', String(tab.id));
    row.classList.add('is-dragging');
    setDragging(tab.id!);
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('is-dragging');
    setDragging(null);
  });
  if (taskId != null) {
    makeDropTarget(row, (dragged) =>
      dragged === tab.id
        ? null
        : { type: 'assignTab', tabId: dragged, taskId, beforeTabId: tab.id },
    );
  }
  const title = el('span', 'tab-title', tab.title || tab.url || '(untitled)');
  title.title = `Click to jump to this tab\n${tab.url ?? ''}`;
  title.addEventListener('click', () => void send({ type: 'focusTab', tabId: tab.id! }));
  row.append(favicon(tab), title);
  if (stale) {
    const badge = el('span', 'stale-badge', `💤${staleDays(tab)}d`);
    badge.title = `Not accessed for ${staleDays(tab)} days`;
    row.append(badge);
  }
  if (extra) row.append(extra);
  const close = button('✕', 'btn-close', () => void send({ type: 'closeTabs', tabIds: [tab.id!] }));
  close.title = 'Close tab';
  row.append(close);
  return row;
}

function memoField(task: Task): HTMLTextAreaElement {
  const memo = draftField('textarea', `memo:${task.id}`, 'memo-input', task.memo);
  memo.rows = 2;
  memo.placeholder = 'Notes (next steps, etc.)…';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSaved = task.memo;
  const save = () => {
    if (memo.value === lastSaved) return;
    lastSaved = memo.value;
    void send({ type: 'setMemo', taskId: task.id, memo: memo.value });
  };
  memo.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(save, 400);
  });
  memo.addEventListener('blur', () => {
    clearTimeout(timer);
    save();
  });
  return memo;
}

// ---- Rendering ----

async function render(full: boolean) {
  const focus = captureFocus();
  const [state, allTabs] = await Promise.all([
    loadState(),
    chrome.tabs.query({ windowType: 'normal' }),
  ]);
  const tabsByGroup = new Map<number, chrome.tabs.Tab[]>();
  for (const tab of allTabs) {
    if (tab.groupId === NO_GROUP) continue;
    const list = tabsByGroup.get(tab.groupId) ?? [];
    list.push(tab);
    tabsByGroup.set(tab.groupId, list);
  }

  renderTasks(state, tabsByGroup);
  renderUnassigned(state, allTabs.filter(isUnassigned));
  if (full) {
    renderTemplates(state);
    renderDone(state);
    sweepUiState(state);
  }
  restoreFocus(focus);
}

// Drop openCards/drafts entries whose task or template no longer exists,
// so a long-lived panel session doesn't accumulate them.
function sweepUiState(state: AppState) {
  const taskIds = new Set(state.tasks.map((t) => t.id));
  const templateIds = new Set(state.templates.map((t) => t.id));
  for (const map of [openCards, drafts]) {
    for (const key of [...map.keys()]) {
      const sep = key.indexOf(':');
      const kind = key.slice(0, sep);
      const id = key.slice(sep + 1);
      const alive = kind.startsWith('tpl') ? templateIds.has(id) : taskIds.has(id);
      if (!alive) map.delete(key);
    }
  }
}

function renderTasks(state: AppState, tabsByGroup: Map<number, chrome.tabs.Tab[]>) {
  const list = $('#task-list');
  list.replaceChildren();
  const tasks = state.tasks.filter((t) => t.status === 'active');
  if (tasks.length === 0) {
    list.append(el('div', 'empty', 'No tasks yet. Add one above.'));
    return;
  }
  for (const task of tasks) {
    const isActive = task.id === state.activeTaskId;
    const tabs = task.groupId != null ? (tabsByGroup.get(task.groupId) ?? []) : [];
    const staleCount = tabs.filter((t) => isStaleTab(t)).length;

    const { card, summary, body } = detailsCard(
      `task:${task.id}`,
      `task-card color-${task.color}${isActive ? ' is-active' : ''}`,
      isActive,
    );
    makeDropTarget(card, (dragged) => ({ type: 'assignTab', tabId: dragged, taskId: task.id }));

    summary.append(
      el('span', `dot color-${task.color}`),
      el('span', 'task-name', task.name),
      el('span', 'task-meta', task.groupId != null ? `${tabs.length}` : 'idle'),
    );
    if (staleCount > 0) summary.append(el('span', 'task-meta', `💤${staleCount}`));
    if (!isActive) {
      summary.append(
        button('Switch', 'btn', () => void send({ type: 'switchTask', taskId: task.id })),
      );
    }
    summary.append(
      confirmButton('✓', 'btn btn-done', `Complete "${task.name}" and close all its tabs`, {
        type: 'completeTask',
        taskId: task.id,
      }),
    );

    if (isActive) body.append(el('div', 'active-hint', 'New tabs land here'));
    body.append(el('div', 'task-dates', `Created ${fmtDate(task.createdAt)}`));
    body.append(memoField(task));
    for (const tab of tabs) body.append(tabRow(tab, undefined, task.id));
    if (staleCount > 0) {
      body.append(
        confirmButton(
          `💤 Close ${staleCount} stale tabs`,
          'btn',
          `Close tabs not accessed for ${STALE_TAB_DAYS}+ days`,
          { type: 'closeStaleTabs', taskId: task.id },
        ),
      );
    }
    const footer = el('div', 'task-actions');
    footer.append(
      button(
        'Save as template',
        'btn btn-ghost',
        () => void send({ type: 'saveTemplate', taskId: task.id }),
      ),
      confirmButton(
        'Delete task',
        'btn btn-ghost',
        `Delete "${task.name}" (tabs stay open, just ungrouped)`,
        { type: 'deleteTask', taskId: task.id },
      ),
    );
    body.append(footer);
    list.append(card);
  }
}

function renderUnassigned(state: AppState, unassigned: chrome.tabs.Tab[]) {
  const list = $('#unassigned-list');
  $('#unassigned-section').hidden = unassigned.length === 0;
  list.replaceChildren();
  if (unassigned.length === 0) return;

  const activeTask = getActiveTask(state);
  if (activeTask) {
    list.append(
      button(
        `Move all to "${activeTask.name}"`,
        'btn btn-wide',
        () => void send({ type: 'assignAllUnassigned', taskId: activeTask.id }),
      ),
    );
  }
  for (const tab of unassigned) {
    const assign = activeTask
      ? button(
          '→',
          'btn btn-small',
          () => void send({ type: 'assignTab', tabId: tab.id!, taskId: activeTask.id }),
        )
      : undefined;
    if (assign && activeTask) assign.title = `Move to "${activeTask.name}"`;
    list.append(tabRow(tab, assign));
  }
}

function renderTemplates(state: AppState) {
  const list = $('#template-list');
  $('#template-section').hidden = state.templates.length === 0;
  list.replaceChildren();

  for (const template of state.templates) {
    const { card, summary, body } = detailsCard(`tpl:${template.id}`, 'done-card', false);

    summary.append(
      el('span', 'task-name', template.name),
      el('span', 'task-meta', `${template.urls.length} URLs`),
      button(
        'Start task',
        'btn',
        () => void send({ type: 'createTaskFromTemplate', templateId: template.id }),
      ),
    );

    const nameKey = `tplName:${template.id}`;
    const urlsKey = `tplUrls:${template.id}`;
    const name = draftField('input', nameKey, 'tpl-name', template.name);
    const urls = draftField('textarea', urlsKey, 'tpl-urls', template.urls.join('\n'));
    urls.rows = Math.min(8, Math.max(3, template.urls.length + 1));
    urls.placeholder = 'One URL per line…';
    const actions = el('div', 'task-actions');
    actions.append(
      button('Save', 'btn', () => {
        // Drafts are dropped only after the background confirms the update;
        // on failure the user's edits stay in the fields.
        void send({
          type: 'updateTemplate',
          templateId: template.id,
          name: name.value,
          urls: urls.value
            .split('\n')
            .map((u) => u.trim())
            .filter(Boolean),
        }).then((ok) => {
          if (ok) {
            drafts.delete(nameKey);
            drafts.delete(urlsKey);
          }
        });
      }),
      confirmButton('Delete', 'btn btn-ghost', `Delete template "${template.name}"`, {
        type: 'deleteTemplate',
        templateId: template.id,
      }),
    );
    body.append(name, urls, actions);
    list.append(card);
  }
}

function renderDone(state: AppState) {
  const list = $('#done-list');
  list.replaceChildren();
  const hits = searchArchive(state.tasks, archiveQuery);
  $('#done-section').hidden = hits.length === 0 && !archiveQuery;

  for (const { task, links, matched } of hits) {
    const { card, summary, body } = detailsCard(`done:${task.id}`, 'done-card', matched);
    // While searching, hits always reveal themselves, even if the card was
    // collapsed earlier in the session.
    if (matched) card.open = true;

    const del = confirmButton('✕', 'btn-close', `Delete archived task "${task.name}"`, {
      type: 'deleteTask',
      taskId: task.id,
    });
    del.title = 'Delete archive';
    summary.append(
      el('span', `dot color-${task.color}`),
      el('span', 'task-name', task.name),
      el('span', 'task-meta', task.completedAt ? fmtDate(task.completedAt) : ''),
      del,
    );

    const fill = () => {
      body.append(
        el(
          'div',
          'task-dates',
          `Created ${fmtDate(task.createdAt)}${task.completedAt ? ` / Done ${fmtDate(task.completedAt)}` : ''}`,
        ),
      );
      if (task.memo) body.append(el('div', 'done-memo', task.memo));
      const actions = el('div', 'task-actions');
      actions.append(
        button('Reopen', 'btn', () => void send({ type: 'reopenTask', taskId: task.id })),
      );
      body.append(actions);
      if (links.length === 0) body.append(el('div', 'empty', 'No recorded URLs'));
      for (const link of links) {
        const a = el('a', 'archive-link', link.title || link.url);
        a.href = link.url;
        a.title = link.url;
        body.append(a);
      }
    };
    if (card.open) fill();
    else
      card.addEventListener('toggle', () => {
        if (card.open && !body.hasChildNodes()) fill();
      });
    list.append(card);
  }
}

// ---- Events ----

let renderScheduled = false;
let renderFull = false;

// Scope 'tabs' re-renders only the sections that depend on tab state (tasks /
// ungrouped). Templates and the archive are rebuilt only on storage changes ('all').
function scheduleRender(scope: 'tabs' | 'all') {
  renderFull ||= scope === 'all';
  if (renderScheduled) return;
  renderScheduled = true;
  setTimeout(() => {
    renderScheduled = false;
    if (dragTabId != null) {
      dragDeferredRender = true; // renderFull keeps the widest requested scope
      return;
    }
    const full = renderFull;
    renderFull = false;
    void render(full);
  }, 120);
}

function setup() {
  const input = $('#new-task-name') as HTMLInputElement;
  const create = () => {
    const name = input.value.trim();
    if (!name) return;
    input.value = '';
    void send({ type: 'createTask', name });
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') create();
  });
  $('#new-task-btn').addEventListener('click', create);

  // Section open/close persists across panel sessions in localStorage
  // (card state is per-session only).
  for (const [sel, key] of [
    ['#done-section', 'taskdeck_done_open'],
    ['#template-section', 'taskdeck_tpl_open'],
  ] as const) {
    const section = $(sel) as HTMLDetailsElement;
    section.open = localStorage.getItem(key) !== '0';
    section.addEventListener('toggle', () => localStorage.setItem(key, section.open ? '1' : '0'));
  }

  const search = $('#archive-search') as HTMLInputElement;
  search.addEventListener('input', () => {
    archiveQuery = search.value;
    scheduleRender('all');
  });

  // Archive links open via the background so they bypass auto-assignment to
  // the active task. auxclick covers middle-click, whose default new-tab
  // navigation would otherwise take the auto-assigned path.
  const openArchiveLink = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a.archive-link');
    if (!(a instanceof HTMLAnchorElement)) return;
    e.preventDefault();
    void send({ type: 'openLink', url: a.href });
  };
  $('#done-list').addEventListener('click', openArchiveLink);
  $('#done-list').addEventListener('auxclick', openArchiveLink);

  // Flush unsaved memo drafts when the panel is closed or discarded —
  // blur/debounce never fire on a torn-down document.
  window.addEventListener('pagehide', () => {
    for (const [key, memo] of drafts) {
      if (key.startsWith('memo:')) {
        void chrome.runtime
          .sendMessage({ type: 'setMemo', taskId: key.slice('memo:'.length), memo })
          .catch(() => undefined);
      }
    }
  });

  $('#status').addEventListener('click', () => {
    $('#status').hidden = true;
  });

  // While a drag is in flight the section is revealed via CSS even when empty.
  makeDropTarget($('#unassigned-section'), (dragged) => ({ type: 'ungroupTab', tabId: dragged }));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEY in changes) scheduleRender('all');
  });
  const renderTabs = () => scheduleRender('tabs');
  chrome.tabs.onCreated.addListener(renderTabs);
  chrome.tabs.onRemoved.addListener(renderTabs);
  chrome.tabs.onMoved.addListener(renderTabs);
  chrome.tabs.onActivated.addListener(renderTabs);
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (
      changeInfo.status === 'complete' ||
      changeInfo.title !== undefined ||
      changeInfo.url !== undefined ||
      changeInfo.favIconUrl !== undefined ||
      changeInfo.groupId !== undefined ||
      changeInfo.pinned !== undefined
    ) {
      renderTabs();
    }
  });
  chrome.tabGroups.onUpdated.addListener(renderTabs);
  chrome.tabGroups.onRemoved.addListener(renderTabs);

  void render(true);
}

setup();
