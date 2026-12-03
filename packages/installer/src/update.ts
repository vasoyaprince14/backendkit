import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hashContent, hashFileSet } from '@bkit/spec';
import type { InstalledComponent } from '@bkit/spec';
import type { InstallPlan } from './plan.js';
import { diffComponent, type FileStatus } from './diff.js';

/**
 * Updating source-installed components.
 *
 * This is the half of source distribution that is usually missing, and the
 * reason "just copy the code in" fails as a distribution model: once the
 * developer edits what you gave them, a naive update is a destructive
 * overwrite. The lockfile records what we originally wrote, so we can tell
 * their changes apart from ours and refuse to clobber theirs.
 */

export type UpdateDisposition =
  /** Identical to what we installed; safe to replace. */
  | 'update'
  /** New file upstream; safe to create. */
  | 'create'
  /** Already matches the new version; nothing to do. */
  | 'current'
  /** The author marked it editable; their version is kept deliberately. */
  | 'keep-yours'
  /** They edited it and upstream did not; keeping theirs, nothing lost. */
  | 'keep-yours-unchanged-upstream'
  /** They edited it AND upstream changed it. Needs a human. */
  | 'conflict'
  /** They deleted it. Not silently resurrected. */
  | 'deleted';

export interface UpdateAction {
  path: string;
  disposition: UpdateDisposition;
  status: FileStatus;
  content?: string;
  editable: boolean;
}

export interface UpdatePlan {
  component: string;
  fromVersion: string;
  toVersion: string;
  actions: UpdateAction[];
  /** Files needing a human decision before a clean update is possible. */
  conflicts: UpdateAction[];
  /** True when there is genuinely nothing to do. */
  upToDate: boolean;
}

/**
 * Decide what an update would do to each file, without touching anything.
 */
export async function planUpdate(options: {
  projectRoot: string;
  installed: InstalledComponent;
  latestPlan: InstallPlan;
}): Promise<UpdatePlan> {
  const { projectRoot, installed, latestPlan } = options;

  const diff = await diffComponent({ projectRoot, installed, latestPlan });

  // Content for every file the new version ships, keyed by target path.
  const upstream = new Map<string, string>();
  for (const action of latestPlan.actions) {
    if (action.content !== undefined) upstream.set(action.target, action.content);
  }
  const editableTargets = new Set(
    latestPlan.actions.filter((a) => a.editable).map((a) => a.target),
  );

  const actions: UpdateAction[] = [];

  for (const file of diff.files) {
    const content = upstream.get(file.path);
    const editable = file.editable || editableTargets.has(file.path);

    let disposition: UpdateDisposition;

    // An author-declared editable file that has drifted is NEVER auto-updated,
    // whatever the hash comparison concluded. Checked before the switch rather
    // than inside it, so the protection is explicit: relying on the status
    // alone made it depend on bookkeeping elsewhere staying exactly right, and
    // the failure mode is silently overwriting the handler someone wrote.
    //
    // `unchanged` is excluded deliberately — an editable file nobody has
    // touched should still receive upstream improvements.
    if (
      editable &&
      content !== undefined &&
      (file.status === 'locally-modified' ||
        file.status === 'both-changed' ||
        file.status === 'upstream-changed')
    ) {
      const current = await readFile(join(projectRoot, file.path), 'utf8').catch(
        () => null,
      );
      if (current !== null && current !== content) {
        actions.push({
          path: file.path,
          disposition: 'keep-yours',
          status: file.status,
          content,
          editable,
        });
        continue;
      }
    }

    switch (file.status) {
      case 'unchanged':
        // `unchanged` means the file matches the lockfile AND upstream matches
        // it too — so there is genuinely nothing to apply. Rewriting it would
        // churn every untouched file on every run and inflate the "N updated"
        // count with no-ops.
        //
        // It also covers the case where upstream no longer ships the file; we
        // leave it in place rather than deleting code the developer may now
        // depend on.
        disposition = 'current';
        break;

      case 'upstream-changed':
        disposition = 'update';
        break;

      case 'untracked':
        disposition = 'create';
        break;

      case 'locally-modified':
        // They changed it; upstream did not. Overwriting would destroy their
        // work to deliver a byte-identical file. Keep theirs.
        disposition = editable ? 'keep-yours' : 'keep-yours-unchanged-upstream';
        break;

      case 'both-changed':
        // The only genuinely hard case. An editable file is expected to
        // diverge, so their version wins rather than blocking the update.
        disposition = editable ? 'keep-yours' : 'conflict';
        break;

      case 'deleted':
        // Deleting a file is a deliberate act. Silently restoring it would be
        // surprising, so report it and leave it alone.
        disposition = 'deleted';
        break;
    }

    actions.push({ path: file.path, disposition, status: file.status, content, editable });
  }

  const conflicts = actions.filter((a) => a.disposition === 'conflict');
  const changes = actions.filter(
    (a) => a.disposition === 'update' || a.disposition === 'create',
  );

  return {
    component: installed.name,
    fromVersion: installed.version,
    toVersion: latestPlan.version,
    actions,
    conflicts,
    upToDate: changes.length === 0 && conflicts.length === 0,
  };
}

export interface UpdateResult {
  updated: string[];
  created: string[];
  kept: string[];
  conflicts: string[];
  lockEntry: InstalledComponent;
  /** False when conflicts were skipped, so the component is partially updated. */
  complete: boolean;
}

/**
 * Apply an update plan.
 *
 * Refuses by default when any file conflicts — a half-updated component whose
 * files came from two different versions is worse than one left alone. The
 * caller opts into partial application explicitly.
 */
export async function applyUpdate(
  plan: UpdatePlan,
  installed: InstalledComponent,
  options: { projectRoot: string; partial?: boolean; force?: boolean } = {
    projectRoot: '.',
  },
): Promise<UpdateResult> {
  const { projectRoot, partial = false, force = false } = options;

  if (plan.conflicts.length > 0 && !partial && !force) {
    throw new Error(
      `${plan.component} has ${plan.conflicts.length} conflicting file(s). ` +
        `Nothing was written. Resolve them, or re-run with --partial to update ` +
        `everything else, or --force to overwrite your changes.`,
    );
  }

  const updated: string[] = [];
  const created: string[] = [];
  const kept: string[] = [];
  const conflicts: string[] = [];

  // Carry forward the hashes we recorded at install time; a file we do not
  // rewrite must keep its original hash or future diffs lose their baseline.
  const previousHashes = new Map(installed.files.map((f) => [f.path, f]));
  const lockFiles: InstalledComponent['files'] = [];

  for (const action of plan.actions) {
    const absolute = join(projectRoot, action.path);

    const write = async () => {
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, action.content ?? '', 'utf8');
      lockFiles.push({
        path: action.path,
        hash: hashContent(action.content ?? ''),
        editable: action.editable,
      });
    };

    switch (action.disposition) {
      case 'update':
        await write();
        updated.push(action.path);
        break;

      case 'create':
        await write();
        created.push(action.path);
        break;

      case 'conflict':
        if (force) {
          await write();
          updated.push(action.path);
        } else {
          conflicts.push(action.path);
          const existing = previousHashes.get(action.path);
          if (existing) lockFiles.push(existing);
        }
        break;

      case 'keep-yours':
      case 'keep-yours-unchanged-upstream': {
        kept.push(action.path);
        // Keep the ORIGINAL install-time hash rather than re-hashing what is
        // on disk. Re-hashing would record the customised file as pristine,
        // erasing the only evidence that the developer ever touched it — and
        // the next update would then classify it as safe to overwrite.
        //
        // The cost is that `diff` keeps reporting these as "yours", which is
        // accurate and is exactly what you want to be reminded of.
        const existing = previousHashes.get(action.path);
        lockFiles.push(
          existing ?? {
            path: action.path,
            hash: hashContent((await readFile(absolute, 'utf8').catch(() => '')) || ''),
            editable: action.editable,
          },
        );
        break;
      }

      case 'current': {
        const existing = previousHashes.get(action.path);
        if (existing) lockFiles.push(existing);
        break;
      }

      case 'deleted':
        // Left absent on purpose, and dropped from the lockfile so `verify`
        // stops reporting it as missing.
        break;
    }
  }

  const complete = conflicts.length === 0;

  const lockEntry: InstalledComponent = {
    ...installed,
    // Only claim the new version when every file actually reached it.
    // A partially-updated component must not report itself as up to date.
    version: complete ? plan.toVersion : installed.version,
    installedAt: new Date().toISOString(),
    sourceHash: hashFileSet(lockFiles),
    files: lockFiles,
  };

  return { updated, created, kept, conflicts, lockEntry, complete };
}
