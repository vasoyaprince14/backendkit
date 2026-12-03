import { buildContext, type GlobalOptions } from '../context.js';
import { emitJson, heading, line, style, symbol } from '../ui.js';
import { BRAND } from '@bkit/brand';

export async function searchCommand(query: string | undefined, options: GlobalOptions) {
  const ctx = await buildContext(options);
  const results = await ctx.registry.search(query ?? '');

  if (ctx.json) {
    emitJson({
      query: query ?? '',
      count: results.length,
      results: results.map(({ manifest }) => ({
        name: manifest.name,
        version: manifest.version,
        type: manifest.type,
        category: manifest.category,
        description: manifest.description,
        capabilities: manifest.capabilities,
        implementations: manifest.implementations.map((i) => ({
          id: i.id,
          language: i.language,
          framework: i.framework,
          status: i.status,
          distribution: i.distribution,
        })),
      })),
    });
    return;
  }

  if (results.length === 0) {
    line(`\n${symbol.warn} No components match ${style.bold(query ?? '')}.`);
    line(style.gray(`  The registry currently has few components — this is week one.`));
    line(style.gray(`  Run \`${BRAND.bin} search\` with no query to list everything.\n`));
    return;
  }

  heading(`${results.length} component${results.length === 1 ? '' : 's'}`);
  for (const { manifest } of results) {
    const impls = manifest.implementations
      .map((i) => {
        const label = i.framework ? `${i.language}/${i.framework}` : i.language;
        return i.status === 'verified' ? style.green(label) : style.gray(`${label} (${i.status})`);
      })
      .join(style.gray(' · '));

    line(`\n  ${style.bold(manifest.name)} ${style.gray(manifest.version)}  ${style.gray(`[${manifest.type}]`)}`);
    line(`  ${manifest.description}`);
    line(`  ${impls}`);
    line(style.gray(`  ${BRAND.bin} add ${manifest.name}`));
  }
  line();
}
