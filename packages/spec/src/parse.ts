import { parse as parseYaml } from 'yaml';
import { ComponentManifest } from './manifest.js';
import type { z } from 'zod';

export class ManifestError extends Error {
  constructor(
    message: string,
    readonly issues: z.ZodIssue[] = [],
    readonly source?: string,
  ) {
    super(message);
    this.name = 'ManifestError';
  }
}

function formatIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((i) => `  - ${i.path.length ? i.path.join('.') : '<root>'}: ${i.message}`)
    .join('\n');
}

/** Parse and validate a component.yaml. Throws ManifestError with readable paths. */
export function parseManifest(yamlSource: string, origin?: string): ComponentManifest {
  let raw: unknown;
  try {
    raw = parseYaml(yamlSource);
  } catch (error) {
    throw new ManifestError(
      `${origin ?? 'manifest'} is not valid YAML: ${(error as Error).message}`,
      [],
      origin,
    );
  }

  const result = ComponentManifest.safeParse(raw);
  if (!result.success) {
    throw new ManifestError(
      `${origin ?? 'manifest'} failed validation:\n${formatIssues(result.error.issues)}`,
      result.error.issues,
      origin,
    );
  }
  return result.data;
}

/** Non-throwing variant for the registry indexer, which reports in bulk. */
export function safeParseManifest(
  yamlSource: string,
  origin?: string,
): { ok: true; manifest: ComponentManifest } | { ok: false; error: string } {
  try {
    return { ok: true, manifest: parseManifest(yamlSource, origin) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
