import { createHash } from 'node:crypto';

const trueVersion = hashJson('true');
const falseVersion = hashJson('false');
const nullVersion = hashJson('null');
const undefinedVersion = hashJson('undefined');
const stringChunkSize = 64 * 1024;

export function analysisHash(value: unknown): string {
  if (value === null) return nullVersion;
  if (value === undefined) return undefinedVersion;
  if (typeof value === 'boolean') return value ? trueVersion : falseVersion;
  if (typeof value === 'string' && value.length > stringChunkSize) {
    const hash = createHash('sha256').update('"');
    for (let start = 0; start < value.length; ) {
      let end = Math.min(start + stringChunkSize, value.length);
      // JSON escapes lone surrogates, so a valid pair must stay in one chunk.
      if (value.codePointAt(end - 1)! > 0xff_ff) end++;
      hash.update(JSON.stringify(value.slice(start, end)).slice(1, -1));
      start = end;
    }
    return hash.update('"').digest('hex');
  }
  return hashJson(JSON.stringify(value) ?? 'undefined');
}

function hashJson(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
