import { workflowMode } from '#utils/workflow-mode';
import {
  isAnalysisRecord,
  isPagedAnalysisTable,
  readAnalysisRecord,
} from './analysis-record-origin';
import type { AnalysisSnapshot, ModuleProjectionRecord } from './contracts';
import { hasStoredNativeBindings } from './snapshot-schema';

type Table = AnalysisSnapshot['moduleProjections'];
interface Binding {
  table: Table;
  previous: AnalysisSnapshot;
  id: string;
  sourceConfig: string;
}
const bindings = new WeakMap<() => ModuleProjectionRecord, Binding>();

function bindingOf(table: Table, id: string): Binding | undefined {
  const get = Object.getOwnPropertyDescriptor(table, id)?.get;
  const binding = get && bindings.get(get);
  return binding?.table === table && binding.id === id ? binding : undefined;
}

function bind(binding: Binding): void {
  const { table, previous, id } = binding;
  const get = () => previous.moduleProjections[id]!;
  bindings.set(get, binding);
  Object.defineProperty(table, id, {
    enumerable: true,
    configurable: true,
    get,
    set(value: ModuleProjectionRecord) {
      Object.defineProperty(table, id, { value, writable: true });
    },
  });
}

export function retainModuleProjection(
  table: Table,
  previous: AnalysisSnapshot | undefined,
  id: string,
  record: ModuleProjectionRecord,
): void {
  if (
    previous !== undefined &&
    workflowMode() === 'active' &&
    hasStoredNativeBindings(previous) &&
    isPagedAnalysisTable(previous.moduleProjections) &&
    isAnalysisRecord(previous.moduleProjections, id, record)
  ) {
    if (bindingOf(table, id)?.previous === previous) return;
    if (!Object.hasOwn(table, id)) {
      bind({ table, previous, id, sourceConfig: record.sourceConfig });
      return;
    }
  }
  table[id] = record;
}

export function readModuleProjection(
  table: Table,
  id: string,
): ModuleProjectionRecord | undefined {
  const binding = bindingOf(table, id);
  return binding === undefined
    ? table[id]
    : readAnalysisRecord(binding.previous.moduleProjections, id);
}

export function moduleProjectionScope(table: Table, id: string): string {
  return bindingOf(table, id)?.sourceConfig ?? table[id]!.sourceConfig;
}
