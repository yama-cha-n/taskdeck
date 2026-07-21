export type TaskColor = chrome.tabGroups.ColorEnum;

export interface TaskLink {
  url: string;
  title: string;
  lastSeen: number;
}

export interface Task {
  id: string;
  name: string;
  color: TaskColor;
  status: 'active' | 'done';
  /** ID of the live tab group. Group IDs don't survive a browser restart, so this can be null. */
  groupId: number | null;
  createdAt: number;
  completedAt: number | null;
  /** Record of visited URLs. Becomes the archive when the task is completed. */
  links: TaskLink[];
  memo: string;
}

export interface Template {
  id: string;
  name: string;
  urls: string[];
}

export interface AppState {
  tasks: Task[];
  /** The task that newly created tabs are automatically assigned to. */
  activeTaskId: string | null;
  templates: Template[];
}

export const STORAGE_KEY = 'taskdeck_state_v1';

export const COLOR_CYCLE: TaskColor[] = [
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
];

export const MAX_LINKS_PER_TASK = 300;

/** Links are trimmed to this many on completion to keep the archive small. */
export const MAX_ARCHIVE_LINKS = 100;

/** Completed tasks to retain. Beyond this, the oldest are deleted automatically. */
export const MAX_DONE_TASKS = 500;

export const STALE_TAB_DAYS = 3;

export type Msg =
  | { type: 'createTask'; name: string }
  | { type: 'switchTask'; taskId: string }
  | { type: 'completeTask'; taskId: string }
  | { type: 'reopenTask'; taskId: string }
  | { type: 'deleteTask'; taskId: string }
  | { type: 'assignTab'; tabId: number; taskId: string; beforeTabId?: number }
  | { type: 'assignAllUnassigned'; taskId: string }
  | { type: 'ungroupTab'; tabId: number }
  | { type: 'focusTab'; tabId: number }
  | { type: 'closeTabs'; tabIds: number[] }
  | { type: 'closeStaleTabs'; taskId: string }
  | { type: 'openLink'; url: string }
  | { type: 'setMemo'; taskId: string; memo: string }
  | { type: 'saveTemplate'; taskId: string }
  | { type: 'updateTemplate'; templateId: string; name: string; urls: string[] }
  | { type: 'deleteTemplate'; templateId: string }
  | { type: 'createTaskFromTemplate'; templateId: string };

export interface MsgResponse {
  ok: boolean;
  error?: string;
}
