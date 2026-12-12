import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isModuleNamespaceObject } from 'node:util/types';
import type ts from 'typescript';

// Skip Node's ESM interop scan for the CommonJS compiler. Startup loaders must
// still see the full import, and the import condition selects the peer entry.
function loadCommonJSCompiler(): typeof ts | undefined {
  if (
    process.execArgv.length > 0 ||
    process.env.NODE_OPTIONS ||
    process.versions.pnp
  )
    return undefined;
  const entry = fileURLToPath(import.meta.resolve('typescript'));
  try {
    const compiler: typeof ts = createRequire(import.meta.url)(entry);
    return isModuleNamespaceObject(compiler) ? undefined : compiler;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException | null)?.code !==
      'ERR_REQUIRE_ASYNC_MODULE'
    )
      throw error;
    return undefined;
  }
}

const typescript: typeof ts =
  loadCommonJSCompiler() ?? (await import('typescript')).default;
export default typescript;
