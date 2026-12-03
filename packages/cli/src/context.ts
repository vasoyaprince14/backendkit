import { resolve } from 'node:path';
import { detectProject, type DetectedProject } from '@bkit/detect';
import { LocalRegistry } from '@bkit/registry';

export interface GlobalOptions {
  cwd?: string;
  registry?: string;
  json?: boolean;
}

export interface CommandContext {
  project: DetectedProject;
  registry: LocalRegistry;
  json: boolean;
}

export async function buildContext(options: GlobalOptions): Promise<CommandContext> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const registry = options.registry
    ? new LocalRegistry(resolve(options.registry), 'path')
    : LocalRegistry.bundled();

  return {
    project: await detectProject(cwd),
    registry,
    json: options.json ?? false,
  };
}

/** Parse repeated `--provider queue=sqs` flags into a slot->provider map. */
export function parseProviders(values: string[] | undefined): Record<string, string> {
  const providers: Record<string, string> = {};
  for (const value of values ?? []) {
    const [slot, provider] = value.split('=');
    if (!slot || !provider) {
      throw new Error(`invalid --provider "${value}", expected slot=provider (e.g. queue=sqs)`);
    }
    providers[slot] = provider;
  }
  return providers;
}
