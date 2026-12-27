import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A kosa8 Cloud API in a fetch function, for tests (the real `Kosa8Cloud`
 * client talks to it). Execs run as real processes on the host, so the
 * provider's shell scripts run for real, with the sandbox's /workspace
 * mapped to a temp dir: "/workspace" in argv and env is rewritten to that
 * dir, and back in output. Covers buffered, streamed and background execs,
 * the files API, previews, sleep/wake and snapshots.
 */
export interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

interface Job {
  id: string;
  sandbox: string;
  proc: ChildProcess;
  state: 'running' | 'exited';
  exit: number | null;
  stopped: boolean;
  timedOut: boolean;
  out: string;
}

export const TEST_KEY = 'k8c_live_testkey';

export class FakeCloud {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k8mastra-')));
  readonly seen: Seen[] = [];
  readonly sandboxes = new Map<string, Record<string, unknown>>();
  readonly snapshots: Record<string, unknown>[] = [];
  readonly jobs = new Map<string, Job>();
  readonly previews = new Map<string, string>();
  /** false: the files endpoints answer 501, as on a host without the data plane. */
  filesApi = true;
  /** Bytes of output one offset read returns at most. */
  readLimit = 1024 * 1024;
  /** Running streamed execs, to check that aborts end them. */
  readonly streams = new Set<ChildProcess>();
  private n = 0;
  private bg = 0;
  private clock = 1_000;

  constructor() {
    fs.mkdirSync(this.root, { recursive: true });
  }

  /** Host path of a sandbox path. */
  host(p: string): string {
    return p.replace(/^\/workspace(?=\/|$)/, this.root);
  }

  private toHost(s: string): string {
    return s.split('/workspace').join(this.root);
  }

  private fromHost(s: string): string {
    return s.split(this.root).join('/workspace');
  }

  calls(method: string, suffix: string): Seen[] {
    return this.seen.filter((s) => s.method === method && s.path.endsWith(suffix));
  }

  info(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id, state: 'running', template: 'base', cpus: 2, mem_mb: 4096, source: 'pool', region: 'us-ash1', own_host: false,
      created_at: ++this.clock, started_at: 1, stopped_at: null, deleted_at: null, last_error: null, running_s: 0, asleep_s: 0,
      cost_usd: 0, disk_gb: 32, timeout: { at: 1_900_000_000_000, in_s: 3600, action: 'sleep' }, ...over,
    };
  }

  addSandbox(over: Record<string, unknown> = {}): string {
    const id = `sbx_${++this.n}`;
    this.sandboxes.set(id, this.info(id, over));
    return id;
  }

  addSnapshot(over: Record<string, unknown> = {}): Record<string, unknown> {
    const snap = { id: `snap_${this.snapshots.length + 1}`, name: null, state: 'ready', source_sandbox_id: 'sbx_0', created_at: ++this.clock, ...over };
    this.snapshots.push(snap);
    return snap;
  }

  fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    let body: unknown;
    if (init.body instanceof Uint8Array) body = init.body;
    else if (typeof init.body === 'string' && init.body !== '') body = JSON.parse(init.body);
    const s: Seen = { method: init.method ?? 'GET', path: u.pathname, query: u.searchParams, body };
    this.seen.push(s);
    if ((init.headers as Record<string, string>).Authorization !== `Bearer ${TEST_KEY}`) return j(401, { error: 'unauthorized' });
    return this.route(s, init.signal ?? undefined);
  }) as unknown as typeof fetch;

  private async route(s: Seen, signal?: AbortSignal): Promise<Response> {
    if (s.path === '/v1/snapshots' && s.method === 'GET') {
      return j(200, { snapshots: this.snapshots.filter((x) => x.state !== 'deleted').slice().reverse() });
    }
    const snap = /^\/v1\/snapshots\/([^/]+)$/.exec(s.path);
    if (snap) {
      const found = this.snapshots.find((x) => x.id === snap[1]);
      if (!found || found.state === 'deleted') return j(404, { error: 'not_found' });
      if (s.method === 'DELETE') {
        found.state = 'deleted';
        return j(200, { ok: true });
      }
      return j(200, { snapshot: found });
    }
    const m = /^\/v1\/sandboxes(?:\/([^/]+))?(\/.*)?$/.exec(s.path);
    if (!m) return j(404, { error: 'not_found', message: `no route ${s.path}` });
    const [, id, rest = ''] = m;
    if (!id) {
      if (s.method === 'POST') {
        const b = s.body as Record<string, unknown>;
        const nid = this.addSandbox({
          name: b.name ?? null, template: b.template ?? 'base', image: b.image ?? null, snapshot_id: b.snapshot ?? null,
          persistent: b.persistent ?? false, labels: b.labels ?? {},
        });
        return j(201, { sandbox: this.sandboxes.get(nid) });
      }
      const name = s.query.get('name');
      const list = [...this.sandboxes.values()].filter((x) => x.state !== 'deleted' && (name === null || x.name === name));
      return j(200, { sandboxes: list });
    }
    const box = this.sandboxes.get(id);
    if (!box || box.state === 'deleted') return j(404, { error: 'not_found', message: `no sandbox ${id}` });
    if (rest === '') {
      if (s.method === 'DELETE') {
        box.state = 'deleted';
        return j(200, { ok: true, id });
      }
      return j(200, { sandbox: box });
    }
    if (rest === '/sleep') return j(200, { sandbox: Object.assign(box, { state: 'sleeping' }) });
    if (rest === '/wake') return j(200, { sandbox: Object.assign(box, { state: 'running' }) });
    if (rest === '/snapshots' && s.method === 'POST') {
      const made = this.addSnapshot({ name: (s.body as { name?: string }).name ?? null, source_sandbox_id: id, state: 'creating' });
      // ready on the next read
      setTimeout(() => (made.state = made.state === 'creating' ? 'ready' : made.state), 0);
      return j(201, { snapshot: { ...made } });
    }
    if (rest === '/previews' && s.method === 'POST') {
      const b = s.body as { port: number; public?: boolean };
      const key = `${id}:${b.port}`;
      const url = b.public ? `https://${b.port}-${id}.preview.test/` : `https://${b.port}-${id}.preview.test/?token=t${this.previews.size + 1}`;
      const status = this.previews.has(key) ? 200 : 201;
      this.previews.set(key, url);
      return j(status, { preview: { port: b.port, public: !!b.public, url, host: 'x' } });
    }
    if (rest.startsWith('/files')) return this.files(rest, s);
    if (rest === '/exec') {
      if (box.state === 'sleeping') box.state = 'running';
      return this.exec(id, s.body as ExecBody, signal);
    }
    const st = /^\/exec\/([^/]+)(\/stop)?$/.exec(rest);
    if (st) {
      const job = this.jobs.get(st[1]!);
      if (!job) return j(404, { error: 'not_found' });
      if (st[2]) {
        if (job.state === 'exited') return j(200, { exec: { id: job.id, sandbox_id: id, state: 'exited' } });
        job.stopped = true;
        kill(job.proc, 'SIGTERM');
        return j(200, { exec: { id: job.id, sandbox_id: id, state: 'stopping' } });
      }
      return j(200, { exec: this.status(job, s.query) });
    }
    return j(404, { error: 'not_found', message: `no route ${s.path}` });
  }

  private status(job: Job, q: URLSearchParams) {
    const onDisk = fs.existsSync(this.host(job.out)) ? fs.readFileSync(this.host(job.out)) : Buffer.alloc(0);
    const raw = Buffer.from(this.fromHost(onDisk.toString('utf8')));
    const base = {
      id: job.id, sandbox_id: job.sandbox, state: job.state, pid: job.proc.pid ?? null, exit: job.exit,
      output_path: job.out, exit_path: job.out.replace(/\.out$/, '.exit'),
      ...(job.stopped ? { stopped: true } : {}), ...(job.timedOut ? { timed_out: true } : {}),
    };
    // Read the state before the output, as a server would: output written before exit is all there.
    if (q.has('offset')) {
      const off = Number(q.get('offset'));
      const lim = Math.min(Number(q.get('limit') ?? this.readLimit), this.readLimit);
      const part = raw.subarray(off, off + lim);
      return { ...base, output: part.toString('utf8'), output_offset: off, next_offset: off + part.length, output_size: raw.length, output_more: off + part.length < raw.length };
    }
    return { ...base, output: raw.toString('utf8'), output_bytes: raw.length, output_truncated: false };
  }

  private files(rest: string, s: Seen): Response {
    if (!this.filesApi) return j(501, { error: 'not_available', message: 'this host has no files API' });
    if (rest === '/files/mkdir') {
      fs.mkdirSync(this.host((s.body as { path: string }).path), { recursive: true });
      return j(200, { file: { path: (s.body as { path: string }).path, type: 'dir' } });
    }
    const p = s.query.get('path')!;
    if (!p.startsWith('/workspace/')) return j(400, { error: 'invalid_path', message: 'the files API reaches /workspace only' });
    const h = this.host(p);
    if (s.method === 'PUT') {
      if (!fs.existsSync(path.dirname(h))) return j(404, { error: 'not_found', message: 'no parent folder' });
      const data = s.body as Uint8Array;
      if (data.byteLength > 8 * 1024 * 1024) return j(413, { error: 'too_large' });
      fs.writeFileSync(h, data);
      const mode = s.query.get('mode');
      if (mode) fs.chmodSync(h, parseInt(mode, 8));
      return j(200, { file: { path: p, type: 'file', size: data.byteLength } });
    }
    if (!fs.existsSync(h)) return j(404, { error: 'not_found', message: `no such file: ${p}` });
    return new Response(new Uint8Array(fs.readFileSync(h)), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  }

  private exec(sandbox: string, b: ExecBody, signal?: AbortSignal): Promise<Response> | Response {
    if (b.cmd.some((a) => a.length > 8192)) return j(400, { error: 'invalid_request', message: 'an argument is over 8192 characters' });
    if (Buffer.byteLength(JSON.stringify(b)) > 64 * 1024) return j(413, { error: 'too_large', message: 'body over 64 KiB' });
    const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir() };
    for (const kv of b.env ?? []) {
      const i = kv.indexOf('=');
      env[kv.slice(0, i)] = this.toHost(kv.slice(i + 1));
    }
    const argv = b.cmd.map((a) => this.toHost(a));
    if (b.background) return this.background(sandbox, argv, env, b.timeout_s);
    if (b.stream) return this.stream(argv, env, b.timeout_s, signal);
    return new Promise((resolve) => {
      const p = spawn(argv[0]!, argv.slice(1), { env, cwd: this.root, stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      p.stdout!.on('data', (d: Buffer) => out.push(d));
      p.stderr!.on('data', (d: Buffer) => err.push(d));
      p.on('close', (code) =>
        resolve(j(200, { exit: code, stdout: this.fromHost(Buffer.concat(out).toString()), stderr: this.fromHost(Buffer.concat(err).toString()) })),
      );
    });
  }

  private background(sandbox: string, argv: string[], env: Record<string, string>, timeoutS?: number): Response {
    const id = `bg_${++this.bg}`;
    const out = `/workspace/.kosa8-bg/${id}.out`;
    fs.mkdirSync(this.host('/workspace/.kosa8-bg'), { recursive: true });
    const fd = fs.openSync(this.host(out), 'w');
    const proc = spawn(argv[0]!, argv.slice(1), { env, cwd: this.root, stdio: ['ignore', fd, fd], detached: true });
    fs.closeSync(fd);
    const job: Job = { id, sandbox, proc, state: 'running', exit: null, stopped: false, timedOut: false, out };
    const timer = timeoutS ? setTimeout(() => ((job.timedOut = true), kill(proc, 'SIGKILL')), timeoutS * 1000) : undefined;
    proc.on('close', (code, sig) => {
      clearTimeout(timer);
      job.exit = code ?? (sig ? 128 + (os.constants.signals[sig] ?? 0) : 0);
      job.state = 'exited';
    });
    this.jobs.set(id, job);
    return j(202, { exec: { id, sandbox_id: sandbox, state: 'running', pid: proc.pid, exit: null, output_path: out, exit_path: out.replace(/\.out$/, '.exit') } });
  }

  private stream(argv: string[], env: Record<string, string>, timeoutS: number | undefined, signal?: AbortSignal): Response {
    const p = spawn(argv[0]!, argv.slice(1), { env, cwd: this.root, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    this.streams.add(p);
    const enc = new TextEncoder();
    let timedOut = false;
    const timer = timeoutS ? setTimeout(() => ((timedOut = true), kill(p, 'SIGKILL')), timeoutS * 1000) : undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        const send = (o: unknown) => {
          try {
            c.enqueue(enc.encode(`${JSON.stringify(o)}\n`));
          } catch {
            /* closed */
          }
        };
        p.stdout!.on('data', (d: Buffer) => send({ stream: 'stdout', data: Buffer.from(this.fromHost(d.toString())).toString('base64') }));
        p.stderr!.on('data', (d: Buffer) => send({ stream: 'stderr', data: Buffer.from(this.fromHost(d.toString())).toString('base64') }));
        p.on('close', (code) => {
          clearTimeout(timer);
          this.streams.delete(p);
          if (timedOut) send({ done: true, error: `the command ran past its timeout_s (${timeoutS} s)`, code: 'exec_timeout' });
          else send({ done: true, exit: code });
          try {
            c.close();
          } catch {
            /* closed */
          }
        });
        signal?.addEventListener('abort', () => {
          // A client that goes away closes the connection; the fake's command ends with it.
          kill(p, 'SIGKILL');
          try {
            c.error(signal.reason ?? new Error('aborted'));
          } catch {
            /* closed */
          }
        }, { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
  }

  close(): void {
    for (const job of this.jobs.values()) if (job.state === 'running') kill(job.proc, 'SIGKILL');
    for (const p of this.streams) kill(p, 'SIGKILL');
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

interface ExecBody {
  cmd: string[];
  env?: string[];
  background?: boolean;
  stream?: boolean;
  timeout_s?: number;
}

function kill(p: ChildProcess, sig: NodeJS.Signals): void {
  try {
    process.kill(-p.pid!, sig);
  } catch {
    try {
      p.kill(sig);
    } catch {
      /* gone */
    }
  }
}

function j(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
