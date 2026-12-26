import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Kosa8Cloud } from '@kosa8/sdk';
import { SandboxUnsupportedFeatureError } from '@mastra/core/workspace';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Kosa8Sandbox,
  Kosa8SandboxConfigError,
  kosa8SandboxProvider,
  shellQuote,
  type Kosa8SandboxOptions,
} from '../src/index.js';
import { FakeCloud, TEST_KEY } from './fake-cloud.js';

let fake: FakeCloud;
let cloud: Kosa8Cloud;
const made: Kosa8Sandbox[] = [];

beforeEach(() => {
  fake = new FakeCloud();
  cloud = new Kosa8Cloud({ apiKey: TEST_KEY, env: {}, fetch: fake.fetch, retry: false });
});
afterEach(async () => {
  for (const s of made.splice(0)) await s.processes.killAll().catch(() => undefined);
  fake.close();
});

function sb(o: Kosa8SandboxOptions = {}): Kosa8Sandbox {
  const s = new Kosa8Sandbox({ cloud, pollIntervalMs: 50, ...o });
  made.push(s);
  return s;
}

const bgBody = () => fake.calls('POST', '/exec').map((c) => c.body as Record<string, unknown>).find((b) => b.background);
const body = (method: string, suffix: string, i = -1) => {
  const c = fake.calls(method, suffix);
  return c.at(i)?.body as Record<string, unknown>;
};

describe('construction', () => {
  it('has the provider identity and a random mastra- id by default', () => {
    const s = sb();
    expect(s.provider).toBe('kosa8');
    expect(s.name).toBe('Kosa8Sandbox');
    expect(s.id).toMatch(/^mastra-[a-z0-9]+-[0-9a-f]{6}$/);
    expect(s.status).toBe('pending');
    expect(s.workingDirectory).toBe('/workspace');
    expect(s.supportsCheckpoints).toBe(true);
    expect(s.checkpointName).toBe(`mastra-${s.id}`);
  });

  it('rejects bad options', () => {
    expect(() => sb({ id: 'has space' })).toThrow(Kosa8SandboxConfigError);
    expect(() => sb({ id: '-leading' })).toThrow(/invalid id/);
    expect(() => sb({ timeout: 0 })).toThrow(/timeout/);
    expect(() => sb({ workingDirectory: 'rel' })).toThrow(/absolute/);
    expect(() => sb({ checkpointName: 'bad name' })).toThrow(/checkpointName/);
  });

  it('needs no API key until it is used', () => {
    const s = new Kosa8Sandbox({ id: 'nokey', cloud: { env: {} } });
    expect(() => s.cloud).toThrow(/KOSA8_API_KEY/);
  });

  it('throws SandboxNotReadyError for the kosa8 handle before start', () => {
    expect(() => sb().kosa8).toThrow();
  });
});

describe('lifecycle', () => {
  it('start() creates a sandbox named by id with its settings', async () => {
    const s = sb({
      id: 'agent-1', template: 'python', size: '4x8', region: 'us-ash1', persistent: true, ttlS: 600, sleepAfterS: 120,
      onTimeout: 'sleep', labels: { team: 'ml' }, secrets: ['GH'], egress: { internet: false, allow: ['pypi.org'] },
    });
    expect(await s.start()).toEqual({ outcome: 'created' });
    expect(s.status).toBe('running');
    expect(s.sandboxId).toBe('sbx_1');
    const b = body('POST', '/v1/sandboxes');
    expect(b).toMatchObject({
      name: 'agent-1', template: 'python', size: '4x8', region: 'us-ash1', persistent: true, ttl_s: 600, sleep_after_s: 120,
      on_timeout: 'sleep', labels: { team: 'ml' }, secrets: ['GH'], egress: { internet: false, allow: ['pypi.org'] },
    });
    // the start is coalesced: a second call is a no-op
    expect(await s.start()).toEqual({ outcome: 'connected' });
    expect(fake.calls('POST', '/v1/sandboxes')).toHaveLength(1);
  });

  it('start() reconnects to the newest live sandbox of that name and wakes it', async () => {
    fake.addSandbox({ name: 'proj', state: 'running' });
    const newer = fake.addSandbox({ name: 'proj', state: 'sleeping' });
    fake.addSandbox({ name: 'proj', state: 'error' });
    fake.addSandbox({ name: 'other', state: 'running' });
    const s = sb({ id: 'proj' });
    expect(await s.start()).toEqual({ outcome: 'connected' });
    expect(s.sandboxId).toBe(newer);
    expect(fake.calls('POST', `/${newer}/wake`)).toHaveLength(1);
    expect(fake.calls('POST', '/v1/sandboxes')).toHaveLength(0);
  });

  it('start() with sandboxId attaches to that sandbox', async () => {
    const id = fake.addSandbox({ name: 'x' });
    const s = sb({ sandboxId: id });
    expect(await s.start()).toEqual({ outcome: 'connected' });
    expect(s.sandboxId).toBe(id);
  });

  it('start() boots from the newest ready checkpoint and leaves out template and size', async () => {
    fake.addSnapshot({ name: 'mastra-seeded', state: 'ready' });
    const newest = fake.addSnapshot({ name: 'mastra-seeded', state: 'ready' });
    fake.addSnapshot({ name: 'mastra-seeded', state: 'error' });
    const s = sb({ id: 'seeded', template: 'python', size: '2x4', ttlS: 900 });
    expect(await s.start()).toEqual({ outcome: 'created' });
    const b = body('POST', '/v1/sandboxes');
    expect(b).toMatchObject({ name: 'seeded', snapshot: newest.id, ttl_s: 900 });
    expect(b.template).toBeUndefined();
    expect(b.size).toBeUndefined();
  });

  it('start() falls back to seedCheckpointName', async () => {
    const seed = fake.addSnapshot({ name: 'base-deps', state: 'ready' });
    const s = sb({ id: 'fresh', seedCheckpointName: 'base-deps' });
    await s.start();
    expect(body('POST', '/v1/sandboxes').snapshot).toBe(seed.id);
  });

  it('stop() sleeps the sandbox with its files and start() wakes the same one', async () => {
    const s = sb({ id: 'sleepy' });
    await s.start();
    await s.writeFiles([{ path: 'keep.txt', content: 'kept' }]);
    await s._stop();
    expect(s.status).toBe('stopped');
    expect(fake.sandboxes.get('sbx_1')!.state).toBe('sleeping');
    expect(await s._start()).toEqual({ outcome: 'connected' });
    expect(s.sandboxId).toBe('sbx_1');
    expect((await s.executeCommand('cat', ['keep.txt'])).stdout).toBe('kept');
  });

  it('stop() with onStopBehavior keep leaves it running', async () => {
    const s = sb({ id: 'keeper', onStopBehavior: 'keep' });
    await s.start();
    await s._stop();
    expect(fake.calls('POST', '/sleep')).toHaveLength(0);
    expect(fake.sandboxes.get('sbx_1')!.state).toBe('running');
  });

  it('stop() kills background processes it started', async () => {
    const s = sb({ id: 'bgstop' });
    const h = await s.processes.spawn('sleep 30');
    await s._stop();
    expect(h.exitCode).toBeUndefined(); // killed, the poller sees the exit next
    expect((await h.wait()).killed).toBe(true);
  });

  it('destroy() deletes the sandbox; a gone one counts as destroyed', async () => {
    const s = sb({ id: 'doomed' });
    await s.start();
    await s._destroy();
    expect(s.status).toBe('destroyed');
    expect(fake.sandboxes.get('sbx_1')!.state).toBe('deleted');
    await expect(s._start()).rejects.toThrow(/destroyed/);

    const id = fake.addSandbox({ name: 'gone' });
    fake.sandboxes.get(id)!.state = 'deleted';
    const g = sb({ sandboxId: id });
    g.status = 'stopped';
    await expect(g._destroy()).resolves.toBeUndefined();
  });

  it('destroy() of an instance that never started deletes the sandbox of its name', async () => {
    const id = fake.addSandbox({ name: 'orphan' });
    const s = sb({ id: 'orphan' });
    s.status = 'stopped';
    await s._destroy();
    expect(fake.sandboxes.get(id)!.state).toBe('deleted');
  });

  it('snapshot() writes the checkpoint and replaces older ones of that name', async () => {
    const old = fake.addSnapshot({ name: 'ckpt' });
    const other = fake.addSnapshot({ name: 'other' });
    const s = sb({ id: 'snappy', checkpointName: 'ckpt' });
    await s.snapshot(); // starts it lazily
    expect(body('POST', '/snapshots')).toEqual({ name: 'ckpt' });
    expect(old.state).toBe('deleted');
    expect(other.state).toBe('ready');
    const fresh = fake.snapshots.at(-1)!;
    expect(fresh).toMatchObject({ name: 'ckpt', state: 'ready', source_sandbox_id: 'sbx_1' });

    // a new sandbox with this id boots from it
    await s._destroy();
    const again = sb({ id: 'snappy', checkpointName: 'ckpt' });
    await again.start();
    expect(body('POST', '/v1/sandboxes').snapshot).toBe(fresh.id);
  });

  it('clone() keeps the settings, takes a new id and seeds from the parent checkpoint', async () => {
    const s = sb({ id: 'parent', template: 'node', env: { A: '1' } });
    const c = s.clone({ id: 'child', idleTimeoutMinutes: 5 });
    made.push(c);
    expect(c.id).toBe('child');
    expect(c.getEnv()).toEqual({ A: '1' });
    fake.addSnapshot({ name: 'mastra-parent' });
    await c.start();
    const b = body('POST', '/v1/sandboxes');
    expect(b).toMatchObject({ name: 'child', snapshot: 'snap_1', sleep_after_s: 300 });
    expect(c.checkpointName).toBe('mastra-child');
    expect(fake.calls('POST', '/v1/sandboxes')).toHaveLength(1);
  });
});

describe('executeCommand', () => {
  it('runs a command with shell-quoted args, separate streams and the exit code', async () => {
    const s = sb({ id: 'exec1' });
    const r = await s.executeCommand('printf', ['%s|%s\\n', 'a b', "it's"]);
    expect(r).toMatchObject({ success: true, exitCode: 0, stdout: "a b|it's\n", stderr: '' });
    expect(r.command).toBe(`printf '%s|%s\\n' 'a b' 'it'\\''s'`);
    expect(r.args).toEqual(['%s|%s\\n', 'a b', "it's"]);
    const f = await s.executeCommand('echo out; echo err >&2; exit 3');
    expect(f).toMatchObject({ success: false, exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
    expect(f.executionTimeMs).toBeGreaterThanOrEqual(0);
    // started lazily, streamed
    expect(s.status).toBe('running');
    expect(body('POST', '/exec').stream).toBe(true);
  });

  it('runs in /workspace by default, or cwd', async () => {
    const s = sb({ id: 'cwd' });
    expect((await s.executeCommand('pwd')).stdout.trim()).toBe('/workspace');
    await s.writeFiles([{ path: 'sub/x.txt', content: 'x' }]);
    expect((await s.executeCommand('ls', [], { cwd: '/workspace/sub' })).stdout.trim()).toBe('x.txt');
    const bad = await s.executeCommand('true', [], { cwd: '/workspace/missing' });
    expect(bad.success).toBe(false);
  });

  it('applies the env overlay; per-call env wins and undefined removes', async () => {
    const s = sb({ id: 'env', env: { A: 'one', B: 'two' } });
    s.setEnv((e) => ({ ...e, C: 'three', B: undefined }));
    const r = await s.executeCommand('echo "$A-${B:-none}-$C-$D"', [], { env: { A: 'override', D: 'four' } });
    expect(r.stdout.trim()).toBe('override-none-three-four');
    await expect(s.executeCommand('true', [], { env: { 'BAD-NAME': 'x' } })).rejects.toThrow(/environment variable name/);
  });

  it('streams output to the callbacks as it prints', async () => {
    const s = sb({ id: 'stream' });
    const out: string[] = [];
    const err: string[] = [];
    const r = await s.executeCommand('for i in 1 2 3; do echo "o$i"; echo "e$i" >&2; sleep 0.05; done', [], {
      onStdout: (d) => out.push(d),
      onStderr: (d) => err.push(d),
    });
    expect(out.join('')).toBe('o1\no2\no3\n');
    expect(err.join('')).toBe('e1\ne2\ne3\n');
    expect(out.length).toBeGreaterThan(1);
    expect(r.stdout).toBe('o1\no2\no3\n');
  });

  it('times out with exit 124, timedOut and the output so far', async () => {
    const s = sb({ id: 'slow' });
    const t = Date.now();
    const r = await s.executeCommand('echo started; sleep 10', [], { timeout: 400 });
    expect(Date.now() - t).toBeLessThan(5000);
    expect(r).toMatchObject({ success: false, exitCode: 124, timedOut: true, stdout: 'started\n' });
    expect(body('POST', '/exec').timeout_s).toBe(1);
  });

  it('uses the default timeout as the server-side timeout_s', async () => {
    const s = sb({ id: 'deftime', timeout: 12_500 });
    await s.executeCommand('true');
    expect(body('POST', '/exec').timeout_s).toBe(13);
  });

  it('aborts a running command with the output so far', async () => {
    const s = sb({ id: 'abort' });
    const ac = new AbortController();
    const t = Date.now();
    const r = await s.executeCommand('echo before; sleep 20', [], { abortSignal: ac.signal, onStdout: () => ac.abort() });
    expect(Date.now() - t).toBeLessThan(5000);
    expect(r).toMatchObject({ success: false, killed: true, stdout: 'before\n' });
  });

  it('returns at once for an aborted signal', async () => {
    const s = sb({ id: 'pre' });
    const ac = new AbortController();
    ac.abort();
    const r = await s.executeCommand('sleep', ['10'], { abortSignal: ac.signal });
    expect(r).toMatchObject({ success: false, killed: true });
    expect(fake.calls('POST', '/exec')).toHaveLength(0);
  });

  it('stages a command too long for one request as a script file', async () => {
    const s = sb({ id: 'long' });
    const big = 'x'.repeat(60_000);
    const r = await s.executeCommand(`v='${big}'; echo \${#v}`);
    expect(r.stdout.trim()).toBe('60000');
    const k8 = (body('POST', '/exec').env as string[]).find((e) => e.startsWith('K8_CMDFILE='));
    expect(k8).toMatch(/^K8_CMDFILE=\/workspace\/\.kosa8-run\/cmd-[0-9a-f]+\.sh$/);
    expect(fs.readdirSync(fake.host('/workspace/.kosa8-run')).filter((f) => f.startsWith('cmd-'))).toEqual([]);
  });

  it('keeps the newest maxRetainedBytes of output', async () => {
    const s = sb({ id: 'retain' });
    const r = await s.executeCommand('seq 1 2000', [], { maxRetainedBytes: 20 });
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(20);
    expect(r.stdout.endsWith('2000\n')).toBe(true);
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stdoutDroppedBytes).toBeGreaterThan(0);
    const all = await s.executeCommand('seq 1 5000', [], { maxRetainedBytes: Infinity });
    expect(all.stdout.trim().split('\n')).toHaveLength(5000);
    expect(all.stdoutTruncated).toBeUndefined();
  });

  it('starts a new sandbox and runs again when the sandbox is gone', async () => {
    const s = sb({ id: 'phoenix' });
    await s.start();
    fake.sandboxes.get('sbx_1')!.state = 'deleted';
    const r = await s.executeCommand('echo back');
    expect(r.stdout).toBe('back\n');
    expect(s.sandboxId).toBe('sbx_2');
    expect(s.status).toBe('running');
  });
});

describe('processes', () => {
  it('spawns a background process with separate stdout and stderr', async () => {
    const s = sb({ id: 'bg1' });
    const out: string[] = [];
    const h = await s.processes.spawn('echo hello; echo oops >&2; exit 7', { onStdout: (d) => out.push(d) });
    expect(h.pid).toMatch(/^bg_\d+$/);
    const r = await h.wait();
    expect(r).toMatchObject({ success: false, exitCode: 7, stdout: 'hello\n', stderr: 'oops\n' });
    expect(h.exitCode).toBe(7);
    expect(out.join('')).toBe('hello\n');
    expect(await h.wait()).toEqual(r); // idempotent
    expect(bgBody()).toBeDefined();
    // stderr file cleaned up
    await new Promise((r) => setTimeout(r, 200));
    expect(fs.readdirSync(fake.host('/workspace/.kosa8-run')).filter((f) => f.endsWith('.err'))).toEqual([]);
  });

  it('streams stdout while running and reads stderr before exit', async () => {
    const s = sb({ id: 'bg2' });
    const h = await s.processes.spawn('echo first; echo e1 >&2; sleep 2.5; echo second');
    await new Promise((r) => setTimeout(r, 2300));
    expect(h.exitCode).toBeUndefined();
    expect(h.stdout).toBe('first\n');
    expect(h.stderr).toBe('e1\n');
    const r = await h.wait();
    expect(r.stdout).toBe('first\nsecond\n');
  });

  it('reads output larger than one read in parts', async () => {
    fake.readLimit = 1000;
    const s = sb({ id: 'bigout' });
    const h = await s.processes.spawn('seq 1 3000');
    const r = await h.wait();
    expect(r.stdout.trim().split('\n')).toHaveLength(3000);
  });

  it('applies env and cwd', async () => {
    const s = sb({ id: 'bgenv', env: { X: 'overlay' } });
    await s.writeFiles([{ path: 'd/f', content: '' }]);
    const h = await s.processes.spawn('echo "$X $Y"; ls', { env: { Y: 'mine' }, cwd: '/workspace/d' });
    expect((await h.wait()).stdout).toBe('overlay mine\nf\n');
  });

  it('kill() stops a running process; a second kill is false', async () => {
    const s = sb({ id: 'killer' });
    const h = await s.processes.spawn('sleep 60');
    expect(await s.processes.list()).toEqual([{ pid: h.pid, command: 'sleep 60', running: true }]);
    expect(await s.processes.kill(h.pid)).toBe(true);
    const r = await h.wait();
    expect(r).toMatchObject({ success: false, exitCode: 137, killed: true });
    expect(await h.kill()).toBe(false);
    expect(fake.calls('POST', `/exec/${h.pid}/stop`)).toHaveLength(1);
  });

  it('kills at its timeout', async () => {
    const s = sb({ id: 'bgtime' });
    const h = await s.processes.spawn('sleep 30', { timeout: 300 });
    const r = await h.wait();
    expect(r).toMatchObject({ success: false, exitCode: 124, timedOut: true });
    expect(bgBody()!.timeout_s).toBe(1);
  });

  it('kills when its abort signal fires', async () => {
    const s = sb({ id: 'bgabort' });
    const ac = new AbortController();
    const h = await s.processes.spawn('sleep 30', { abortSignal: ac.signal });
    ac.abort();
    const r = await h.wait();
    expect(r.killed).toBe(true);
  });

  it('get() finds a tracked process and releases it once exited', async () => {
    const s = sb({ id: 'getter' });
    const h = await s.processes.spawn('echo x');
    expect(await s.processes.get(h.pid)).toBe(h);
    await h.wait();
    expect(await s.processes.get(h.pid)).toBe(h);
    expect(await s.processes.get(h.pid)).toBeUndefined();
  });

  it('has no stdin', async () => {
    const s = sb({ id: 'nostdin' });
    const h = await s.processes.spawn('cat');
    await expect(h.sendStdin('hi')).rejects.toBeInstanceOf(SandboxUnsupportedFeatureError);
    const r = await h.wait(); // cat reads /dev/null and ends
    expect(r.exitCode).toBe(0);
  });
});

describe('writeFiles', () => {
  it('writes through the files API, making folders, with modes', async () => {
    const s = sb({ id: 'files' });
    await s.writeFiles([
      { path: 'a/b/c.txt', content: 'hello' },
      { path: '/workspace/run.sh', content: Buffer.from('#!/bin/sh\necho ran\n'), mode: 0o755 },
    ]);
    expect(fs.readFileSync(fake.host('/workspace/a/b/c.txt'), 'utf8')).toBe('hello');
    expect(fs.statSync(fake.host('/workspace/run.sh')).mode & 0o777).toBe(0o755);
    expect(fake.calls('PUT', '/files')).toHaveLength(2);
    expect((await s.executeCommand('./run.sh')).stdout).toBe('ran\n');
  });

  it('falls back to exec on a host without the files API, in chunks', async () => {
    fake.filesApi = false;
    const s = sb({ id: 'nofiles' });
    const data = Buffer.alloc(100_000);
    for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 256;
    await s.writeFiles([{ path: 'bin/data.bin', content: data, mode: 0o600 }, { path: 'empty', content: '' }]);
    expect(Buffer.compare(fs.readFileSync(fake.host('/workspace/bin/data.bin')), data)).toBe(0);
    expect(fs.statSync(fake.host('/workspace/bin/data.bin')).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(fake.host('/workspace/empty'), 'utf8')).toBe('');
    // one files-API probe, then exec only
    expect(fake.calls('POST', '/files/mkdir')).toHaveLength(1);
  });

  it('writes outside /workspace through exec', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k8out-'));
    try {
      const s = sb({ id: 'outside' });
      await s.writeFiles([{ path: `${dir}/deep/x.txt`, content: 'out there' }]);
      expect(fs.readFileSync(`${dir}/deep/x.txt`, 'utf8')).toBe('out there');
      expect(fake.calls('PUT', '/files')).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid mode and honours abort', async () => {
    const s = sb({ id: 'badmode' });
    await expect(s.writeFiles([{ path: 'x', content: 'x', mode: 0o1000 }])).rejects.toThrow(/mode/);
    const ac = new AbortController();
    ac.abort();
    await expect(s.writeFiles([{ path: 'x', content: 'x' }], { abortSignal: ac.signal })).rejects.toThrow();
  });
});

describe('networking', () => {
  it('getPortUrl gives a signed preview link, or a public one, and null before start', async () => {
    const s = sb({ id: 'ports' });
    expect(await s.networking.getPortUrl(3000)).toBeNull();
    await s.start();
    expect(await s.networking.getPortUrl(3000)).toMatch(/^https:\/\/3000-sbx_1\.preview\.test\/\?token=/);
    expect(body('POST', '/previews')).toEqual({ port: 3000 });
    const p = sb({ id: 'pub', publicPorts: true });
    await p.start();
    expect(await p.networking.getPortUrl(8080)).toBe('https://8080-sbx_2.preview.test/');
    expect(body('POST', '/previews')).toEqual({ port: 8080, public: true });
  });
});

describe('info and instructions', () => {
  it('getInfo reports the sandbox', async () => {
    const s = sb({ id: 'info' });
    const before = await s.getInfo();
    expect(before).toMatchObject({ id: 'info', provider: 'kosa8', status: 'pending' });
    await s.start();
    const i = await s.getInfo();
    expect(i).toMatchObject({
      id: 'info', name: 'Kosa8Sandbox', provider: 'kosa8', status: 'running',
      resources: { cpuCores: 2, memoryMB: 4096, diskMB: 32 * 1024 },
      metadata: { sandboxId: 'sbx_1', state: 'running', template: 'base', region: 'us-ash1', checkpointName: 'mastra-info' },
    });
    expect(i.timeoutAt).toEqual(new Date(1_900_000_000_000));
    expect(i.createdAt).toBeInstanceOf(Date);
  });

  it('getInstructions describes persistence, network and limits', () => {
    expect(sb().getInstructions()).toMatch(/Only files under \/workspace persist/);
    expect(sb({ persistent: true }).getInstructions()).toMatch(/whole filesystem/);
    expect(sb({ egress: { internet: false, allow: ['pypi.org'] } }).getInstructions()).toMatch(/Network access only to: pypi\.org/);
    expect(sb({ egress: { internet: false } }).getInstructions()).toMatch(/no network access/);
    expect(sb({ timeout: 60_000 }).getInstructions()).toMatch(/after 60 s/);
    expect(sb({ instructions: 'custom' }).getInstructions()).toBe('custom');
    expect(sb({ instructions: ({ defaultInstructions }) => `${defaultInstructions} More.` }).getInstructions()).toMatch(/microVM.* More\.$/);
  });
});

describe('provider', () => {
  it('is the kosa8 SandboxProvider for MastraEditor', async () => {
    expect(kosa8SandboxProvider.id).toBe('kosa8');
    expect(kosa8SandboxProvider.configSchema).toMatchObject({ type: 'object' });
    const s = await kosa8SandboxProvider.createSandbox({ id: 'from-editor', template: 'node', apiKey: TEST_KEY });
    expect(s).toBeInstanceOf(Kosa8Sandbox);
    expect(s.id).toBe('from-editor');
  });
});

describe('shellQuote', () => {
  it('quotes what the shell would split or expand', () => {
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('plain-1.txt')).toBe('plain-1.txt');
    expect(shellQuote('a b')).toBe("'a b'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('$HOME;rm -rf /')).toBe("'$HOME;rm -rf /'");
  });
});
