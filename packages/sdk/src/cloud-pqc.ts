// Copyright (c) 2026 kosa8. Licensed under the MIT License; see LICENSE.

/**
 * Post-quantum cryptography (`cloud.pqc`): validate and migrate a repository
 * (or a whole platform of them) to post-quantum cryptography, see each
 * sandbox's post-quantum posture, attest the organization, and check a
 * signed report.
 *
 * A job runs kosa8's scanner and live TLS handshakes in a fresh sandbox, then
 * the `pq-*` AI agents you pick (each opens a draft pull request), and signs
 * its report with Ed25519 and ML-DSA-65. Reports and attestations are
 * self-assessments of what kosa8 observed, not certifications: FIPS 140-3
 * (CMVP) validates cryptographic modules, not applications, and no body
 * certifies an application as post-quantum.
 *
 * For expert help with a migration: https://kosa8.com/post-quantum-migration
 */

import { Kosa8Error, Kosa8TimeoutError } from './errors.js';
import { sleepMs } from './retry.js';

type Json = Record<string, unknown>;
const enc = encodeURIComponent;

/** @internal What the post-quantum calls need from `Kosa8Cloud`. */
export interface PqcRequester {
  request<T = Json>(method: string, path: string, body?: unknown): Promise<T>;
  requestBytes(method: string, path: string, bytes?: Uint8Array): Promise<Uint8Array>;
}

/** Where to ask kosa8's people for help with a post-quantum migration. */
export const PQC_EXPERT_HELP_URL = 'https://kosa8.com/post-quantum-migration';
/** States a post-quantum job ends in. */
export const PQC_FINAL_STATES: readonly string[] = ['done', 'failed', 'skipped', 'cancelled'];
/** The most endpoints one job probes. */
export const PQC_MAX_ENDPOINTS = 10;
/** The most repositories one program (a whole platform) takes. */
export const PQC_MAX_REPOS = 50;

/** Where a post-quantum service is paid for: `<base><item>`. */
export const PQ_CHECKOUT_BASE = 'https://app.kosa8.com/pay/service/';
/** Where the Enterprise service starts: a call with kosa8's people. */
export const PQ_ENTERPRISE_URL = 'https://cal.com/kosa8/30min';

/** One of kosa8's post-quantum services (prices: https://kosa8.com/pricing/#pq-services). */
export interface PqService {
  item: string;
  name: string;
  kind: 'one_time' | 'monthly' | 'contact';
}

const PQ_SERVICES: readonly PqService[] = [
  { item: 'pq_review', name: 'Readiness Review (up to 10 repositories)', kind: 'one_time' },
  { item: 'pq_review_large', name: 'Readiness Review (up to 50 repositories)', kind: 'one_time' },
  { item: 'pq_essentials', name: 'Essentials retainer', kind: 'monthly' },
  { item: 'pq_growth', name: 'Growth retainer (3-month minimum)', kind: 'monthly' },
  { item: 'pq_fix_pack', name: '5 extra fix pull requests', kind: 'one_time' },
  { item: 'enterprise', name: 'Enterprise', kind: 'contact' },
];

/** kosa8's post-quantum services, a fresh array each call. No prices here; they are at https://kosa8.com/pricing/#pq-services. */
export function pqServices(): PqService[] {
  return PQ_SERVICES.map((x) => ({ ...x }));
}

/** Optional query parameters of `checkoutUrl()`. */
export interface PqCheckoutOptions {
  /** A discount or referral code. */
  code?: string;
  /** The buyer's email, filled in on the page. */
  email?: string;
}

/**
 * The page that pays for one post-quantum service (no network call):
 * `https://app.kosa8.com/pay/service/<item>`, with `code` and `email` as
 * URL-encoded query parameters when given. `enterprise` answers the booking
 * page, `https://cal.com/kosa8/30min`. An item not in `pqServices()` throws
 * `Kosa8Error`.
 */
export function pqCheckoutUrl(item: string, opts: PqCheckoutOptions = {}): string {
  if (!PQ_SERVICES.some((x) => x.item === item)) {
    throw new Kosa8Error(`unknown post-quantum service ${JSON.stringify(item)}; it is one of ${PQ_SERVICES.map((x) => x.item).join(', ')}`);
  }
  if (item === 'enterprise') return PQ_ENTERPRISE_URL;
  const q: string[] = [];
  if (opts.code) q.push(`code=${enc(opts.code)}`);
  if (opts.email) q.push(`email=${enc(opts.email)}`);
  return PQ_CHECKOUT_BASE + item + (q.length ? `?${q.join('&')}` : '');
}

export type PqcCheckStatus = 'pass' | 'warn' | 'fail' | 'na';
export type PqcJobState = 'queued' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled' | (string & {});

/** One check a job can run (`catalog().checks`). */
export interface PqcCatalogCheck {
  id: string;
  area: string;
  title: string;
}

/** A `pq-*` AI agent a job can start (`catalog().agents`). */
export interface PqcCatalogAgent {
  id: string;
  title: string;
  says: string;
  read_only: boolean;
  kind: 'assess' | 'migrate' | 'document' | (string & {});
}

export interface PqcCatalog {
  checks: PqcCatalogCheck[];
  agents: PqcCatalogAgent[];
  /** What a report is and is not (a self-assessment, not a certification). */
  statement: string;
  [k: string]: unknown;
}

/** One line of a report's checklist. */
export interface PqcCheckResult {
  id: string;
  area: string;
  title: string;
  status: PqcCheckStatus;
  evidence: string | null;
}

/** Both signatures over `kosa8-pqc-report-v1:<sha256 of the canonical content>`. */
export interface PqcSignature {
  alg: string;
  signed: string;
  ed25519: { public_key: string; sig: string };
  ml_dsa_65: { public_key: string; sig: string };
  verify?: string;
  [k: string]: unknown;
}

/** A signed report: give `{ content, signature }` to `verify()`. */
export interface PqcSignedReport {
  content: Json;
  sha256: string;
  signature: PqcSignature;
  [k: string]: unknown;
}

/** A gate makes a job pass or fail for CI. */
export interface PqcGate {
  /** 0-100: the score must reach this. */
  minScore?: number;
  /** Fail when any check fails. */
  failOnFail?: boolean;
  /** Check ids that must pass. */
  require?: string[];
}

export interface PqcJobItem {
  key: string;
  kind: 'scan' | 'agent' | (string & {});
  id: string | null;
  title: string;
  state: string;
  detail: string | null;
  phase: string | null;
  since: number | null;
  pr_url: string | null;
  task_id: string | null;
  summary?: string | null;
  [k: string]: unknown;
}

/** A post-quantum job. `report` is there once it is done (from `job()` / `wait()`). */
export interface PqcJob {
  id: string;
  repo: string;
  ref: string | null;
  state: PqcJobState;
  created_at: number;
  finished_at: number | null;
  updated_at: number | null;
  created_by: string;
  endpoints: string[];
  checks: string[] | null;
  agent: string | null;
  items: PqcJobItem[];
  score: number | null;
  error: string | null;
  program_id: string | null;
  counts: Record<PqcCheckStatus, number> | null;
  /** Checks that came out `fail` or `warn`. */
  fix: string[];
  gate: { min_score?: number; fail_on_fail?: boolean; require?: string[]; passed: boolean | null; reasons: string[] } | null;
  url: string;
  report?: PqcSignedReport;
  [k: string]: unknown;
}

/** A whole-platform run: one job per repository. */
export interface PqcProgram {
  id: string;
  repos: number;
  state: 'queued' | 'running' | 'done' | (string & {});
  score: number | null;
  gate_passed: boolean | null;
  pull_requests: string[];
  jobs: PqcJob[];
  url: string;
  [k: string]: unknown;
}

/** `program()`: the program, plus a combined signed report once every repository is done. */
export interface PqcProgramAnswer {
  program: PqcProgram;
  report?: PqcSignedReport;
  [k: string]: unknown;
}

/** Each running or sleeping sandbox's post-quantum status, and the latest attestation. */
export interface PqcPosture {
  sandboxes: Record<string, Json>;
  swarms: Json;
  runs: Json;
  /** Each agent key; null without `audit:read`. */
  agents: Json[] | null;
  tool_policy: { version: number } | null;
  attestation: { id: string; score: number | null; created_at: number; expired: boolean; stale: boolean; url: string } | null;
  [k: string]: unknown;
}

/** A post-quantum attestation of the organization, valid 30 days. */
export interface PqcAttestation {
  id: string;
  created_at: number;
  expires_at: number;
  expired: boolean;
  created_by: string | null;
  score: number | null;
  counts: Record<PqcCheckStatus, number> | null;
  kosa8: { post_quantum: number; planned: number; total: number } | null;
  /** How many recommended actions. */
  actions: number;
  shared: boolean;
  share_url: string | null;
  url: string;
  /** `attest()` and `attestation()` only: the signed content. */
  content?: Json;
  sha256?: string;
  signature?: PqcSignature;
  [k: string]: unknown;
}

/** kosa8's public keys, for checking a report offline. */
export interface PqcKey {
  alg: string;
  ed25519: string;
  ml_dsa_65: string;
  encoding: string;
  signs: string;
  both_required: boolean;
  [k: string]: unknown;
}

/** What `verify()` answers. `valid` needs both signatures. */
export interface PqcVerification {
  valid: boolean;
  ed25519: boolean;
  ml_dsa_65: boolean;
  sha256: string;
  signed: boolean;
  [k: string]: unknown;
}

export interface PqcScanOptions {
  /** A branch, tag or commit (one repository only). */
  ref?: string;
  /** Up to 10 `host` or `host:port` names to probe with live TLS handshakes. */
  endpoints?: string[];
  /** Limit the checklist to these check ids (`catalog().checks`). */
  checks?: string[];
  /** `pq-*` agent ids (`catalog().agents`); migrating ones open draft pull requests. */
  agents?: string[];
  /** The AI agent that runs them. */
  agent?: string;
  /** `false` skips the scan (then give at least one agent). Default true. */
  validate?: boolean;
  gate?: PqcGate;
}

export interface PqcWaitOptions {
  /** Give up after this long. Default an hour. */
  timeoutMs?: number;
  /** Time between polls. Default 5 s. */
  intervalMs?: number;
  signal?: AbortSignal;
}

/** Anything `verify()` can find a signed report in. */
export type PqcSignedDocument =
  | { content: Json; signature: PqcSignature | Json; [k: string]: unknown }
  | PqcJob
  | PqcProgramAnswer
  | PqcAttestation
  | { attestation: PqcAttestation };

function need(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw new Kosa8Error(`${what} is required`);
  return v;
}

function strs(v: unknown, what: string, most?: number): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.trim() !== '')) throw new Kosa8Error(`${what} must be a list of strings`);
  if (most !== undefined && v.length > most) throw new Kosa8Error(`${what} takes at most ${most}, got ${v.length}`);
  return [...v];
}

function gateBody(g: PqcGate): Json {
  if (typeof g !== 'object' || g === null || Array.isArray(g)) throw new Kosa8Error('gate is { minScore, failOnFail, require }');
  for (const k of Object.keys(g)) {
    if (!['minScore', 'failOnFail', 'require'].includes(k)) throw new Kosa8Error(`gate has no field ${k}; it takes minScore, failOnFail, require`);
  }
  const b: Json = {};
  if (g.minScore !== undefined) {
    if (!Number.isInteger(g.minScore) || g.minScore < 0 || g.minScore > 100) throw new Kosa8Error(`gate.minScore is a whole number from 0 to 100, got ${g.minScore}`);
    b.min_score = g.minScore;
  }
  if (g.failOnFail !== undefined) {
    if (typeof g.failOnFail !== 'boolean') throw new Kosa8Error('gate.failOnFail is true or false');
    b.fail_on_fail = g.failOnFail;
  }
  if (g.require !== undefined) b.require = strs(g.require, 'gate.require');
  return b;
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @internal `{ content, signature }` from a signed report, a job, a program answer or an attestation. */
export function signedOf(doc: unknown): { content: Json; signature: Json } {
  if (!isObj(doc)) throw new Kosa8Error('verify() takes a signed report { content, signature }, a job, a program or an attestation');
  let d: Json = doc;
  if (!('content' in d) && isObj(d.report)) d = d.report;
  if (!('content' in d) && isObj(d.attestation)) d = d.attestation;
  if (!isObj(d.content) || !isObj(d.signature)) {
    throw new Kosa8Error('no signed report in it: get the job (once done) or the attestation by id first');
  }
  return { content: d.content, signature: d.signature };
}

/**
 * `cloud.pqc`: post-quantum jobs, posture and attestations.
 *
 * ```ts
 * const job = await cloud.pqc.scan('acme/api', { endpoints: ['api.acme.com'], agents: ['pq-inventory'] });
 * const done = await cloud.pqc.wait(job.id);
 * console.log(done.score, done.counts, done.fix);
 * console.log(await cloud.pqc.report(job.id));        // Markdown
 * console.log((await cloud.pqc.verify(done)).valid);
 * ```
 *
 * Every report and attestation is a self-assessment signed by kosa8
 * (Ed25519 + ML-DSA-65), not a certification. Expert help with a migration:
 * https://kosa8.com/post-quantum-migration
 */
export class CloudPqc {
  constructor(private readonly cloud: PqcRequester) {}

  /** The checks a job runs and the `pq-*` AI agents it can start. */
  async catalog(): Promise<PqcCatalog> {
    const r = await this.cloud.request<Partial<PqcCatalog>>('GET', '/v1/pqc/catalog');
    return { ...r, checks: r.checks ?? [], agents: r.agents ?? [], statement: r.statement ?? '' };
  }

  /**
   * Start a post-quantum job on one repository (`owner/name` or its GitHub
   * URL, reached through the org's GitHub connection) and resolve with it.
   * A list of repositories (up to 50) is a whole platform, one job each,
   * and resolves with the `PqcProgram` instead. The signed report is a
   * self-assessment, not a certification.
   */
  scan(repo: string, opts?: PqcScanOptions): Promise<PqcJob>;
  scan(repos: string[], opts?: Omit<PqcScanOptions, 'ref'>): Promise<PqcProgram>;
  async scan(repo: string | string[], opts: PqcScanOptions = {}): Promise<PqcJob | PqcProgram> {
    const b: Json = {};
    const many = Array.isArray(repo);
    if (many) {
      const repos = strs(repo, 'repos', PQC_MAX_REPOS);
      if (!repos.length) throw new Kosa8Error('scan() needs a repository: owner/name, or a list of them');
      if (opts.ref !== undefined) throw new Kosa8Error('ref is for one repository; each repository of a platform uses its default branch');
      b.repos = repos;
    } else {
      b.repo = need(repo, 'repo (owner/name)').trim();
    }
    if (opts.ref !== undefined) b.ref = need(opts.ref, 'ref');
    if (opts.endpoints !== undefined) b.endpoints = strs(opts.endpoints, 'endpoints', PQC_MAX_ENDPOINTS);
    if (opts.checks !== undefined) {
      b.checks = strs(opts.checks, 'checks');
      if (!(b.checks as string[]).length) throw new Kosa8Error('checks, when given, names at least one check');
    }
    if (opts.agents !== undefined) b.agents = strs(opts.agents, 'agents');
    if (opts.agent !== undefined) b.agent = need(opts.agent, 'agent');
    if (opts.validate !== undefined) {
      if (typeof opts.validate !== 'boolean') throw new Kosa8Error('validate is true or false');
      if (!opts.validate && !(b.agents as string[] | undefined)?.length) throw new Kosa8Error('validate: false needs at least one agent');
      b.validate = opts.validate;
    }
    if (opts.gate !== undefined) b.gate = gateBody(opts.gate);
    const r = await this.cloud.request<{ job?: PqcJob; program?: PqcProgram }>('POST', '/v1/pqc/jobs', b);
    return (many ? r.program : r.job) as PqcJob | PqcProgram;
  }

  /** The org's post-quantum jobs, newest first (at most 30). */
  async jobs(): Promise<PqcJob[]> {
    return (await this.cloud.request<{ jobs?: PqcJob[] }>('GET', '/v1/pqc/jobs')).jobs ?? [];
  }

  /** One job (`pqc_...`), with its signed `report` once it is done. */
  async job(id: string): Promise<PqcJob> {
    return (await this.cloud.request<{ job: PqcJob }>('GET', `/v1/pqc/jobs/${enc(need(id, 'job id'))}`)).job;
  }

  /** Stop a job; its running agents are cancelled. 409 `job_finished` once it has ended. */
  async cancel(id: string): Promise<PqcJob> {
    return (await this.cloud.request<{ job: PqcJob }>('POST', `/v1/pqc/jobs/${enc(need(id, 'job id'))}/cancel`, {})).job;
  }

  /** The signed report as Markdown (a self-assessment, not a certification). 409 `no_report` until the job finishes. */
  async report(id: string): Promise<string> {
    return new TextDecoder().decode(await this.cloud.requestBytes('GET', `/v1/pqc/jobs/${enc(need(id, 'job id'))}/report`));
  }

  /** A whole-platform run (`pqp_...`), plus a combined signed report once every repository is done. */
  async program(id: string): Promise<PqcProgramAnswer> {
    return this.cloud.request<PqcProgramAnswer>('GET', `/v1/pqc/programs/${enc(need(id, 'program id'))}`);
  }

  /**
   * Poll a job until it ends (`done`, `failed`, `skipped` or `cancelled`)
   * and resolve with it and its report; throws `Kosa8TimeoutError` past
   * `timeoutMs`. A program id (`pqp_...`) waits for the whole program and
   * resolves with `program()`'s answer.
   */
  wait(id: `pqp_${string}`, opts?: PqcWaitOptions): Promise<PqcProgramAnswer>;
  wait(id: string, opts?: PqcWaitOptions): Promise<PqcJob>;
  async wait(id: string, opts: PqcWaitOptions = {}): Promise<PqcJob | PqcProgramAnswer> {
    need(id, 'job id');
    const limit = opts.timeoutMs ?? 3_600_000;
    const every = opts.intervalMs ?? 5000;
    const deadline = Date.now() + limit;
    const program = id.startsWith('pqp_');
    for (;;) {
      if (program) {
        const p = await this.program(id);
        if (p.program?.state === 'done') return p;
      } else {
        const j = await this.job(id);
        if (PQC_FINAL_STATES.includes(j.state)) return j;
      }
      if (Date.now() >= deadline) throw new Kosa8TimeoutError(`post-quantum job ${id} not finished after ${limit} ms`);
      await sleepMs(every, opts.signal);
    }
  }

  /** Each running or sleeping sandbox's post-quantum status, by swarm and RL run, each agent key (with `audit:read`) and the latest attestation. */
  posture(): Promise<PqcPosture> {
    return this.cloud.request<PqcPosture>('GET', '/v1/pqc/posture');
  }

  /**
   * Attest the org's sandboxes, agents, keys and audit log against
   * post-quantum migration, signed with Ed25519 + ML-DSA-65 and valid 30
   * days (`audit:read`). `share: true` (`admin`) also makes a public link.
   * An attestation of what kosa8 observed: a self-assessment, not a certification.
   */
  async attest(opts: { share?: boolean } = {}): Promise<PqcAttestation> {
    if (opts.share !== undefined && typeof opts.share !== 'boolean') throw new Kosa8Error('share is true or false');
    const body = opts.share ? { share: true } : {};
    return (await this.cloud.request<{ attestation: PqcAttestation }>('POST', '/v1/pqc/attestations', body)).attestation;
  }

  /** The org's attestations, newest first. */
  async attestations(): Promise<PqcAttestation[]> {
    return (await this.cloud.request<{ attestations?: PqcAttestation[] }>('GET', '/v1/pqc/attestations')).attestations ?? [];
  }

  /** One attestation (`pqa_...`) with its signed `content`, `sha256` and `signature`. */
  async attestation(id: string): Promise<PqcAttestation> {
    return (await this.cloud.request<{ attestation: PqcAttestation }>('GET', `/v1/pqc/attestations/${enc(need(id, 'attestation id'))}`)).attestation;
  }

  /** The signed attestation as Markdown (a self-assessment, not a certification). */
  async attestationReport(id: string): Promise<string> {
    return new TextDecoder().decode(await this.cloud.requestBytes('GET', `/v1/pqc/attestations/${enc(need(id, 'attestation id'))}/report`));
  }

  /** A public link (`share_url`) to the attestation until it expires (`admin`). 409 `expired` once it has. */
  async share(id: string): Promise<PqcAttestation> {
    return (await this.cloud.request<{ attestation: PqcAttestation }>('POST', `/v1/pqc/attestations/${enc(need(id, 'attestation id'))}/share`, {})).attestation;
  }

  /** Take the public link down (`admin`). */
  async unshare(id: string): Promise<PqcAttestation> {
    return (await this.cloud.request<{ attestation: PqcAttestation }>('DELETE', `/v1/pqc/attestations/${enc(need(id, 'attestation id'))}/share`)).attestation;
  }

  /** kosa8's Ed25519 and ML-DSA-65 public keys, for checking a report offline. */
  key(): Promise<PqcKey> {
    return this.cloud.request<PqcKey>('GET', '/v1/pqc/key');
  }

  /**
   * Check a signed report against kosa8's keys; `valid` needs both
   * signatures. Takes `{ content, signature }`, a finished job, `program()`'s
   * answer or an attestation. A valid signature says kosa8 wrote the report
   * unchanged; the report is still a self-assessment, not a certification.
   */
  async verify(document: PqcSignedDocument): Promise<PqcVerification> {
    return this.cloud.request<PqcVerification>('POST', '/v1/pqc/verify', signedOf(document));
  }

  /** kosa8's post-quantum services (no network). Prices: https://kosa8.com/pricing/#pq-services */
  services(): PqService[] {
    return pqServices();
  }

  /** The page that pays for one service (no network); see `pqCheckoutUrl()`. */
  checkoutUrl(item: string, opts: PqCheckoutOptions = {}): string {
    return pqCheckoutUrl(item, opts);
  }
}
