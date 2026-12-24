import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WorkspaceSession } from '../daemon/session';
import { createFixturePathResolver } from './helpers/path';

// Drive the OS callbacks deterministically, including a late event on a
// retired handle. Directory enumeration and replacement use the real disk.
type Notify = (event: 'change' | 'rename', name: string | null) => void;
interface Handle {
  notify: Notify;
  fail?: () => void;
}
const handles = new Map<string, Handle>();
const registering = vi.fn<(directory: string) => void>();
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  watch(directory: string, _options: unknown, notify: Notify) {
    registering(directory);
    const handle: Handle = { notify };
    handles.set(directory, handle);
    return {
      close: () => handles.delete(directory),
      once(_event: 'error', fail: () => void) {
        handle.fail = fail;
      },
    };
  },
}));

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-watch-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  mkdirSync(file('project', 'src'), { recursive: true });
  const session = new WorkspaceSession();
  const sourceDirectory = file('project', 'src');
  const source = file('project', 'src', 'index.ts');
  writeFileSync(source, 'export {}');
  onTestFinished(() => {
    session.close();
    rmSync(root, { recursive: true, force: true });
    registering.mockReset();
    expect(handles.size).toBe(0);
  });
  session.observeSources(file('project'), [source]);
  return { file, root, session, sourceDirectory };
}

it('observes the first delayed file and reconciles entries written during registration', () => {
  const { file, session, sourceDirectory } = fixture();
  const empty = file('project', 'src', 'empty');
  const nested = file('project', 'src', 'empty', 'nested');
  mkdirSync(nested, { recursive: true });
  registering.mockImplementation((directory) => {
    if (directory === empty) writeFileSync(path.join(empty, 'early.ts'), '');
  });
  handles.get(sourceDirectory)!.notify('rename', 'empty');
  expect(session.changes.since(0).files).toContain(`${empty}/early.ts`);
  const before = session.changes.version;
  writeFileSync(path.join(nested, 'later.ts'), '');
  handles.get(nested)!.notify('rename', 'later.ts');
  expect(session.changes.since(before).files).toEqual([`${nested}/later.ts`]);
});

it('releases moved descendants and ignores late events after a same-name replacement', () => {
  const { file, session, sourceDirectory } = fixture();
  mkdirSync(file('incoming', 'deep'), { recursive: true });
  writeFileSync(file('incoming', 'deep', 'entry.ts'), '');
  const target = file('project', 'src', 'moved');
  renameSync(file('incoming'), target);
  handles.get(sourceDirectory)!.notify('rename', 'moved');
  expect(session.changes.since(0).files).toContain(`${target}/deep/entry.ts`);
  const retired = handles.get(target)!;
  renameSync(target, file('outgoing'));
  mkdirSync(target);
  handles.get(sourceDirectory)!.notify('rename', 'moved');
  const version = session.changes.version;
  retired.notify('change', 'ghost.ts');
  retired.fail!();
  expect(session.changes.version).toBe(version);
  expect(handles.size).toBe(2);
  handles.get(target)!.notify('change', 'replacement.ts');
  expect(session.changes.since(version).files).toEqual([
    `${target}/replacement.ts`,
  ]);
  rmSync(target, { recursive: true });
  handles.get(sourceDirectory)!.notify('rename', 'moved');
  expect(handles.size).toBe(1);
});

it('does not descend into ignored trees, links or external configuration parents', () => {
  const { file, sourceDirectory, session } = fixture();
  mkdirSync(file('external', 'child'), { recursive: true });
  const external = file('external', 'policy.txt');
  session.observePaths([external]);
  handles.get(file('external'))!.notify('rename', 'child');
  for (const name of ['.git', '.limina', '.tsbuild', 'node_modules']) {
    mkdirSync(file('project', 'src', name));
    handles.get(sourceDirectory)!.notify('rename', name);
  }
  symlinkSync(file('external'), file('project', 'src', 'link'), 'junction');
  handles.get(sourceDirectory)!.notify('rename', 'link');
  expect(handles.size).toBe(2);
  const version = session.changes.version;
  handles.get(file('external'))!.notify('change', 'policy.txt');
  expect(session.changes.since(version).files).toEqual([external]);
});

it('reports incomplete history on missing names or failed registration', () => {
  const { session, sourceDirectory } = fixture();
  handles.get(sourceDirectory)!.notify('rename', null);
  expect(session.changes.since(0).overflow).toBe(true);
  const version = session.changes.version;
  mkdirSync(path.join(sourceDirectory, 'blocked'));
  registering.mockImplementationOnce(() => {
    throw Object.assign(new Error('denied'), { code: 'EACCES' });
  });
  handles.get(sourceDirectory)!.notify('rename', 'blocked');
  expect(session.status().watch).toMatchObject({
    degraded: true,
    directories: 1,
  });
  expect(session.changes.since(version).overflow).toBe(true);
});

it('recovers only after a successful committed watch scan without retriggering the same failure', () => {
  const { session, root, sourceDirectory, file } = fixture();
  session.observeWorkspace(root);
  handles.get(sourceDirectory)!.fail!();
  expect(session.isDegraded).toBe(true);
  const failedVersion = session.changes.version;
  registering.mockImplementation((directory) => {
    if (directory === sourceDirectory)
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
  });
  const scan = () => {
    const draft = session.beginBatch(true);
    session.observeSources(root, [file('project', 'src', 'index.ts')]);
    return draft;
  };
  scan().commit();
  expect(session.isDegraded).toBe(true);
  expect(session.changes.version).toBe(failedVersion);
  registering.mockReset();
  scan().discard();
  expect(session.isDegraded).toBe(true);
  scan().commit();
  expect(session.isDegraded).toBe(false);
  session.observeWorkspace(root);
  expect(session.changes.version).toBe(failedVersion);
  handles.get(sourceDirectory)!.notify('rename', 'new.ts');
  expect(session.changes.since(failedVersion).files).toEqual([
    file('project', 'src', 'new.ts'),
  ]);
});

it('keeps ancestor lookup hints out of membership checks until explicitly subscribed', () => {
  const { file, session } = fixture();
  session.observeWorkspace(file('project'));
  const ancestor = file();
  const base = file('base.json');
  const candidate = file('candidate.ts');
  session.cache.run(() => session.cache.retain('outside', true, 1, [base]));
  session.observeLookups([new Set([candidate])], (value) => value);
  const handle = handles.get(ancestor)!;
  const version = session.changes.version;
  const generation = session.cache.generation;
  writeFileSync(file('report.json'), '{}');
  handle.notify('rename', 'report.json');
  handle.notify('change', 'report.json');
  expect(session.changes.version).toBe(version);
  expect(session.cache.generation).toBe(generation);
  expect(session.watchedDirectories()).toContain(ancestor);
  expect(session.membershipDirectories()).not.toContain(ancestor);
  expect(session.membershipDirectories()).toContain(file('project'));
  writeFileSync(base, '{}');
  handle.notify('rename', 'base.json');
  writeFileSync(candidate, 'export {}');
  handle.notify('rename', 'candidate.ts');
  expect(session.changes.since(version).files).toEqual([base, candidate]);
  session.observePaths([file('active.json')]);
  expect(session.membershipDirectories()).toContain(ancestor);
  handle.notify('change', 'active.json');
  expect(session.changes.since(version).files).toContain(file('active.json'));
});

it('releases only new optional cache watches when a draft is superseded', async () => {
  const { file, session } = fixture();
  const retain = (name: string) =>
    session.cache.retain(name, true, 1, [file(name, 'missing.json')]);
  session.cache.run(() => retain('previous'));
  const draft = session.beginBatch();
  await expect(
    session.cache.runBatch(async () => {
      retain('candidate');
      expect(handles.has(file('candidate'))).toBe(true);
      throw new Error('superseded');
    }),
  ).rejects.toThrow('superseded');
  draft.discard();
  expect(handles.has(file('previous'))).toBe(true);
  expect(handles.has(file('candidate'))).toBe(false);
});

it('reserves explicit input watches when optional directory coverage is exhausted', () => {
  const { file, session, sourceDirectory } = fixture();
  const hints = Array.from({ length: 512 }, (_, index) =>
    file(String(index), 'hint'),
  );
  session.cache.run(() => session.cache.retain('hints', true, 1, hints));
  mkdirSync(path.join(sourceDirectory, 'new'));
  handles.get(sourceDirectory)!.notify('rename', 'new');
  expect(session.status().watch).toMatchObject({
    directories: 512,
    limited: true,
  });
  expect(session.changes.since(0).overflow).toBe(true);
  const input = file('project', 'src', 'new', 'observed.txt');
  session.observePaths([input]);
  const version = session.changes.version;
  handles.get(file('project', 'src', 'new'))!.notify('change', 'observed.txt');
  expect(session.changes.since(version).files).toEqual([input]);
});

it('drops a directory replaced by a link during registration', () => {
  const { file, session, sourceDirectory } = fixture();
  const target = file('project', 'src', 'new');
  mkdirSync(target);
  mkdirSync(file('external'));
  writeFileSync(file('external', 'outside.ts'), '');
  registering.mockImplementationOnce(() => {
    renameSync(target, file('moved'));
    symlinkSync(file('external'), target, 'junction');
  });
  handles.get(sourceDirectory)!.notify('rename', 'new');
  expect(session.changes.since(0)).toMatchObject({
    overflow: true,
    files: [target],
  });
  expect(handles.size).toBe(1);
});

it('retires an observed descendant when its unobserved ancestor becomes a file', () => {
  const { file, session, sourceDirectory } = fixture();
  const parent = file('project', 'src', 'tree');
  const source = file('project', 'src', 'tree', 'deep', 'index.ts');
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(source, '');
  session.observeSources(file('project'), [
    file('project', 'src', 'index.ts'),
    source,
  ]);
  renameSync(parent, file('moved'));
  writeFileSync(parent, '');
  handles.get(sourceDirectory)!.notify('rename', 'tree');
  expect(handles.size).toBe(1);
  expect(session.changes.since(0).overflow).toBe(true);
});

it('stops discovering children when the source subscription changes', () => {
  const { file, session, sourceDirectory } = fixture();
  mkdirSync(file('project', 'src', 'empty'));
  handles.get(sourceDirectory)!.notify('rename', 'empty');
  expect(handles.size).toBe(2);
  session.observeSources(file('project'), []);
  mkdirSync(file('project', 'src', 'later'));
  handles.get(sourceDirectory)?.notify('rename', 'later');
  expect(handles.has(file('project', 'src', 'empty'))).toBe(false);
  expect(handles.has(file('project', 'src', 'later'))).toBe(false);
});

it('recovers dropped removal events when the next graph loses a source directory', () => {
  const { file, session, sourceDirectory } = fixture();
  const keep = file('project', 'src', 'index.ts');
  const added = file('project', 'src', 'tree', 'deep', 'entry.ts');
  mkdirSync(path.dirname(added), { recursive: true });
  writeFileSync(added, '');
  handles.get(sourceDirectory)!.notify('rename', 'tree');
  session.observeSources(file('project'), [keep, added]);
  expect(handles.size).toBe(3);
  const version = session.changes.version;
  rmSync(file('project', 'src', 'tree'), { recursive: true });
  session.observeSources(file('project'), [keep]);
  expect(handles.size).toBe(1);
  expect(session.changes.since(version).overflow).toBe(true);
});

it('filters identical saves without hiding replacements, declaration edits or a second change during analysis', () => {
  const { file, root, session, sourceDirectory } = fixture();
  const source = file('project', 'src', 'index.ts');
  const declaration = file('project', 'src', 'api.d.ts');
  writeFileSync(declaration, 'export {}');
  session.observeSources(root, [source, declaration]);
  const handle = handles.get(sourceDirectory)!;
  const before = session.changes.version;
  writeFileSync(source, 'export {}');
  handle.notify('change', 'index.ts');
  expect(session.changes.version).toBe(before);
  writeFileSync(source, 'export const n = 1');
  handle.notify('change', 'index.ts');
  handle.notify('change', 'index.ts');
  expect(session.changes.version).toBe(before + 1);
  expect(session.batchChanges(before).contentOnly).toBe(true);
  writeFileSync(source, 'export {}');
  handle.notify('change', 'index.ts');
  expect(session.changes.version).toBe(before + 2);
  handle.notify('change', 'api.d.ts');
  expect(session.batchChanges(before).contentOnly).toBe(false);
  const replaced = session.changes.version;
  writeFileSync(file('other.ts'), 'export {}');
  renameSync(file('other.ts'), source);
  handle.notify('rename', 'index.ts');
  expect(session.batchChanges(replaced)).toMatchObject({
    files: [source],
    contentOnly: false,
  });
});

it('subscribes to empty workspace descendants without synthesizing edits and switches config closures only on commit', () => {
  const { file, root, session } = fixture();
  const nested = file('packages', 'empty', 'src');
  mkdirSync(nested, { recursive: true });
  const base = file('base.json');
  const old = file('project', 'tsconfig.json');
  const next = file('packages', 'empty', 'tsconfig.json');
  session.observeExtendedConfigs(old, [base]);
  session.observeWorkspace(root);
  expect(session.changes.version).toBe(0);
  const draft = session.beginBatch();
  session.observeExtendedConfigs(next, [base]);
  expect(session.getExtendedDependents(base)).toEqual([old]);
  draft.discard();
  expect(session.getExtendedDependents(base)).toEqual([old]);
  const accepted = session.beginBatch();
  session.observeExtendedConfigs(next, [base]);
  accepted.commit();
  expect(session.getExtendedDependents(base)).toEqual([next]);
  const source = file('packages', 'empty', 'src', 'first.ts');
  writeFileSync(source, 'export {}');
  handles.get(nested)!.notify('rename', 'first.ts');
  expect(session.batchChanges(0)).toMatchObject({
    files: [source],
    contentOnly: false,
  });
});

it('discovers a new config under an unwatched directory once and then accepts a stable baseline', () => {
  const { file, root, session } = fixture();
  const empty = file('empty');
  mkdirSync(empty);
  session.cache.run(() =>
    session.cache.retain(
      'fill',
      true,
      1,
      Array.from({ length: 512 }, (_, index) => file(String(index), 'hint')),
    ),
  );
  session.observeWorkspace(root);
  expect(handles.has(empty)).toBe(false);
  expect(session.discoveryChanged()).toBe(false);
  const version = session.changes.version;
  writeFileSync(file('empty', 'tsconfig.json'), '{}');
  session.observeWorkspace(root);
  expect(session.batchChanges(version).overflow).toBe(true);
  const draft = session.beginBatch(true);
  session.observeSources(root, [file('empty', 'tsconfig.json')]);
  draft.commit();
  expect(handles.has(empty)).toBe(true);
  expect(session.discoveryChanged()).toBe(false);
  const stable = session.changes.version;
  session.observeWorkspace(root);
  expect(session.changes.version).toBe(stable);
});

it('subscribes to non-source lookup paths only for the committed and active draft configurations', () => {
  const { file, root, session, sourceDirectory } = fixture();
  session.observeWorkspace(root);
  const handle = handles.get(sourceDirectory)!;
  const candidate = file('project', 'src', 'component.custom');
  const key = (name: string) => name;
  const version = session.changes.version;
  const draft = session.beginBatch();
  session.observeLookups([new Set([candidate])], key);
  draft.discard();
  handle.notify('change', 'component.custom');
  expect(session.changes.version).toBe(version);
  const next = session.beginBatch();
  session.observeLookups([new Set([candidate])], key);
  next.commit();
  handle.notify('change', 'component.custom');
  expect(session.batchChanges(version)).toMatchObject({
    files: [candidate],
    contentOnly: false,
  });
  session.beginBatch().commit();
  handle.notify('change', 'component.custom');
  expect(session.changes.version).toBe(version + 1);
});
