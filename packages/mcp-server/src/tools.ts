import { detectProject } from '@bkit/detect';
import { LocalRegistry, selectImplementation, resolveDependencies } from '@bkit/registry';
import {
  planInstall,
  applyPlan,
  readLockfile,
  recordInstall,
  knownHashes,
  diffComponent,
  type InstallPlan,
} from '@bkit/installer';
import { BRAND } from '@bkit/brand';

/**
 * The tools exposed to coding agents.
 *
 * Two deliberate restrictions, both from the product principle that the AI is
 * an orchestration layer and not the source of truth:
 *
 * 1. There is no tool that executes arbitrary commands, runs migrations or
 *    installs packages. An agent can plan and write component files; anything
 *    with blast radius beyond that stays with the human.
 *
 * 2. `install_component` refuses to run until `preview_installation` has been
 *    called for the same component, so an agent cannot write files it never
 *    showed anyone. The approval gate is enforced here, not merely documented.
 */

export interface ToolContext {
  cwd: string;
  registryPath?: string;
  /** Components whose plan has been previewed this session. */
  previewed: Map<string, string>;
}

export function createContext(cwd: string, registryPath?: string): ToolContext {
  return { cwd, registryPath, previewed: new Map() };
}

function registryFor(ctx: ToolContext): LocalRegistry {
  return ctx.registryPath ? new LocalRegistry(ctx.registryPath, 'path') : LocalRegistry.bundled();
}

/** Stable fingerprint of a plan, so approval cannot be transferred between plans. */
function planFingerprint(plans: InstallPlan[]): string {
  return plans
    .map((p) => `${p.component}@${p.version}:${p.implementationId}:${p.actions.length}`)
    .join('|');
}

export const TOOL_DEFINITIONS = [
  {
    name: 'search_components',
    description:
      'Search the component registry by capability, name or category. Returns components ' +
      'with their available language/framework implementations. Use this before writing ' +
      'backend infrastructure from scratch.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What you are trying to build, e.g. "webhook", "billing", "subscriptions".',
        },
      },
    },
  },
  {
    name: 'inspect_component',
    description:
      'Get a component\'s full contract: the production failure modes it handles ' +
      '(invariants) with the rationale for each, its implementations, declared effects ' +
      'and environment variables. The invariant list is the most useful part — it ' +
      'enumerates edge cases a from-scratch implementation typically misses.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Component name.' } },
      required: ['name'],
    },
  },
  {
    name: 'detect_project',
    description:
      'Report what language, framework, ORM and database this project uses, with the ' +
      'evidence for each conclusion. Call this before recommending components.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'check_compatibility',
    description:
      'Check whether a component can be installed into this project. When it cannot, ' +
      'returns the specific reason each implementation was rejected rather than a ' +
      'generic failure.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  {
    name: 'preview_installation',
    description:
      'Produce the exact set of changes installing a component would make: every file, ' +
      'every migration, every dependency, every required environment variable. Writes ' +
      'nothing. You MUST call this and show the result to the user before install_component.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        providers: {
          type: 'object',
          description: 'Optional provider pins, e.g. {"queue": "sqs"}.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'install_component',
    description:
      'Write a previewed component into the project. Requires that the user has seen and ' +
      'approved the plan from preview_installation. Never runs package managers, ' +
      'migrations, or author-supplied scripts — those are returned as manual steps for ' +
      'the user to perform.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        userApproved: {
          type: 'boolean',
          description:
            'Set true ONLY after the user has explicitly approved the previewed plan. ' +
            'Do not set this on your own initiative.',
        },
        providers: { type: 'object' },
      },
      required: ['name', 'userApproved'],
    },
  },
  {
    name: 'list_installed',
    description:
      'List components installed in this project, with versions and which were pulled ' +
      'in as dependencies.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'check_drift',
    description:
      'Compare installed component files against the registry, classifying each as ' +
      'unchanged, locally modified, changed upstream, or both. Use this before suggesting ' +
      'an update, and to find out whether editing a file will complicate future updates.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Optional: limit to one component.' } },
    },
  },
] as const;

export type ToolName = (typeof TOOL_DEFINITIONS)[number]['name'];

type ToolResult = Record<string, unknown>;

export async function callTool(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const registry = registryFor(ctx);

  switch (name) {
    case 'search_components': {
      const results = await registry.search(String(args['query'] ?? ''));
      return {
        count: results.length,
        components: results.map(({ manifest }) => ({
          name: manifest.name,
          version: manifest.version,
          category: manifest.category,
          description: manifest.description,
          capabilities: manifest.capabilities,
          invariantCount: manifest.contract.invariants.length,
          dependsOn: manifest.dependsOn.map((d) => d.name),
          implementations: manifest.implementations.map((i) => ({
            id: i.id,
            language: i.language,
            framework: i.framework,
            status: i.status,
          })),
        })),
      };
    }

    case 'inspect_component': {
      const found = await registry.get(String(args['name']));
      if (!found) return { error: `component "${args['name']}" not found` };

      const { manifest } = found;
      return {
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        dependsOn: manifest.dependsOn,
        // Surfaced first and in full: this is the information an agent cannot
        // reliably derive on its own, and the reason to use the component at all.
        invariants: manifest.contract.invariants.map((i) => ({
          id: i.id,
          description: i.description,
          whyNaiveImplementationsGetThisWrong: i.rationale,
        })),
        implementations: manifest.implementations.map((i) => ({
          id: i.id,
          language: i.language,
          framework: i.framework,
          frameworkRange: i.frameworkRange,
          status: i.status,
          distribution: i.distribution,
          effects: i.effects,
          env: i.env,
          verification: {
            unitTests: i.verification.unitTests,
            integrationTests: i.verification.integrationTests,
            command: i.verification.command,
            integrationBackedInvariants: i.verification.integrationBackedInvariants,
          },
          postInstall: i.postInstall,
        })),
      };
    }

    case 'detect_project': {
      const project = await detectProject(ctx.cwd);
      return {
        root: project.root,
        language: project.language,
        framework: project.framework,
        frameworkVersion: project.frameworkVersion,
        packageManager: project.packageManager,
        orm: project.orm,
        database: project.database,
        srcDir: project.srcDir,
        evidence: project.evidence,
        usable: Boolean(project.language),
      };
    }

    case 'check_compatibility': {
      const project = await detectProject(ctx.cwd);
      const found = await registry.get(String(args['name']));
      if (!found) return { error: `component "${args['name']}" not found` };

      const selection = selectImplementation(found.manifest, project);
      return selection.ok
        ? {
            compatible: true,
            implementationId: selection.implementation.id,
            warnings: selection.warnings,
          }
        : {
            compatible: false,
            // Specific reasons, so the agent can explain or act rather than
            // retrying blindly.
            rejections: selection.rejections,
            available: selection.available,
          };
    }

    case 'preview_installation': {
      const plans = await buildPlans(ctx, String(args['name']), args['providers'] as never);
      if ('error' in plans) return plans;

      ctx.previewed.set(String(args['name']), planFingerprint(plans.plans));

      return {
        previewed: true,
        writesNothing: true,
        components: plans.plans.map(summarisePlan),
        instruction:
          'Show this plan to the user. Call install_component only after they approve it.',
      };
    }

    case 'install_component': {
      const componentName = String(args['name']);

      if (args['userApproved'] !== true) {
        return {
          installed: false,
          error:
            'install_component requires userApproved=true. Call preview_installation, ' +
            'show the plan to the user, and ask them to approve it first.',
        };
      }

      const previousFingerprint = ctx.previewed.get(componentName);
      if (!previousFingerprint) {
        return {
          installed: false,
          error: `no preview exists for "${componentName}". Call preview_installation first.`,
        };
      }

      const plans = await buildPlans(ctx, componentName, args['providers'] as never);
      if ('error' in plans) return plans;

      // The plan must not have shifted since it was shown. Otherwise approval
      // of one set of changes silently authorises a different set.
      if (planFingerprint(plans.plans) !== previousFingerprint) {
        ctx.previewed.delete(componentName);
        return {
          installed: false,
          error:
            'the installation plan changed since it was previewed. Re-run ' +
            'preview_installation and get fresh approval.',
        };
      }

      const conflicts = plans.plans.flatMap((p) =>
        p.actions.filter((a) => a.kind === 'conflict').map((a) => a.target),
      );
      if (conflicts.length > 0) {
        return {
          installed: false,
          error: 'files already exist with different content; refusing to overwrite',
          conflicts,
          suggestion: `the user can resolve these, or run \`${BRAND.bin} add ${componentName} --force\` themselves`,
        };
      }

      const project = await detectProject(ctx.cwd);
      const results = [];

      for (const plan of plans.plans) {
        const result = await applyPlan(plan, { providers: plans.providers });
        await recordInstall(
          ctx.cwd,
          {
            language: project.language ?? 'unknown',
            framework: project.framework ?? undefined,
            packageManager: project.packageManager ?? undefined,
          },
          result.lockEntry,
        );
        results.push({
          name: plan.component,
          version: plan.version,
          filesWritten: result.filesWritten.length,
          // Returned so the agent relays them instead of attempting them.
          manualStepsForTheUser: result.manualSteps,
        });
      }

      ctx.previewed.delete(componentName);
      return { installed: true, components: results };
    }

    case 'list_installed': {
      const lock = await readLockfile(ctx.cwd);
      return {
        components: Object.values(lock?.components ?? {}).map((c) => ({
          name: c.name,
          version: c.version,
          implementationId: c.implementationId,
          fileCount: c.files.length,
          installedAsDependencyOf: c.installedAsDependencyOf,
        })),
      };
    }

    case 'check_drift': {
      const lock = await readLockfile(ctx.cwd);
      if (!lock) return { components: [], note: 'no components installed' };

      const project = await detectProject(ctx.cwd);
      const only = args['name'] ? String(args['name']) : null;
      const diffs = [];

      for (const installed of Object.values(lock.components)) {
        if (only && installed.name !== only) continue;
        const found = await registry.get(installed.name);
        if (!found) continue;

        const selection = selectImplementation(found.manifest, project, {
          implementationId: installed.implementationId,
        });
        if (!selection.ok) continue;

        const latestPlan = await planInstall({
          manifest: found.manifest,
          implementation: selection.implementation,
          componentRoot: found.root,
          project,
          providers: installed.providers,
        });

        const diff = await diffComponent({
          projectRoot: ctx.cwd,
          installed,
          latestPlan,
        });
        diffs.push({
          component: diff.component,
          installedVersion: diff.installedVersion,
          availableVersion: diff.availableVersion,
          upToDate: diff.upToDate,
          files: diff.files.filter((f) => f.status !== 'unchanged'),
          blocking: diff.blocking.map((f) => f.path),
        });
      }
      return { components: diffs };
    }

    default:
      return { error: `unknown tool: ${name}` };
  }
}

function summarisePlan(plan: InstallPlan) {
  return {
    name: plan.component,
    version: plan.version,
    implementationId: plan.implementationId,
    filesToCreate: plan.actions.filter((a) => a.kind === 'create-file').map((a) => a.target),
    migrationsToCreate: plan.actions
      .filter((a) => a.kind === 'create-migration')
      .map((a) => a.target),
    conflicts: plan.actions.filter((a) => a.kind === 'conflict').map((a) => a.target),
    dependenciesToAdd: plan.actions
      .filter((a) => a.kind === 'add-dependency')
      .map((a) => `${a.target}@${a.detail}`),
    environmentVariablesRequired: plan.env.map((e) => ({
      name: e.name,
      description: e.description,
      secret: e.secret,
    })),
    manualStepsAfterwards: plan.postInstall,
    effects: plan.effects,
    requiresExplicitApproval: plan.needsApproval,
  };
}

async function buildPlans(
  ctx: ToolContext,
  name: string,
  providers?: Record<string, string>,
): Promise<{ plans: InstallPlan[]; providers: Record<string, string> } | { error: string }> {
  const project = await detectProject(ctx.cwd);
  if (!project.language) {
    return { error: `could not identify a supported project at ${ctx.cwd}` };
  }

  const registry = registryFor(ctx);
  const resolution = await resolveDependencies(registry, name);
  if (!resolution.ok) return { error: resolution.error };

  const lock = await readLockfile(ctx.cwd);
  const hashes = knownHashes(lock);
  const plans: InstallPlan[] = [];

  for (const node of resolution.order) {
    const selection = selectImplementation(node.component.manifest, project, { providers });
    if (!selection.ok) {
      return {
        error:
          `no compatible implementation of "${node.component.manifest.name}": ` +
          selection.rejections.map((r) => `${r.implementationId} (${r.reason})`).join('; '),
      };
    }

    plans.push(
      await planInstall({
        manifest: node.component.manifest,
        implementation: selection.implementation,
        componentRoot: node.component.root,
        project,
        providers,
        knownHashes: hashes,
      }),
    );
  }

  return { plans, providers: providers ?? {} };
}
