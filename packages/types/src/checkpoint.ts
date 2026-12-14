/**
 * A pre-edit snapshot of one file, taken before the agent's `edit`/`write`
 * call executes. `callId` is the tool call it belongs to, which is also what
 * the transcript uses to render that edit's diff.
 */
export interface CheckpointEntry {
  callId: string;
  /** Absolute path that was (or would have been) written. */
  path: string;
  toolName: string;
  createdAt: string;
  /** False when the tool created a new file; reverting deletes it. */
  existed: boolean;
  /** The snapshot was already applied back to disk. */
  reverted: boolean;
  /** The file could not be snapshotted; it cannot be reverted. */
  skipped?: 'too-large' | 'unreadable';
}

export interface CheckpointRevertResult {
  ok: boolean;
  /** The file changed after this edit; `force` is required to overwrite it. */
  conflict?: boolean;
  reverted?: boolean;
  /** Absolute path written or deleted. */
  path?: string;
  error?: 'not-found' | 'snapshot-unavailable' | 'outside-workspace' | 'bad-request';
}

/**
 * One `edit` call's contribution to a file — or one `write` that created a
 * new file (protocol 13, `changes.agent`). The diff is the display format
 * pi's `edit` tool emits (`+12   added`, `-12   removed`, `  12   context`).
 */
export interface AgentEdit {
  callId: string;
  diff: string;
  added: number;
  removed: number;
  firstChangedLine?: number;
  kind?: 'edit' | 'create';
}

/** One file's edits in the current conversation, in call order. */
export interface AgentFileChanges {
  /** Workspace-relative path, as the agent wrote it. */
  path: string;
  /** Absolute path resolved against the workspace root, when it could be. */
  absPath?: string;
  added: number;
  removed: number;
  edits: AgentEdit[];
}
