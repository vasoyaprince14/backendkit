#!/usr/bin/env node
import { Command } from 'commander';
import { BRAND } from '@bkit/brand';
import { searchCommand } from './commands/search.js';
import { inspectCommand } from './commands/inspect.js';
import { addCommand } from './commands/add.js';
import { listCommand } from './commands/list.js';
import { diffCommand } from './commands/diff.js';
import { doctorCommand } from './commands/doctor.js';
import { updateCommand } from './commands/update.js';
import { verifyCommand, validateCommand } from './commands/verify.js';
import { fail, style } from './ui.js';

const program = new Command();

program
  .name(BRAND.bin)
  .description(
    `${BRAND.productName} — install verified backend components into your project.\n` +
      `Components are language-neutral specs with per-language implementations.`,
  )
  .version('0.1.0')
  .option('--cwd <path>', 'project directory (defaults to the current directory)')
  .option('--registry <path>', 'use a component directory instead of the bundled registry')
  .option('--json', 'machine-readable output (used by the MCP server and CI)');

/** Merge command-level flags with the root options. */
function globals(command: Command): Record<string, unknown> {
  return { ...program.opts(), ...command.opts() };
}

program
  .command('search')
  .argument('[query]', 'what you are trying to build, e.g. "webhook" or "billing"')
  .description('find components in the registry')
  .action((query, _opts, command) => searchCommand(query, globals(command)));

program
  .command('inspect')
  .argument('<component>', 'component name')
  .description('show a component: implementations, invariants, effects, compatibility')
  .action((name, _opts, command) => inspectCommand(name, globals(command)));

program
  .command('add')
  .argument('<component>', 'component name')
  .description('install a component into this project')
  .option('--dry-run', 'show the plan and exit without writing anything')
  .option('-y, --yes', 'skip the confirmation prompt')
  .option('--force', 'overwrite files that already exist with different content')
  .option('--impl <id>', 'force a specific implementation instead of auto-selecting')
  .option(
    '--provider <slot=name>',
    'pin an infrastructure provider, e.g. --provider queue=sqs',
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option('--allow-unverified', 'permit community-tier implementations')
  .action((name, _opts, command) => addCommand(name, globals(command)));

program
  .command('list')
  .description('show components installed in this project')
  .action((_opts, command) => listCommand(globals(command)));

program
  .command('diff')
  .argument('[component]', 'limit to one component')
  .description('compare installed files against the registry and your local edits')
  .action((name, _opts, command) => diffCommand(name, globals(command)));

program
  .command('update')
  .argument('[component]', 'limit to one component; defaults to all')
  .description('apply upstream changes without overwriting code you have edited')
  .option('--dry-run', 'show what would change and exit')
  .option('-y, --yes', 'skip the confirmation prompt')
  .option('--partial', 'update non-conflicting files, leaving your edits alone')
  .option('--force', 'overwrite your local edits')
  .action((name, _opts, command) => updateCommand(name, globals(command)));

program
  .command('verify')
  .description('check that installed components are intact and their invariants are tested')
  .action((_opts, command) => verifyCommand(globals(command)));

program
  .command('validate')
  .argument('<path>', 'directory containing component.yaml files')
  .description('validate component manifests before publishing (for component authors)')
  .action((path, _opts, command) => validateCommand(path, globals(command)));

program
  .command('doctor')
  .description('explain what this project was detected as, and why')
  .action((_opts, command) => doctorCommand(globals(command)));

program.configureOutput({
  outputError: (message, write) => write(style.red(message)),
});

async function main() {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    fail((error as Error).message);
  }
}

void main();
