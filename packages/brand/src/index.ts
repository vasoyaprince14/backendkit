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
  /**
   * Live static registry index. Metadata only — components are still
   * installed from a clone, so the CLI reads the bundled `components/`
   * directory. This URL exists so a future HTTP registry client has a real
   * origin to resolve against rather than a placeholder.
   */
  registryUrl: 'https://vasoyaprince14.github.io/backendkit/index.json',
  docsUrl: 'https://vasoyaprince14.github.io/backendkit/',
  repoUrl: 'https://github.com/vasoyaprince14/backendkit',
} as const;

export type Brand = typeof BRAND;
