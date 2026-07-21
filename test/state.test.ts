import { setStoredState } from './chrome-mock.js';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  getActiveTask,
  isStaleTab,
  isTrackableUrl,
  isUnassigned,
  linksByRecency,
  loadState,
  newTask,
  pruneArchive,
  recordLink,
  searchArchive,
  staleDays,
} from '../src/state.js';
import {
  AppState,
  COLOR_CYCLE,
  MAX_DONE_TASKS,
  MAX_LINKS_PER_TASK,
  STALE_TAB_DAYS,
  STORAGE_KEY,
  Task,
  TaskLink,
  Template,
} from '../src/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const makeTask = (over: Partial<Task> = {}): Task => ({
  id: 'task-1',
  name: 'Task',
  color: 'blue',
  status: 'active',
  groupId: null,
  createdAt: 0,
  completedAt: null,
  links: [],
  memo: '',
  ...over,
});

const makeLink = (over: Partial<TaskLink> = {}): TaskLink => ({
  url: 'https://example.com/',
  title: 'Example',
  lastSeen: 0,
  ...over,
});

const makeState = (over: Partial<AppState> = {}): AppState => ({
  tasks: [],
  activeTaskId: null,
  templates: [],
  ...over,
});

const asTab = (partial: Partial<chrome.tabs.Tab>): chrome.tabs.Tab => partial as chrome.tabs.Tab;

const setStored = (value: unknown) => setStoredState(STORAGE_KEY, value);

test('loadState returns defaults when storage is empty', async () => {
  setStored(undefined);
  const state = await loadState();
  assert.deepEqual(state, { tasks: [], activeTaskId: null, templates: [] });
});

test('loadState migrates data saved by older versions', async () => {
  const legacyTask = makeTask();
  delete (legacyTask as Partial<Task>).memo;
  setStored({ tasks: [legacyTask], activeTaskId: legacyTask.id });
  const state = await loadState();
  assert.equal(state.tasks[0].memo, '');
  assert.deepEqual(state.templates, []);
});

test('loadState preserves existing memos and templates', async () => {
  const template: Template = { id: 'tpl-1', name: 'Review', urls: ['https://a/'] };
  setStored(makeState({ tasks: [makeTask({ memo: 'keep me' })], templates: [template] }));
  const state = await loadState();
  assert.equal(state.tasks[0].memo, 'keep me');
  assert.deepEqual(state.templates, [template]);
});

test('getActiveTask requires the task to be active', () => {
  const done = makeTask({ id: 'a', status: 'done' });
  const active = makeTask({ id: 'b' });
  const state = makeState({ tasks: [done, active], activeTaskId: 'a' });
  assert.equal(getActiveTask(state), undefined);
  state.activeTaskId = 'b';
  assert.equal(getActiveTask(state), active);
});

test('linksByRecency sorts most recent first without mutating the task', () => {
  const task = makeTask({
    links: [
      makeLink({ url: 'a', lastSeen: 1 }),
      makeLink({ url: 'b', lastSeen: 3 }),
      makeLink({ url: 'c', lastSeen: 2 }),
    ],
  });
  assert.deepEqual(
    linksByRecency(task).map((l) => l.url),
    ['b', 'c', 'a'],
  );
  assert.deepEqual(
    task.links.map((l) => l.url),
    ['a', 'b', 'c'],
  );
});

test('isUnassigned excludes grouped, pinned, and id-less tabs', () => {
  assert.equal(isUnassigned(asTab({ groupId: -1, pinned: false, id: 1 })), true);
  assert.equal(isUnassigned(asTab({ groupId: 5, pinned: false, id: 1 })), false);
  assert.equal(isUnassigned(asTab({ groupId: -1, pinned: true, id: 1 })), false);
  assert.equal(isUnassigned(asTab({ groupId: -1, pinned: false })), false);
});

test('isTrackableUrl accepts http(s)/file and rejects internal pages', () => {
  assert.equal(isTrackableUrl('https://example.com'), true);
  assert.equal(isTrackableUrl('HTTPS://example.com'), true);
  assert.equal(isTrackableUrl('http://example.com'), true);
  assert.equal(isTrackableUrl('file:///tmp/a.html'), true);
  assert.equal(isTrackableUrl('chrome://extensions'), false);
  assert.equal(isTrackableUrl('chrome://newtab/'), false);
  assert.equal(isTrackableUrl('about:blank'), false);
  assert.equal(isTrackableUrl('javascript:alert(1)'), false);
  assert.equal(isTrackableUrl('data:text/html,x'), false);
  assert.equal(isTrackableUrl(undefined), false);
});

test('staleDays / isStaleTab derive from lastAccessed', () => {
  const now = 10 * DAY_MS;
  assert.equal(staleDays(asTab({ lastAccessed: now - 2.5 * DAY_MS }), now), 2);
  assert.equal(staleDays(asTab({}), now), 0);
  assert.equal(isStaleTab(asTab({ lastAccessed: now - STALE_TAB_DAYS * DAY_MS }), now), true);
  // one millisecond short of the threshold is not stale
  assert.equal(isStaleTab(asTab({ lastAccessed: now - STALE_TAB_DAYS * DAY_MS + 1 }), now), false);
});

test('newTask defaults the name, cycles colors over active tasks, and becomes active', () => {
  const state = makeState({ tasks: [makeTask({ id: 'old', status: 'done' })] });
  const first = newTask(state, '  ');
  const second = newTask(state, 'Review');
  assert.equal(first.name, 'Untitled task');
  // done tasks don't shift the color cycle
  assert.equal(first.color, COLOR_CYCLE[0]);
  assert.equal(second.color, COLOR_CYCLE[1]);
  assert.equal(state.tasks.length, 3);
  assert.equal(state.activeTaskId, second.id);
});

test('recordLink adds new links and refreshes existing ones', () => {
  const task = makeTask({ links: [makeLink({ url: 'https://a/', title: 'old', lastSeen: 1 })] });
  recordLink(task, asTab({ url: 'https://b/', title: 'B' }));
  assert.equal(task.links.length, 2);
  recordLink(task, asTab({ url: 'https://a/', title: 'new' }));
  assert.equal(task.links.length, 2);
  const a = task.links.find((l) => l.url === 'https://a/')!;
  assert.equal(a.title, 'new');
  assert.ok(a.lastSeen > 1);
});

test('recordLink keeps the old title when the tab has none yet', () => {
  const task = makeTask({ links: [makeLink({ url: 'https://a/', title: 'kept' })] });
  recordLink(task, asTab({ url: 'https://a/' }));
  assert.equal(task.links[0].title, 'kept');
});

test('recordLink ignores untrackable URLs and falls back to pendingUrl', () => {
  const task = makeTask();
  recordLink(task, asTab({ url: 'chrome://newtab/' }));
  assert.equal(task.links.length, 0);
  recordLink(task, asTab({ pendingUrl: 'https://pending/' }));
  assert.deepEqual(
    task.links.map((l) => l.url),
    ['https://pending/'],
  );
  assert.equal(task.links[0].title, 'https://pending/'); // title falls back to the URL
});

test('recordLink caps links at MAX_LINKS_PER_TASK, dropping the oldest', () => {
  const task = makeTask({
    links: Array.from({ length: MAX_LINKS_PER_TASK }, (_, i) =>
      makeLink({ url: `https://site/${i}`, lastSeen: i + 1 }),
    ),
  });
  recordLink(task, asTab({ url: 'https://site/new' }));
  assert.equal(task.links.length, MAX_LINKS_PER_TASK);
  assert.equal(
    task.links.some((l) => l.url === 'https://site/0'),
    false,
  );
  assert.equal(
    task.links.some((l) => l.url === 'https://site/new'),
    true,
  );
});

test('pruneArchive keeps the newest MAX_DONE_TASKS completed tasks', () => {
  const done = Array.from({ length: MAX_DONE_TASKS + 2 }, (_, i) =>
    makeTask({ id: `done-${i}`, status: 'done', completedAt: i }),
  );
  const active = makeTask({ id: 'active' });
  const state = makeState({ tasks: [active, ...done] });
  pruneArchive(state);
  assert.equal(state.tasks.length, 1 + MAX_DONE_TASKS);
  // the two oldest completions are gone; active tasks are never pruned
  assert.equal(
    state.tasks.some((t) => t.id === 'done-0'),
    false,
  );
  assert.equal(
    state.tasks.some((t) => t.id === 'done-1'),
    false,
  );
  assert.equal(
    state.tasks.some((t) => t.id === 'active'),
    true,
  );
});

test('pruneArchive drops null-completedAt tasks first and no-ops at the cap', () => {
  const atCap = makeState({
    tasks: Array.from({ length: MAX_DONE_TASKS }, (_, i) =>
      makeTask({ id: `d${i}`, status: 'done', completedAt: i }),
    ),
  });
  pruneArchive(atCap);
  assert.equal(atCap.tasks.length, MAX_DONE_TASKS);

  const overCap = makeState({
    tasks: [
      makeTask({ id: 'no-timestamp', status: 'done', completedAt: null }),
      ...Array.from({ length: MAX_DONE_TASKS }, (_, i) =>
        makeTask({ id: `d${i}`, status: 'done', completedAt: i + 1 }),
      ),
    ],
  });
  pruneArchive(overCap);
  assert.equal(
    overCap.tasks.some((t) => t.id === 'no-timestamp'),
    false,
  );
});

test('searchArchive without a query lists all done tasks, newest first', () => {
  const tasks = [
    makeTask({ id: 'a', status: 'done', completedAt: 1 }),
    makeTask({ id: 'b', status: 'done', completedAt: 2 }),
    makeTask({ id: 'c' }),
  ];
  const hits = searchArchive(tasks, '  ');
  assert.deepEqual(
    hits.map((h) => h.task.id),
    ['b', 'a'],
  );
  assert.equal(
    hits.every((h) => !h.matched),
    true,
  );
});

test('searchArchive matches name/memo (all links) and link url/title (filtered)', () => {
  const links = [
    makeLink({ url: 'https://github.com/pr/1', title: 'Fix bug' }),
    makeLink({ url: 'https://docs.example.com', title: 'API docs' }),
  ];
  const byName = makeTask({ id: 'n', name: 'Deploy GUIDE', status: 'done', completedAt: 4, links });
  const byMemo = makeTask({
    id: 'm',
    memo: 'ask the deploy team',
    status: 'done',
    completedAt: 3,
    links,
  });
  const byLink = makeTask({ id: 'l', status: 'done', completedAt: 2, links });
  const miss = makeTask({ id: 'x', status: 'done', completedAt: 1, links: [makeLink()] });
  const tasks = [miss, byLink, byMemo, byName]; // shuffled: order must come from completedAt

  const guide = searchArchive(tasks, 'guide');
  assert.deepEqual(
    guide.map((h) => h.task.id),
    ['n'],
  );
  assert.equal(guide[0].links.length, links.length); // name hit shows all links

  const deploy = searchArchive(tasks, 'DEPLOY');
  assert.deepEqual(
    deploy.map((h) => h.task.id),
    ['n', 'm'],
  );

  const github = searchArchive(tasks, 'github');
  assert.deepEqual(
    github.map((h) => h.task.id),
    ['n', 'm', 'l'],
  );
  const linkHit = github.find((h) => h.task.id === 'l')!;
  assert.deepEqual(
    linkHit.links.map((l) => l.url),
    ['https://github.com/pr/1'],
  );

  assert.equal(searchArchive(tasks, 'no-such-thing').length, 0);
});

test('searchArchive returns a name hit even when the task has no links', () => {
  const hits = searchArchive([makeTask({ id: 's', name: 'solo', status: 'done' })], 'solo');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].matched, true);
  assert.deepEqual(hits[0].links, []);
});
