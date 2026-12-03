import type { LocalRegistry, ResolvedComponent } from './local.js';

export interface ResolutionNode {
  component: ResolvedComponent;
  /** Which component pulled this one in; undefined for the root request. */
  requestedBy?: string;
  depth: number;
}

export type Resolution =
  | { ok: true; order: ResolutionNode[] }
  | { ok: false; error: string; path?: string[] };

/**
 * Resolve a component and everything it depends on, in install order.
 *
 * Dependencies install before dependents, because a feature component's source
 * frequently imports from its dependencies — webhook-engine's handlers expect
 * the idempotency component's table to already exist.
 */
export async function resolveDependencies(
  registry: LocalRegistry,
  rootName: string,
): Promise<Resolution> {
  const resolved = new Map<string, ResolutionNode>();
  const visiting = new Set<string>();
  const order: ResolutionNode[] = [];

  async function visit(
    name: string,
    requestedBy: string | undefined,
    depth: number,
    path: string[],
  ): Promise<string | null> {
    if (visiting.has(name)) {
      return `circular dependency: ${[...path, name].join(' -> ')}`;
    }
    if (resolved.has(name)) return null;

    const component = await registry.get(name);
    if (!component) {
      return requestedBy
        ? `component "${name}" (required by "${requestedBy}") was not found in the registry`
        : `component "${name}" was not found in the registry`;
    }

    visiting.add(name);
    for (const dep of component.manifest.dependsOn) {
      const error = await visit(dep.name, name, depth + 1, [...path, name]);
      if (error) return error;
    }
    visiting.delete(name);

    const node: ResolutionNode = { component, requestedBy, depth };
    resolved.set(name, node);
    order.push(node);
    return null;
  }

  const error = await visit(rootName, undefined, 0, []);
  if (error) return { ok: false, error };
  return { ok: true, order };
}
