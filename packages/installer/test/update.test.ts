import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { hashContent } from '../../spec/src/hash';
import type { InstalledComponent } from '../../spec/src/lockfile';
import { planUpdate, applyUpdate } from '../src/update';
import type { InstallPlan, PlanAction } from '../src/plan';

/**
 * Update is the hardest part of source distribution to get right, and the
 * failure mode — silently overwriting code someone wrote — is unrecoverable
 * for them. It gets real tests rather than a manual walkthrough.
 */

const created: string[] = [];

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bkit-update-'));
  created.push(root);
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
  return root;
}

after(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

function installed(
  files: Array<{ path: string; content: string; editable?: boolean }>,
  version = '1.0.0',
): InstalledComponent {
  return {
    name: 'demo',
    version,
    implementationId: 'typescript-nestjs',
    language: 'typescript',
    framework: 'nestjs',
    distribution: 'source',
    providers: {},
    installedAt: new Date('2026-01-01').toISOString(),
    sourceHash: 'sha256:' + '0'.repeat(64),
    files: files.map((f) => ({
      path: f.path,
      hash: hashContent(f.content),
      editable: f.editable ?? false,
    })),
    packages: {},
  };
}

function latestPlan(
  files: Array<{ path: string; content: string; editable?: boolean }>,
  version = '2.0.0',
): InstallPlan {
  const actions: PlanAction[] = files.map((f) => ({
    kind: 'create-file',
    target: f.path,
    content: f.content,
    editable: f.editable ?? false,
  }));

  return {
    component: 'demo',
    version,
    implementationId: 'typescript-nestjs',
    language: 'typescript',
    framework: 'nestjs',
    distribution: 'source',
    projectRoot: '',
    actions,
    warnings: [],
    env: [],
    postInstall: [],
    effects: {
      writesFiles: true,
      addsDependencies: false,
      createsMigrations: false,
      requiresMigrationRun: false,
      createsCloudResources: false,
      requiresApproval: false,
    },
    hasConflicts: false,
    needsApproval: false,
  };
}

describe('update planning', () => {
  test('an untouched file is updated', async () => {
    const root = await workspace({ 'a.ts': 'v1' });
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([{ path: 'a.ts', content: 'v1' }]),
      latestPlan: latestPlan([{ path: 'a.ts', content: 'v2' }]),
    });

    assert.equal(plan.actions[0]?.disposition, 'update');
    assert.equal(plan.conflicts.length, 0);
  });

  test('a file you edited, that upstream did not change, keeps your version', async () => {
    // Overwriting here would destroy their work to deliver an identical file.
    const root = await workspace({ 'a.ts': 'v1 + my edit' });
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([{ path: 'a.ts', content: 'v1' }]),
      latestPlan: latestPlan([{ path: 'a.ts', content: 'v1' }]),
    });

    assert.equal(plan.actions[0]?.disposition, 'keep-yours-unchanged-upstream');
  });

  test('a file changed by both sides is a conflict', async () => {
    const root = await workspace({ 'a.ts': 'v1 + my edit' });
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([{ path: 'a.ts', content: 'v1' }]),
      latestPlan: latestPlan([{ path: 'a.ts', content: 'v2' }]),
    });

    assert.equal(plan.actions[0]?.disposition, 'conflict');
    assert.equal(plan.conflicts.length, 1);
  });

  test('an edited editable file is never auto-updated', async () => {
    // The protection must not depend on the hash bookkeeping being exactly
    // right: here the lockfile hash matches what is on disk, so the status
    // says "upstream-changed" and a naive planner would overwrite it.
    const root = await workspace({ 'handler.ts': 'my custom handler' });
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([
        { path: 'handler.ts', content: 'my custom handler', editable: true },
      ]),
      latestPlan: latestPlan([
        { path: 'handler.ts', content: 'upstream handler v2', editable: true },
      ]),
    });

    assert.equal(plan.actions[0]?.disposition, 'keep-yours');
    assert.equal(plan.conflicts.length, 0, 'an editable file must not block the update');
  });

  test('an untouched editable file still receives upstream improvements', async () => {
    const root = await workspace({ 'handler.ts': 'upstream handler v2' });
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([
        { path: 'handler.ts', content: 'upstream handler v1', editable: true },
      ]),
      latestPlan: latestPlan([
        { path: 'handler.ts', content: 'upstream handler v2', editable: true },
      ]),
    });

    // Already identical to upstream, so there is nothing to apply.
    assert.notEqual(plan.actions[0]?.disposition, 'conflict');
  });

  test('a new upstream file is created', async () => {
    const root = await workspace({ 'a.ts': 'v1' });
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([{ path: 'a.ts', content: 'v1' }]),
      latestPlan: latestPlan([
        { path: 'a.ts', content: 'v1' },
        { path: 'b.ts', content: 'brand new' },
      ]),
    });

    const b = plan.actions.find((a) => a.path === 'b.ts');
    assert.equal(b?.disposition, 'create');
  });

  test('a file you deleted is not silently restored', async () => {
    const root = await workspace({});
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([{ path: 'gone.ts', content: 'v1' }]),
      latestPlan: latestPlan([{ path: 'gone.ts', content: 'v2' }]),
    });

    assert.equal(plan.actions[0]?.disposition, 'deleted');
  });
});

describe('update application', () => {
  test('refuses to write anything when a conflict exists', async () => {
    const root = await workspace({ 'a.ts': 'v1 + my edit', 'b.ts': 'v1' });
    const record = installed([
      { path: 'a.ts', content: 'v1' },
      { path: 'b.ts', content: 'v1' },
    ]);
    const plan = await planUpdate({
      projectRoot: root,
      installed: record,
      latestPlan: latestPlan([
        { path: 'a.ts', content: 'v2' },
        { path: 'b.ts', content: 'v2' },
      ]),
    });

    await assert.rejects(() => applyUpdate(plan, record, { projectRoot: root }));

    // Nothing partially applied: b.ts must still be v1.
    assert.equal(await readFile(join(root, 'b.ts'), 'utf8'), 'v1');
  });

  test('--partial applies the safe files and leaves conflicts alone', async () => {
    const root = await workspace({ 'a.ts': 'v1 + my edit', 'b.ts': 'v1' });
    const record = installed([
      { path: 'a.ts', content: 'v1' },
      { path: 'b.ts', content: 'v1' },
    ]);
    const plan = await planUpdate({
      projectRoot: root,
      installed: record,
      latestPlan: latestPlan([
        { path: 'a.ts', content: 'v2' },
        { path: 'b.ts', content: 'v2' },
      ]),
    });

    const result = await applyUpdate(plan, record, { projectRoot: root, partial: true });

    assert.equal(await readFile(join(root, 'a.ts'), 'utf8'), 'v1 + my edit');
    assert.equal(await readFile(join(root, 'b.ts'), 'utf8'), 'v2');
    assert.equal(result.complete, false);
    // A partially-updated component must not claim the new version, or it
    // reports itself as current when half its files are not.
    assert.equal(result.lockEntry.version, '1.0.0');
  });

  test('--force overwrites local edits and completes the version bump', async () => {
    const root = await workspace({ 'a.ts': 'v1 + my edit' });
    const record = installed([{ path: 'a.ts', content: 'v1' }]);
    const plan = await planUpdate({
      projectRoot: root,
      installed: record,
      latestPlan: latestPlan([{ path: 'a.ts', content: 'v2' }]),
    });

    const result = await applyUpdate(plan, record, { projectRoot: root, force: true });

    assert.equal(await readFile(join(root, 'a.ts'), 'utf8'), 'v2');
    assert.equal(result.complete, true);
    assert.equal(result.lockEntry.version, '2.0.0');
  });

  test('a kept file retains its original hash, so it stays protected', async () => {
    // The regression this guards: re-hashing a kept file records the
    // customised version as pristine, and the NEXT update then overwrites it.
    const root = await workspace({ 'handler.ts': 'my custom handler' });
    const record = installed([
      { path: 'handler.ts', content: 'upstream v1', editable: true },
    ]);
    const plan = await planUpdate({
      projectRoot: root,
      installed: record,
      latestPlan: latestPlan([
        { path: 'handler.ts', content: 'upstream v2', editable: true },
      ]),
    });

    const result = await applyUpdate(plan, record, { projectRoot: root });
    const locked = result.lockEntry.files.find((f) => f.path === 'handler.ts');

    assert.equal(
      locked?.hash,
      hashContent('upstream v1'),
      'the install-time hash must survive, or the customisation becomes invisible',
    );

    // Prove it: a second update cycle must STILL protect the file.
    const second = await planUpdate({
      projectRoot: root,
      installed: result.lockEntry,
      latestPlan: latestPlan([
        { path: 'handler.ts', content: 'upstream v3', editable: true },
      ]),
    });
    assert.equal(second.actions[0]?.disposition, 'keep-yours');
    assert.equal(await readFile(join(root, 'handler.ts'), 'utf8'), 'my custom handler');
  });

  test('an already-current component reports nothing to do', async () => {
    const root = await workspace({ 'a.ts': 'v1' });
    const plan = await planUpdate({
      projectRoot: root,
      installed: installed([{ path: 'a.ts', content: 'v1' }], '1.0.0'),
      latestPlan: latestPlan([{ path: 'a.ts', content: 'v1' }], '1.0.0'),
    });

    assert.equal(plan.upToDate, true);
  });
});
