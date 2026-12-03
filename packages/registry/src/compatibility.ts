import satisfies from 'semver/functions/satisfies.js';
import coerce from 'semver/functions/coerce.js';
import type { ComponentManifest, Implementation } from '@bkit/spec';
import type { DetectedProject } from '@bkit/detect';

export interface Rejection {
  implementationId: string;
  reason: string;
  /** True when the developer could plausibly act on this (e.g. upgrade Nest). */
  actionable: boolean;
}

export type Selection =
  | { ok: true; implementation: Implementation; warnings: string[] }
  | { ok: false; rejections: Rejection[]; available: string[] };

export interface SelectOptions {
  /** Force a specific implementation id, bypassing framework matching. */
  implementationId?: string;
  /** Requested provider overrides, e.g. { queue: 'sqs' }. */
  providers?: Record<string, string>;
  /** Permit implementations below `verified`. */
  allowUnverified?: boolean;
}

type VersionCheck = 'satisfied' | 'violated' | 'unknown';

/**
 * Check a detected version against an implementation's supported range.
 *
 * Returns `unknown` rather than `violated` when the version could not be
 * determined. An absent version is not evidence of incompatibility — it means
 * we failed to read it. Treating the two the same makes every implementation
 * uninstallable in any project whose manifest we cannot fully parse, which is
 * a far worse failure than installing and warning.
 */
function checkVersion(
  version: string | undefined,
  range: string | undefined,
): VersionCheck {
  if (!range) return 'satisfied';
  if (!version) return 'unknown';
  const coerced = coerce(version);
  if (!coerced) return 'unknown';
  return satisfies(coerced, range, { includePrerelease: true })
    ? 'satisfied'
    : 'violated';
}

/**
 * Choose the implementation that fits this project.
 *
 * This is the guard that stops a NestJS implementation landing in a FastAPI
 * project. It fails closed: when nothing matches we return the reasons, never
 * a best-effort guess.
 */
export function selectImplementation(
  manifest: ComponentManifest,
  project: DetectedProject,
  options: SelectOptions = {},
): Selection {
  const available = manifest.implementations.map((i) => i.id);
  const rejections: Rejection[] = [];

  if (options.implementationId) {
    const forced = manifest.implementations.find((i) => i.id === options.implementationId);
    if (!forced) {
      return {
        ok: false,
        available,
        rejections: [
          {
            implementationId: options.implementationId,
            reason: `no implementation with id "${options.implementationId}"`,
            actionable: true,
          },
        ],
      };
    }
    return { ok: true, implementation: forced, warnings: forcedWarnings(forced, project) };
  }

  const candidates: Implementation[] = [];
  /** Implementations accepted despite an unreadable framework version. */
  const unverifiedVersions = new Map<string, string>();

  for (const impl of manifest.implementations) {
    if (project.language && impl.language !== project.language) {
      rejections.push({
        implementationId: impl.id,
        reason: `written for ${impl.language}, project is ${project.language}`,
        actionable: false,
      });
      continue;
    }

    if (impl.framework && project.framework && impl.framework !== project.framework) {
      rejections.push({
        implementationId: impl.id,
        reason: `targets ${impl.framework}, project uses ${project.framework}`,
        actionable: false,
      });
      continue;
    }

    const versionCheck = checkVersion(project.frameworkVersion, impl.frameworkRange);
    if (versionCheck === 'violated') {
      rejections.push({
        implementationId: impl.id,
        reason:
          `requires ${impl.framework} ${impl.frameworkRange}, ` +
          `project has ${project.frameworkVersion}`,
        actionable: true,
      });
      continue;
    }
    if (versionCheck === 'unknown') {
      unverifiedVersions.set(
        impl.id,
        `could not determine the installed ${impl.framework} version; ` +
          `"${impl.id}" requires ${impl.frameworkRange}. Confirm yours matches.`,
      );
    }

    if (impl.status === 'community' && !options.allowUnverified) {
      rejections.push({
        implementationId: impl.id,
        reason: 'unverified (community tier); pass --allow-unverified to install anyway',
        actionable: true,
      });
      continue;
    }

    const providerMismatch = checkProviders(impl, options.providers);
    if (providerMismatch) {
      rejections.push({
        implementationId: impl.id,
        reason: providerMismatch,
        actionable: true,
      });
      continue;
    }

    candidates.push(impl);
  }

  if (candidates.length === 0) {
    return { ok: false, rejections, available };
  }

  // Prefer the most-verified, then the one that names a framework explicitly
  // (a framework-specific implementation integrates better than a generic one).
  const tierRank = { verified: 3, 'maintainer-reviewed': 2, community: 1 } as const;
  candidates.sort((a, b) => {
    const tier = tierRank[b.status] - tierRank[a.status];
    if (tier !== 0) return tier;
    return (b.framework ? 1 : 0) - (a.framework ? 1 : 0);
  });

  const chosen = candidates[0]!;
  const warnings: string[] = [];
  if (candidates.length > 1) {
    warnings.push(
      `${candidates.length} implementations matched; chose "${chosen.id}". ` +
        `Use --impl to pick another: ${candidates.map((c) => c.id).join(', ')}`,
    );
  }
  if (!project.framework) {
    warnings.push(
      'Could not detect a framework. Verify the installed files match your project layout.',
    );
  }
  const versionWarning = unverifiedVersions.get(chosen.id);
  if (versionWarning) warnings.push(versionWarning);

  return { ok: true, implementation: chosen, warnings };
}

function checkProviders(
  impl: Implementation,
  requested: Record<string, string> | undefined,
): string | null {
  if (!requested) return null;
  for (const [slot, provider] of Object.entries(requested)) {
    const supported = impl.providers[slot];
    if (!supported) {
      return `does not have a "${slot}" provider slot (has: ${
        Object.keys(impl.providers).join(', ') || 'none'
      })`;
    }
    if (!supported.includes(provider)) {
      return `does not support ${slot}=${provider} (supports: ${supported.join(', ')})`;
    }
  }
  return null;
}

function forcedWarnings(impl: Implementation, project: DetectedProject): string[] {
  const warnings: string[] = [];
  if (project.language && impl.language !== project.language) {
    warnings.push(
      `FORCED: "${impl.id}" is ${impl.language} but this project is ${project.language}.`,
    );
  }
  if (impl.framework && project.framework && impl.framework !== project.framework) {
    warnings.push(
      `FORCED: "${impl.id}" targets ${impl.framework} but this project uses ${project.framework}.`,
    );
  }
  return warnings;
}
