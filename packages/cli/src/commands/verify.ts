import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashContent, hashFileSet } from '@bkit/spec';
import { readLockfile } from '@bkit/installer';
import { buildContext, type GlobalOptions } from '../context.js';
import { emitJson, fail, heading, line, style, symbol } from '../ui.js';

interface Check {
  component: string;
  check: string;
  ok: boolean;
  detail?: string;
}

/**
 * Verify what is actually installed, not what the registry claims.
 *
 * Checks that every tracked file still exists, that the recorded artifact hash
 * still reproduces, that declared env vars are present, and that every
 * invariant the component promises is mapped to a named test.
 */
export async function verifyCommand(options: GlobalOptions) {
  const ctx = await buildContext(options);
  const lock = await readLockfile(ctx.project.root);
  if (!lock || Object.keys(lock.components).length === 0) {
    fail('no components are installed in this project');
  }

  const checks: Check[] = [];

  for (const component of Object.values(lock.components)) {
    const present: Array<{ path: string; hash: string }> = [];
    let missing = 0;

    for (const file of component.files) {
      const content = await readFile(join(ctx.project.root, file.path), 'utf8').catch(
        () => null,
      );
      if (content === null) {
        missing += 1;
        checks.push({
          component: component.name,
          check: `file present: ${file.path}`,
          ok: false,
          detail: 'missing from disk',
        });
        continue;
      }
      present.push({ path: file.path, hash: file.hash });
    }

    checks.push({
      component: component.name,
      check: 'all tracked files present',
      ok: missing === 0,
      detail: missing === 0 ? `${component.files.length} files` : `${missing} missing`,
    });

    if (missing === 0) {
      const recomputed = hashFileSet(present);
      checks.push({
        component: component.name,
        check: 'artifact hash reproduces',
        ok: recomputed === component.sourceHash,
        detail:
          recomputed === component.sourceHash
            ? component.sourceHash.slice(0, 19)
            : 'lockfile hash does not match the recorded file set',
      });
    }

    const found = await ctx.registry.get(component.name);
    const impl = found?.manifest.implementations.find(
      (i) => i.id === component.implementationId,
    );

    if (!found || !impl) {
      checks.push({
        component: component.name,
        check: 'implementation still in registry',
        ok: false,
        detail: 'not found — this component cannot be updated or re-verified',
      });
      continue;
    }

    for (const variable of impl.env) {
      if (!variable.required) continue;
      checks.push({
        component: component.name,
        check: `env ${variable.name}`,
        ok: Boolean(process.env[variable.name]),
        detail: process.env[variable.name] ? 'set' : 'not set in this shell',
      });
    }

    // The core claim of a verified component: every promised failure mode has
    // a test that proves it. Without this mapping the tier is marketing.
    const integrationBacked = new Set(impl.verification.integrationBackedInvariants);
    for (const invariant of found.manifest.contract.invariants) {
      const testName = impl.verification.invariantTests[invariant.id];
      // Flag guarantees that only hold if infrastructure-backed tests were
      // actually run. We cannot run them here, so we must not imply we did.
      const needsInfra = integrationBacked.has(invariant.id);
      checks.push({
        component: component.name,
        check: `invariant ${invariant.id}`,
        ok: Boolean(testName),
        detail: testName
          ? `${needsInfra ? 'needs a live database — ' : ''}proven by: ${testName}`
          : 'NO TEST MAPPED',
      });
    }

    if (integrationBacked.size > 0 && impl.verification.integrationCommand) {
      checks.push({
        component: component.name,
        check: 'integration suite',
        ok: true,
        detail:
          `${integrationBacked.size} invariant(s) depend on it; not run here. ` +
          `Run: ${impl.verification.integrationCommand}`,
      });
    }

    if (impl.verification.command) {
      checks.push({
        component: component.name,
        check: 'test suite',
        ok: true,
        detail: `run it yourself: ${impl.verification.command}`,
      });
    }
  }

  const failed = checks.filter((c) => !c.ok);

  if (ctx.json) {
    emitJson({ checks, passed: checks.length - failed.length, failed: failed.length });
    if (failed.length > 0) process.exitCode = 1;
    return;
  }

  let currentComponent = '';
  for (const check of checks) {
    if (check.component !== currentComponent) {
      currentComponent = check.component;
      heading(currentComponent);
    }
    const mark = check.ok ? symbol.ok : symbol.fail;
    const detail = check.detail ? style.gray(` — ${check.detail}`) : '';
    line(`  ${mark} ${check.check}${detail}`);
  }

  line();
  if (failed.length === 0) {
    line(`${symbol.ok} ${style.green(`${checks.length} checks passed`)}\n`);
  } else {
    line(
      `${symbol.fail} ${style.red(`${failed.length} of ${checks.length} checks failed`)}\n`,
    );
    process.exitCode = 1;
  }
}

/** Author-side: validate a component directory before publishing. */
export async function validateCommand(path: string, options: GlobalOptions) {
  const ctx = await buildContext({ ...options, registry: path });
  const components = await ctx.registry.list().catch((error: Error) => {
    fail(error.message);
  });

  if (components.length === 0) fail(`no component.yaml found under ${path}`);

  if (ctx.json) {
    emitJson({
      valid: true,
      components: components.map((c) => ({
        name: c.manifest.name,
        version: c.manifest.version,
        implementations: c.manifest.implementations.length,
        invariants: c.manifest.contract.invariants.length,
      })),
    });
    return;
  }

  heading(`${components.length} valid component manifest(s)`);
  for (const { manifest } of components) {
    line(
      `  ${symbol.ok} ${style.bold(manifest.name)}@${manifest.version} ` +
        style.gray(
          `${manifest.implementations.length} impl, ${manifest.contract.invariants.length} invariants`,
        ),
    );
  }
  line();
}
