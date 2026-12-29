import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * A disposable schema tree stamped as `bundle`: this branch's source schemas,
 * or a published bundle's. Imports no SDK code, so a test can build the tree
 * and set ADCP_SCHEMA_ROOT in `vi.hoisted`, before @adcp/sdk loads. The tree
 * is removed when the test process exits.
 */
export function stampSchemaTree(bundle: string, sourceDir: string): string {
  const root = mkdtempSync(path.join(tmpdir(), 'adcp-listing-names-'));
  process.once('exit', () => rmSync(root, { recursive: true, force: true }));
  cpSync(path.resolve(sourceDir), root, { recursive: true });
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    if (!file.endsWith('.json')) continue;
    const filename = path.join(root, file);
    writeFileSync(filename, readFileSync(filename, 'utf8').replace(/"\/schemas\/(?:\d[^/"]*\/)?/g, '"/schemas/latest/'));
  }
  const indexPath = path.join(root, 'index.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  writeFileSync(indexPath, JSON.stringify({ ...index, adcp_version: bundle }));
  return root;
}
