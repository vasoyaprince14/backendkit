import { buildContext, type GlobalOptions } from '../context.js';
import { emitJson, fail, heading, keyValue, line, style, symbol } from '../ui.js';

export async function inspectCommand(name: string, options: GlobalOptions) {
  const ctx = await buildContext(options);
  const found = await ctx.registry.get(name);
  if (!found) fail(`component "${name}" not found in the registry`);

  const { manifest } = found;

  if (ctx.json) {
    emitJson(manifest);
    return;
  }

  heading(`${manifest.name} ${style.gray(manifest.version)}`);
  line(`  ${manifest.description}\n`);
  keyValue('type', manifest.type);
  keyValue('category', manifest.category);
  keyValue('license', manifest.license);
  if (manifest.capabilities.length) {
    keyValue('capabilities', manifest.capabilities.join(', '));
  }
  if (manifest.dependsOn.length) {
    keyValue('depends on', manifest.dependsOn.map((d) => d.name).join(', '));
  }
  if (manifest.integratesWith.length) {
    keyValue('integrates with', manifest.integratesWith.join(', '));
  }

  // The invariants are the actual product. Show them prominently: this is the
  // list of edge cases a from-scratch implementation typically misses.
  if (manifest.contract.invariants.length) {
    heading(`Guaranteed behaviour (${manifest.contract.invariants.length} invariants)`);
    for (const invariant of manifest.contract.invariants) {
      line(`  ${symbol.ok} ${style.bold(invariant.id)}`);
      line(`    ${invariant.description}`);
      if (invariant.rationale) {
        line(`    ${style.gray(invariant.rationale)}`);
      }
    }
  }

  heading('Implementations');
  for (const impl of manifest.implementations) {
    const tier =
      impl.status === 'verified'
        ? style.green('verified')
        : impl.status === 'maintainer-reviewed'
          ? style.yellow(impl.status)
          : style.gray(impl.status);

    const target = impl.framework ? `${impl.language} / ${impl.framework}` : impl.language;
    line(`\n  ${style.bold(impl.id)}  ${tier}`);
    keyValue('target', target + (impl.frameworkRange ? style.gray(` ${impl.frameworkRange}`) : ''));
    keyValue('distribution', impl.distribution);

    const providerSlots = Object.entries(impl.providers);
    if (providerSlots.length) {
      for (const [slot, list] of providerSlots) {
        const def = impl.defaultProviders[slot];
        keyValue(
          `provider:${slot}`,
          list.map((p) => (p === def ? style.bold(p + ' (default)') : p)).join(', '),
        );
      }
    }
    if (impl.env.length) {
      keyValue('env', impl.env.map((e) => e.name).join(', '));
    }
    const effects: string[] = [];
    if (impl.effects.writesFiles) effects.push('writes files');
    if (impl.effects.addsDependencies) effects.push('adds dependencies');
    if (impl.effects.createsMigrations) effects.push('creates migrations');
    if (impl.effects.createsCloudResources) effects.push(style.yellow('creates cloud resources'));
    keyValue('effects', effects.join(', ') || 'none');
  }

  const match = manifest.implementations.find(
    (i) =>
      i.language === ctx.project.language &&
      (!i.framework || i.framework === ctx.project.framework),
  );
  heading('This project');
  keyValue(
    'detected',
    `${ctx.project.language ?? 'unknown'}${ctx.project.framework ? ` / ${ctx.project.framework}` : ''}`,
  );
  keyValue(
    'compatible',
    match ? style.green(`yes — ${match.id}`) : style.red('no matching implementation'),
  );
  line();
}
