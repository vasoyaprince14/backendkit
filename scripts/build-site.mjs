#!/usr/bin/env node
/**
 * Generate the static site from the registry index.
 *
 * The page is built FROM `registry/index.json`, never hand-written, so the
 * component list, invariant counts and implementation matrix cannot drift
 * from what the registry actually contains. If a claim appears on the site,
 * a manifest asserted it.
 */
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = join(REPO_ROOT, 'registry', 'index.json');
const OUT_DIR = join(REPO_ROOT, 'site');

const REPO_URL = process.env.REPO_URL ?? 'https://github.com/vasoyaprince14/backendkit';

/** Escape for HTML text nodes and attribute values. */
function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function implBadge(impl) {
  const target = impl.framework ? `${impl.language}/${impl.framework}` : impl.language;
  return `<span class="impl impl--${esc(impl.status)}">${esc(target)}</span>`;
}

function componentCard(component) {
  const impls = component.implementations.map(implBadge).join('');
  const deps = component.dependsOn.length
    ? `<p class="dep">requires <code>${component.dependsOn.map((d) => esc(d.name)).join('</code>, <code>')}</code></p>`
    : '';

  const invariants = component.invariants
    .map((id) => `<li><code>${esc(id)}</code></li>`)
    .join('');

  return `
    <article class="card">
      <header>
        <h3>${esc(component.name)}<span class="ver">${esc(component.version)}</span></h3>
        <div class="impls">${impls}</div>
      </header>
      <p>${esc(component.description)}</p>
      ${deps}
      <details>
        <summary><strong>${component.invariantCount}</strong> enumerated failure modes, each proven by a test</summary>
        <ul class="invariants">${invariants}</ul>
      </details>
      <pre class="cmd"><code>bkit add ${esc(component.name)}</code></pre>
    </article>`;
}

function page(index) {
  const totalInvariants = index.components.reduce((n, c) => n + c.invariantCount, 0);
  const totalImpls = index.components.reduce((n, c) => n + c.implementations.length, 0);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BackendKit — verified backend components</title>
<meta name="description" content="A component is a language-neutral contract enumerating the production failure modes it handles, plus implementations that prove each one with a test.">
<meta property="og:title" content="BackendKit">
<meta property="og:description" content="Verified backend components, installed as source you own. The value is the enumerated failure list, not the code.">
<meta property="og:type" content="website">
<style>
  :root {
    --bg: #0d1117; --panel: #161b22; --line: #30363d;
    --text: #e6edf3; --dim: #8b949e; --accent: #58a6ff; --ok: #3fb950; --warn: #d29922;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .wrap { max-width: 860px; margin: 0 auto; padding: 0 24px; }
  header.hero { padding: 88px 0 56px; }
  h1 { font-size: 44px; line-height: 1.1; margin: 0 0 16px; letter-spacing: -0.02em; }
  .tag { color: var(--dim); font-size: 20px; margin: 0 0 32px; max-width: 46ch; }
  .status {
    display: inline-block; padding: 4px 10px; border: 1px solid var(--warn);
    color: var(--warn); border-radius: 999px; font-size: 13px; margin-bottom: 28px;
  }
  pre { background: var(--panel); border: 1px solid var(--line); border-radius: 8px;
        padding: 14px 16px; overflow-x: auto; font-family: var(--mono); font-size: 14px; margin: 0 0 16px; }
  code { font-family: var(--mono); }
  .cmd { margin-top: 16px; }
  .cta { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 24px; }
  .btn { display: inline-block; padding: 10px 18px; border-radius: 8px; text-decoration: none;
         border: 1px solid var(--line); color: var(--text); font-size: 15px; }
  .btn--p { background: var(--accent); border-color: var(--accent); color: #04121f; font-weight: 600; }
  section { padding: 44px 0; border-top: 1px solid var(--line); }
  h2 { font-size: 26px; margin: 0 0 12px; letter-spacing: -0.01em; }
  .lede { color: var(--dim); margin: 0 0 28px; max-width: 62ch; }
  .stats { display: flex; gap: 36px; flex-wrap: wrap; margin: 0 0 8px; }
  .stat b { display: block; font-size: 30px; line-height: 1.2; }
  .stat span { color: var(--dim); font-size: 13px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
          padding: 20px 22px; margin-bottom: 18px; }
  .card header { display: flex; justify-content: space-between; align-items: center;
                 gap: 12px; flex-wrap: wrap; padding: 0; }
  .card h3 { margin: 0; font-size: 19px; font-family: var(--mono); }
  .ver { color: var(--dim); font-size: 13px; font-weight: 400; margin-left: 8px; }
  .card p { color: var(--dim); font-size: 15px; margin: 12px 0; }
  .dep { font-size: 13px !important; }
  .impl { display: inline-block; font-size: 12px; font-family: var(--mono);
          padding: 3px 9px; border-radius: 999px; margin-left: 6px;
          border: 1px solid var(--line); color: var(--dim); }
  .impl--verified { border-color: var(--ok); color: var(--ok); }
  details { margin: 14px 0 0; }
  summary { cursor: pointer; font-size: 14px; color: var(--text); }
  summary strong { color: var(--accent); }
  .invariants { columns: 2; font-family: var(--mono); font-size: 12.5px;
                color: var(--dim); margin: 12px 0 0; padding-left: 18px; }
  .invariants li { margin-bottom: 4px; break-inside: avoid; }
  .note { background: var(--panel); border-left: 3px solid var(--warn);
          padding: 14px 18px; border-radius: 0 8px 8px 0; color: var(--dim); font-size: 15px; }
  footer { padding: 44px 0 72px; color: var(--dim); font-size: 14px; border-top: 1px solid var(--line); }
  a { color: var(--accent); }
  @media (max-width: 620px) { h1 { font-size: 32px; } .invariants { columns: 1; } }
</style>
</head>
<body>
<div class="wrap">

<header class="hero">
  <div class="status">Early — ${index.componentCount} components, no hosted install yet</div>
  <h1>Backend components whose guarantees are written down.</h1>
  <p class="tag">
    A component here is not a snippet. It is a language-neutral contract that
    <strong>enumerates the production failure modes it handles</strong>, plus
    implementations that each prove every one with a named test.
  </p>
  <pre><code>git clone ${esc(REPO_URL)}
npm install &amp;&amp; npm run build
node packages/cli/dist/bin.js add webhook-engine --cwd /your/project</code></pre>
  <div class="cta">
    <a class="btn btn--p" href="${esc(REPO_URL)}">View on GitHub</a>
    <a class="btn" href="./index.json">registry/index.json</a>
  </div>
</header>

<section>
  <h2>Why a list beats a snippet</h2>
  <p class="lede">
    Generating backend code stopped being the hard part. Knowing which ten
    things break it in production did not. Ask an agent to handle webhooks and
    you get something plausible that handles maybe three of them — the three
    that appear in tutorials. The rest you find at 3am.
  </p>
  <div class="stats">
    <div class="stat"><b>${totalInvariants}</b><span>failure modes enumerated</span></div>
    <div class="stat"><b>${totalImpls}</b><span>implementations</span></div>
    <div class="stat"><b>${index.languages.length}</b><span>languages</span></div>
  </div>
</section>

<section>
  <h2>Components</h2>
  <p class="lede">
    Expand any component to see what it actually promises. The schema refuses
    to validate an implementation claiming <code>verified</code> that has not
    mapped every invariant to a test.
  </p>
  ${index.components.map(componentCard).join('\n')}
</section>

<section>
  <h2>What it will not do</h2>
  <p class="lede">The installer assumes components are hostile.</p>
  <ul>
    <li>Never runs install scripts, migrations, or your package manager.</li>
    <li>A component may only write inside the project it is installed into —
        enforced at the schema <em>and</em> at the final resolved path.</li>
    <li>Component text is stripped of terminal control characters, so a
        manifest cannot forge its own “all checks passed”.</li>
    <li>Existing files are a conflict, not an overwrite.</li>
  </ul>
  <p class="note">
    A pre-publication audit found a <strong>critical path-traversal</strong> in
    this installer: a component could write to <code>~/.ssh</code> or
    <code>.git/hooks</code>. It is fixed, with 18 tests covering the bypasses.
    It is stated here rather than quietly patched — a registry asking for your
    trust should show its scars.
  </p>
</section>

<section>
  <h2>Honest status</h2>
  <p class="lede">
    ${index.componentCount} components. The CLI, installer, drift-aware updates
    and an MCP server for coding agents all work. There is no hosted
    installation yet — this page serves the registry index; components are
    installed from a clone. No external security audit has been done.
  </p>
  <p class="lede">
    If your webhook or billing implementation handles something the lists above
    miss, that is the most valuable thing you could contribute.
  </p>
</section>

<footer class="wrap">
  Apache-2.0 · index generated ${esc(index.generatedAt.slice(0, 10))} ·
  <a href="${esc(REPO_URL)}">source</a> ·
  <a href="${esc(REPO_URL)}/blob/main/CONTRIBUTING.md">contributing</a>
  <br><br>
  “BackendKit” is a working name and has not been trademark-cleared.
</footer>

</div>
</body>
</html>
`;
}

async function main() {
  let index;
  try {
    index = JSON.parse(await readFile(INDEX, 'utf8'));
  } catch {
    process.stderr.write('run `npm run registry:build` first\n');
    process.exit(1);
  }

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, 'index.html'), page(index), 'utf8');
  // Serve the machine-readable index alongside the page, so the same URL
  // origin can later back a real registry client.
  await copyFile(INDEX, join(OUT_DIR, 'index.json'));
  // Tell Pages not to run Jekyll over it.
  await writeFile(join(OUT_DIR, '.nojekyll'), '', 'utf8');

  process.stdout.write(
    `site/: index.html + index.json (${index.componentCount} components)\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exit(1);
});
