import { readFile, access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { extractPythonDependencies } from './pyproject.js';
import type { DetectedProject, Evidence } from './types.js';
import { UNKNOWN_PROJECT } from './types.js';

export type { DetectedProject, Evidence } from './types.js';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** Strip a semver range prefix so "^11.0.1" reads as "11.0.1". */
function cleanVersion(range: string | undefined): string | undefined {
  return range?.replace(/^[\^~>=<\s]+/, '') || undefined;
}

interface Detector {
  language: string;
  detect(root: string, push: (e: Evidence) => void): Promise<Partial<DetectedProject> | null>;
}

/**
 * Node / TypeScript. Framework is read from the dependency graph rather than
 * from file conventions, because conventions lie and package.json does not.
 */
const nodeDetector: Detector = {
  language: 'typescript',
  async detect(root, push) {
    const pkg = await readJson(join(root, 'package.json'));
    if (!pkg) return null;

    push({ signal: 'package.json', implies: 'Node.js project', weight: 1 });

    const deps: Record<string, string> = {
      ...((pkg.dependencies as Record<string, string>) ?? {}),
      ...((pkg.devDependencies as Record<string, string>) ?? {}),
    };

    const isTs =
      (await exists(join(root, 'tsconfig.json'))) || Boolean(deps['typescript']);
    if (isTs) {
      push({ signal: 'tsconfig.json / typescript dep', implies: 'TypeScript', weight: 1 });
    }

    let framework: string | null = null;
    let frameworkVersion: string | undefined;
    // Ordered most-specific first: a Nest app also depends on Express.
    const frameworks: Array<[string, string]> = [
      ['@nestjs/core', 'nestjs'],
      ['fastify', 'fastify'],
      ['@hapi/hapi', 'hapi'],
      ['koa', 'koa'],
      ['express', 'express'],
    ];
    for (const [dep, name] of frameworks) {
      if (deps[dep]) {
        framework = name;
        frameworkVersion = cleanVersion(deps[dep]);
        push({ signal: `dependency ${dep}`, implies: `framework ${name}`, weight: 1 });
        break;
      }
    }

    let packageManager: string | null = null;
    if (typeof pkg.packageManager === 'string') {
      packageManager = pkg.packageManager.split('@')[0] ?? null;
      push({ signal: 'packageManager field', implies: `${packageManager}`, weight: 1 });
    } else {
      const lockfiles: Array<[string, string]> = [
        ['pnpm-lock.yaml', 'pnpm'],
        ['yarn.lock', 'yarn'],
        ['bun.lockb', 'bun'],
        ['package-lock.json', 'npm'],
      ];
      for (const [file, name] of lockfiles) {
        if (await exists(join(root, file))) {
          packageManager = name;
          push({ signal: file, implies: `${name}`, weight: 0.9 });
          break;
        }
      }
    }

    let orm: string | null = null;
    let database: string | null = null;
    if (deps['prisma'] || deps['@prisma/client']) {
      orm = 'prisma';
      push({ signal: 'dependency prisma', implies: 'ORM prisma', weight: 1 });
      const schema = await readText(join(root, 'prisma', 'schema.prisma'));
      const provider = schema?.match(/provider\s*=\s*"(\w+)"/)?.[1];
      if (provider && provider !== 'prisma-client-js') {
        database = provider;
        push({ signal: 'prisma/schema.prisma', implies: `database ${provider}`, weight: 1 });
      }
    } else if (deps['typeorm']) {
      orm = 'typeorm';
      push({ signal: 'dependency typeorm', implies: 'ORM typeorm', weight: 1 });
    } else if (deps['drizzle-orm']) {
      orm = 'drizzle';
      push({ signal: 'dependency drizzle-orm', implies: 'ORM drizzle', weight: 1 });
    } else if (deps['mongoose']) {
      orm = 'mongoose';
      database = 'mongodb';
      push({ signal: 'dependency mongoose', implies: 'MongoDB', weight: 1 });
    }

    if (!database) {
      if (deps['pg'] || deps['postgres']) database = 'postgresql';
      else if (deps['mysql2']) database = 'mysql';
      if (database) {
        push({ signal: 'database driver dependency', implies: database, weight: 0.8 });
      }
    }

    const srcDir = (await exists(join(root, 'src'))) ? 'src' : '.';
    const testDir = (await exists(join(root, 'test')))
      ? 'test'
      : (await exists(join(root, 'tests')))
        ? 'tests'
        : 'test';

    return {
      language: isTs ? 'typescript' : 'javascript',
      framework,
      frameworkVersion,
      packageManager: packageManager ?? 'npm',
      orm,
      database,
      srcDir,
      testDir,
    };
  },
};

/** Python. Reads pyproject/requirements rather than guessing from imports. */
const pythonDetector: Detector = {
  language: 'python',
  async detect(root, push) {
    const pyprojectText = await readText(join(root, 'pyproject.toml'));
    const requirementsText = await readText(join(root, 'requirements.txt'));
    if (!pyprojectText && !requirementsText) return null;

    // name -> version constraint as written, so framework versions can be
    // checked rather than treated as unknown.
    const deps = new Map<string, string | undefined>();
    let packageManager: string | null = null;

    if (pyprojectText) {
      push({ signal: 'pyproject.toml', implies: 'Python project', weight: 1 });
      const pyproject = extractPythonDependencies(pyprojectText);
      for (const dep of pyproject.dependencies) {
        deps.set(dep.name.toLowerCase(), dep.spec);
      }
      if (pyprojectText.includes('[tool.poetry]')) packageManager = 'poetry';
      else if (await exists(join(root, 'uv.lock'))) packageManager = 'uv';
      else packageManager = 'pip';
      push({ signal: 'pyproject.toml', implies: `${packageManager}`, weight: 0.9 });
    }

    if (requirementsText) {
      push({ signal: 'requirements.txt', implies: 'Python project', weight: 1 });
      for (const rawLine of requirementsText.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const name = line.split(/[=<>!~\[;#]/)[0]?.trim();
        if (!name) continue;
        const spec = line.slice(name.length).split(';')[0]?.trim();
        if (!deps.has(name.toLowerCase())) {
          deps.set(name.toLowerCase(), spec || undefined);
        }
      }
      packageManager ??= 'pip';
    }

    let framework: string | null = null;
    let frameworkVersion: string | undefined;
    for (const [dep, name] of [
      ['fastapi', 'fastapi'],
      ['django', 'django'],
      ['flask', 'flask'],
      ['litestar', 'litestar'],
    ] as Array<[string, string]>) {
      if (deps.has(dep)) {
        framework = name;
        frameworkVersion = cleanVersion(deps.get(dep));
        push({
          signal: `dependency ${dep}${deps.get(dep) ? ` ${deps.get(dep)}` : ''}`,
          implies: `framework ${name}${frameworkVersion ? ` ${frameworkVersion}` : ''}`,
          weight: 1,
        });
        break;
      }
    }

    let orm: string | null = null;
    let database: string | null = null;
    if (deps.has('sqlalchemy')) {
      orm = 'sqlalchemy';
      push({ signal: 'dependency sqlalchemy', implies: 'ORM sqlalchemy', weight: 1 });
    } else if (deps.has('tortoise-orm')) {
      orm = 'tortoise';
    } else if (deps.has('django')) {
      orm = 'django-orm';
    }
    if (deps.has('psycopg') || deps.has('psycopg2') || deps.has('asyncpg')) {
      database = 'postgresql';
      push({ signal: 'postgres driver', implies: 'PostgreSQL', weight: 0.9 });
    }

    // FastAPI projects conventionally use `app/`; fall back to `src/`.
    const srcDir = (await exists(join(root, 'app')))
      ? 'app'
      : (await exists(join(root, 'src')))
        ? 'src'
        : '.';
    const testDir = (await exists(join(root, 'tests'))) ? 'tests' : 'tests';

    return {
      language: 'python',
      framework,
      frameworkVersion,
      packageManager,
      orm,
      database,
      srcDir,
      testDir,
    };
  },
};

/** Go. Minimal for now — proves the detector is not Node-shaped. */
const goDetector: Detector = {
  language: 'go',
  async detect(root, push) {
    const goMod = await readText(join(root, 'go.mod'));
    if (!goMod) return null;
    push({ signal: 'go.mod', implies: 'Go project', weight: 1 });

    let framework: string | null = null;
    if (goMod.includes('github.com/gin-gonic/gin')) framework = 'gin';
    else if (goMod.includes('github.com/labstack/echo')) framework = 'echo';
    else if (goMod.includes('github.com/go-chi/chi')) framework = 'chi';
    if (framework) {
      push({ signal: 'go.mod require', implies: `framework ${framework}`, weight: 1 });
    }

    return {
      language: 'go',
      languageVersion: goMod.match(/^go\s+(\S+)/m)?.[1],
      framework: framework ?? 'stdlib',
      packageManager: 'go',
      orm: null,
      database: null,
      srcDir: 'internal',
      testDir: 'internal',
    };
  },
};

const DETECTORS: Detector[] = [nodeDetector, pythonDetector, goDetector];

/**
 * Inspect a project directory and report what it is.
 *
 * Detectors run in order and the first match wins; a polyglot repo is handled
 * by running detection against the specific subdirectory the developer targets.
 */
export async function detectProject(root: string): Promise<DetectedProject> {
  const evidence: Evidence[] = [];
  const push = (e: Evidence) => evidence.push(e);

  for (const detector of DETECTORS) {
    const result = await detector.detect(root, push);
    if (!result) continue;

    const project: DetectedProject = {
      ...UNKNOWN_PROJECT,
      ...result,
      root,
      evidence,
      variables: {},
      confident: Boolean(result.language && result.framework),
    };

    project.variables = {
      srcDir: project.srcDir,
      testDir: project.testDir,
      language: project.language ?? '',
      framework: project.framework ?? '',
      orm: project.orm ?? '',
      database: project.database ?? '',
    };
    return project;
  }

  const entries = await readdir(root).catch(() => [] as string[]);
  push({
    signal: `${entries.length} entries, no recognised project manifest`,
    implies: 'unknown project type',
    weight: 0,
  });
  return { ...UNKNOWN_PROJECT, root, evidence, variables: {} };
}
