import type { FlowProcessRenderer } from '../process-renderer';
import type {
  FlowLiveFooter,
  FlowRenderHistoryEntry,
  FlowStatus,
  FlowTreeNodeStatus,
} from '../render-model';
import type { FlowWriteStream, TerminalFrameTracker } from '../terminal-frame';
import type { FlowTimeInterval, FlowTreeNodeInternal } from '../tree-state';

export interface ClackLogAdapter {
  error: (message: string) => void;
  info: (message: string) => void;
  step: (message: string) => void;
  success: (message: string) => void;
  warn: (message: string) => void;
}

export interface ClackAdapter {
  intro: (message: string) => void;
  log: ClackLogAdapter;
  outro: (message: string) => void;
}

export interface FlowOutput {
  write: (message: string) => void;
}

export type FlowRenderer = Pick<
  FlowProcessRenderer,
  | 'active'
  | 'ready'
  | 'close'
  | 'sendSnapshot'
  | 'suspend'
  | 'resume'
  | 'writeOutput'
>;

export interface LiminaFlowReporterOptions {
  clack?: ClackAdapter;
  env?: NodeJS.ProcessEnv;
  forceTty?: boolean;
  output?: FlowOutput;
  reservedTopRows?: number;
  renderer?: 'auto' | 'inline' | 'process' | FlowRenderer;
  stderr?: FlowWriteStream;
  stdout?: FlowWriteStream;
}

export interface LiminaFlowMessageOptions {
  isCacheHit?: boolean;
  collapseChildrenOnPass?: boolean;
  collapseOnSuccess?: boolean;
  depth?: number;
  elapsedTimeMs?: number | null;
  persistInteractive?: boolean;
  position?: 'end' | 'start';
}

export interface LiminaFlowFailureOptions extends LiminaFlowMessageOptions {
  error?: unknown;
}

export interface LiminaFlowTask {
  fail: (message?: string, options?: LiminaFlowFailureOptions) => void;
  info: (message: string, options?: LiminaFlowMessageOptions) => void;
  pause: () => Promise<void>;
  pass: (message?: string, options?: LiminaFlowMessageOptions) => void;
  resume: () => void;
  skip: (message?: string, options?: LiminaFlowMessageOptions) => void;
  warn: (message: string, options?: LiminaFlowMessageOptions) => void;
}

export interface LiminaFlowTreeNode {
  block: (message?: string, options?: LiminaFlowMessageOptions) => void;
  child: (
    message: string,
    options?: LiminaFlowMessageOptions,
  ) => LiminaFlowTreeNode;
  children: (
    messages: readonly string[],
    options?: LiminaFlowMessageOptions,
  ) => LiminaFlowTreeNode[];
  fail: (message?: string, options?: LiminaFlowFailureOptions) => void;
  getElapsedOutsideChildren: (runner: FlowTimeInterval) => number | undefined;
  readonly interactive?: boolean;
  pass: (message?: string, options?: LiminaFlowMessageOptions) => void;
  resetChildren?: () => void;
  skip: (message?: string, options?: LiminaFlowMessageOptions) => void;
  start: (message?: string, options?: LiminaFlowMessageOptions) => void;
}

export interface LiminaFlowOutputOptions {
  stream?: 'stderr' | 'stdout';
}

export interface InteractiveHistoryReference {
  collection: 'history';
  index: number;
}

export interface InteractiveTransientReference {
  collection: 'transient';
  id: number;
}

export type InteractiveEntryReference =
  | InteractiveHistoryReference
  | InteractiveTransientReference;

export interface ProcessTransientHistoryEntry {
  entry: FlowRenderHistoryEntry;
  id: number;
  taskId?: number;
}

export interface FlowReporterState {
  clack: ClackAdapter;
  env: NodeJS.ProcessEnv;
  hasInteractiveTree: boolean;
  hasSentProcessSnapshot: boolean;
  inlineResizeTimer: NodeJS.Timeout | undefined;
  interactive: boolean;
  interactiveHistory: FlowRenderHistoryEntry[];
  liveFooter: FlowLiveFooter | undefined;
  nextProcessTransientEntryId: number;
  nextProcessTransientTaskId: number;
  outroMessage: string | undefined;
  output: FlowOutput;
  processRenderer: FlowRenderer | undefined;
  processSnapshotDirty: boolean;
  processSnapshotTimer: NodeJS.Timeout | undefined;
  processTransientHistory: ProcessTransientHistoryEntry[];
  reservedTopRows: number;
  restoreResizeListener: (() => void) | undefined;
  restoreWriteStreams: (() => void) | undefined;
  spinnerFrameIndex: number;
  spinnerTimer: NodeJS.Timeout | undefined;
  statusOnly: boolean;
  stderr: FlowWriteStream | undefined;
  stdout: FlowWriteStream | undefined;
  terminalFrame: TerminalFrameTracker;
  trackedTaskCount: number;
  tracksProcessWrites: boolean;
  treeRoots: FlowTreeNodeInternal[];
}

export interface FlowEmitMeta {
  redrawHistory?: boolean;
  persistInteractive?: boolean;
  transientTaskId?: number;
}

export interface FlowEmitInput {
  meta?: FlowEmitMeta;
  options: LiminaFlowMessageOptions;
  rawMessage: string;
  status: FlowStatus;
}

export interface FlowTreeFinishInput {
  message: string | undefined;
  node: FlowTreeNodeInternal;
  options: LiminaFlowFailureOptions | LiminaFlowMessageOptions | undefined;
  status: Exclude<FlowTreeNodeStatus, 'planned' | 'running'>;
}
