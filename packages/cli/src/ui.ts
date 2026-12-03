/** Minimal ANSI helpers. A colour library is not worth a dependency here. */

const enabled =
  process.stdout.isTTY === true && !process.env['NO_COLOR'] && process.env['TERM'] !== 'dumb';

const wrap = (open: number, close: number) => (text: string) =>
  enabled ? `[${open}m${text}[${close}m` : text;

export const style = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
};

export const symbol = {
  ok: style.green('✓'),
  fail: style.red('✗'),
  warn: style.yellow('!'),
  info: style.blue('·'),
  arrow: style.gray('→'),
  bullet: style.gray('•'),
};

export function heading(text: string): void {
  process.stdout.write('\n' + style.bold(text) + '\n');
}

export function line(text = ''): void {
  process.stdout.write(text + '\n');
}

export function keyValue(key: string, value: string, pad = 16): void {
  line(`  ${style.gray(key.padEnd(pad))} ${value}`);
}

export function fail(message: string): never {
  process.stderr.write(`\n${symbol.fail} ${style.red(message)}\n\n`);
  process.exit(1);
}

export function emitJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

/** Ask a yes/no question. Returns false immediately when not a TTY. */
export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  process.stdout.write(`${style.yellow('?')} ${question} ${style.gray('(y/N)')} `);

  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      const answer = chunk.toString().trim().toLowerCase();
      process.stdin.pause();
      process.stdin.off('data', onData);
      process.stdout.write('\n');
      resolve(answer === 'y' || answer === 'yes');
    };
    process.stdin.resume();
    process.stdin.once('data', onData);
  });
}
