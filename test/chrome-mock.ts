// Minimal chrome API surface used by state.ts.
// This module MUST stay the first import of every test file: ESM evaluates
// imports in order, so the mock installs before the src modules evaluate.
// (state.ts only touches `chrome` inside function bodies, but this ordering
// keeps the tests safe even if that changes.)
(globalThis as { chrome?: unknown }).chrome = {
  tabGroups: { TAB_GROUP_ID_NONE: -1 },
  storage: { local: { get: async () => ({}) } },
};

export function setStoredState(key: string, value: unknown): void {
  (globalThis as { chrome: { storage: { local: { get: unknown } } } }).chrome.storage.local.get =
    async () => ({ [key]: value });
}
