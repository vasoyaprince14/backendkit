import { BRAND } from '@bkit/brand';
import { resolveDependencies, selectImplementation } from '@bkit/registry';
import {
  applyPlan,
  knownHashes,
  planInstall,
  readLockfile,
  recordInstall,
  type InstallPlan,
} from '@bkit/installer';
import { buildContext, parseProviders, type GlobalOptions } from '../context.js';
import { confirm, emitJson, fail, heading, keyValue, line, style, symbol } from '../ui.js';

export interface AddOptions extends GlobalOptions {
  dryRun?: boolean;
  yes?: boolean;
  force?: boolean;
  impl?: string;
  provider?: string[];
  allowUnverified?: boolean;
}

const ACTION_LABEL: Record<string, string> = {
  'create-file': style.green('create  '),
  'create-migration': style.magenta('migrate '),
  'skip-identical': style.gray('skip    '),
  'skip-present': style.gray('skip    '),
  conflict: style.red('CONFLICT'),
  'add-dependency': style.blue('depend  '),
  'require-env': style.yellow('env     '),
};

function printPlan(plan: InstallPlan): void {
  heading(`Plan: ${plan.component}@${plan.version}`);
  keyValue(
    'implementation',
    `${plan.implementationId} ${style.gray(`(${plan.language}${plan.framework ? '/' + plan.framework : ''}, ${plan.distribution})`)}`,
  );

  const fileActions = plan.actions.filter(
    (a) => a.kind !== 'add-dependency' && a.kind !== 'require-env',
  );
  const deps = plan.actions.filter((a) => a.kind === 'add-dependency');
  const envs = plan.actions.filter((a) => a.kind === 'require-env');

  if (fileActions.length) {
    line();
    for (const action of fileActions) {
      const label = ACTION_LABEL[action.kind] ?? action.kind;
      const suffix = action.detail ? style.gray(`  ${action.detail}`) : '';
      line(`  ${label} ${action.target}${suffix}`);
    }
  }

  if (deps.length) {
    line();
    for (const action of deps) {
      line(`  ${ACTION_LABEL['add-dependency']} ${action.target}@${action.detail}`);
    }
  }

  if (envs.length) {
    line();
    for (const action of envs) {
      line(`  ${ACTION_LABEL['require-env']} ${action.target} ${style.gray(`— ${action.detail}`)}`);
    }
  }

  for (const warning of plan.warnings) {
    line(`\n  ${symbol.warn} ${style.yellow(warning)}`);
  }
}

export async function addCommand(name: string, options: AddOptions) {
  const ctx = await buildContext(options);
  const providers = parseProviders(options.provider);

  if (!ctx.project.language) {
    fail(
      `could not identify this project (looked for package.json, pyproject.toml, requirements.txt, go.mod in ${ctx.project.root}).\n` +
        `  Run \`${BRAND.bin} doctor\` to see what was checked, or pass --cwd to point at your project.`,
    );
  }

  const resolution = await resolveDependencies(ctx.registry, name);
  if (!resolution.ok) fail(resolution.error);

  const lock = await readLockfile(ctx.project.root);
  const hashes = knownHashes(lock);

  const plans: Array<{ plan: InstallPlan; requestedBy?: string }> = [];

  for (const node of resolution.order) {
    const { manifest } = node.component;
    const selection = selectImplementation(manifest, ctx.project, {
      implementationId: node.requestedBy ? undefined : options.impl,
      providers,
      allowUnverified: options.allowUnverified,
    });

    if (!selection.ok) {
      const detail = selection.rejections
        .map((r) => `    ${r.actionable ? symbol.warn : symbol.fail} ${r.implementationId}: ${r.reason}`)
        .join('\n');
      fail(
        `no compatible implementation of "${manifest.name}" for this project ` +
          `(${ctx.project.language}${ctx.project.framework ? '/' + ctx.project.framework : ''}).\n\n` +
          `  Implementations considered:\n${detail}\n\n` +
          `  Available: ${selection.available.join(', ')}`,
      );
    }

    plans.push({
      plan: await planInstall({
        manifest,
        implementation: selection.implementation,
        componentRoot: node.component.root,
        project: ctx.project,
        providers,
        knownHashes: hashes,
      }),
      requestedBy: node.requestedBy,
    });
  }

  if (ctx.json) {
    emitJson({
      action: 'plan',
      applied: false,
      project: {
        root: ctx.project.root,
        language: ctx.project.language,
        framework: ctx.project.framework,
      },
      plans: plans.map((p) => p.plan),
    });
    if (options.dryRun) return;
  }

  if (!ctx.json) {
    for (const { plan, requestedBy } of plans) {
      printPlan(plan);
      if (requestedBy) {
        line(`  ${style.gray(`required by ${requestedBy}`)}`);
      }
    }
  }

  const conflicts = plans.flatMap(({ plan }) =>
    plan.actions.filter((a) => a.kind === 'conflict'),
  );

  if (options.dryRun) {
    if (!ctx.json) {
      line(`\n${symbol.info} ${style.gray('Dry run — nothing was written.')}\n`);
    }
    return;
  }

  if (conflicts.length > 0 && !options.force) {
    fail(
      `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} already exist with different content:\n` +
        conflicts.map((c) => `    ${c.target} ${style.gray(`(${c.detail})`)}`).join('\n') +
        `\n\n  Nothing was written. Review them, then re-run with --force to overwrite,\n` +
        `  or move your versions aside first.`,
    );
  }

  const needsApproval = plans.some(({ plan }) => plan.needsApproval);
  if (!options.yes) {
    const approved = await confirm(
      needsApproval
        ? style.yellow('This plan requires explicit approval. Apply it?')
        : 'Apply this plan?',
    );
    if (!approved) {
      line(`\n${symbol.info} ${style.gray('Cancelled. Nothing was written.')}\n`);
      return;
    }
  }

  const summaries = [];
  for (const { plan, requestedBy } of plans) {
    const result = await applyPlan(plan, {
      force: options.force,
      providers,
      installedAsDependencyOf: requestedBy,
    });
    await recordInstall(
      ctx.project.root,
      {
        language: ctx.project.language,
        framework: ctx.project.framework ?? undefined,
        packageManager: ctx.project.packageManager ?? undefined,
      },
      result.lockEntry,
    );
    summaries.push({ plan, result });
  }

  if (ctx.json) {
    emitJson({
      action: 'install',
      applied: true,
      components: summaries.map(({ plan, result }) => ({
        name: plan.component,
        version: plan.version,
        implementationId: plan.implementationId,
        filesWritten: result.filesWritten,
        filesSkipped: result.filesSkipped,
        dependencies: result.dependenciesDeclared,
        manualSteps: result.manualSteps,
      })),
    });
    return;
  }

  for (const { plan, result } of summaries) {
    heading(`${symbol.ok} Installed ${plan.component}@${plan.version}`);
    keyValue('files', String(result.filesWritten.length));
    if (result.filesSkipped.length) {
      keyValue('skipped', String(result.filesSkipped.length));
    }

    if (result.manualSteps.length) {
      line(`\n  ${style.bold('Next steps')} ${style.gray('(not performed automatically)')}`);
      for (const step of result.manualSteps) {
        line(`    ${symbol.arrow} ${step}`);
      }
    }
  }

  const verifyCommands = plans
    .map(({ plan }) => plan)
    .filter((p) => p.actions.some((a) => a.kind === 'create-file'));
  if (verifyCommands.length) {
    line(`\n  ${style.gray(`Verify the install: ${BRAND.bin} verify`)}`);
  }
  line(`  ${style.gray(`Tracked in ${BRAND.lockfile}`)}\n`);
}
