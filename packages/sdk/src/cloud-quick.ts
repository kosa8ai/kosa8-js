// Copyright (c) 2026 kosa8. Licensed under the MIT License; see LICENSE.

// Quick jobs: what a cloud sandbox can do, in plain words. The jobs and the
// wording are the API's, the same as in the kosa8 web app, desktop app and
// CLI. A command kosa8 AI wrote never runs without `confirmed: true`.

import { Kosa8Error, Kosa8TimeoutError } from './errors.js';
import type { CloudPort, CloudSandbox } from './cloud.js';
import type { CloudBackgroundExecInfo } from './cloud-features.js';

export interface CloudQuickJob {
  id: string;
  title: string;
  says?: string;
  doing?: string;
  /** quick answers at once; long runs until it ends; serve until a page is up. */
  kind: 'quick' | 'long' | 'serve';
  port?: number;
  command: string;
  /** kosa8 AI wrote the command: a person must see it before it runs. */
  drafted?: boolean;
}

export interface CloudQuickPlan {
  /** `answer`: a question about what can be done; `headline` and `says` answer it. */
  kind: 'job' | 'command' | 'agent' | 'answer';
  headline?: string;
  job?: CloudQuickJob;
  /** kosa8 AI wrote the command: show `shown` and `says` to a person first. */
  drafted?: boolean;
  shown?: string;
  risk?: 'look' | 'change' | 'danger';
  says?: string;
  task?: string;
}

export interface CloudQuickResult {
  ok: boolean;
  headline: string;
  detail: string;
  /** null when the sandbox gave no exit code. */
  exit?: number | null;
  output?: string;
  /** For a job that opens a page: a private link, good for one hour. */
  url?: string;
}

export interface CloudQuickRunOptions {
  /** A person has seen the drafted command and said yes. */
  confirmed?: boolean;
  /** Stop waiting after this long (default 10 minutes). */
  timeoutMs?: number;
  /** How often to look (default 1 s). */
  pollMs?: number;
}

const part = (s: string) => (s.length <= 8000 ? s : `${s.slice(0, 4000)}\n${s.slice(-4000)}`);

/** @internal */
export async function quickRun(
  box: CloudSandbox,
  call: <T>(method: string, suffix: string, body?: Record<string, unknown>) => Promise<T>,
  plan: CloudQuickJob | CloudQuickPlan,
  opts: CloudQuickRunOptions = {},
): Promise<CloudQuickResult> {
  let job = plan as CloudQuickJob;
  if (!('command' in plan)) {
    if (plan.kind === 'answer') throw new Kosa8Error(`this is an answer, not a job: ${plan.says ?? ''}`);
    if (plan.kind === 'agent' || !plan.job) throw new Kosa8Error('this is a task for the kosa8 AI agent, not a job: start it in the kosa8 app, or with `kosa8 cloud do`');
    if (plan.drafted && !opts.confirmed) throw new Kosa8Error(`kosa8 AI wrote this command: ${plan.shown}. ${plan.says ?? ''} Show it to a person, then pass confirmed: true`);
    job = plan.job;
  }
  if (job.drafted && !opts.confirmed) throw new Kosa8Error(`kosa8 AI wrote this command: ${job.command}. Show it to a person, then pass confirmed: true`);
  const said = async (exit: number | null, output: string): Promise<CloudQuickResult> => {
    // The command has run: a failure to word it must not look like one of the command.
    const plain = exit === null
      ? { ok: false, headline: 'It stopped without an answer', detail: 'Try again.' }
      : { ok: exit === 0, headline: exit === 0 ? 'Done' : 'That did not work', detail: '' };
    const words = exit === null ? plain : await call<CloudQuickResult>('POST', '/quick/result', { job: job.id, exit, output: part(output) }).catch(() => plain);
    return { ...words, exit, output };
  };
  const ready = async (port: number): Promise<CloudQuickResult> => ({
    ok: true, headline: 'It is ready', detail: 'Only people you give the link to can open it. The link works for one hour.',
    url: (await box.previews.create(port, { expiresInS: 3600 })).url,
  });
  // Not every host can list ports: null then. One bound to 127.0.0.1 can not be previewed.
  const list = async (): Promise<CloudPort[] | null> => (job.kind === 'serve' ? box.ports().catch(() => null) : []);
  const reach = (l: CloudPort[] | null) => (l ?? []).filter((p) => !p.loopback).map((p) => p.port);
  const first = await list(), had = reach(first);
  if (job.port !== undefined && had.includes(job.port)) return ready(job.port);
  const body: Record<string, unknown> = { cmd: ['sh', '-c', job.command] };
  if (job.drafted) Object.assign(body, { drafted: true, asked: job.title }); // for the audit log
  if (job.kind === 'quick') {
    const r = await call<{ exit?: number | null; stdout?: string; stderr?: string }>('POST', '/exec', body);
    return said(r.exit ?? null, (r.stdout ?? '') + (r.stderr ?? ''));
  }
  const bg = (await call<{ exec: CloudBackgroundExecInfo }>('POST', '/exec', { ...body, background: true })).exec.id;
  const at = `/exec/${encodeURIComponent(bg)}`;
  const end = Date.now() + (opts.timeoutMs ?? 600_000);
  for (let misses = 0; ;) {
    let x: CloudBackgroundExecInfo | null = null;
    try {
      x = (await call<{ exec: CloudBackgroundExecInfo }>('GET', at)).exec;
      misses = 0;
    } catch (e) { // the command goes on without us
      if (++misses >= 5) throw new Kosa8Error(`${job.title}: can not tell how ${bg} is doing: ${(e as Error).message}`);
    }
    if (x && x.state !== 'running') {
      let out = x.output ?? '';
      if (x.output == null && x.output_truncated) {
        out = await call<{ exec: CloudBackgroundExecInfo }>('GET', `${at}?offset=${Math.max(0, (x.output_bytes ?? 0) - 16_000)}`)
          .then((r) => r.exec.output ?? '', () => `(the output is long: read ${x!.output_path})`);
      }
      return said(x.exit ?? null, out);
    }
    const now = await list(), open = reach(now);
    const up = job.port !== undefined ? open.find((p) => p === job.port)
      : first ? open.filter((p) => !had.includes(p)).sort((a, b) => a - b)[0] : undefined;
    if (up !== undefined) return ready(up);
    if (Date.now() > end) {
      const local = (now ?? []).some((p) => p.loopback && (job.port === undefined || p.port === job.port));
      throw new Kosa8TimeoutError(`${job.title}: still going, as ${bg}${local ? '; its server listens on 127.0.0.1 only, so start it on 0.0.0.0' : ''}`);
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 1000));
  }
}

/** A ready job: something kosa8 AI can do in a new sandbox. */
export interface CloudReadyJob { id: number; group: string; title: string; says: string; file: 'none' | 'optional' | 'required'; ask: string }

/** What to do next, from the organization's own use, each with its reason. */
export interface CloudRecommendations {
  recommended: { kind: 'job' | 'project' | 'sandbox'; title: string; why: string; job?: CloudReadyJob; repo?: string; sandbox_id?: string }[];
  /** Words to offer in an empty box; `planStart()` takes them. */
  suggest: string | null;
  jobs: CloudReadyJob[];
}

/** Plain words, as the calls that do them. */
export interface CloudStartPlan {
  kind: 'job' | 'agent';
  title: string;
  job?: CloudReadyJob;
  /** Still missing: ask the person before starting. */
  needs: 'file' | 'words' | null;
  /** The body for a new sandbox. */
  create: Record<string, unknown>;
  /** The AI agent's task; add the new sandbox's id as `sandbox_id`. */
  task: { task: string; agent?: string };
  show: CloudQuickJob;
}

/** One helper: something that works by itself. `ask` waits for a person. */
export interface CloudHelper {
  kind: 'agent' | 'bot' | 'schedule' | 'pipeline' | 'eval' | 'alert' | 'scan' | 'github' | 'own' | 'hook';
  id: string;
  title: string;
  state: 'ask' | 'bad' | 'work' | 'on' | 'done' | 'off';
  says: string;
  at?: number | null;
  next?: number | null;
  sandbox_id?: string | null;
  approval_id?: string | null;
}
