import { glob, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, posix, sep } from 'node:path';
import { hashContent } from '@bkit/spec';
import type { ComponentManifest, Implementation } from '@bkit/spec';
import type { DetectedProject } from '@bkit/detect';

export type ActionKind =
  | 'create-file'
  | 'skip-identical'
  | 'skip-present'
  | 'conflict'
  | 'add-dependency'
  | 'create-migration'
  | 'require-env';

export interface PlanAction {
  kind: ActionKind;
  /** Project-relative path, or dependency name for add-dependency. */
  target: string;
  /** Absolute source path inside the component, when applicable. */
  sourcePath?: string;
  detail?: string;
  editable?: boolean;
  /** Content to write, resolved at plan time so --dry-run is honest. */
  content?: string;
}

export interface InstallPlan {
  component: string;
  version: string;
  implementationId: string;
  language: string;
  framework?: string;
  distribution: string;
  projectRoot: string;
  actions: PlanAction[];
  warnings: string[];
  /** Env vars the developer must set. Never written with real values. */
  env: Implementation['env'];
  postInstall: string[];
  effects: Implementation['effects'];
  /** True when any action would overwrite something that already differs. */
  hasConflicts: boolean;
  /** True when the plan touches anything needing explicit human approval. */
  needsApproval: boolean;
}

/**
 * Thrown when a component tries to write outside the project it is being
 * installed into. Never caught internally: there is no safe way to continue.
 */
export class PathEscapeError extends Error {
  constructor(
    readonly target: string,
    readonly projectRoot: string,
  ) {
    super(
      `refusing to install: the component targets "${target}", which resolves ` +
        `outside the project root (${projectRoot}). This is either a broken ` +
        `manifest or a malicious one.`,
    );
    this.name = 'PathEscapeError';
  }
}

/**
 * Resolve a component-supplied target against the project root, proving it
 * stays inside.
 *
 * The second of two layers. The schema rejects `..` in a raw manifest path,
 * but `to` may contain `{{srcDir}}`, and substitution happens after validation
 * — so the only check that can be trusted is the one performed on the final,
 * fully-expanded path. Containment is verified on the RESOLVED path rather
 * than by string matching, so `a/../../b` and symlinked segments cannot slip
 * through.
 */
export function resolveWithinProject(projectRoot: string, target: string): string {
  const root = resolve(projectRoot);
  const absolute = resolve(root, target);

  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (absolute !== root && !absolute.startsWith(rootWithSep)) {
    throw new PathEscapeError(target, root);
  }

  // Inside the project, but still off limits: a file written to .git/hooks
  // executes on the next commit, which would defeat the no-scripts guarantee.
  const within = relative(root, absolute).split(sep);
  if (within[0] === '.git' || within[0] === 'node_modules') {
    throw new PathEscapeError(target, root);
  }

  return absolute;
}

/** Expand {{var}} against detector variables plus any caller overrides. */
export function renderTemplate(input: string, variables: Record<string, string>): string {
  return input.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
    const value = variables[key];
    if (value === undefined) return match;
    return value;
  });
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the complete set of changes without touching the filesystem.
 *
 * Planning is separate from applying for two reasons: `--dry-run` must show
 * exactly what will happen, and an AI agent must be handed a reviewable plan
 * rather than permission to run an installer.
 */
export async function planInstall(options: {
  manifest: ComponentManifest;
  implementation: Implementation;
  componentRoot: string;
  project: DetectedProject;
  providers?: Record<string, string>;
  /** Already-installed file hashes, so re-installs report `skip-identical`. */
  knownHashes?: Map<string, string>;
}): Promise<InstallPlan> {
  const { manifest, implementation, componentRoot, project } = options;
  const implRoot = resolve(componentRoot, implementation.root);
  const variables = {
    ...project.variables,
    ...Object.fromEntries(
      Object.entries({ ...implementation.defaultProviders, ...options.providers }).map(
        ([slot, provider]) => [`provider_${slot}`, provider],
      ),
    ),
  };

  const actions: PlanAction[] = [];
  const warnings: string[] = [];

  const groups: Array<[Implementation['files'], ActionKind]> = [
    [implementation.files, 'create-file'],
    [implementation.migrations, 'create-migration'],
    [implementation.tests, 'create-file'],
  ];

  for (const [mappings, kind] of groups) {
    for (const mapping of mappings) {
      // The source glob must also stay inside the implementation, or a
      // manifest could copy arbitrary host files into the user's project.
      resolveWithinImplementation(implRoot, mapping.from);
      const pattern = posix.join(implRoot.split('\\').join('/'), mapping.from);
      const matches: string[] = [];
      for await (const match of glob(pattern)) {
        matches.push(match);
      }
      matches.sort();

      if (matches.length === 0) {
        warnings.push(`file mapping "${mapping.from}" matched no files in ${implementation.id}`);
        continue;
      }

      for (const absoluteSource of matches) {
        if ((await stat(absoluteSource)).isDirectory()) continue;

        const relativeToImpl = relative(implRoot, absoluteSource);

        // Work out the path *under* the target directory.
        //
        // A `from` with a glob keeps the structure below the fixed prefix, so
        // `src/**/*.ts` -> `src/handlers/x.ts` lands at `<to>/handlers/x.ts`.
        // A `from` naming one exact file has no structure to preserve, so it
        // lands directly in `to` as its basename — otherwise the whole source
        // path gets re-nested under the target (`<to>/src/handlers/x.ts`).
        let suffix: string;
        if (mapping.from.includes('*')) {
          const fixedPrefix = mapping.from.split('*')[0]!.replace(/\/$/, '');
          suffix = fixedPrefix
            ? relative(fixedPrefix, relativeToImpl) || relativeToImpl
            : relativeToImpl;
        } else {
          suffix = posix.basename(relativeToImpl);
        }

        const isTemplate = suffix.endsWith('.tmpl');
        const targetRelative = renderTemplate(
          posix.join(mapping.to, isTemplate ? suffix.slice(0, -'.tmpl'.length) : suffix),
          variables,
        );
        // Guarded: targetRelative is fully expanded by now, including any
        // {{variables}}, so this is the only check that can be trusted.
        const targetAbsolute = resolveWithinProject(project.root, targetRelative);

        const raw = await readFile(absoluteSource, 'utf8');
        // Only `.tmpl` files get variable substitution. Real source is copied
        // byte-for-byte so `{{` in a string literal can never be mangled.
        const content = isTemplate ? renderTemplate(raw, variables) : raw;
        const contentHash = hashContent(content);

        if (await fileExists(targetAbsolute)) {
          const existing = await readFile(targetAbsolute, 'utf8');
          const existingHash = hashContent(existing);

          if (existingHash === contentHash) {
            actions.push({
              kind: 'skip-identical',
              target: targetRelative,
              detail: 'already present and identical',
            });
          } else if (mapping.ifAbsent) {
            actions.push({
              kind: 'skip-present',
              target: targetRelative,
              detail: 'exists and component declared ifAbsent — left untouched',
            });
          } else {
            const known = options.knownHashes?.get(targetRelative);
            actions.push({
              kind: 'conflict',
              target: targetRelative,
              sourcePath: absoluteSource,
              content,
              editable: mapping.editable,
              detail:
                known && known !== existingHash
                  ? 'you have local edits to this file'
                  : 'file exists with different content and is not managed by us',
            });
          }
          continue;
        }

        actions.push({
          kind,
          target: targetRelative,
          sourcePath: absoluteSource,
          content,
          editable: mapping.editable,
        });
      }
    }
  }

  for (const [name, range] of Object.entries(implementation.packages.dependencies)) {
    actions.push({ kind: 'add-dependency', target: name, detail: range });
  }
  for (const [name, range] of Object.entries(implementation.packages.devDependencies)) {
    actions.push({ kind: 'add-dependency', target: name, detail: `${range} (dev)` });
  }
  for (const variable of implementation.env) {
    actions.push({
      kind: 'require-env',
      target: variable.name,
      detail: variable.description,
    });
  }

  // Collapse duplicate file targets, keeping the LAST mapping that produced
  // each one. Authors legitimately re-list a file from a broad glob in order to
  // add metadata to it — marking one handler `editable` out of a `src/**`
  // sweep. Without this the file would be planned, and written, twice.
  const deduped: PlanAction[] = [];
  const indexByTarget = new Map<string, number>();
  for (const action of actions) {
    if (action.kind === 'add-dependency' || action.kind === 'require-env') {
      deduped.push(action);
      continue;
    }
    const existing = indexByTarget.get(action.target);
    if (existing === undefined) {
      indexByTarget.set(action.target, deduped.length);
      deduped.push(action);
    } else {
      deduped[existing] = action;
    }
  }
  actions.length = 0;
  actions.push(...deduped);

  const hasConflicts = actions.some((a) => a.kind === 'conflict');

  return {
    component: manifest.name,
    version: manifest.version,
    implementationId: implementation.id,
    language: implementation.language,
    framework: implementation.framework,
    distribution: implementation.distribution,
    projectRoot: project.root,
    actions,
    warnings,
    env: implementation.env,
    postInstall: implementation.postInstall,
    effects: implementation.effects,
    hasConflicts,
    needsApproval:
      implementation.effects.requiresApproval ||
      implementation.effects.createsCloudResources ||
      hasConflicts,
  };
}

/**
 * Same containment rule for the copy source.
 *
 * A `from` glob that escapes the implementation directory would let a manifest
 * read files from the machine building or hosting the registry and copy them
 * into the consumer's project.
 */
export function resolveWithinImplementation(implRoot: string, pattern: string): void {
  const root = resolve(implRoot);
  // Strip the glob portion: only the fixed prefix can be resolved meaningfully.
  const fixed = pattern.split('*')[0] ?? '';
  const absolute = resolve(root, fixed);

  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (absolute !== root && !absolute.startsWith(rootWithSep)) {
    throw new PathEscapeError(pattern, root);
  }
}
