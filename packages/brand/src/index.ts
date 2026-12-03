/**
 * Single source of truth for every user-visible name, binary, scope and URL.
 *
 * The product name is UNVERIFIED (no trademark/domain/npm check has been done).
 * Nothing else in this monorepo may hardcode a brand string — import from here.
 * Renaming the product should be a diff confined to this file plus the
 * `name` fields in each package.json.
 */

export const BRAND = {
  /** Display name used in CLI output, docs and the website. */
  productName: 'BackendKit',
  /** The CLI binary. Also the lockfile prefix and config directory name. */
  bin: 'bkit',
  /** npm scope for published packages. Placeholder until the org is claimed. */
  npmScope: '@bkit',
  /** Lockfile written into the consumer's project root. */
  lockfile: 'bkit.lock.json',
  /** Config file written into the consumer's project root. */
  configFile: 'bkit.config.json',
  /** Marker comment inserted at the top of managed source files. */
  fileMarker: 'bkit:managed',
  /** Default registry. Not live yet; the CLI falls back to the bundled registry. */
  registryUrl: 'https://registry.backendkit.dev',
  docsUrl: 'https://backendkit.dev/docs',
  repoUrl: 'https://github.com/backendkit/backendkit',
} as const;

export type Brand = typeof BRAND;
