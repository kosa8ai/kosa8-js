import { describe, expect, it } from 'vitest';
import {
  CloudPqc,
  Kosa8Error,
  Kosa8NotFoundError,
  Kosa8TimeoutError,
  PQC_EXPERT_HELP_URL,
  PQC_FINAL_STATES,
  pqCheckoutUrl,
  pqServices,
} from '../src/index.js';
import type { PqcJob } from '../src/index.js';
import { mockCloud, route } from './helpers.js';
import type { Answer, Seen } from './helpers.js';

const SIG = {
  alg: 'Ed25519+ML-DSA-65', signed: 'kosa8-pqc-report-v1:ab',
  ed25519: { public_key: 'e', sig: 's' }, ml_dsa_65: { public_key: 'm', sig: 't' },
  verify: 'https://api.kosa8.com/v1/pqc/verify',
};
const CONTENT = { format: 'kosa8.pqc-report.v1', job_id: 'pqc_1', score: 80 };
const JOB = { id: 'pqc_1', repo: 'acme/api', state: 'running', items: [], fix: [], url: 'u' };
const DONE = { ...JOB, state: 'done', score: 80, report: { content: CONTENT, sha256: 'ab', signature: SIG } };
const ATT = { id: 'pqa_1', score: 70, shared: false, share_url: null };
const ATT_FULL = { ...ATT, content: { format: 'kosa8.pq-attestation.v1' }, sha256: 'cd', signature: SIG };
const PROGRAM = { id: 'pqp_1', repos: 2, state: 'running', jobs: [] };
const MD = '# Post-quantum report\n\nA self-assessment.\n';

function answer(s: Seen): Answer {
  const p = s.url.pathname;
  const m = s.method;
  if (p === '/v1/pqc/catalog') return [200, { checks: [{ id: 'pq_present', area: 'Code', title: 't' }], agents: [{ id: 'pq-inventory' }], statement: 'Self-assessment' }];
  if (p === '/v1/pqc/jobs' && m === 'POST') return [202, (s.body as { repos?: unknown }).repos ? { program: PROGRAM } : { job: JOB }];
  if (p === '/v1/pqc/jobs') return [200, { jobs: [JOB] }];
  if (p.endsWith('/report')) return [200, MD, { 'Content-Type': 'text/markdown; charset=utf-8' }];
  if (p.endsWith('/cancel')) return [200, { job: { ...JOB, state: 'cancelled' } }];
  if (p === '/v1/pqc/jobs/pqc_1') return [200, { job: DONE }];
  if (p === '/v1/pqc/programs/pqp_1') return [200, { program: { ...PROGRAM, state: 'done' }, report: { content: { score: 75 }, sha256: 'x', signature: SIG } }];
  if (p === '/v1/pqc/posture') return [200, { sandboxes: {}, swarms: {}, runs: {}, agents: null, tool_policy: null, attestation: null }];
  if (p === '/v1/pqc/attestations' && m === 'POST') return [201, { attestation: ATT_FULL }];
  if (p === '/v1/pqc/attestations') return [200, { attestations: [ATT] }];
  if (p.endsWith('/share')) {
    const shared = m === 'POST';
    return [200, { attestation: { ...ATT, shared, share_url: shared ? 'https://app.kosa8.com/attest/t' : null } }];
  }
  if (p === '/v1/pqc/attestations/pqa_1') return [200, { attestation: ATT_FULL }];
  if (p === '/v1/pqc/key') return [200, { alg: 'Ed25519+ML-DSA-65', ed25519: 'e', ml_dsa_65: 'm', both_required: true }];
  if (p === '/v1/pqc/verify') {
    const ok = JSON.stringify((s.body as { signature: unknown }).signature) === JSON.stringify(SIG);
    return [200, { valid: ok, ed25519: ok, ml_dsa_65: ok, sha256: 'ab', signed: ok }];
  }
  return [404, { error: 'not_found', message: 'no such post-quantum job' }];
}

describe('cloud.pqc', () => {
  it('is on the client, with the help URL and final states exported', () => {
    const { cloud } = mockCloud(answer);
    expect(cloud.pqc).toBeInstanceOf(CloudPqc);
    expect(PQC_EXPERT_HELP_URL).toBe('https://kosa8.com/post-quantum-migration');
    expect(PQC_FINAL_STATES).toContain('cancelled');
  });

  it('catalog and scan send the documented body', async () => {
    const { cloud, seen } = mockCloud(answer);
    expect((await cloud.pqc.catalog()).agents[0]!.id).toBe('pq-inventory');
    const job = await cloud.pqc.scan('acme/api', {
      ref: 'main', endpoints: ['api.acme.com'], checks: ['pq_present'], agents: ['pq-inventory'], agent: 'claude',
      gate: { minScore: 70, failOnFail: true, require: ['pq_present'] },
    });
    expect(job.id).toBe('pqc_1');
    expect(route(seen.at(-1)!)).toBe('POST /v1/pqc/jobs');
    expect(seen.at(-1)!.body).toEqual({
      repo: 'acme/api', ref: 'main', endpoints: ['api.acme.com'], checks: ['pq_present'], agents: ['pq-inventory'], agent: 'claude',
      gate: { min_score: 70, fail_on_fail: true, require: ['pq_present'] },
    });
  });

  it('a list of repositories is a program', async () => {
    const { cloud, seen } = mockCloud(answer);
    const program = await cloud.pqc.scan(['acme/api', 'acme/web'], { validate: true });
    expect(program.id).toBe('pqp_1');
    expect(seen.at(-1)!.body).toEqual({ repos: ['acme/api', 'acme/web'], validate: true });
  });

  it('checks arguments before sending anything', async () => {
    const { cloud, seen } = mockCloud(answer);
    const bad: Array<() => Promise<unknown>> = [
      () => cloud.pqc.scan(''),
      () => cloud.pqc.scan([]),
      () => cloud.pqc.scan(['a/b', 'c/d'], { ref: 'main' } as never),
      () => cloud.pqc.scan('a/b', { endpoints: 'api.acme.com' as never }),
      () => cloud.pqc.scan('a/b', { endpoints: Array.from({ length: 11 }, (_, i) => `h${i}.example.com`) }),
      () => cloud.pqc.scan(Array.from({ length: 51 }, (_, i) => `o/r${i}`)),
      () => cloud.pqc.scan('a/b', { checks: [] }),
      () => cloud.pqc.scan('a/b', { validate: false }),
      () => cloud.pqc.scan('a/b', { gate: { minScore: 101 } }),
      () => cloud.pqc.scan('a/b', { gate: { minScore: 1.5 } }),
      () => cloud.pqc.scan('a/b', { gate: { nope: 1 } as never }),
      () => cloud.pqc.scan('a/b', { gate: { failOnFail: 'yes' as never } }),
      () => cloud.pqc.job(''),
      () => cloud.pqc.attest({ share: 'yes' as never }),
      () => cloud.pqc.verify(JOB as never),
      () => cloud.pqc.verify({ content: CONTENT } as never),
    ];
    for (const f of bad) await expect(f()).rejects.toBeInstanceOf(Kosa8Error);
    expect(seen).toHaveLength(0);
    await cloud.pqc.scan('a/b', { validate: false, agents: ['pq-inventory'] });
    expect((seen.at(-1)!.body as { validate: boolean }).validate).toBe(false);
  });

  it('jobs, job, cancel, report and program', async () => {
    const { cloud, seen } = mockCloud(answer);
    expect((await cloud.pqc.jobs())[0]!.id).toBe('pqc_1');
    expect((await cloud.pqc.job('pqc_1')).report!.sha256).toBe('ab');
    expect((await cloud.pqc.cancel('pqc_1')).state).toBe('cancelled');
    expect(route(seen.at(-1)!)).toBe('POST /v1/pqc/jobs/pqc_1/cancel');
    expect(await cloud.pqc.report('pqc_1')).toBe(MD);
    expect(route(seen.at(-1)!)).toBe('GET /v1/pqc/jobs/pqc_1/report');
    const p = await cloud.pqc.program('pqp_1');
    expect(p.program.state).toBe('done');
    expect(p.report!.sha256).toBe('x');
  });

  it('escapes ids', async () => {
    const { cloud, seen } = mockCloud(answer);
    await expect(cloud.pqc.job('../x')).rejects.toBeInstanceOf(Kosa8NotFoundError);
    expect(seen.at(-1)!.url.pathname).toBe('/v1/pqc/jobs/..%2Fx');
  });

  it('wait polls until the job ends', async () => {
    const states = ['queued', 'running', 'done'];
    const { cloud, seen } = mockCloud((s, n) => [200, { job: { ...DONE, state: states[n] } }]);
    const job = await cloud.pqc.wait('pqc_1', { intervalMs: 1 });
    expect(job.state).toBe('done');
    expect(seen).toHaveLength(3);
    for (const state of ['failed', 'cancelled', 'skipped']) {
      const { cloud: c } = mockCloud(() => [200, { job: { ...JOB, state } }]);
      expect((await c.pqc.wait('pqc_1')).state).toBe(state);
    }
  });

  it('wait times out', async () => {
    const { cloud } = mockCloud(() => [200, { job: JOB }]);
    await expect(cloud.pqc.wait('pqc_1', { timeoutMs: 0, intervalMs: 1 })).rejects.toBeInstanceOf(Kosa8TimeoutError);
  });

  it('wait on a program id waits for the program', async () => {
    const { cloud, seen } = mockCloud(answer);
    const p = await cloud.pqc.wait('pqp_1', { intervalMs: 1 });
    expect(p.program.state).toBe('done');
    expect(route(seen.at(-1)!)).toBe('GET /v1/pqc/programs/pqp_1');
  });

  it('posture and attestations', async () => {
    const { cloud, seen } = mockCloud(answer);
    expect(await cloud.pqc.posture()).toHaveProperty('sandboxes');
    expect((await cloud.pqc.attest()).sha256).toBe('cd');
    expect(seen.at(-1)!.body).toEqual({});
    await cloud.pqc.attest({ share: true });
    expect(seen.at(-1)!.body).toEqual({ share: true });
    expect((await cloud.pqc.attestations())[0]!.id).toBe('pqa_1');
    expect((await cloud.pqc.attestation('pqa_1')).signature).toEqual(SIG);
    expect(await cloud.pqc.attestationReport('pqa_1')).toBe(MD);
    expect((await cloud.pqc.share('pqa_1')).share_url).toBe('https://app.kosa8.com/attest/t');
    expect(route(seen.at(-1)!)).toBe('POST /v1/pqc/attestations/pqa_1/share');
    expect((await cloud.pqc.unshare('pqa_1')).share_url).toBeNull();
    expect(route(seen.at(-1)!)).toBe('DELETE /v1/pqc/attestations/pqa_1/share');
  });

  it('key and verify find the signed report in a job, a program, an attestation or a bare report', async () => {
    const { cloud, seen } = mockCloud(answer);
    expect((await cloud.pqc.key()).both_required).toBe(true);
    const docs = [DONE as unknown as PqcJob, DONE.report, ATT_FULL, { attestation: ATT_FULL }, { content: CONTENT, signature: SIG }, await cloud.pqc.program('pqp_1')];
    for (const d of docs) {
      expect((await cloud.pqc.verify(d as never)).valid).toBe(true);
      expect(Object.keys(seen.at(-1)!.body as object).sort()).toEqual(['content', 'signature']);
    }
    expect((await cloud.pqc.verify({ content: CONTENT, signature: { ...SIG, alg: 'x' } })).valid).toBe(false);
  });

  it('services and checkoutUrl answer without the network', () => {
    const { cloud, seen } = mockCloud(answer);
    const svc = cloud.pqc.services();
    expect(svc.map((x) => x.item)).toEqual(['pq_review', 'pq_review_large', 'pq_essentials', 'pq_growth', 'pq_fix_pack', 'enterprise']);
    expect(svc[0]).toEqual({ item: 'pq_review', name: 'Readiness Review (up to 10 repositories)', kind: 'one_time' });
    expect(new Set(svc.map((x) => x.kind))).toEqual(new Set(['one_time', 'monthly', 'contact']));
    svc[0]!.item = 'changed';
    expect(pqServices()[0]!.item).toBe('pq_review');
    expect(cloud.pqc.checkoutUrl('pq_review')).toBe('https://app.kosa8.com/pay/service/pq_review');
    expect(cloud.pqc.checkoutUrl('pq_growth', { code: 'SPRING 25', email: 'a+b@acme.com' }))
      .toBe('https://app.kosa8.com/pay/service/pq_growth?code=SPRING%2025&email=a%2Bb%40acme.com');
    expect(pqCheckoutUrl('pq_fix_pack', { email: 'x@y.io' })).toBe('https://app.kosa8.com/pay/service/pq_fix_pack?email=x%40y.io');
    expect(cloud.pqc.checkoutUrl('enterprise', { code: 'X' })).toBe('https://cal.com/kosa8/30min');
    for (const bad of ['nope', '', 'PQ_REVIEW']) expect(() => cloud.pqc.checkoutUrl(bad)).toThrow(Kosa8Error);
    expect(seen.length).toBe(0);
  });
});
