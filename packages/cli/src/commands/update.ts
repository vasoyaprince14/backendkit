import { BRAND } from '@bkit/brand';
import { selectImplementation } from '@bkit/registry';
import {
  applyUpdate,
  planInstall,
  planUpdate,
  readLockfile,
  recordInstall,
  type UpdateDisposition,
  type UpdatePlan,
} from '@bkit/installer';
import { buildContext, type GlobalOptions } from '../context.js';
import { confirm, emitJson, fail, heading, line, style, symbol } from '../ui.js';

export interface UpdateOptions extends GlobalOptions {
  dryRun?: boolean;
  yes?: boolean;
  /** Apply everything that is safe, leaving conflicts for later. */
  partial?: boolean;
  /** Overwrite local edits. */
  force?: boolean;
}

const LABEL: Record<UpdateDisposition, string> = {
  update: style.green('update  '),
  create: style.green('create  '),
  current: style.gray('current '),
  'keep-yours': style.cyan('yours   '),
  'keep-yours-unchanged-upstream': style.cyan('yours   '),
  conflict: style.red('CONFLICT'),
  deleted: style.magenta('deleted '),
};

const EXPLANATION: Partial<Record<UpdateDisposition, string>> = {
  'keep-yours': 'declared editable — your version kept',
  'keep-yours-unchanged-upstream': 'you edited it; upstream did not change it',
  conflict: 'you edited it AND upstream changed it',
  deleted: 'you removed it; not restored',
};

function printPlan(plan: UpdatePlan): void {
  const version =
    plan.fromVersion === plan.toVersion
      ? style.gray(plan.fromVersion)
      : `${style.gray(plan.fromVersion)} ${symbol.arrow} ${style.green(plan.toVersion)}`;

  heading(`${plan.component} ${version}`);

  const interesting = plan.actions.filter((a) => a.disposition !== 'current');
  if (interesting.length === 0) {
    line(`  ${symbol.ok} ${style.gray('already up to date')}`);
    return;
  }

  for (const action of interesting) {
    const note = EXPLANATION[action.disposition];
    line(
      `  ${LABEL[action.disposition]} ${action.path}` +
        (note ? style.gray(`  ${note}`) : ''),
    );
  }
}

export async function updateCommand(name: string | undefined, options: UpdateOptions) {
  const ctx = await buildContext(options);
  const lock = await readLockfile(ctx.project.root);

  if (!lock || Object.keys(lock.components).length === 0) {
    fail('no components are installed in this project');
  }

  if (!ctx.project.language) {
    // Detection must still work: an update re-plans against the current
    // project, and planning without a language would resolve file targets
    // against the wrong layout.
    fail(
      `could not identify this project at ${ctx.project.root}. ` +
        `Run \`${BRAND.bin} doctor\` to see what was checked.`,
    );
  }

  const targets = name
    ? [lock.components[name]].filter(Boolean)
    : Object.values(lock.components);
  if (targets.length === 0) fail(`component "${name}" is not installed here`);

  const plans = [];

  for (const installed of targets) {
    if (!installed) continue;

    const found = await ctx.registry.get(installed.name);
    if (!found) {
      line(`\n${symbol.warn} ${installed.name} is no longer in the registry; skipping`);
      continue;
    }

    // Pin to the implementation that was originally installed. Silently
    // switching implementations during an update would rewrite the component
    // in a different language or framework, which is never what `update` means.
    const selection = selectImplementation(found.manifest, ctx.project, {
      implementationId: installed.implementationId,
    });
    if (!selection.ok) {
      line(
        `\n${symbol.warn} ${installed.name}: implementation "${installed.implementationId}" ` +
          `is no longer available; skipping`,
      );
      continue;
    }

    const latestPlan = await planInstall({
      manifest: found.manifest,
      implementation: selection.implementation,
      componentRoot: found.root,
      project: ctx.project,
      providers: installed.providers,
    });

    plans.push({
      installed,
      plan: await planUpdate({
        projectRoot: ctx.project.root,
        installed,
        latestPlan,
      }),
    });
  }

  if (ctx.json) {
    emitJson({
      action: 'update-plan',
      applied: false,
      plans: plans.map((p) => p.plan),
    });
    if (options.dryRun) return;
  } else {
    for (const { plan } of plans) printPlan(plan);
  }

  const actionable = plans.filter(({ plan }) => !plan.upToDate);
  const totalConflicts = plans.reduce((sum, { plan }) => sum + plan.conflicts.length, 0);

  if (actionable.length === 0) {
    if (!ctx.json) line(`\n${symbol.ok} ${style.green('everything is up to date')}\n`);
    return;
  }

  if (options.dryRun) {
    if (!ctx.json) line(`\n${symbol.info} ${style.gray('Dry run — nothing was written.')}\n`);
    return;
  }

  if (totalConflicts > 0 && !options.partial && !options.force) {
    fail(
      `${totalConflicts} file(s) were changed both by you and upstream. Nothing was written.\n\n` +
        `  Review them with \`${BRAND.bin} diff\`, then choose:\n` +
        `    --partial  update everything else and leave these alone\n` +
        `    --force    overwrite your changes\n\n` +
        `  Your edits are safe either way until you pick one.`,
    );
  }

  if (!options.yes) {
    const approved = await confirm(
      options.force
        ? style.yellow('This will OVERWRITE your local edits. Continue?')
        : 'Apply this update?',
    );
    if (!approved) {
      line(`\n${symbol.info} ${style.gray('Cancelled. Nothing was written.')}\n`);
      return;
    }
  }

  const results = [];
  for (const { installed, plan } of plans) {
    if (plan.upToDate) continue;

    const result = await applyUpdate(plan, installed, {
      projectRoot: ctx.project.root,
      partial: options.partial,
      force: options.force,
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
    results.push({ plan, result });
  }

  if (ctx.json) {
    emitJson({
      action: 'update',
      applied: true,
      components: results.map(({ plan, result }) => ({
        name: plan.component,
        version: result.lockEntry.version,
        complete: result.complete,
        updated: result.updated,
        created: result.created,
        kept: result.kept,
        conflicts: result.conflicts,
      })),
    });
    return;
  }

  for (const { plan, result } of results) {
    const mark = result.complete ? symbol.ok : symbol.warn;
    heading(`${mark} ${plan.component} ${style.gray(result.lockEntry.version)}`);
    line(
      `  ${result.updated.length} updated, ${result.created.length} created, ` +
        `${result.kept.length} kept`,
    );

    if (!result.complete) {
      line(
        `\n  ${symbol.warn} ${style.yellow(
          `${result.conflicts.length} file(s) left at your version:`,
        )}`,
      );
      for (const path of result.conflicts) line(`    ${path}`);
      line(
        style.gray(
          `\n  The component stays recorded at ${result.lockEntry.version} until these are resolved,\n` +
            `  so it does not report itself as updated when it is not.`,
        ),
      );
    }
  }
  line(`\n  ${style.gray(`Re-check with ${BRAND.bin} verify`)}\n`);
}
