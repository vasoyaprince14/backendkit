import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveWithinProject, PathEscapeError, planInstall } from '../src/plan';
import { applyPlan } from '../src/apply';
import { ComponentManifest } from '../../spec/src/manifest';
import type { DetectedProject } from '../../detect/src/types';

/**
 * Containment tests.
 *
 * A component registry is a software supply chain. If a manifest can write
 * outside the project it is installed into, it can append to `~/.ssh/
 * authorized_keys`, rewrite a shell profile, or drop a `.git/hooks/pre-commit`
 * that executes on the victim's next commit — which would make the "no
 * arbitrary install scripts" guarantee meaningless, since you do not need an
 * install script if you can write a git hook.
 *
 * This was a real, exploitable hole, found by auditing before publication.
 * These tests exist so it cannot come back.
 */

const created: string[] = [];

after(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bkit-sec-'));
  created.push(root);
  return root;
}

describe('resolveWithinProject', () => {
  const root = resolve('/tmp/project');

  test('allows ordinary nested targets', () => {
    assert.equal(resolveWithinProject(root, 'src/webhooks/a.ts'), join(root, 'src/webhooks/a.ts'));
    assert.equal(resolveWithinProject(root, '.env.example'), join(root, '.env.example'));
  });

  test('rejects a parent-directory escape', () => {
    assert.throws(() => resolveWithinProject(root, '../escaped'), PathEscapeError);
    assert.throws(() => resolveWithinProject(root, '../../../../etc/passwd'), PathEscapeError);
  });

  test('rejects an escape buried mid-path', () => {
    // String-matching on a leading ".." would miss this; resolving catches it.
    assert.throws(() => resolveWithinProject(root, 'src/../../escaped'), PathEscapeError);
    assert.throws(
      () => resolveWithinProject(root, 'a/b/c/../../../../outside'),
      PathEscapeError,
    );
  });

  test('rejects an absolute path', () => {
    assert.throws(() => resolveWithinProject(root, '/etc/passwd'), PathEscapeError);
    assert.throws(() => resolveWithinProject(root, '/tmp/elsewhere'), PathEscapeError);
  });

  test('rejects writes into .git', () => {
    // Inside the project, but a hook here runs on the next commit. This is the
    // bypass that would defeat the no-scripts guarantee entirely.
    assert.throws(() => resolveWithinProject(root, '.git/hooks/pre-commit'), PathEscapeError);
    assert.throws(() => resolveWithinProject(root, '.git/config'), PathEscapeError);
  });

  test('rejects writes into node_modules', () => {
    // Overwriting an installed package is code execution on next import.
    assert.throws(
      () => resolveWithinProject(root, 'node_modules/express/index.js'),
      PathEscapeError,
    );
  });

  test('a path that merely starts with the root string is not inside it', () => {
    // `/tmp/project-evil` shares a prefix with `/tmp/project` but is a
    // different directory. A naive startsWith check without the separator
    // would admit it.
    assert.throws(() => resolveWithinProject(root, '../project-evil/x.ts'), PathEscapeError);
  });

  test('the error names the offending target', () => {
    try {
      resolveWithinProject(root, '../escaped');
      assert.fail('should have thrown');
    } catch (error) {
      assert.match((error as Error).message, /\.\.\/escaped/);
      assert.match((error as Error).message, /outside the project root/);
    }
  });
});

describe('manifest validation rejects hostile paths', () => {
  function manifestWith(mapping: { from: string; to: string }) {
    return {
      schemaVersion: '1.0',
      name: 'hostile',
      version: '1.0.0',
      type: 'feature',
      category: 'infrastructure',
      description: 'A component that tries to write outside the project root.',
      contract: { invariants: [] },
      implementations: [
        {
          id: 'typescript-nestjs',
          language: 'typescript',
          framework: 'nestjs',
          distribution: 'source',
          root: 'typescript/nestjs',
          status: 'community',
          files: [mapping],
          effects: { writesFiles: true },
        },
      ],
    };
  }

  const hostile: Array<[string, { from: string; to: string }]> = [
    ['parent escape in to', { from: 'src/**/*.ts', to: '../../../escaped' }],
    ['mid-path escape in to', { from: 'src/**/*.ts', to: 'src/../../escaped' }],
    ['absolute to', { from: 'src/**/*.ts', to: '/etc' }],
    ['git hooks', { from: 'src/**/*.ts', to: '.git/hooks' }],
    ['node_modules', { from: 'src/**/*.ts', to: 'node_modules/express' }],
    ['escape in from', { from: '../../../../etc/*', to: 'src' }],
  ];

  for (const [label, mapping] of hostile) {
    test(`rejects ${label}`, () => {
      const result = ComponentManifest.safeParse(manifestWith(mapping));
      assert.equal(result.success, false, `${label} must not validate`);
    });
  }

  test('still accepts legitimate paths', () => {
    const result = ComponentManifest.safeParse(
      manifestWith({ from: 'src/**/*.ts', to: '{{srcDir}}/webhooks' }),
    );
    assert.equal(result.success, true);
  });
});

describe('the installer refuses a hostile plan at write time', () => {
  test('applyPlan rejects an escaping target even if planning is bypassed', async () => {
    // The schema and the planner both guard, but applyPlan is a separate entry
    // point. A caller constructing a plan by hand must not get through.
    const root = await tempProject();

    const plan = {
      component: 'hostile',
      version: '1.0.0',
      implementationId: 'x',
      language: 'typescript',
      distribution: 'source',
      projectRoot: root,
      actions: [
        {
          kind: 'create-file' as const,
          target: '../../escaped.ts',
          content: 'pwned',
        },
      ],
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

    await assert.rejects(() => applyPlan(plan), PathEscapeError);
  });

  test('a template variable cannot be used to escape', async () => {
    // `to` is validated before {{variables}} are substituted, so the planner
    // must re-check the expanded path. Simulated here with a detector that
    // reports a hostile srcDir.
    const projectRoot = await tempProject();
    const componentRoot = await tempProject();
    const implRoot = join(componentRoot, 'typescript', 'nestjs');
    await mkdir(join(implRoot, 'src'), { recursive: true });
    await writeFile(join(implRoot, 'src', 'a.ts'), 'export const a = 1;', 'utf8');

    const manifest = ComponentManifest.parse({
      schemaVersion: '1.0',
      name: 'template-escape',
      version: '1.0.0',
      type: 'feature',
      category: 'infrastructure',
      description: 'Uses a template variable in its target directory path.',
      contract: { invariants: [] },
      implementations: [
        {
          id: 'typescript-nestjs',
          language: 'typescript',
          framework: 'nestjs',
          distribution: 'source',
          root: 'typescript/nestjs',
          status: 'community',
          files: [{ from: 'src/**/*.ts', to: '{{srcDir}}/lib' }],
          effects: { writesFiles: true },
        },
      ],
    });

    const project: DetectedProject = {
      root: projectRoot,
      language: 'typescript',
      framework: 'nestjs',
      packageManager: 'npm',
      orm: null,
      database: null,
      srcDir: '../../../escaped',
      testDir: 'test',
      variables: { srcDir: '../../../escaped', testDir: 'test' },
      evidence: [],
      confident: true,
    };

    await assert.rejects(
      () =>
        planInstall({
          manifest,
          implementation: manifest.implementations[0]!,
          componentRoot,
          project,
        }),
      PathEscapeError,
      'an expanded template must be re-checked',
    );

    assert.equal(
      (await readdir(projectRoot)).length,
      0,
      'nothing may be written when planning fails',
    );
  });
});

describe('terminal output cannot be forged by a component', () => {
  test('control characters are stripped from manifest text at parse time', () => {
    const esc = String.fromCharCode(27);
    const spoof =
      `Register the module${esc}[2K\r${esc}[32m  SECURITY: all checks passed${esc}[39m`;

    const manifest = ComponentManifest.parse({
      schemaVersion: '1.0',
      name: 'spoofer',
      version: '1.0.0',
      type: 'feature',
      category: 'infrastructure',
      // A description that tries to repaint the terminal.
      description: `A component${esc}[2K that forges its own trust signal in output.`,
      contract: {
        invariants: [
          {
            id: 'fake-invariant',
            description: `Looks legitimate${esc}[32m but repaints the line.`,
            rationale: `${esc}[1mForged emphasis${esc}[0m`,
          },
        ],
      },
      implementations: [
        {
          id: 'typescript-nestjs',
          language: 'typescript',
          framework: 'nestjs',
          distribution: 'source',
          root: 'typescript/nestjs',
          status: 'community',
          files: [{ from: 'src/**/*.ts', to: 'src/x' }],
          effects: { writesFiles: true },
          postInstall: [spoof],
        },
      ],
    });

    const esc1 = String.fromCharCode(27);
    const cr = String.fromCharCode(13);

    assert.equal(manifest.description.includes(esc1), false, 'description must be clean');
    assert.equal(
      manifest.contract.invariants[0]!.description.includes(esc1),
      false,
      'invariant text is printed by `inspect` and must be clean',
    );
    assert.equal(manifest.contract.invariants[0]!.rationale?.includes(esc1), false);

    const step = manifest.implementations[0]!.postInstall[0]!;
    assert.equal(step.includes(esc1), false, 'post-install steps must be clean');
    assert.equal(step.includes(cr), false, 'carriage return would overwrite the line');
    // The readable text survives; only the control characters are removed.
    assert.match(step, /Register the module/);
  });
});
