export type FlowStatus =
  | 'block'
  | 'fail'
  | 'info'
  | 'pass'
  | 'planned'
  | 'skip'
  | 'start'
  | 'warn';

export type FlowTreeNodeStatus =
  | 'blocked'
  | 'failed'
  | 'passed'
  | 'planned'
  | 'running'
  | 'skipped';

export interface FlowRenderStaticLine {
  kind: 'line';
  line: string;
}

export interface FlowRenderFlowLine {
  depth: number;
  elapsedTimeMs?: number;
  kind: 'flow-line';
  message: string;
  status: FlowStatus;
}

export interface FlowRenderTree {
  kind: 'tree';
}

export type FlowRenderHistoryEntry =
  | FlowRenderFlowLine
  | FlowRenderStaticLine
  | FlowRenderTree;

export type FlowFooterPhase =
  | 'finalizing'
  | 'preparing'
  | 'running'
  | 'syncing';

export interface FlowLiveFooter {
  command: string;
  detail?: string;
  phase: FlowFooterPhase;
}

export interface FlowRenderTreeNode {
  isCacheHit?: boolean;
  children: FlowRenderTreeNode[];
  collapseChildrenOnPass?: boolean;
  depth: number;
  elapsedTimeMs?: number;
  message: string;
  status: FlowTreeNodeStatus;
}

export interface FlowRenderSnapshot {
  compactMode?: 'check-flow';
  entries: FlowRenderHistoryEntry[];
  liveFooter?: FlowLiveFooter;
  outroMessage?: string;
  terminalDimensions?: FlowTerminalDimensions;
  treeRoots: FlowRenderTreeNode[];
}

export interface FlowOutputMessage {
  stream?: 'stderr' | 'stdout';
  text: string;
}

export type FlowWritableChunk = string | Uint8Array;

export type FlowRendererProcessMessage =
  | {
      snapshot: FlowRenderSnapshot;
      type: 'close';
    }
  | {
      output: FlowOutputMessage;
      type: 'output';
    }
  | {
      snapshot: FlowRenderSnapshot;
      type: 'resume';
    }
  | {
      type: 'suspend';
    }
  | {
      snapshot: FlowRenderSnapshot;
      type: 'snapshot';
    };

export type FlowRendererParentMessage =
  | {
      type: 'ready';
    }
  | {
      type: 'closed';
    }
  | {
      type: 'suspended';
    }
  | {
      message: string;
      type: 'failed';
    };

export interface FlowTerminalDimensions {
  columns?: number;
  rows?: number;
}
