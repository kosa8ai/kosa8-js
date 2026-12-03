import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));

describe('package.json', () => {
  const pkg = read('../package.json');
  it('accepts the @kosa8/sdk in this repo, so npm ci links the workspace copy', () => {
    const range: string = pkg.dependencies['@kosa8/sdk'];
    const [major, minor] = (read('../../sdk/package.json').version as string).split('.');
    const want = major === '0' ? `^0.${minor}.0` : `^${major}.0.0`;
    expect(range.split('||').map((s) => s.trim())).toContain(want);
  });
  it('takes @mastra/core as a peer, 1.80 up to 2, and has no install scripts', () => {
    expect(pkg.peerDependencies['@mastra/core']).toBe('>=1.80.0-0 <2.0.0-0');
    expect(pkg.dependencies['@mastra/core']).toBeUndefined();
    for (const s of ['preinstall', 'install', 'postinstall', 'prepare']) expect(pkg.scripts?.[s]).toBeUndefined();
  });
});
