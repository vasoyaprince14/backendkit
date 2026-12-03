import { createHash } from 'node:crypto';

/** Hash file content. Line endings are normalised so CRLF checkouts don't false-positive as drift. */
export function hashContent(content: string | Buffer): string {
  const text = typeof content === 'string' ? content : content.toString('utf8');
  const normalised = text.replace(/\r\n/g, '\n');
  return 'sha256:' + createHash('sha256').update(normalised, 'utf8').digest('hex');
}

/** Stable identity for a set of installed files, independent of install order. */
export function hashFileSet(files: Array<{ path: string; hash: string }>): string {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const material = sorted.map((f) => `${f.path}:${f.hash}`).join('\n');
  return 'sha256:' + createHash('sha256').update(material, 'utf8').digest('hex');
}
