import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashContent } from '@bkit/spec';
import type { InstalledComponent } from '@bkit/spec';
import type { InstallPlan } from './plan.js';

/**
 * The four states a source-installed file can be in. This classification is
 * the whole reason source distribution is viable: without it, `update` is a
 * destructive overwrite and nobody can safely customise what they installed.
 */
export type FileStatus =
  | 'unchanged' // matches what we installed, and upstream hasn't moved
  | 'locally-modified' // you edited it; upstream unchanged
  | 'upstream-changed' // we shipped a new version; you didn't touch it
  | 'both-changed' // you edited it AND upstream moved — needs a real merge
  | 'deleted' // you removed it
  | 'untracked'; // upstream added a file you don't have yet

export interface FileDiff {
  path: string;
  status: FileStatus;
  editable: boolean;
}

export interface ComponentDiff {
  component: string;
  installedVersion: string;
  availableVersion: string;
  files: FileDiff[];
  /** Files that would need manual attention before an update can proceed. */
  blocking: FileDiff[];
  upToDate: boolean;
}

/**
 * Compare three states: what we installed (lockfile), what is on disk now,
 * and what the registry currently ships (the freshly-built plan).
 */
export async function diffComponent(options: {
  projectRoot: string;
  installed: InstalledComponent;
  latestPlan: InstallPlan;
}): Promise<ComponentDiff> {
  const { projectRoot, installed, latestPlan } = options;

  const upstream = new Map<string, string>();
  for (const action of latestPlan.actions) {
    if (action.content !== undefined) {
      upstream.set(action.target, hashContent(action.content));
    }
  }

  const files: FileDiff[] = [];

  for (const record of installed.files) {
    const absolute = join(projectRoot, record.path);
    const current = await readFile(absolute, 'utf8').catch(() => null);

    if (current === null) {
      files.push({ path: record.path, status: 'deleted', editable: record.editable });
      continue;
    }

    const currentHash = hashContent(current);
    const upstreamHash = upstream.get(record.path);
    const locallyModified = currentHash !== record.hash;
    const upstreamMoved = upstreamHash !== undefined && upstreamHash !== record.hash;

    let status: FileStatus;
    if (locallyModified && upstreamMoved) status = 'both-changed';
    else if (locallyModified) status = 'locally-modified';
    else if (upstreamMoved) status = 'upstream-changed';
    else status = 'unchanged';

    files.push({ path: record.path, status, editable: record.editable });
  }

  const tracked = new Set(installed.files.map((f) => f.path));
  for (const path of upstream.keys()) {
    if (!tracked.has(path)) {
      files.push({ path, status: 'untracked', editable: false });
    }
  }

  // A locally-modified file that upstream also changed cannot be auto-updated.
  // Files the author marked `editable` are expected to drift, so they do not block.
  const blocking = files.filter(
    (f) => f.status === 'both-changed' || (f.status === 'locally-modified' && !f.editable),
  );

  const upToDate =
    installed.version === latestPlan.version &&
    files.every((f) => f.status === 'unchanged' || f.status === 'locally-modified');

  return {
    component: installed.name,
    installedVersion: installed.version,
    availableVersion: latestPlan.version,
    files,
    blocking,
    upToDate,
  };
}
