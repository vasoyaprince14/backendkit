import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BRAND } from '@bkit/brand';
import { hashContent, hashFileSet } from '@bkit/spec';
import type { InstalledComponent } from '@bkit/spec';
import { resolveWithinProject, type InstallPlan } from './plan.js';

export interface ApplyResult {
  filesWritten: string[];
  filesSkipped: string[];
  conflicts: string[];
  dependenciesDeclared: Record<string, string>;
  lockEntry: InstalledComponent;
  /** Commands the developer still has to run. We never run them. */
  manualSteps: string[];
}

export interface ApplyOptions {
  /** Overwrite conflicting files. Off by default; never set implicitly. */
  force?: boolean;
  /** Record provider choices in the lockfile. */
  providers?: Record<string, string>;
  installedAsDependencyOf?: string;
}

/**
 * Execute a plan.
 *
 * Deliberately narrow: this writes files and records what it wrote. It does
 * NOT run a package manager, NOT run migrations, and NOT execute any script
 * the component author supplied. Those are reported as manual steps, because
 * a registry that can run arbitrary code on install is a supply-chain hazard.
 */
export async function applyPlan(
  plan: InstallPlan,
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const filesWritten: string[] = [];
  const filesSkipped: string[] = [];
  const conflicts: string[] = [];
  const dependenciesDeclared: Record<string, string> = {};
  const lockFiles: InstalledComponent['files'] = [];

  for (const action of plan.actions) {
    switch (action.kind) {
      case 'create-file':
      case 'create-migration': {
        // Re-checked at write time, not only at plan time. applyPlan is a
        // separate entry point and a plan can be constructed or mutated by a
        // caller, so the guard sits immediately before the write.
        const absolute = resolveWithinProject(plan.projectRoot, action.target);
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, action.content ?? '', 'utf8');
        filesWritten.push(action.target);
        lockFiles.push({
          path: action.target,
          hash: hashContent(action.content ?? ''),
          editable: action.editable ?? false,
        });
        break;
      }

      case 'conflict': {
        if (!options.force) {
          conflicts.push(action.target);
          break;
        }
        // Re-checked at write time, not only at plan time. applyPlan is a
        // separate entry point and a plan can be constructed or mutated by a
        // caller, so the guard sits immediately before the write.
        const absolute = resolveWithinProject(plan.projectRoot, action.target);
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, action.content ?? '', 'utf8');
        filesWritten.push(action.target);
        lockFiles.push({
          path: action.target,
          hash: hashContent(action.content ?? ''),
          editable: action.editable ?? false,
        });
        break;
      }

      case 'skip-identical': {
        // Still tracked: the file is part of this component's footprint, so
        // `diff` and `update` must know about it on subsequent runs.
        // Re-checked at write time, not only at plan time. applyPlan is a
        // separate entry point and a plan can be constructed or mutated by a
        // caller, so the guard sits immediately before the write.
        const absolute = resolveWithinProject(plan.projectRoot, action.target);
        const existing = await readFile(absolute, 'utf8').catch(() => '');
        lockFiles.push({
          path: action.target,
          hash: hashContent(existing),
          editable: action.editable ?? false,
        });
        filesSkipped.push(action.target);
        break;
      }

      case 'skip-present':
        filesSkipped.push(action.target);
        break;

      case 'add-dependency':
        dependenciesDeclared[action.target] = (action.detail ?? '*').replace(' (dev)', '');
        break;

      case 'require-env':
        break;
    }
  }

  const manualSteps: string[] = [];
  if (Object.keys(dependenciesDeclared).length > 0) {
    manualSteps.push(
      `Install dependencies: ${Object.entries(dependenciesDeclared)
        .map(([name, range]) => `${name}@${range}`)
        .join(' ')}`,
    );
  }
  if (plan.effects.requiresMigrationRun) {
    manualSteps.push(
      'Review the generated migration, then run it with your own migration tool. ' +
        `${BRAND.bin} never runs migrations for you.`,
    );
  }
  if (plan.env.length > 0) {
    manualSteps.push(
      `Set environment variables: ${plan.env.map((e) => e.name).join(', ')}`,
    );
  }
  manualSteps.push(...plan.postInstall);

  const lockEntry: InstalledComponent = {
    name: plan.component,
    version: plan.version,
    implementationId: plan.implementationId,
    language: plan.language,
    framework: plan.framework,
    distribution: plan.distribution as InstalledComponent['distribution'],
    providers: options.providers ?? {},
    installedAt: new Date().toISOString(),
    sourceHash: hashFileSet(lockFiles),
    files: lockFiles,
    packages: dependenciesDeclared,
    installedAsDependencyOf: options.installedAsDependencyOf,
  };

  return {
    filesWritten,
    filesSkipped,
    conflicts,
    dependenciesDeclared,
    lockEntry,
    manualSteps,
  };
}
