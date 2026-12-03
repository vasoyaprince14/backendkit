import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callTool, createContext, TOOL_DEFINITIONS } from '../src/tools';

/**
 * The approval gate is the security-relevant claim of the MCP layer: an agent
 * must not be able to write files into someone's project without the plan
 * having been shown and approved. That claim gets tests.
 */

const REGISTRY = join(import.meta.dirname, '..', '..', '..', 'components');
const created: string[] = [];

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bkit-mcp-'));
  created.push(root);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      dependencies: { '@nestjs/core': '^11.0.1', '@nestjs/common': '^11.0.1' },
      devDependencies: { typescript: '^5.7.2' },
    }),
    'utf8',
  );
  await writeFile(join(root, 'tsconfig.json'), '{}', 'utf8');
  await writeFile(join(root, 'package-lock.json'), '', 'utf8');
  return root;
}

async function fileCount(root: string): Promise<number> {
  const entries = await readdir(join(root, 'src'), { recursive: true }).catch(() => []);
  return entries.length;
}

after(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('MCP tool surface', () => {
  test('exposes no tool that executes arbitrary commands', () => {
    // The product principle: an agent can plan and write component files.
    // Running migrations, package managers or shell commands stays with the
    // human. A tool named like an escape hatch is a regression.
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    for (const forbidden of ['run', 'exec', 'shell', 'command', 'migrate', 'bash']) {
      assert.equal(
        names.some((n) => n.includes(forbidden)),
        false,
        `tool surface must not expose "${forbidden}"`,
      );
    }
  });

  test('every tool has a description an agent can act on', () => {
    for (const tool of TOOL_DEFINITIONS) {
      assert.ok(tool.description.length > 40, `${tool.name} needs a real description`);
    }
  });
});

describe('approval gate', () => {
  test('install without userApproved writes nothing', async () => {
    const root = await project();
    const ctx = createContext(root, REGISTRY);
    const before = await fileCount(root);

    const result = await callTool(ctx, 'install_component', {
      name: 'webhook-engine',
      userApproved: false,
    });

    assert.equal(result['installed'], false);
    assert.match(String(result['error']), /userApproved/);
    assert.equal(await fileCount(root), before, 'nothing may be written');
  });

  test('install without a prior preview writes nothing', async () => {
    // Approval has to be approval OF something. Claiming it without ever
    // having shown a plan is the obvious bypass.
    const root = await project();
    const ctx = createContext(root, REGISTRY);
    const before = await fileCount(root);

    const result = await callTool(ctx, 'install_component', {
      name: 'webhook-engine',
      userApproved: true,
    });

    assert.equal(result['installed'], false);
    assert.match(String(result['error']), /preview_installation/);
    assert.equal(await fileCount(root), before);
  });

  test('preview writes nothing but returns the full change set', async () => {
    const root = await project();
    const ctx = createContext(root, REGISTRY);
    const before = await fileCount(root);

    const result = (await callTool(ctx, 'preview_installation', {
      name: 'webhook-engine',
    })) as { components: Array<Record<string, unknown>>; writesNothing: boolean };

    assert.equal(result.writesNothing, true);
    assert.equal(await fileCount(root), before);

    const plan = result.components[0]!;
    assert.ok((plan['filesToCreate'] as string[]).length > 0);
    assert.ok((plan['environmentVariablesRequired'] as unknown[]).length > 0);
    assert.ok((plan['manualStepsAfterwards'] as string[]).length > 0);
  });

  test('preview then approved install writes the component', async () => {
    const root = await project();
    const ctx = createContext(root, REGISTRY);

    await callTool(ctx, 'preview_installation', { name: 'webhook-engine' });
    const result = (await callTool(ctx, 'install_component', {
      name: 'webhook-engine',
      userApproved: true,
    })) as { installed: boolean; components: Array<Record<string, unknown>> };

    assert.equal(result.installed, true);
    assert.ok((result.components[0]!['filesWritten'] as number) > 0);
    // Manual steps are RETURNED, never performed.
    assert.ok((result.components[0]!['manualStepsForTheUser'] as string[]).length > 0);
  });

  test('approval is consumed, so a second install needs a fresh preview', async () => {
    // Otherwise one approval authorises unlimited later writes.
    const root = await project();
    const ctx = createContext(root, REGISTRY);

    await callTool(ctx, 'preview_installation', { name: 'webhook-engine' });
    await callTool(ctx, 'install_component', {
      name: 'webhook-engine',
      userApproved: true,
    });

    const second = await callTool(ctx, 'install_component', {
      name: 'webhook-engine',
      userApproved: true,
    });

    assert.equal(second['installed'], false);
    assert.match(String(second['error']), /preview_installation/);
  });

  test('approving one component does not authorise another', async () => {
    const root = await project();
    const ctx = createContext(root, REGISTRY);

    await callTool(ctx, 'preview_installation', { name: 'webhook-engine' });

    const other = await callTool(ctx, 'install_component', {
      name: 'stripe-subscriptions',
      userApproved: true,
    });

    assert.equal(other['installed'], false);
    assert.match(String(other['error']), /preview_installation/);
  });
});

describe('informational tools', () => {
  test('detect_project reports evidence, not just conclusions', async () => {
    const root = await project();
    const ctx = createContext(root, REGISTRY);

    const result = (await callTool(ctx, 'detect_project', {})) as Record<string, unknown>;

    assert.equal(result['language'], 'typescript');
    assert.equal(result['framework'], 'nestjs');
    assert.ok((result['evidence'] as unknown[]).length > 0);
  });

  test('inspect_component leads with the invariants and their rationale', async () => {
    // This is the information an agent cannot reliably derive on its own, and
    // the entire reason to use a component instead of generating one.
    const ctx = createContext(process.cwd(), REGISTRY);
    const result = (await callTool(ctx, 'inspect_component', {
      name: 'webhook-engine',
    })) as { invariants: Array<Record<string, string>> };

    assert.ok(result.invariants.length >= 10);
    for (const invariant of result.invariants) {
      assert.ok(invariant['id']);
      assert.ok(invariant['whyNaiveImplementationsGetThisWrong']);
    }
  });

  test('check_compatibility explains a rejection instead of just failing', async () => {
    // A FastAPI project asking for a NestJS-only component.
    const root = await mkdtemp(join(tmpdir(), 'bkit-mcp-py-'));
    created.push(root);
    await writeFile(
      join(root, 'pyproject.toml'),
      '[project]\nname = "x"\ndependencies = ["fastapi>=0.115"]\n',
      'utf8',
    );

    const ctx = createContext(root, REGISTRY);
    const result = (await callTool(ctx, 'check_compatibility', {
      name: 'stripe-subscriptions',
    })) as { compatible: boolean; rejections: Array<{ reason: string }> };

    assert.equal(result.compatible, false);
    assert.ok(result.rejections.length > 0);
    assert.match(result.rejections[0]!.reason, /python|typescript/i);
  });

  test('unknown tools are reported, not silently ignored', async () => {
    const ctx = createContext(process.cwd(), REGISTRY);
    const result = await callTool(ctx, 'definitely_not_a_tool', {});
    assert.match(String(result['error']), /unknown tool/);
  });
});
