export class OutputTargetError extends Error {}

export type OutputTargetSelection =
  | { kind: 'problem'; problem: string }
  | {
      kind: 'selected';
      checkerName: string;
      sourceConfigPaths: ReadonlySet<string>;
    };
