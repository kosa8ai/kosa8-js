// Copyright (c) 2026 kosa8. Licensed under the MIT License; see LICENSE.

import { expect, it } from 'vitest';
import { Kosa8Cloud } from '../src/index.js';

const HEALTH = { id: 'health', title: 'Check it is healthy', kind: 'quick', command: 'df' };
const START = { id: 'start', title: 'Start the app', kind: 'serve', command: 'npm run dev' };

it('quick jobs: a job, a page, and a drafted command that waits for a yes', async () => {
  const ran: string[] = [];
  let up = false;
  const f = (async (url: string, init: RequestInit) => {
    const r = `${init.method ?? 'GET'} ${new URL(url).pathname.replace('/v1/sandboxes/sbx_1', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const ok = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
    if (r === 'GET /v1/start') return ok({ recommended: [], suggest: 'Make a quiz', jobs: [] });
    if (r === 'POST /v1/start') return ok({ kind: 'agent', title: 't', needs: null, task: body });
    if (r === 'GET ') return ok({ sandbox: { id: 'sbx_1', state: 'running' } });
    if (r === 'GET /quick') return ok({ jobs: [HEALTH, START], suggest: new URL(url).searchParams.get('after') ?? 'Start the app' });
    if (r === 'POST /quick') return ok({ kind: 'command', drafted: true, shown: 'rm x', says: 'It can delete things.', job: { ...HEALTH, id: 'words' } });
    if (r === 'POST /exec') {
      ran.push(body.cmd[2]);
      if (body.background) { up = true; return ok({ exec: { id: 'bg_1', state: 'running' } }); }
      return ok({ exit: 0, stdout: 'out', stderr: '' });
    }
    if (r === 'GET /exec/bg_1') return ok({ exec: { id: 'bg_1', state: 'running' } });
    if (r === 'GET /ports') return ok({ ports: up ? [{ port: 3000 }] : [] });
    if (r === 'POST /previews') return ok({ preview: { url: 'https://x.test/' } });
    if (r === 'POST /quick/result') return ok({ ok: true, headline: 'Yes, it is healthy', detail: body.output });
    return new Response(JSON.stringify({ error: r }), { status: 404 });
  }) as unknown as typeof fetch;
  const cloud = new Kosa8Cloud({ apiKey: 'k8c_live_testkey', env: {}, fetch: f });
  expect((await cloud.recommend()).suggest).toBe('Make a quiz');
  expect((await cloud.planStart('a report', { file: 'a.csv' })).task).toEqual({ say: 'a report', file: 'a.csv' });
  const box = await cloud.sandboxes.get('sbx_1');
  expect(await box.quickNext()).toBe('Start the app');
  expect(await box.quickNext('table:a b.csv')).toBe('table:a b.csv');
  const jobs = await box.quickJobs();
  expect(await box.quickRun(jobs[0]!)).toMatchObject({ headline: 'Yes, it is healthy', exit: 0, output: 'out' });
  expect((await box.quickRun(jobs[1]!)).url).toBe('https://x.test/');
  const plan = await box.quickPlan('delete x');
  await expect(box.quickRun(plan)).rejects.toThrow('confirmed: true');
  expect(ran).toEqual(['df', 'npm run dev']);
  expect((await box.quickRun(plan, { confirmed: true })).ok).toBe(true);
});

it('quick jobs: the right port, a missed poll, long output, no exit code, and the audit words', async () => {
  const ran: Record<string, unknown>[] = [];
  let asked = 0, said = 0, port = 0;
  const f = (async (url: string, init: RequestInit) => {
    const u = new URL(url), r = `${init.method ?? 'GET'} ${u.pathname.replace('/v1/sandboxes/sbx_1', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const ok = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
    if (r === 'GET ') return ok({ sandbox: { id: 'sbx_1', state: 'running' } });
    if (r === 'POST /exec') { ran.push(body); return ok(body.background ? { exec: { id: 'bg_1', state: 'running' } } : { exit: 0, stdout: 'out', stderr: '' }); }
    if (r === 'GET /exec/bg_1') {
      if (u.searchParams.get('offset')) return ok({ exec: { id: 'bg_1', state: 'exited', output: `from ${u.searchParams.get('offset')}` } });
      if (++asked === 1) return ok({ error: 'not_found', message: 'blink' }, 404);
      if ((ran.at(-1)!.cmd as string[])[2] === 'serve') return ok({ exec: { id: 'bg_1', state: 'running' } });
      return ok({ exec: { id: 'bg_1', state: 'exited', exit: null, output: null, output_truncated: true, output_bytes: 2_000_000 } });
    }
    if (r === 'GET /ports') return ok({ ports: [{ port: 5432 }, ...(ran.length ? [{ port: 9000, loopback: true }, { port: 8080 }] : [])] });
    if (r === 'POST /previews') { port = body.port; return ok({ preview: { url: 'https://x.test/' } }); }
    if (r === 'POST /quick/result') { said++; return ok({ error: 'bad', message: 'no' }, 400); }
    return ok({ error: r }, 404);
  }) as unknown as typeof fetch;
  const box = await new Kosa8Cloud({ apiKey: 'k8c_live_testkey', env: {}, fetch: f }).sandboxes.get('sbx_1');
  await box.quickRun({ id: 'app', title: 'App', says: '', doing: '', kind: 'serve', command: 'serve' }, { pollMs: 1 });
  expect(port).toBe(8080);
  expect(await box.quickRun({ id: 't', title: 'T', says: '', doing: '', kind: 'long', command: 'x' }, { pollMs: 1 })).toMatchObject({ ok: false, exit: null, output: 'from 1984000' });
  expect(said).toBe(0);
  const job = { id: 'words', title: 'delete x', says: '', doing: '', kind: 'quick' as const, command: 'rm x', drafted: true };
  expect(await box.quickRun({ kind: 'command', drafted: true, shown: 'rm x', says: '', job } as never, { confirmed: true })).toMatchObject({ ok: true, headline: 'Done', output: 'out' });
  expect(ran.at(-1)).toMatchObject({ drafted: true, asked: 'delete x' });
});
