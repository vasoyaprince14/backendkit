import { BRAND } from '@bkit/brand';
import { readLockfile } from '@bkit/installer';
import { buildContext, type GlobalOptions } from '../context.js';
import { emitJson, heading, keyValue, line, style, symbol } from '../ui.js';

/**
 * Explain what we think this project is and why.
 *
 * Detection failures are the single most likely reason a first install goes
 * wrong, so this command exists to make detection auditable rather than magic.
 */
export async function doctorCommand(options: GlobalOptions) {
  const ctx = await buildContext(options);
  const lock = await readLockfile(ctx.project.root);
  const problems: string[] = [];

  if (!ctx.project.language) {
    problems.push('No supported project manifest found. Components cannot be installed here.');
  }
  if (ctx.project.language && !ctx.project.framework) {
    problems.push(
      'A language was detected but no framework. Framework-specific components will be rejected.',
    );
  }
  if (lock && lock.project.language !== ctx.project.language) {
    problems.push(
      `Lockfile records language "${lock.project.language}" but this project now detects ` +
        `"${ctx.project.language}". Installed components may no longer fit.`,
    );
  }

  const missingEnv: string[] = [];
  for (const component of Object.values(lock?.components ?? {})) {
    const found = await ctx.registry.get(component.name);
    const impl = found?.manifest.implementations.find(
      (i) => i.id === component.implementationId,
    );
    for (const variable of impl?.env ?? []) {
      if (variable.required && !process.env[variable.name]) {
        missingEnv.push(`${variable.name} (${component.name})`);
      }
    }
  }

  if (ctx.json) {
    emitJson({
      project: ctx.project,
      installedCount: Object.keys(lock?.components ?? {}).length,
      problems,
      missingEnv,
      healthy: problems.length === 0,
    });
    return;
  }

  heading('Project');
  keyValue('root', ctx.project.root);
  keyValue('language', ctx.project.language ?? style.red('not detected'));
  keyValue(
    'framework',
    ctx.project.framework
      ? `${ctx.project.framework}${ctx.project.frameworkVersion ? ` ${style.gray(ctx.project.frameworkVersion)}` : ''}`
      : style.yellow('not detected'),
  );
  keyValue('package manager', ctx.project.packageManager ?? style.gray('—'));
  keyValue('orm', ctx.project.orm ?? style.gray('—'));
  keyValue('database', ctx.project.database ?? style.gray('—'));
  keyValue('source dir', ctx.project.srcDir);

  heading('Evidence');
  if (ctx.project.evidence.length === 0) {
    line(`  ${style.gray('nothing found')}`);
  }
  for (const item of ctx.project.evidence) {
    line(`  ${symbol.bullet} ${style.bold(item.signal)} ${symbol.arrow} ${item.implies}`);
  }

  heading('Installed');
  const count = Object.keys(lock?.components ?? {}).length;
  line(count === 0 ? `  ${style.gray('none')}` : `  ${count} component(s) — run \`${BRAND.bin} list\``);

  if (missingEnv.length) {
    heading('Missing environment variables');
    for (const name of missingEnv) {
      line(`  ${symbol.warn} ${style.yellow(name)}`);
    }
    line(style.gray('\n  (checked against this shell; your runtime may load them elsewhere)'));
  }

  heading(problems.length === 0 ? `${symbol.ok} No problems found` : 'Problems');
  for (const problem of problems) {
    line(`  ${symbol.fail} ${problem}`);
  }
  line();

  if (problems.length > 0) process.exitCode = 1;
}
