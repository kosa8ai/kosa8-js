/**
 * Live tests against kosa8 Cloud. Skipped unless KOSA8_API_KEY is set
 * (KOSA8_CLOUD_URL picks another API address). Every sandbox gets a 10
 * minute timeout that deletes it, so a crashed run leaks nothing for long.
 *
 *   KOSA8_API_KEY=k8c_live_... npm test -w @kosa8/mastra -- test/live.test.ts
 */
import { Kosa8Cloud } from '@kosa8/sdk';
import { afterAll, describe, expect, it } from 'vitest';
import { Kosa8Sandbox } from '../src/index.js';
import { runScriptedAgent } from './scripted-agent.js';

const KEY = process.env.KOSA8_API_KEY;
const live = describe.skipIf(!KEY);
const tag = Date.now().toString(36);
const opts = { ttlS: 600, onTimeout: 'delete' as const, template: process.env.KOSA8_TEMPLATE };
const made: Kosa8Sandbox[] = [];
const snapshots: string[] = [];

function sandbox(id: string, extra: ConstructorParameters<typeof Kosa8Sandbox>[0] = {}) {
  const s = new Kosa8Sandbox({ id: `mtest-${id}-${tag}`, ...opts, ...extra });
  made.push(s);
  return s;
}

afterAll(async () => {
  for (const s of made) await s._destroy().catch(() => undefined);
  if (KEY && snapshots.length) {
    const cloud = new Kosa8Cloud();
    for (const id of snapshots) await cloud.snapshots.delete(id).catch(() => undefined);
  }
}, 120_000);

live('Kosa8Sandbox on kosa8 Cloud', { timeout: 300_000 }, () => {
  const s = sandbox('core');

  it('creates the sandbox and runs commands', async () => {
    expect(await s._start()).toEqual({ outcome: 'created' });
    const r = await s.executeCommand('echo', ['hello world']);
    expect(r).toMatchObject({ success: true, exitCode: 0, stdout: 'hello world\n' });
    const f = await s.executeCommand('echo out; echo err >&2; exit 3');
    expect(f).toMatchObject({ exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
    expect((await s.executeCommand('pwd')).stdout.trim()).toBe('/workspace');
  });

  it('applies env and cwd, and streams', async () => {
    s.setEnv((e) => ({ ...e, OVERLAY: 'yes' }));
    const chunks: string[] = [];
    const r = await s.executeCommand('mkdir -p sub && cd sub && echo "$OVERLAY $MINE $(pwd)"', [], { env: { MINE: 'mine' }, onStdout: (c) => chunks.push(c) });
    expect(r.stdout.trim()).toBe('yes mine /workspace/sub');
    expect(chunks.join('')).toBe(r.stdout);
    expect((await s.executeCommand('pwd', [], { cwd: '/workspace/sub' })).stdout.trim()).toBe('/workspace/sub');
  });

  it('times out', async () => {
    const r = await s.executeCommand('echo started; sleep 30', [], { timeout: 2000 });
    expect(r).toMatchObject({ success: false, timedOut: true, exitCode: 124 });
    expect(r.stdout).toContain('started');
  });

  it('writes files with modes, in and outside /workspace', async () => {
    await s.writeFiles([
      { path: 'a/b.txt', content: 'inside' },
      { path: 'run.sh', content: '#!/bin/sh\necho ran\n', mode: 0o755 },
      { path: '/tmp/k8-mastra/out.txt', content: Buffer.from('outside') },
    ]);
    expect((await s.executeCommand('cat a/b.txt; ./run.sh')).stdout).toBe('insideran\n');
    // Outside /workspace, a file lasts between commands only in a persistent sandbox.
    const out = await s.executeCommand('cat /tmp/k8-mastra/out.txt 2>/dev/null || echo not-shared');
    expect(['outside', 'not-shared\n']).toContain(out.stdout);
  });

  it('runs, reads and kills a background process', async () => {
    const h = await s.processes.spawn('echo up; echo warn >&2; sleep 60');
    for (let i = 0; i < 40 && !h.stdout.includes('up'); i++) await new Promise((r) => setTimeout(r, 250));
    expect(h.stdout).toContain('up');
    expect(await s.processes.kill(h.pid)).toBe(true);
    const r = await h.wait();
    expect(r.killed).toBe(true);
    const done = await (await s.processes.spawn('echo a; echo b >&2; exit 4')).wait();
    expect(done).toMatchObject({ exitCode: 4, stdout: 'a\n', stderr: 'b\n' });
  });

  it('gives a port an https URL', async () => {
    const url = await s.networking.getPortUrl(8080);
    expect(url).toMatch(/^https:\/\//);
  });

  it('reports info', async () => {
    const i = await s.getInfo();
    expect(i.metadata?.sandboxId).toMatch(/^sbx_/);
    expect(i.resources?.cpuCores).toBeGreaterThan(0);
  });

  it('sleeps on stop and wakes the same sandbox with its files', async () => {
    const id = s.sandboxId;
    await s._stop();
    expect(s.status).toBe('stopped');
    expect(await s._start()).toEqual({ outcome: 'connected' });
    expect(s.sandboxId).toBe(id);
    expect((await s.executeCommand('cat a/b.txt')).stdout).toBe('inside');
  });

  it('snapshots and boots a new sandbox from the checkpoint', async () => {
    const name = `mtest-ckpt-${tag}`;
    const a = sandbox('ckpt-a', { checkpointName: name });
    await a.writeFiles([{ path: 'seed.txt', content: 'from checkpoint' }]);
    await a.snapshot();
    const cloud = new Kosa8Cloud();
    const snap = (await cloud.snapshots.list()).find((x) => x.name === name);
    expect(snap?.state).toBe('ready');
    snapshots.push(snap!.id);
    const b = sandbox('ckpt-b', { seedCheckpointName: name });
    expect(await b._start()).toEqual({ outcome: 'created' });
    expect((await b.executeCommand('cat seed.txt')).stdout).toBe('from checkpoint');
  });

  it('a scripted Mastra Agent runs the workspace tools', async () => {
    const run = await runScriptedAgent(sandbox('agent'));
    expect(run.seen[0]).toMatch(/2 3 5 7 11 13 17 19 23 29/);
    expect(run.seen[1]).toMatch(/PID: bg_/);
    expect(run.text).toBe('The script printed: 2 3 5 7 11 13 17 19 23 29');
  });

  it('destroys the sandbox', async () => {
    await s._destroy();
    expect(s.status).toBe('destroyed');
  });
});
