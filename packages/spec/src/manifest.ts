import { z } from 'zod';

/**
 * The component manifest.
 *
 * Design rule: this schema knows about *components*, never about programming
 * languages or frameworks. A component is a language-neutral contract plus N
 * concrete implementations. Adding Go or Java must require zero changes here.
 */

export const SCHEMA_VERSION = '1.0';

const Identifier = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/, 'must be lower-kebab-case and start with a letter');

/**
 * Control characters that let text manipulate a terminal rather than just
 * appear in it: ESC (starts every ANSI sequence), CSI, carriage return
 * (overwrites the current line), and the rest of the C0/C1 range. Tab and
 * newline are kept — they are legitimate in prose.
 */
// eslint-disable-next-line no-control-regex
const TERMINAL_CONTROL = /[\u0000-\u0008\u000B\u000C\u000D\u000E-\u001F\u007F-\u009F]/g;

/**
 * Human-readable text from a manifest, stripped of terminal control sequences.
 *
 * Every one of these strings is printed to a developer's terminal by `inspect`,
 * `add` and `verify`, and shown to coding agents. Without this, a component
 * could embed ANSI escapes to erase the line and print its own green
 * "all checks passed" — forging exactly the trust signal this registry exists
 * to provide. Sanitising at parse time means every consumer (CLI, MCP server,
 * registry index, any future website) inherits the protection rather than each
 * having to remember it.
 */
const SafeText = z.string().transform((value) => value.replace(TERMINAL_CONTROL, ''));

const SemVer = z
  .string()
  .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z-.]+)?$/, 'must be a semantic version');

/** The four component types from the product architecture. */
export const ComponentType = z.enum(['library', 'feature', 'blueprint', 'recipe']);
export type ComponentType = z.infer<typeof ComponentType>;

/**
 * How an implementation reaches the consumer's project.
 * - `source`  : files are copied in; the developer owns and may edit them.
 * - `package` : a dependency is added to the project manifest; nothing copied.
 * - `hybrid`  : both (e.g. source business logic + a package for the runtime).
 */
export const Distribution = z.enum(['source', 'package', 'hybrid']);
export type Distribution = z.infer<typeof Distribution>;

/** Verification tier. Only the pipeline may set anything above `community`. */
export const VerificationTier = z.enum([
  'community',
  'maintainer-reviewed',
  'verified',
]);

/**
 * An invariant is a failure mode the component promises to handle, stated in
 * language-neutral terms. Every implementation must prove each invariant with
 * a named test. This is the core of the product's claim: the value is not the
 * code, it is the enumerated edge cases behind it.
 */
const Invariant = z.object({
  id: Identifier,
  description: SafeText.pipe(z.string().min(10)),
  /** Why a naive implementation gets this wrong. Surfaced in docs and to agents. */
  rationale: SafeText.optional(),
});

/** A behaviour every implementation must expose, named independently of syntax. */
const Operation = z.object({
  id: Identifier,
  description: SafeText.pipe(z.string().min(10)),
});

const Contract = z.object({
  concepts: z.array(Identifier).default([]),
  operations: z.array(Operation).default([]),
  invariants: z.array(Invariant).default([]),
});

/**
 * A file mapping. `from` is a glob relative to the implementation root;
 * `to` is a directory in the consumer project and may use detector variables
 * such as {{srcDir}}, so the same manifest shape works for src/ (Nest) and
 * app/ (FastAPI) layouts.
 */
/**
 * A path that must stay inside the directory it is resolved against.
 *
 * Without this, a component manifest can write anywhere the user running the
 * CLI can write: `to: "../../../.ssh"` lands in their home directory, and
 * `to: "../.git/hooks"` is remote code execution on their next commit. That
 * would make the "no arbitrary install scripts" guarantee worthless — you do
 * not need an install script if you can write a git hook.
 *
 * This is the first of two layers. The installer re-checks the path AFTER
 * template expansion, because `{{srcDir}}` is substituted later and a check
 * that only runs here would miss anything injected through a variable.
 */
const ContainedPath = z
  .string()
  .min(1)
  .superRefine((value, ctx) => {
    const normalised = value.replace(/\\/g, '/');

    if (normalised.startsWith('/') || /^[a-zA-Z]:/.test(normalised)) {
      ctx.addIssue({
        code: 'custom',
        message: `path "${value}" is absolute; targets must be relative to the project root`,
      });
      return;
    }

    if (normalised.split('/').some((segment) => segment === '..')) {
      ctx.addIssue({
        code: 'custom',
        message: `path "${value}" contains "..", which would write outside the project`,
      });
      return;
    }

    // `.git` is inside the project but is not source: a hook written there
    // executes on the next commit.
    const firstSegment = normalised.split('/')[0];
    if (firstSegment === '.git' || firstSegment === 'node_modules') {
      ctx.addIssue({
        code: 'custom',
        message: `path "${value}" targets ${firstSegment}, which components may not write to`,
      });
    }
  });

const FileMapping = z.object({
  /**
   * Glob relative to the implementation root. Also contained: a `from` of
   * `../../../etc/passwd` would copy host files into the user's project.
   */
  from: ContainedPath,
  to: ContainedPath,
  /** Files the developer is expected to edit; excluded from drift warnings. */
  editable: z.boolean().default(false),
  /** Skip rather than conflict if the target already exists (e.g. .env.example). */
  ifAbsent: z.boolean().default(false),
});

const EnvVar = z.object({
  name: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  description: SafeText.pipe(z.string().min(5)),
  required: z.boolean().default(true),
  secret: z.boolean().default(false),
  example: z.string().optional(),
});

/**
 * Declared effects. The installer refuses to perform anything not declared
 * here, and anything marked `requiresApproval` needs an explicit confirmation
 * even in non-interactive/agent mode.
 */
const Effects = z.object({
  writesFiles: z.boolean().default(true),
  addsDependencies: z.boolean().default(false),
  createsMigrations: z.boolean().default(false),
  /** Running migrations is NEVER done by the installer. Declared for planning only. */
  requiresMigrationRun: z.boolean().default(false),
  createsCloudResources: z.boolean().default(false),
  requiresApproval: z.boolean().default(false),
});

const Verification = z
  .object({
    unitTests: z.boolean().default(false),
    integrationTests: z.boolean().default(false),
    securityScan: z.boolean().default(false),
    /** Command the consumer can run post-install to prove the install works. */
    command: z.string().optional(),
    /**
     * Command for tests that need real infrastructure (a database, a broker).
     * Kept separate from `command` because it cannot run unattended: it needs
     * provisioning the consumer may not have.
     */
    integrationCommand: z.string().optional(),
    /** Maps invariant id -> test name proving it. Enforced by `bkit verify`. */
    invariantTests: z.record(z.string(), z.string()).default({}),
    /**
     * Invariants whose proof requires real infrastructure rather than a fake.
     * Surfaced by `bkit verify` so a consumer can see which guarantees rest on
     * tests they have not actually run.
     */
    integrationBackedInvariants: z.array(z.string()).default([]),
  })
  .superRefine((verification, ctx) => {
    if (verification.integrationTests && !verification.integrationCommand) {
      ctx.addIssue({
        code: 'custom',
        message: 'integrationTests is true but no integrationCommand was given',
      });
    }
    // Claiming an invariant is integration-backed while shipping no integration
    // tests is the exact overstatement this schema exists to prevent.
    if (verification.integrationBackedInvariants.length > 0 && !verification.integrationTests) {
      ctx.addIssue({
        code: 'custom',
        message:
          'integrationBackedInvariants lists invariants but integrationTests is false',
      });
    }
  });

export const Implementation = z.object({
  id: Identifier,
  language: z.string().min(1),
  framework: z.string().min(1).optional(),
  /** Semver range of the framework this implementation supports. */
  frameworkRange: z.string().optional(),
  runtimeRange: z.string().optional(),
  distribution: Distribution,
  /** Path to this implementation, relative to the component root. */
  root: z.string().min(1),
  status: VerificationTier.default('community'),
  /** Swappable infrastructure behind the same contract: { queue: ['bullmq','sqs'] } */
  providers: z.record(z.string(), z.array(z.string())).default({}),
  defaultProviders: z.record(z.string(), z.string()).default({}),
  packages: z
    .object({
      dependencies: z.record(z.string(), z.string()).default({}),
      devDependencies: z.record(z.string(), z.string()).default({}),
    })
    .default({ dependencies: {}, devDependencies: {} }),
  files: z.array(FileMapping).default([]),
  migrations: z.array(FileMapping).default([]),
  tests: z.array(FileMapping).default([]),
  env: z.array(EnvVar).default([]),
  effects: Effects.default({}),
  verification: Verification.default({}),
  /** Printed after install. NEVER executed. No arbitrary install scripts. */
  postInstall: z.array(SafeText).default([]),
});
export type Implementation = z.infer<typeof Implementation>;

export const ComponentManifest = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    name: Identifier,
    version: SemVer,
    type: ComponentType,
    category: Identifier,
    description: SafeText.pipe(z.string().min(20).max(300)),
    license: z.string().default('Apache-2.0'),
    keywords: z.array(SafeText).default([]),
    capabilities: z.array(Identifier).default([]),
    contract: Contract,
    /** Other components this one needs. Resolved before install. */
    dependsOn: z
      .array(z.object({ name: Identifier, range: z.string().default('*') }))
      .default([]),
    /** Components that compose well with this one. Advisory; shown to agents. */
    integratesWith: z.array(Identifier).default([]),
    implementations: z.array(Implementation).min(1),
  })
  .superRefine((manifest, ctx) => {
    const ids = new Set<string>();
    for (const impl of manifest.implementations) {
      if (ids.has(impl.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['implementations'],
          message: `duplicate implementation id: ${impl.id}`,
        });
      }
      ids.add(impl.id);
    }

    // Every declared invariant must be proven by a named test in every
    // implementation. This is what separates a verified component from a
    // snippet, so it is a hard schema error rather than a lint warning.
    const invariantIds = manifest.contract.invariants.map((i) => i.id);
    for (const impl of manifest.implementations) {
      if (impl.status === 'community') continue;
      for (const invariantId of invariantIds) {
        if (!impl.verification.invariantTests[invariantId]) {
          ctx.addIssue({
            code: 'custom',
            path: ['implementations'],
            message:
              `implementation "${impl.id}" claims status "${impl.status}" but does not ` +
              `map invariant "${invariantId}" to a test`,
          });
        }
      }
    }

    for (const impl of manifest.implementations) {
      const copiesFiles = impl.files.length > 0 || impl.migrations.length > 0;
      if (impl.distribution === 'package' && copiesFiles) {
        ctx.addIssue({
          code: 'custom',
          path: ['implementations'],
          message: `implementation "${impl.id}" is package-distributed but declares files to copy`,
        });
      }
      if (impl.distribution !== 'package' && !copiesFiles) {
        ctx.addIssue({
          code: 'custom',
          path: ['implementations'],
          message: `implementation "${impl.id}" is source-distributed but declares no files`,
        });
      }
      if (impl.migrations.length > 0 && !impl.effects.createsMigrations) {
        ctx.addIssue({
          code: 'custom',
          path: ['implementations'],
          message: `implementation "${impl.id}" declares migrations but effects.createsMigrations is false`,
        });
      }
      if (
        Object.keys(impl.packages.dependencies).length > 0 &&
        !impl.effects.addsDependencies
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['implementations'],
          message: `implementation "${impl.id}" adds dependencies but effects.addsDependencies is false`,
        });
      }
    }
  });

export type ComponentManifest = z.infer<typeof ComponentManifest>;
