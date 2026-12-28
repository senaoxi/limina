import type { StepRecord } from './record';

const project = (name: string) => `packages/${name}/tsconfig.json`;
export const tools = 'tsconfig.json';
export const a = project('a');
export const b = project('b');
export const c = project('c');
export const d = project('d');
export const app = 'packages/c/tsconfig.app.json';
export const library = 'packages/c/tsconfig.lib.json';
export const nested = project('c/src/nested');
export const initial = [a, b, c];
export const withTools = [...initial, tools];

// These steps load shared/policy.ts as a Limina config dependency. It can
// remain a governed TypeScript root after that dependency is detached.
export function hasTypedPolicy(id: string) {
  return [
    'typed-enable',
    'typed-edit-loaded',
    'typed-relax',
    'typed-reload',
  ].includes(id);
}

// The root imports Limina itself, and imports the policy module only while
// attached. A read-only Graph process also checks A's project reference.
export function typedCompilation({ lane, mode, id }: StepRecord) {
  if (lane === 'proof') return { projects: [], calls: 0 };
  const isLoaded = hasTypedPolicy(id);
  if (lane === 'graph' && mode === 'disk')
    return id === 'typed-drop-owner'
      ? { projects: [...initial, a], calls: 2 }
      : { projects: [...withTools, a], calls: isLoaded ? 4 : 3 };
  switch (id) {
    case 'hot':
    case 'recovery-hot':
    case 'typed-drop-owner': {
      return { projects: [], calls: 0 };
    }
    case 'relative-cross': {
      return { projects: [a], calls: 1 };
    }
    case 'typed-edit-detached': {
      return { projects: [tools], calls: 0 };
    }
    case 'typed-restore-owner': {
      return { projects: [tools], calls: 1 };
    }
    default: {
      return { projects: withTools, calls: isLoaded ? 3 : 2 };
    }
  }
}
