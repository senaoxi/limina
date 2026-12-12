import { readFileSync } from 'node:fs';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';

export function createFixtureToolchain(requireFromTest: NodeJS.Require) {
  function resolveInstalledPackageRoot(options: {
    installedName: string;
    packageName: string;
  }): string {
    const readPackageName = (manifestPath: string): string | undefined => {
      try {
        return (
          JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string }
        ).name;
      } catch {
        return undefined;
      }
    };
    try {
      const manifestPath = requireFromTest.resolve(
        `${options.installedName}/package.json`,
      );
      if (readPackageName(manifestPath) === options.packageName) {
        return path.dirname(manifestPath);
      }
    } catch {
      // Packages may intentionally hide package.json behind exports.
    }
    let directory = path.dirname(
      requireFromTest.resolve(options.installedName),
    );
    while (true) {
      if (
        readPackageName(path.join(directory, 'package.json')) ===
        options.packageName
      )
        return directory;
      const parent = path.dirname(directory);
      if (parent === directory) {
        throw new Error(
          `Unable to find the ${options.packageName} package root for ${options.installedName}.`,
        );
      }
      directory = parent;
    }
  }

  async function linkInstalledPackage(options: {
    installedName: string;
    packageName: string;
    rootDir: string;
  }): Promise<void> {
    const packageRoot = resolveInstalledPackageRoot(options);
    const segments = options.packageName.split('/');
    const packageBaseName = segments.pop()!;
    const nodeModulesDirectory = path.join(
      options.rootDir,
      'node_modules',
      ...segments,
    );
    await mkdir(nodeModulesDirectory, { recursive: true });
    await symlink(
      packageRoot,
      path.join(nodeModulesDirectory, packageBaseName),
      'junction',
    );
  }

  async function linkAstroToolchain(rootDirectory: string): Promise<void> {
    await Promise.all(
      ['@astrojs/check', 'astro', 'typescript'].map((packageName) =>
        linkInstalledPackage({
          installedName: packageName,
          packageName,
          rootDir: rootDirectory,
        }),
      ),
    );
  }

  async function linkVueToolchain(rootDirectory: string): Promise<void> {
    const vueTscPackagePath = requireFromTest.resolve('vue-tsc/package.json');
    const nodeModulesDirectory = path.join(rootDirectory, 'node_modules');

    await mkdir(nodeModulesDirectory, { recursive: true });
    await symlink(
      path.dirname(vueTscPackagePath),
      path.join(nodeModulesDirectory, 'vue-tsc'),
      'junction',
    );
  }

  return {
    linkAstroToolchain,
    linkInstalledPackage,
    linkVueToolchain,
    resolveInstalledPackageRoot,
  };
}
