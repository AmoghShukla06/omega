// Validate declared Node entry points and set their executable mode before packaging.
import { chmod, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export const NODE_BIN_SHEBANG = '#!/usr/bin/env node\n';

export async function preparePackageBins({ packageRoot, manifest, distDir }) {
  const bins = typeof manifest.bin === 'string' ? { [manifest.name]: manifest.bin } : manifest.bin ?? {};
  for (const [name, relative] of Object.entries(bins)) {
    const target = path.resolve(packageRoot, relative);
    if (!target.startsWith(`${path.resolve(packageRoot)}${path.sep}`)) throw new Error(`${name}: bin escapes package`);
    const dist = path.join(packageRoot, 'dist');
    const file = distDir && target.startsWith(`${dist}${path.sep}`) ? path.join(distDir, path.relative(dist, target)) : target;
    const allowed = await realpath(distDir && target.startsWith(`${dist}${path.sep}`) ? distDir : packageRoot);
    if (!(await realpath(file)).startsWith(`${allowed}${path.sep}`)) throw new Error(`${name}: bin symlink escapes package`);
    const content = await readFile(file, 'utf8');
    if (!content.startsWith(NODE_BIN_SHEBANG)) {
      throw new Error(`${name}: declared bin needs #!/usr/bin/env node as its first line`);
    }
    await chmod(file, 0o755);
  }
}
