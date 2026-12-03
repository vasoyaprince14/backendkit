import { selectImplementation } from '@bkit/registry';
import { diffComponent, planInstall, readLockfile, type FileStatus } from '@bkit/installer';
import { buildContext, type GlobalOptions } from '../context.js';
import { emitJson, fail, heading, line, style, symbol } from '../ui.js';

const STATUS_LABEL: Record<FileStatus, string> = {
  unchanged: style.gray('unchanged       '),
  'locally-modified': style.cyan('yours           '),
  'upstream-changed': style.yellow('upstream        '),
  'both-changed': style.red('BOTH (conflict) '),
  deleted: style.magenta('deleted         '),
  untracked: style.green('new upstream    '),
};

export async function diffCommand(name: string | undefined, options: GlobalOptions) {
  const ctx = await buildContext(options);
  const lock = await readLockfile(ctx.project.root);
  if (!lock || Object.keys(lock.components).length === 0) {
    fail('no components are installed in this project');
  }

  const targets = name
    ? [lock.components[name]].filter(Boolean)
    : Object.values(lock.components);
  if (targets.length === 0) fail(`component "${name}" is not installed here`);

  const diffs = [];
  for (const installed of targets) {
    if (!installed) continue;
    const found = await ctx.registry.get(installed.name);
    if (!found) {
      line(`\n${symbol.warn} ${installed.name} is installed but no longer in the registry`);
      continue;
    }

    const selection = selectImplementation(found.manifest, ctx.project, {
      implementationId: installed.implementationId,
    });
    if (!selection.ok) continue;

    const latestPlan = await planInstall({
      manifest: found.manifest,
      implementation: selection.implementation,
      componentRoot: found.root,
      project: ctx.project,
      providers: installed.providers,
    });

    diffs.push(
      await diffComponent({ projectRoot: ctx.project.root, installed, latestPlan }),
    );
  }

  if (ctx.json) {
    emitJson({ diffs });
    return;
  }

  for (const diff of diffs) {
    const versionNote =
      diff.installedVersion === diff.availableVersion
        ? style.gray(diff.installedVersion)
        : `${style.gray(diff.installedVersion)} ${symbol.arrow} ${style.green(diff.availableVersion)}`;

    heading(`${diff.component} ${versionNote}`);

    const interesting = diff.files.filter((f) => f.status !== 'unchanged');
    if (interesting.length === 0) {
      line(`  ${symbol.ok} ${style.gray('no drift — identical to what was installed')}`);
      continue;
    }

    for (const file of interesting) {
      const editableNote = file.editable ? style.gray(' (declared editable)') : '';
      line(`  ${STATUS_LABEL[file.status]} ${file.path}${editableNote}`);
    }

    if (diff.blocking.length > 0) {
      line(
        `\n  ${symbol.warn} ${style.yellow(
          `${diff.blocking.length} file${diff.blocking.length === 1 ? '' : 's'} would be overwritten by an update.`,
        )}`,
      );
      line(style.gray('    An update will refuse to touch these until you resolve them.'));
    }
  }
  line();
}
