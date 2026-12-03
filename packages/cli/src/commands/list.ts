import { BRAND } from '@bkit/brand';
import { readLockfile } from '@bkit/installer';
import { buildContext, type GlobalOptions } from '../context.js';
import { emitJson, heading, keyValue, line, style, symbol } from '../ui.js';

export async function listCommand(options: GlobalOptions) {
  const ctx = await buildContext(options);
  const lock = await readLockfile(ctx.project.root);
  const installed = Object.values(lock?.components ?? {});

  if (ctx.json) {
    emitJson({ project: lock?.project ?? null, components: installed });
    return;
  }

  if (installed.length === 0) {
    line(`\n${symbol.info} No components installed in ${style.gray(ctx.project.root)}`);
    line(style.gray(`  Browse what's available: ${BRAND.bin} search\n`));
    return;
  }

  heading(`${installed.length} installed component${installed.length === 1 ? '' : 's'}`);
  for (const component of installed) {
    const target = component.framework
      ? `${component.language}/${component.framework}`
      : component.language;
    line(`\n  ${style.bold(component.name)} ${style.gray(component.version)}`);
    keyValue('implementation', `${component.implementationId} ${style.gray(`(${target})`)}`);
    keyValue('files', String(component.files.length));
    if (Object.keys(component.providers).length) {
      keyValue(
        'providers',
        Object.entries(component.providers)
          .map(([slot, p]) => `${slot}=${p}`)
          .join(', '),
      );
    }
    if (component.installedAsDependencyOf) {
      keyValue('required by', component.installedAsDependencyOf);
    }
  }
  line();
}
