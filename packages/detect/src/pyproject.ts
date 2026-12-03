/**
 * A narrow dependency extractor for pyproject.toml — deliberately NOT a TOML
 * parser. Detection only needs the dependency names, and a real TOML parser is
 * a dependency we would then ship to every CLI user. If detection ever needs
 * more of the file than this, swap in `smol-toml` rather than growing this.
 */

const PEP508_NAME = /^[A-Za-z0-9._-]+/;

export interface PythonDependency {
  name: string;
  /** The version constraint as written, e.g. ">=0.115" or "^0.115". */
  spec?: string;
}

function extractDependencies(block: string): PythonDependency[] {
  const dependencies: PythonDependency[] = [];
  // Matches both PEP 621 arrays ("fastapi>=0.115") and Poetry tables (fastapi = "^0.115").
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('[')) continue;

    const quoted = line.match(/^["']([^"']+)["']/);
    let candidate: string;
    let spec: string | undefined;

    if (quoted?.[1]) {
      // PEP 621 entry: name and constraint are in one string.
      candidate = quoted[1];
      spec = candidate.slice(candidate.match(PEP508_NAME)?.[0].length ?? 0).trim();
    } else {
      // Poetry table entry: `fastapi = "^0.115"`.
      const [left, right] = line.split('=');
      candidate = left?.trim() ?? '';
      spec = right?.trim().replace(/^["']|["'],?$/g, '');
    }

    const name = candidate.match(PEP508_NAME)?.[0];
    if (!name || name.toLowerCase() === 'python') continue;

    // Strip extras and environment markers: "uvicorn[standard]>=0.30; sys_platform"
    const cleanedSpec = spec?.split(';')[0]?.replace(/^\[[^\]]*\]/, '').trim();
    dependencies.push({ name, spec: cleanedSpec || undefined });
  }
  return dependencies;
}

export function extractPythonDependencies(pyprojectSource: string): {
  dependencies: PythonDependency[];
} {
  const dependencies: PythonDependency[] = [];

  // PEP 621: dependencies = [ "fastapi>=0.115", ... ]
  const pep621 = pyprojectSource.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m);
  if (pep621?.[1]) {
    dependencies.push(...extractDependencies(pep621[1].replace(/,/g, '\n')));
  }

  // Poetry: [tool.poetry.dependencies] followed by `name = "version"` lines.
  const poetry = pyprojectSource.match(
    /\[tool\.poetry\.(?:dev-)?dependencies\]([\s\S]*?)(?=\n\[|$)/g,
  );
  for (const block of poetry ?? []) {
    dependencies.push(...extractDependencies(block));
  }

  const seen = new Set<string>();
  return {
    dependencies: dependencies.filter((dependency) => {
      const key = dependency.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}
