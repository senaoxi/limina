import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export async function createTemporaryDirectory(
  prefix: string,
): Promise<string> {
  const temporary = await mkdtemp(path.join(tmpdir(), prefix));
  return realpath(temporary);
}

// A stopped daemon may still hold the working directory on Windows until
// its final socket and watchers close. Surface persistent cleanup failures.
export async function removeTemporaryDirectory(
  directory: string,
): Promise<void> {
  await rm(directory, {
    force: true,
    maxRetries: 5,
    recursive: true,
    retryDelay: 100,
  });
}

export async function withTemporaryDirectory<T>(
  prefix: string,
  run: (rootDirectory: string) => Promise<T>,
): Promise<T> {
  const rootDirectory = await createTemporaryDirectory(prefix);
  try {
    return await run(rootDirectory);
  } finally {
    await removeTemporaryDirectory(rootDirectory);
  }
}

export async function writeText(
  filePath: string,
  text: string | Buffer,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

export function createFixtureWriter(rootDirectory: string) {
  return async (
    relativePath: string,
    text: string | Buffer,
  ): Promise<string> => {
    const filePath = path.join(rootDirectory, relativePath);
    await writeText(filePath, text);
    return filePath;
  };
}

export async function writeFiles(
  rootDirectory: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [relativePath, text] of Object.entries(files)) {
    await writeText(path.join(rootDirectory, relativePath), text);
  }
}

export function stringifyConfig(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function isFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
