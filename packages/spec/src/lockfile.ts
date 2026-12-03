import { z } from 'zod';

/**
 * The lockfile is what makes source-distribution survivable.
 *
 * Copied source drifts: the developer edits it, and a later `update` would
 * silently clobber their work. We record a hash of every file *as installed*,
 * so `bkit diff` can classify each file as unchanged / locally-modified /
 * upstream-changed / both-changed, and `bkit update` can refuse to overwrite
 * local edits instead of destroying them.
 */

export const LOCKFILE_VERSION = 1;

export const InstalledFile = z.object({
  /** Path relative to the project root. */
  path: z.string(),
  /** sha256 of the content we wrote, before any local edits. */
  hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  /** Declared editable by the component author; drift here is expected. */
  editable: z.boolean().default(false),
});

export const InstalledComponent = z.object({
  name: z.string(),
  version: z.string(),
  implementationId: z.string(),
  language: z.string(),
  framework: z.string().optional(),
  distribution: z.enum(['source', 'package', 'hybrid']),
  providers: z.record(z.string(), z.string()).default({}),
  installedAt: z.string(),
  /** sha256 over the sorted file hashes; identifies the exact artifact. */
  sourceHash: z.string(),
  files: z.array(InstalledFile).default([]),
  packages: z.record(z.string(), z.string()).default({}),
  /** Set when this component was pulled in to satisfy another's dependsOn. */
  installedAsDependencyOf: z.string().optional(),
});
export type InstalledComponent = z.infer<typeof InstalledComponent>;

export const Lockfile = z.object({
  lockfileVersion: z.literal(LOCKFILE_VERSION),
  project: z.object({
    language: z.string(),
    framework: z.string().optional(),
    packageManager: z.string().optional(),
  }),
  components: z.record(z.string(), InstalledComponent).default({}),
});
export type Lockfile = z.infer<typeof Lockfile>;

export function emptyLockfile(project: Lockfile['project']): Lockfile {
  return { lockfileVersion: LOCKFILE_VERSION, project, components: {} };
}
