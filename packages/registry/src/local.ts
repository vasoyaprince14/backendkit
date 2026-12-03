import { readFile, readdir, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest, type ComponentManifest } from '@bkit/spec';

export interface ResolvedComponent {
  manifest: ComponentManifest;
  /** Absolute path to the directory containing component.yaml. */
  root: string;
  source: 'bundled' | 'path' | 'remote';
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Walk a tree collecting every directory that holds a component.yaml. */
async function findManifests(root: string, depth = 0): Promise<string[]> {
  if (depth > 4) return [];
  const found: string[] = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);

  if (entries.some((e) => e.isFile() && e.name === 'component.yaml')) {
    return [root];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
      continue;
    }
    found.push(...(await findManifests(join(root, entry.name), depth + 1)));
  }
  return found;
}

/**
 * A registry backed by a directory of components on disk.
 *
 * This is what the CLI falls back to while no registry service is deployed,
 * and it is also how a team points the CLI at a private internal registry
 * (`--registry ./internal-components`) without us running anything for them.
 */
export class LocalRegistry {
  constructor(
    private readonly root: string,
    private readonly source: ResolvedComponent['source'] = 'path',
  ) {}

  /** The components/ directory shipped inside the CLI package. */
  static bundled(): LocalRegistry {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/local.js -> packages/registry -> packages -> repo root -> components
    const repoRoot = join(here, '..', '..', '..');
    return new LocalRegistry(join(repoRoot, 'components'), 'bundled');
  }

  async list(): Promise<ResolvedComponent[]> {
    if (!(await isDirectory(this.root))) return [];
    const dirs = await findManifests(this.root);
    const components: ResolvedComponent[] = [];
    for (const dir of dirs) {
      const yaml = await readFile(join(dir, 'component.yaml'), 'utf8');
      components.push({
        manifest: parseManifest(yaml, join(dir, 'component.yaml')),
        root: dir,
        source: this.source,
      });
    }
    return components;
  }

  async get(name: string): Promise<ResolvedComponent | null> {
    const all = await this.list();
    return all.find((c) => c.manifest.name === name) ?? null;
  }

  async search(query: string): Promise<ResolvedComponent[]> {
    const all = await this.list();
    const q = query.toLowerCase().trim();
    if (!q) return all;

    const scored = all
      .map((component) => {
        const m = component.manifest;
        const haystacks: Array<[string, number]> = [
          [m.name, 10],
          [m.capabilities.join(' '), 6],
          [m.keywords.join(' '), 5],
          [m.category, 4],
          [m.description, 3],
          [m.contract.concepts.join(' '), 2],
        ];
        let score = 0;
        for (const [text, weight] of haystacks) {
          if (text.toLowerCase().includes(q)) score += weight;
        }
        return { component, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score);

    return scored.map((r) => r.component);
  }
}
