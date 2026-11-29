/**
 * kosa8 sandbox provider for Mastra workspaces.
 *
 * Every sandbox is a kosa8 Cloud microVM with its own kernel, reached through
 * `@kosa8/sdk`. The Mastra sandbox `id` is the kosa8 sandbox *name*, so
 * `start()` with the same id reconnects to the same sandbox (waking it from
 * sleep, files kept) instead of creating a new one.
 */

import { randomBytes } from 'node:crypto';
import * as posix from 'node:path/posix';
import {
  MastraSandbox,
  SandboxNotReadyError,
  validateSandboxFileMode,
  type CommandResult,
  type ExecuteCommandOptions,
  type MastraSandboxOptions,
  type ProviderStatus,
  type SandboxCloneOptions,
  type SandboxFileInput,
  type SandboxInfo,
  type SandboxNetworking,
  type SandboxStartResult,
  type WriteFilesOptions,
} from '@mastra/core/workspace';
import {
  Kosa8Cloud,
  Kosa8ConflictError,
  Kosa8ExecTimeoutError,
  Kosa8NotFoundError,
  Kosa8UnsupportedError,
  type CloudBackgroundExec,
  type CloudCreateOptions,
  type CloudEgressPolicy,
  type CloudSandbox,
  type CloudSize,
  type CloudSnapshot,
  type Kosa8CloudOptions,
} from '@kosa8/sdk';
import { KILLED_EXIT_CODE, Kosa8ProcessManager, TIMEOUT_EXIT_CODE } from './process-manager.js';
import { checkEnvNames, EXEC_UPLOAD_SCRIPT, joinCommand, mergeEnv, REMOVE_SCRIPT, RUN_SCRIPT } from './shell.js';

export const KOSA8_PROVIDER_ID = 'kosa8';
const LOG_PREFIX = '[Kosa8Sandbox]';

/** The folder every command in a kosa8 Cloud sandbox shares, and the default working directory. */
export const WORKSPACE_DIR = '/workspace';
/** Where the provider stages stderr of background processes and large commands. */
export const SPILL_DIR = `${WORKSPACE_DIR}/.kosa8-run`;
/** The files API takes at most this much per request. */
export const MAX_FILES_API_BYTES = 8 * 1024 * 1024;
/** Default foreground command timeout, ms. */
export const DEFAULT_TIMEOUT_MS = 300_000;
/** Output kept per stream by `executeCommand` unless `maxRetainedBytes` says otherwise (as Mastra's default). */
const DEFAULT_RETAINED_BYTES = 1024 * 1024;
/** A command longer than this travels as a staged script file, not in the request. */
const INLINE_COMMAND_BYTES = 48_000;
/** Bytes per exec when the files API is not there: 48,000 base64 characters. */
const EXEC_UPLOAD_CHUNK = 36_000;
const EXIT_ABORTED = 130;

/** kosa8 sandbox names: 1-64 letters, digits, `.`, `_` or `-`, starting with a letter or digit. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** States of a sandbox that `start()` reuses (anything else is replaced). */
const REUSABLE = new Set(['running', 'creating', 'sleeping', 'paused']);

/** What `stop()` does with the kosa8 sandbox. */
export type Kosa8StopBehavior = 'sleep' | 'keep';

/** Options of {@link Kosa8Sandbox}. */
export interface Kosa8SandboxOptions extends Omit<MastraSandboxOptions, 'processes'> {
  /**
   * Logical id, used as the kosa8 sandbox name (1-64 letters, digits, `.`,
   * `_` or `-`, starting with a letter or digit). `start()` with the same id
   * reconnects to the newest live sandbox of that name. Default: a random
   * `mastra-…` name.
   */
  id?: string;
  /** Attach to an existing kosa8 sandbox by its id (`sbx_…`) instead of looking it up by name. */
  sandboxId?: string;
  /** A `Kosa8Cloud` client, or options to build one. */
  cloud?: Kosa8Cloud | Kosa8CloudOptions;
  /** API key (`k8c_live_…`). Default: `KOSA8_API_KEY`, then the `kosa8 login` key. Ignored when `cloud` is a client. */
  apiKey?: string;
  /** API address. Default: `KOSA8_CLOUD_URL`, then https://api.kosa8.com. Ignored when `cloud` is a client. */
  baseUrl?: string;
  /** Template key such as `base`, `python` or `node` (see `cloud.templates()`). Default: the org's setting. */
  template?: string;
  /** An OCI image to boot instead of a template (boots cold at a size). */
  image?: string;
  /** vCPU x GiB, such as `2x4` or `4x8` (boots cold at that size). */
  size?: CloudSize | (string & {});
  /** Data disk in GiB (8..200) for a sized sandbox. */
  diskGb?: number;
  /** Region id, e.g. `us-ash1`. Default: the org's default region. */
  region?: string;
  /**
   * One long-lived container: installs, `$HOME` and background processes
   * survive between commands. Without it each command runs in a fresh
   * container that shares only `/workspace`. Limited by plan.
   */
  persistent?: boolean;
  /** The network policy it starts with, e.g. `{ internet: false, allow: ['pypi.org'] }`. Default: the org's policy. */
  egress?: CloudEgressPolicy;
  /** Names of org secrets the sandbox holds (as placeholders the egress proxy fills in). */
  secrets?: string[];
  /** Labels stored with the sandbox (at most 16). */
  labels?: Record<string, string>;
  /** Idle seconds before kosa8 puts it to sleep (0 never). Default: the org's setting. */
  sleepAfterS?: number;
  /** Its timeout, this many seconds from creation (60..7776000); `onTimeout` says what then happens. */
  ttlS?: number;
  /** What the timeout does: `sleep` (files kept) or `delete`. */
  onTimeout?: 'sleep' | 'delete';
  /** Default timeout of foreground commands, ms (default 300000). */
  timeout?: number;
  /** What `stop()` does: `sleep` (default; files kept, compute freed) or `keep` it running. */
  onStopBehavior?: Kosa8StopBehavior;
  /**
   * Name of the checkpoint `snapshot()` writes (a kosa8 snapshot, replacing
   * the previous one of that name). When no sandbox of this `id` exists,
   * `start()` boots from the newest ready snapshot of this name.
   * Default: `mastra-<id>`.
   */
  checkpointName?: string;
  /** Snapshot name to boot a new sandbox from when `checkpointName` has none yet. Never written. */
  seedCheckpointName?: string;
  /** `networking.getPortUrl()` gives public URLs (anyone with the link) instead of signed private links. Default false. */
  publicPorts?: boolean;
  /** Longest wait between output polls of a background process, ms (default 1000). */
  pollIntervalMs?: number;
  /** Override the instructions given to the agent: a string, or a function of the defaults. */
  instructions?: string | ((opts: { defaultInstructions: string }) => string);
}

/** A bad option or an unusable configuration. */
export class Kosa8SandboxConfigError extends Error {
  override readonly name = 'Kosa8SandboxConfigError';
}

function randomId(): string {
  return `mastra-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

function toMs(t: number | null | undefined): Date | undefined {
  if (t === null || t === undefined || !Number.isFinite(t)) return undefined;
  return new Date(t < 1e12 ? t * 1000 : t);
}

/** Keeps the newest `max` bytes of a stream's text. */
class Tail {
  #text = '';
  #dropped = 0;
  constructor(private readonly max: number) {}

  push(text: string): void {
    if (this.max === Infinity) {
      this.#text += text;
      return;
    }
    this.#text += text;
    if (this.#text.length > this.max * 2 + 1024) this.#trim();
  }

  #trim(): void {
    const buf = Buffer.from(this.#text, 'utf8');
    if (buf.length <= this.max) return;
    let start = buf.length - this.max;
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++; // a UTF-8 boundary
    this.#dropped += start;
    this.#text = buf.subarray(start).toString('utf8');
  }

  /** Replace what was kept with `text` (output reported with an error). */
  reset(text: string): void {
    this.#text = text;
    this.#dropped = 0;
  }

  get text(): string {
    this.#trim();
    return this.#text;
  }

  get dropped(): number {
    this.#trim();
    return this.#dropped;
  }
}

/**
 * A Mastra workspace sandbox on kosa8 Cloud.
 *
 * ```ts
 * import { Workspace } from '@mastra/core/workspace';
 * import { Kosa8Sandbox } from '@kosa8/mastra';
 *
 * const workspace = new Workspace({ sandbox: new Kosa8Sandbox({ id: 'my-project' }) });
 * ```
 */
export class Kosa8Sandbox extends MastraSandbox<CloudSandbox> {
  readonly id: string;
  readonly name = 'Kosa8Sandbox';
  readonly provider = KOSA8_PROVIDER_ID;
  status: ProviderStatus = 'pending';
  override readonly supportsCheckpoints: boolean = true;

  declare readonly processes: Kosa8ProcessManager;
  override readonly networking: SandboxNetworking;

  /** Where background stderr and large commands are staged. */
  readonly spillDir = SPILL_DIR;

  /** @internal */ readonly _options: Kosa8SandboxOptions;
  #cloud: Kosa8Cloud | undefined;
  #box: CloudSandbox | null = null;
  #sandboxId: string | undefined;
  #createdAt: Date | null = null;
  /** undefined until a write finds out whether the host has the files API. */
  #filesApi: boolean | undefined;

  constructor(options: Kosa8SandboxOptions = {}) {
    super({
      ...options,
      name: 'Kosa8Sandbox',
      workingDirectory: options.workingDirectory ?? WORKSPACE_DIR,
      processes: new Kosa8ProcessManager({ pollIntervalMs: options.pollIntervalMs }),
    });
    const id = options.id ?? randomId();
    if (!NAME_RE.test(id)) {
      throw new Kosa8SandboxConfigError(
        `${LOG_PREFIX} invalid id ${JSON.stringify(id)}: use 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit`,
      );
    }
    for (const [k, v] of [['checkpointName', options.checkpointName], ['seedCheckpointName', options.seedCheckpointName]] as const) {
      if (v !== undefined && !NAME_RE.test(v)) throw new Kosa8SandboxConfigError(`${LOG_PREFIX} invalid ${k} ${JSON.stringify(v)}`);
    }
    if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout <= 0)) {
      throw new Kosa8SandboxConfigError(`${LOG_PREFIX} timeout must be a positive number of milliseconds`);
    }
    if (options.workingDirectory !== undefined && !options.workingDirectory.startsWith('/')) {
      throw new Kosa8SandboxConfigError(`${LOG_PREFIX} workingDirectory must be an absolute path`);
    }
    this.id = id;
    this._options = { ...options };
    if (options.cloud instanceof Kosa8Cloud) this.#cloud = options.cloud;
    this.#sandboxId = options.sandboxId;
    this.defaultCommandTimeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.networking = { getPortUrl: (port) => this.#portUrl(port) };
  }

  /** The `Kosa8Cloud` client (made on first use from `cloud`, `apiKey` and `baseUrl`, or the environment). */
  get cloud(): Kosa8Cloud {
    if (!this.#cloud) {
      const o = this._options;
      const base = o.cloud && !(o.cloud instanceof Kosa8Cloud) ? o.cloud : {};
      this.#cloud = new Kosa8Cloud({
        ...base,
        ...(o.apiKey !== undefined && { apiKey: o.apiKey }),
        ...(o.baseUrl !== undefined && { baseUrl: o.baseUrl }),
      });
    }
    return this.#cloud;
  }

  /** The kosa8 Cloud sandbox (`@kosa8/sdk` `CloudSandbox`) for everything else kosa8 does. Throws before `start()`. */
  get kosa8(): CloudSandbox {
    if (!this.#box) throw new SandboxNotReadyError(this.id);
    return this.#box;
  }

  /** The kosa8 sandbox id (`sbx_…`) once started; pass it as `sandboxId` to reattach. */
  get sandboxId(): string | undefined {
    return this.#box?.id ?? this.#sandboxId;
  }

  /** The name `snapshot()` writes and a new sandbox boots from. */
  get checkpointName(): string {
    return this._options.checkpointName ?? `mastra-${this.id}`;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Gets or creates the sandbox. With `sandboxId` it attaches to that one;
   * otherwise it reuses the newest live sandbox named `id`, or creates one
   * (from the newest ready `checkpointName` / `seedCheckpointName` snapshot
   * when there is one). A sleeping sandbox is woken.
   */
  override async start(): Promise<SandboxStartResult> {
    if (this.#box) return { outcome: 'connected' };
    const cloud = this.cloud;
    let box: CloudSandbox;
    let outcome: SandboxStartResult['outcome'];
    if (this.#sandboxId) {
      box = await cloud.sandboxes.get(this.#sandboxId);
      outcome = 'connected';
    } else {
      const found = await this.#findByName();
      if (found) {
        box = found;
        outcome = 'connected';
      } else {
        const seed = await this.#seedSnapshot();
        box = await cloud.sandboxes.create(this.#createOptions(seed));
        outcome = 'created';
        this.logger.debug(`${LOG_PREFIX} created ${box.id}`, { id: this.id, seed: seed?.id });
      }
    }
    if (box.state === 'sleeping' || box.state === 'paused') {
      // Wake it now so the first tool call does not wait; a command would wake it anyway.
      await box.wake().catch(() => undefined);
    }
    if (box.state === 'creating') await box.waitUntilRunning();
    this.#box = box;
    this.#sandboxId = box.id;
    this.#createdAt = toMs(box.info.created_at) ?? new Date();
    return { outcome };
  }

  #createOptions(seed: CloudSnapshot | undefined): CloudCreateOptions {
    const o = this._options;
    const common: CloudCreateOptions = {
      name: this.id,
      ...(o.region !== undefined && { region: o.region }),
      ...(o.egress !== undefined && { egress: o.egress }),
      ...(o.secrets !== undefined && { secrets: o.secrets }),
      ...(o.labels !== undefined && { labels: o.labels }),
      ...(o.sleepAfterS !== undefined && { sleepAfterS: o.sleepAfterS }),
      ...(o.ttlS !== undefined && { ttlS: o.ttlS }),
      ...(o.onTimeout !== undefined && { onTimeout: o.onTimeout }),
    };
    // A sandbox made from a snapshot takes its template, size and image from the snapshot.
    if (seed) return { ...common, snapshot: seed.id };
    return {
      ...common,
      ...(o.template !== undefined && { template: o.template }),
      ...(o.image !== undefined && { image: o.image }),
      ...(o.size !== undefined && { size: o.size }),
      ...(o.diskGb !== undefined && { diskGb: o.diskGb }),
      ...(o.persistent !== undefined && { persistent: o.persistent }),
    };
  }

  async #findByName(): Promise<CloudSandbox | undefined> {
    const list = await this.cloud.sandboxes.list({ name: this.id });
    return list
      .filter((b) => b.info.name === this.id && REUSABLE.has(b.state))
      .sort((a, b) => (b.info.created_at ?? 0) - (a.info.created_at ?? 0))[0];
  }

  async #seedSnapshot(): Promise<CloudSnapshot | undefined> {
    const names = [this.checkpointName, this._options.seedCheckpointName].filter((n): n is string => !!n);
    const all = await this.cloud.snapshots.list();
    for (const n of names) {
      const found = all.filter((s) => s.name === n && s.state === 'ready').sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Kills background processes started through this instance and, by default,
   * puts the sandbox to sleep (files kept, compute freed). The next `start()`
   * with the same id wakes it.
   */
  override async stop(): Promise<void> {
    await this.processes.killAll().catch(() => undefined);
    const box = this.#box;
    this.#box = null;
    if (box) this.#sandboxId = box.id;
    if (box && (this._options.onStopBehavior ?? 'sleep') === 'sleep') {
      try {
        await box.sleep();
      } catch (e) {
        if (!(e instanceof Kosa8NotFoundError) && !(e instanceof Kosa8ConflictError)) throw e;
      }
    }
  }

  /** Deletes the sandbox and its files (its checkpoints are kept). One that is gone already counts as destroyed. */
  override async destroy(): Promise<void> {
    await this.processes.killAll().catch(() => undefined);
    let box: CloudSandbox | null | undefined = this.#box;
    this.#box = null;
    if (!box && this.#sandboxId) {
      box = await this.cloud.sandboxes.get(this.#sandboxId).catch((e: unknown) => {
        if (e instanceof Kosa8NotFoundError) return undefined;
        throw e;
      });
    }
    if (!box && !this.#sandboxId) box = await this.#findByName().catch(() => undefined);
    this.#sandboxId = undefined;
    if (box) await box.dispose();
  }

  /**
   * Saves the sandbox (memory, processes and disk) as the kosa8 snapshot
   * `checkpointName`, then deletes older snapshots of that name. A new
   * sandbox with this id boots from it.
   */
  override async snapshot(): Promise<void> {
    await this.ensureRunning();
    const name = this.checkpointName;
    const before = (await this.cloud.snapshots.list()).filter((s) => s.name === name && s.state !== 'deleted');
    let snap = await this.kosa8.snapshot(name);
    const deadline = Date.now() + 300_000;
    while (snap.state === 'creating' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      snap = await this.cloud.snapshots.get(snap.id);
    }
    if (snap.state !== 'ready') {
      throw new Error(`${LOG_PREFIX} snapshot ${snap.id} ended ${snap.state}${snap.last_error ? `: ${snap.last_error}` : ''}`);
    }
    for (const old of before) {
      if (old.id !== snap.id) await this.cloud.snapshots.delete(old.id).catch(() => undefined);
    }
  }

  /** A new, independent sandbox with this configuration (no I/O until its `start()`). */
  clone(options: SandboxCloneOptions = {}): Kosa8Sandbox {
    const o = this._options;
    return new Kosa8Sandbox({
      ...o,
      cloud: this.#cloud ?? o.cloud,
      id: options.id,
      sandboxId: options.sandboxId,
      env: options.env ?? (this.getEnv() as Record<string, string>),
      workingDirectory: options.workingDirectory ?? this.workingDirectory,
      ...(options.idleTimeoutMinutes !== undefined && { sleepAfterS: Math.round(options.idleTimeoutMinutes * 60) }),
      // A clone writes its own checkpoint unless told which.
      checkpointName: options.checkpointName,
      seedCheckpointName: options.seedCheckpointName ?? o.seedCheckpointName ?? this.checkpointName,
    });
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  /**
   * Runs a shell command (`sh -c`) as a streamed exec and waits for it.
   * Output goes to `onStdout` / `onStderr` as it prints. A non-zero exit
   * code is a normal result; a timeout gives exit code 124 and `timedOut`.
   */
  override async executeCommand(command: string, args: string[] = [], options: ExecuteCommandOptions = {}): Promise<CommandResult> {
    const full = joinCommand(command, args);
    const start = Date.now();
    const max = options.maxRetainedBytes ?? DEFAULT_RETAINED_BYTES;
    if (max !== Infinity && (!Number.isInteger(max) || max < 0)) throw new RangeError('maxRetainedBytes must be a non-negative integer or Infinity');
    const out = new Tail(max);
    const err = new Tail(max);
    const result = (exitCode: number, extra: Partial<CommandResult> = {}): CommandResult => ({
      command: full,
      ...(args.length && { args: [...args] }),
      success: exitCode === 0 && !extra.timedOut && !extra.killed,
      exitCode,
      stdout: out.text,
      stderr: err.text,
      executionTimeMs: Date.now() - start,
      ...(out.dropped > 0 && { stdoutTruncated: true, stdoutDroppedBytes: out.dropped }),
      ...(err.dropped > 0 && { stderrTruncated: true, stderrDroppedBytes: err.dropped }),
      ...extra,
    });

    const signal = options.abortSignal;
    if (signal?.aborted) return result(EXIT_ABORTED, { killed: true, stderr: 'aborted' });
    await this.ensureRunning();
    const timeout = options.timeout ?? this.defaultCommandTimeout ?? DEFAULT_TIMEOUT_MS;
    const env = mergeEnv(this.getEnv(), options.env);
    checkEnvNames(env);
    const cwd = options.cwd ?? this.workingDirectory;
    this.logger.debug(`${LOG_PREFIX} exec`, { id: this.id, command: full, cwd });

    const ac = new AbortController();
    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      ac.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer =
      Number.isFinite(timeout) && timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            ac.abort(new Error(`timed out after ${timeout} ms`));
          }, timeout)
        : undefined;
    try {
      const k8 = await this.#commandEnv(full, cwd, ac.signal);
      const s = await this.#onLive((box) =>
        box.execStream(['sh', '-c', RUN_SCRIPT, 'k8'], {
          env: { ...env, ...k8 },
          ...(timer && { timeoutS: Math.min(86_400, Math.max(1, Math.ceil(timeout / 1000))) }),
          signal: ac.signal,
        }),
      );
      try {
        for await (const c of s) {
          if (c.stream === 'stdout') {
            out.push(c.text);
            options.onStdout?.(c.text);
          } else {
            err.push(c.text);
            options.onStderr?.(c.text);
          }
        }
      } finally {
        await s.close();
      }
      if (timedOut) return result(TIMEOUT_EXIT_CODE, { timedOut: true, killed: true });
      if (aborted) return result(EXIT_ABORTED, { killed: true });
      if (s.exitCode === null) {
        if (!err.text) err.push('kosa8 Cloud gave no exit code for the command (an infrastructure failure); it may be worth running again');
        return result(1);
      }
      return result(s.exitCode);
    } catch (e) {
      const partial = e as { stdout?: unknown; stderr?: unknown };
      if (typeof partial.stdout === 'string' && partial.stdout.length > out.text.length) out.reset(partial.stdout);
      if (typeof partial.stderr === 'string' && partial.stderr.length > err.text.length) err.reset(partial.stderr);
      if (timedOut || e instanceof Kosa8ExecTimeoutError) return result(TIMEOUT_EXIT_CODE, { timedOut: true, killed: true });
      if (aborted || signal?.aborted) return result(EXIT_ABORTED, { killed: true });
      throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** The K8_* variables RUN_SCRIPT reads; a long command is staged as a file first. */
  async #commandEnv(full: string, cwd: string | undefined, signal?: AbortSignal): Promise<Record<string, string>> {
    const k8: Record<string, string> = cwd ? { K8_CWD: cwd } : {};
    if (Buffer.byteLength(full, 'utf8') <= INLINE_COMMAND_BYTES) return { ...k8, K8_CMD: full };
    const file = `${SPILL_DIR}/cmd-${randomBytes(8).toString('hex')}.sh`;
    await this.#writeBytes(file, Buffer.from(full, 'utf8'), undefined, signal);
    return { ...k8, K8_CMDFILE: file };
  }

  /** @internal Start a background exec for the process manager. */
  async startBackground(
    command: string,
    o: { env: Record<string, string>; cwd?: string; errFile: string; timeout?: number; tag: string },
  ): Promise<CloudBackgroundExec> {
    const k8 = { ...(await this.#commandEnv(command, o.cwd)), K8_ERR: o.errFile };
    const timeoutS = o.timeout !== undefined && Number.isFinite(o.timeout) && o.timeout > 0
      ? Math.min(86_400, Math.max(1, Math.ceil(o.timeout / 1000)))
      : 86_400;
    return this.#onLive((box) => box.execBackground(['sh', '-c', RUN_SCRIPT, 'k8'], { env: { ...o.env, ...k8 }, timeoutS }));
  }

  /** @internal Remove staged files, best effort. */
  async cleanup(files: string[]): Promise<void> {
    if (!this.#box || files.length === 0) return;
    await this.#box.exec(['sh', '-c', REMOVE_SCRIPT, 'k8', ...files]).catch(() => undefined);
  }

  /**
   * Runs `fn` on the sandbox; if the sandbox turns out to be gone (deleted
   * at its timeout, say), starts again (by name or from the checkpoint) and
   * runs it once more.
   */
  async #onLive<T>(fn: (box: CloudSandbox) => Promise<T>): Promise<T> {
    const box = this.kosa8;
    try {
      return await fn(box);
    } catch (e) {
      if (!(e instanceof Kosa8NotFoundError) || this._options.sandboxId) throw e;
      const gone = await box.refresh().then(
        (b) => b.state === 'deleted',
        (re: unknown) => re instanceof Kosa8NotFoundError,
      );
      if (!gone) throw e;
      this.logger.warn(`${LOG_PREFIX} sandbox ${box.id} is gone; starting a new one`, { id: this.id });
      this.#box = null;
      this.#sandboxId = undefined;
      this.status = 'stopped';
      await this.ensureRunning();
      return fn(this.kosa8);
    }
  }

  // ---------------------------------------------------------------------------
  // Files
  // ---------------------------------------------------------------------------

  /**
   * Writes files into the sandbox, making missing folders. A relative path
   * resolves against the working directory. Files under `/workspace` go
   * through the files API; others (and hosts without it) through exec.
   */
  override async writeFiles(files: SandboxFileInput[], options: WriteFilesOptions = {}): Promise<void> {
    for (const f of files) if (f.mode !== undefined) validateSandboxFileMode(f.mode);
    await this.ensureRunning();
    for (const f of files) {
      options.abortSignal?.throwIfAborted();
      const abs = posix.resolve(this.workingDirectory ?? WORKSPACE_DIR, f.path);
      const data = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : Buffer.from(f.content);
      await this.#writeBytes(abs, data, f.mode, options.abortSignal);
    }
  }

  async #writeBytes(abs: string, data: Buffer, mode: number | undefined, signal?: AbortSignal): Promise<void> {
    const box = this.kosa8;
    if (abs.startsWith(`${WORKSPACE_DIR}/`) && data.length <= MAX_FILES_API_BYTES && this.#filesApi !== false) {
      try {
        const dir = posix.dirname(abs);
        if (dir !== WORKSPACE_DIR) await box.files.mkdir(dir);
        await box.files.write(abs, new Uint8Array(data.buffer, data.byteOffset, data.byteLength), {
          ...(mode !== undefined && { mode }),
          signal,
        });
        this.#filesApi = true;
        return;
      } catch (e) {
        if (!(e instanceof Kosa8UnsupportedError)) throw e;
        this.#filesApi = false;
      }
    }
    // Through exec, base64 in K8_DATA, in chunks.
    const md = mode !== undefined ? mode.toString(8) : '';
    let off = 0;
    do {
      signal?.throwIfAborted();
      const part = data.subarray(off, off + EXEC_UPLOAD_CHUNK);
      const last = off + part.length >= data.length;
      const r = await box.exec(['sh', '-c', EXEC_UPLOAD_SCRIPT, 'k8', abs, off === 0 ? 'w' : 'a', last ? md : ''], {
        env: { K8_DATA: part.toString('base64') },
        signal,
      });
      if (r.exitCode !== 0) {
        const code = /K8ERR:([a-z_]+)/.exec(r.stderr)?.[1];
        const why = code === 'permission_denied' ? 'permission denied'
          : code === 'base64_missing' ? 'the sandbox image has no base64 command'
          : r.stderr.replace(/K8ERR:\S+/g, '').trim() || `exit ${r.exitCode}`;
        throw new Error(`${LOG_PREFIX} could not write ${abs}: ${why}`);
      }
      off += part.length;
    } while (off < data.length);
  }

  // ---------------------------------------------------------------------------
  // Networking
  // ---------------------------------------------------------------------------

  /** An https URL for a port (private signed link unless `publicPorts`); the server must listen on 0.0.0.0. */
  async #portUrl(port: number): Promise<string | null> {
    const box = this.#box;
    if (!box) return null;
    try {
      return (await box.previews.create(port, { ...(this._options.publicPorts && { public: true }) })).url;
    } catch (e) {
      if (e instanceof Kosa8NotFoundError) return null;
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // Info
  // ---------------------------------------------------------------------------

  override async getInfo(): Promise<SandboxInfo> {
    const box = this.#box;
    const i = box?.info;
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: this.#createdAt ?? new Date(),
      ...(i?.timeout?.at !== undefined && { timeoutAt: toMs(i.timeout.at) }),
      ...(i && {
        resources: {
          cpuCores: i.cpus,
          memoryMB: i.mem_mb,
          ...(typeof i.disk_gb === 'number' && { diskMB: i.disk_gb * 1024 }),
        },
      }),
      metadata: {
        ...(box && { sandboxId: box.id, state: box.state, template: i?.template, region: i?.region }),
        ...(i?.image && { image: i.image }),
        ...(i?.persistent !== undefined && { persistent: i.persistent }),
        checkpointName: this.checkpointName,
      },
    };
  }

  override getInstructions(): string {
    const def = this.#defaultInstructions();
    const o = this._options.instructions;
    if (typeof o === 'string') return o;
    if (typeof o === 'function') return o({ defaultInstructions: def });
    return def;
  }

  #defaultInstructions(): string {
    const o = this._options;
    const what = o.image ? `image ${o.image}` : `template ${o.template ?? 'default'}`;
    const parts = [
      `kosa8 Cloud sandbox: an isolated Linux microVM with its own kernel (${what}).`,
      `Commands run in ${this.workingDirectory ?? WORKSPACE_DIR} by default.`,
      o.persistent
        ? 'The whole filesystem, installed packages and background processes persist between commands.'
        : 'Only files under /workspace persist between commands (each command runs in a fresh container); install tools and keep work under /workspace.',
    ];
    const e = o.egress;
    if (e) {
      if (e.internet) parts.push(`It has internet access${e.deny?.length ? ` except ${e.deny.join(', ')}` : ''}.`);
      else if (!e.allow?.length && !e.presets?.length) parts.push('It has no network access.');
      else parts.push(`Network access only to: ${[...(e.allow ?? []), ...(e.presets ?? []).map((p) => `preset:${p}`)].join(', ')}.`);
    }
    parts.push(`A foreground command times out after ${Math.ceil((this.defaultCommandTimeout ?? DEFAULT_TIMEOUT_MS) / 1000)} s; run servers and long jobs in the background.`);
    parts.push('Background processes read no stdin.');
    parts.push('A server listening on 0.0.0.0 can get an https URL.');
    return parts.join(' ');
  }
}

export { KILLED_EXIT_CODE, TIMEOUT_EXIT_CODE };
