import { glob, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, posix } from 'node:path';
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
        const targetAbsolute = join(project.root, targetRelative);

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
