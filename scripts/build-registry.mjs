#!/usr/bin/env node
/**
 * Build a static registry index from `components/`.
 *
 * This is the precursor to a hosted registry service: a single JSON file that
 * can be served from object storage or a CDN with no backend at all. The CLI
 * falls back to reading `components/` directly today, so this exists to make
 * the hosted path a deployment detail rather than a rewrite.
 *
 * Deliberately does NOT bundle component source. The index carries metadata
 * for search and compatibility; artifacts stay in git or object storage, where
 * they can be hashed and served immutably.
 */
import { readdir, readFile, writeFile, stat, mkdir } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMPONENTS_DIR = join(REPO_ROOT, 'components');
const OUTPUT = join(REPO_ROOT, 'registry', 'index.json');

/** Walk for directories containing a component.yaml. */
async function findComponentDirs(root, depth = 0) {
  if (depth > 4) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);

  if (entries.some((e) => e.isFile() && e.name === 'component.yaml')) return [root];

  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
      continue;
    }
    found.push(...(await findComponentDirs(join(root, entry.name), depth + 1)));
  }
  return found;
}

/** Hash every file under a directory, so an artifact's identity is verifiable. */
async function hashTree(root) {
  const files = [];

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        await walk(full);
      } else if (entry.isFile()) {
        const content = await readFile(full, 'utf8');
        files.push({
          path: relative(root, full),
          // Line endings normalised, matching @bkit/spec's hashContent, so a
          // CRLF checkout does not produce a different artifact hash.
          hash: createHash('sha256')
            .update(content.replace(/\r\n/g, '\n'), 'utf8')
            .digest('hex'),
        });
      }
    }
  }

  await walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));

  const material = files.map((f) => `${f.path}:${f.hash}`).join('\n');
  return {
    fileCount: files.length,
    treeHash: 'sha256:' + createHash('sha256').update(material, 'utf8').digest('hex'),
  };
}

async function main() {
  const dirs = await findComponentDirs(COMPONENTS_DIR);

  if (dirs.length === 0) {
    process.stderr.write(`no components found under ${COMPONENTS_DIR}\n`);
    process.exit(1);
  }

  // Import the built spec package so the index is produced by the same parser
  // the CLI validates with. If they ever drift, this fails loudly here rather
  // than serving an index the CLI cannot read.
  let parseManifest;
  try {
    ({ parseManifest } = await import('../packages/spec/dist/index.js'));
  } catch {
    process.stderr.write('run `npm run build` first — @bkit/spec is not built\n');
    process.exit(1);
  }

  const components = [];
  const errors = [];

  for (const dir of dirs) {
    const manifestPath = join(dir, 'component.yaml');
    try {
      const manifest = parseManifest(await readFile(manifestPath, 'utf8'), manifestPath);
      const { fileCount, treeHash } = await hashTree(dir);

      components.push({
        name: manifest.name,
        version: manifest.version,
        type: manifest.type,
        category: manifest.category,
        description: manifest.description,
        keywords: manifest.keywords,
        capabilities: manifest.capabilities,
        license: manifest.license,
        dependsOn: manifest.dependsOn,
        integratesWith: manifest.integratesWith,
        invariantCount: manifest.contract.invariants.length,
        invariants: manifest.contract.invariants.map((i) => i.id),
        implementations: manifest.implementations.map((impl) => ({
          id: impl.id,
          language: impl.language,
          framework: impl.framework,
          frameworkRange: impl.frameworkRange,
          distribution: impl.distribution,
          status: impl.status,
          providers: impl.providers,
          unitTests: impl.verification.unitTests,
          integrationTests: impl.verification.integrationTests,
        })),
        source: {
          path: relative(REPO_ROOT, dir),
          fileCount,
          // Immutable identity. A published version whose treeHash changes has
          // been tampered with or republished, and either is a problem.
          treeHash,
        },
      });
    } catch (error) {
      errors.push(`${relative(REPO_ROOT, manifestPath)}: ${error.message}`);
    }
  }

  if (errors.length > 0) {
    process.stderr.write(`refusing to build an index with invalid manifests:\n`);
    for (const message of errors) process.stderr.write(`  ${message}\n`);
    process.exit(1);
  }

  components.sort((a, b) => a.name.localeCompare(b.name));

  const index = {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    componentCount: components.length,
    languages: [
      ...new Set(components.flatMap((c) => c.implementations.map((i) => i.language))),
    ].sort(),
    components,
  };

  // The output directory is not tracked by git (index.json is generated and
  // gitignored, and git does not track empty directories), so a fresh clone
  // has no registry/ at all.
  await mkdir(dirname(OUTPUT), { recursive: true });
  await writeFile(OUTPUT, JSON.stringify(index, null, 2) + '\n', 'utf8');

  const size = (await stat(OUTPUT)).size;
  process.stdout.write(
    `registry/index.json: ${components.length} components, ` +
      `${index.languages.join('/')}, ${(size / 1024).toFixed(1)} KB\n`,
  );
  for (const component of components) {
    process.stdout.write(
      `  ${component.name}@${component.version}  ` +
        `${component.implementations.length} impl, ` +
        `${component.invariantCount} invariants, ` +
        `${component.source.treeHash.slice(0, 19)}\n`,
    );
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exit(1);
});
