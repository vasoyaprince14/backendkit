import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BRAND } from '@bkit/brand';
import { Lockfile, emptyLockfile, type InstalledComponent } from '@bkit/spec';

export function lockfilePath(projectRoot: string): string {
  return join(projectRoot, BRAND.lockfile);
}

export async function readLockfile(projectRoot: string): Promise<Lockfile | null> {
  try {
    const raw = await readFile(lockfilePath(projectRoot), 'utf8');
    const parsed = Lockfile.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new Error(
        `${BRAND.lockfile} is present but invalid: ${parsed.error.issues
          .map((i) => i.message)
          .join('; ')}`,
      );
    }
    return parsed.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeLockfile(projectRoot: string, lock: Lockfile): Promise<void> {
  await writeFile(lockfilePath(projectRoot), JSON.stringify(lock, null, 2) + '\n', 'utf8');
}

export async function recordInstall(
  projectRoot: string,
  project: Lockfile['project'],
  entry: InstalledComponent,
): Promise<Lockfile> {
  const lock = (await readLockfile(projectRoot)) ?? emptyLockfile(project);
  lock.project = project;
  lock.components[entry.name] = entry;
  await writeLockfile(projectRoot, lock);
  return lock;
}

/** All file hashes we have ever written, for conflict attribution during planning. */
export function knownHashes(lock: Lockfile | null): Map<string, string> {
  const map = new Map<string, string>();
  for (const component of Object.values(lock?.components ?? {})) {
    for (const file of component.files) {
      map.set(file.path, file.hash);
    }
  }
  return map;
}
