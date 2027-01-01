export type ImportRecordKind =
  | 'static'
  | 'module-augmentation'
  | 'export'
  | 'export-type'
  | 'dynamic'
  | 'import-type'
  | 'commonjs'
  | 'require-resolve'
  | 'import-equals'
  | 'jsdoc-import'
  | 'triple-slash-path'
  | 'triple-slash-types'
  | 'jsx-import-source'
  | 'environment-pragma'
  | 'vue-script-src'
  | 'vue-generic-type';

export type ImportDomain =
  | 'typescript'
  | 'vue-script'
  | 'vue-script-attribute'
  | 'vue-generic-attribute'
  | 'astro-frontmatter'
  | 'astro-client-script';

export interface ImportLocator {
  occurrence: number;
  sourceEnd: number;
  sourceStart: number;
}

export interface ImportRecord {
  /**
  Inventory identity, independent of an optional source-character mapping.
  */
  compilerRequest?: {
    readonly contextConfig: string;
    readonly fileName: string;
    readonly role: 'import' | 'augmentation';
    readonly mode: number | undefined;
    readonly occurrence: number;
    readonly start: number;
    readonly end: number;
  };
  configurationSource?: {
    configPath: string;
    option: 'jsxImportSource' | 'importHelpers';
    resolutionMode: number | undefined;
  };
  domain: ImportDomain;
  filePath: string;
  kind: ImportRecordKind;
  line: number;
  locator: ImportLocator;
  specifier: string;
}

export interface CollectedImportRecord extends ImportRecord {
  pos: number;
}

const TYPE_ONLY_IMPORT_RECORD_KINDS: ReadonlySet<ImportRecordKind> = new Set([
  'import-type',
  'export-type',
  'vue-generic-type',
]);

export function isTypeOnlyImportRecord(
  record: Pick<ImportRecord, 'kind'>,
): boolean {
  return TYPE_ONLY_IMPORT_RECORD_KINDS.has(record.kind);
}

export function freezeOwnedImportRecord(record: ImportRecord): ImportRecord {
  Object.freeze(record.compilerRequest);
  Object.freeze(record.configurationSource);
  Object.freeze(record.locator);
  return Object.freeze(record);
}

export function finalizeImportRecords(
  records: CollectedImportRecord[],
): ImportRecord[] {
  if (records.length === 0) return [];
  const occurrenceByIdentity = new Map<string, number>();
  // Array#sort is guaranteed stable since ES2019, preserving emission order on equal positions.
  const sorted = [...records].sort((left, right) => left.pos - right.pos);
  const finalized: ImportRecord[] = [];
  for (const record of sorted) {
    const identity = `${record.kind}\0${record.specifier}`;
    const occurrence = occurrenceByIdentity.get(identity) ?? 0;
    occurrenceByIdentity.set(identity, occurrence + 1);
    finalized.push({
      domain: record.domain,
      filePath: record.filePath,
      kind: record.kind,
      line: record.line,
      locator: {
        ...record.locator,
        occurrence,
      },
      specifier: record.specifier,
    });
  }
  return finalized;
}

export function buildLineStarts(sourceText: string): number[] {
  const starts = [0];
  if (!sourceText.includes('\r')) {
    let index = sourceText.indexOf('\n');
    while (index !== -1) {
      starts.push(index + 1);
      index = sourceText.indexOf('\n', index + 1);
    }
    return starts;
  }
  const length = sourceText.length;
  for (let index = 0; index < length; index += 1) {
    const code = sourceText.codePointAt(index);
    if (code === 10) {
      starts.push(index + 1);
    } else if (code === 13) {
      if (sourceText.codePointAt(index + 1) === 10) index += 1;
      starts.push(index + 1);
    }
  }
  return starts;
}

export function createLineStartsGetter(
  sourceText: string,
): () => readonly number[] {
  let starts: number[] | undefined;
  return () => (starts ??= buildLineStarts(sourceText));
}

export function getLine(lineStarts: readonly number[], pos: number): number {
  let low = 0;
  let high = lineStarts.length - 1;

  while (low < high) {
    const mid = (low + high + 1) >> 1;

    if (lineStarts[mid] <= pos) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  return low + 1;
}

export function createImportRecord(options: {
  domain?: ImportDomain;
  end?: number;
  filePath: string;
  kind: ImportRecordKind;
  lineOffset: number;
  lineStarts: readonly number[];
  pos: number;
  sourceOffset: number;
  specifier: string;
}): CollectedImportRecord {
  return {
    domain: options.domain ?? 'typescript',
    filePath: options.filePath,
    kind: options.kind,
    line: options.lineOffset + getLine(options.lineStarts, options.pos),
    locator: {
      occurrence: 0,
      sourceEnd:
        options.sourceOffset +
        (options.end ?? options.pos + options.specifier.length),
      sourceStart: options.sourceOffset + options.pos,
    },
    pos: options.sourceOffset + options.pos,
    specifier: options.specifier,
  };
}
