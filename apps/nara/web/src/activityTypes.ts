import type { StartedTask } from './startedTaskReceipt';
import type { ToolStepInput } from './toolStepInput';

export type ActivityCategory = 'command' | 'search' | 'read' | 'edit' | 'thinking' | 'other';

export type ActivityVerbKey =
  | 'ran'
  | 'search'
  | 'grep'
  | 'glob'
  | 'read'
  | 'fetched'
  | 'listed'
  | 'edited'
  | 'wrote'
  | 'thinking'
  | 'thought'
  | 'tool'
  | 'result'
  | 'error'
  | 'failedAttempt';

export interface ActivityStep {
  id: string;
  category: ActivityCategory;
  verb: string;
  verbKey?: ActivityVerbKey;
  target: string;
  targetFileCount?: number;
  monoTarget: boolean;
  filePath?: string;
  changedFiles?: readonly string[];
  sourceKey?: string;
  toolUseId?: string;
  inputText?: string;
  toolInput?: ToolStepInput;
  outputText?: string;
  failedImageId?: string;
  isError?: boolean;
  backgroundFailure?: { exitCode?: string };
  running?: boolean;
  startedTask?: StartedTask;
  ghostCardIds?: readonly string[];
}
