/**
 * Background processes for Mastra workspace tools, backed by kosa8 Cloud
 * background execs (`POST /v1/sandboxes/{id}/exec` with `background: true`).
 *
 * A process keeps running in the sandbox after `spawn()` returns. Its stdout
 * is read by polling the exec's output from a byte offset (nothing is missed
 * or repeated after a lost connection); its stderr goes to a file of its own
 * under `/workspace/.kosa8-run`, read every couple of seconds and at exit.
 * `kill()` stops it through `…/exec/{id}/stop` (SIGTERM, then SIGKILL).
 * kosa8 Cloud has no stdin for a background exec, so stdin is `/dev/null`.
 */

import { randomBytes } from 'node:crypto';
import {
  ProcessHandle,
  SandboxProcessManager,
  SandboxUnsupportedFeatureError,
  type CommandResult,
  type ProcessInfo,
  type SpawnProcessOptions,
} from '@mastra/core/workspace';
import type { CloudBackgroundExec, CloudBackgroundExecInfo } from '@kosa8/sdk';
import { checkEnvNames, mergeEnv, READ_PART_SCRIPT } from './shell.js';
import type { Kosa8Sandbox } from './sandbox.js';

/** Exit code reported for a process ended by `kill()` (as SIGKILL). */
export const KILLED_EXIT_CODE = 137;
/** Exit code reported for a process ended by its timeout. */
export const TIMEOUT_EXIT_CODE = 124;
/** Bytes of stderr read per exec (base64 grows it by a third; a buffered exec keeps 1 MiB). */
const STDERR_CHUNK = 512 * 1024;
/** How often stderr is read while a process runs, ms. */
const STDERR_EVERY_MS = 2000;
/** Failed reads in a row before a process is given up as lost. */
const MAX_READ_FAILURES = 5;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A kosa8 Cloud background exec as a Mastra `ProcessHandle`. */
export class Kosa8ProcessHandle extends ProcessHandle {
  /** The kosa8 background exec id (`bg_…`). */
  readonly pid: string;

  #job: CloudBackgroundExec;
  #sandbox: Kosa8Sandbox;
  #errFile: string;
  #exitCode: number | undefined;
  #killed = false;
  #timedOut = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #start = Date.now();
  #endedAt: number | undefined;
  #done: Promise<void>;
  #error: unknown;
  #maxPollMs: number;
  #errOffset = 0;
  #errDecoder = new TextDecoder();
  #wake: (() => void) | undefined;

  constructor(
    sandbox: Kosa8Sandbox,
    job: CloudBackgroundExec,
    command: string,
    errFile: string,
    options: SpawnProcessOptions,
    maxPollMs: number,
  ) {
    super(options);
    this.#sandbox = sandbox;
    this.#job = job;
    this.pid = job.id;
    this.command = command;
    this.#errFile = errFile;
    this.#maxPollMs = maxPollMs;
    const timeout = options.timeout;
    if (timeout !== undefined && timeout > 0 && Number.isFinite(timeout)) {
      this.#timer = setTimeout(() => {
        this.#timedOut = true;
        void this.kill().catch(() => undefined);
      }, timeout);
      this.#timer.unref?.();
    }
    this.#done = this.#follow();
  }

  get exitCode(): number | undefined {
    return this.#exitCode;
  }

  /** The kosa8 background exec behind this process (status, output, stop). */
  get job(): CloudBackgroundExec {
    return this.#job;
  }

  async #follow(): Promise<void> {
    let offset = 0;
    let interval = 50;
    let failures = 0;
    let lastErrRead = Date.now();
    for (;;) {
      let info: CloudBackgroundExecInfo;
      try {
        info = await this.#job.read(offset);
        failures = 0;
      } catch (e) {
        if (++failures > MAX_READ_FAILURES) {
          this.#error = e;
          await this.#readStderr(true).catch(() => undefined);
          this.#finish(this.#killed ? KILLED_EXIT_CODE : 1);
          return;
        }
        await this.#pause(Math.min(5000, 250 * failures));
        continue;
      }
      if (info.output) this.emitStdout(info.output);
      offset = info.next_offset ?? offset + Buffer.byteLength(info.output ?? '');
      if (info.output_more) continue;
      if (info.state === 'exited') {
        await this.#readStderr(true).catch(() => undefined);
        void this.#sandbox.cleanup([this.#errFile]);
        if (info.timed_out) this.#timedOut = true;
        const code = this.#timedOut ? TIMEOUT_EXIT_CODE : this.#killed ? KILLED_EXIT_CODE : (info.exit ?? 1);
        this.#finish(code);
        return;
      }
      if (Date.now() - lastErrRead >= STDERR_EVERY_MS) {
        lastErrRead = Date.now();
        await this.#readStderr(false).catch(() => undefined);
      }
      await this.#pause(interval);
      interval = Math.min(this.#maxPollMs, interval * 2);
    }
  }

  /** Wait `ms`, or less when `kill()` is called. */
  #pause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.#wake = done;
    });
  }

  /** Read new stderr from its file; with `all`, until the end. */
  async #readStderr(all: boolean): Promise<void> {
    for (;;) {
      const r = await this.#sandbox.kosa8.exec(['sh', '-c', READ_PART_SCRIPT, 'k8', this.#errFile, String(this.#errOffset), String(STDERR_CHUNK)]);
      const bytes = Buffer.from(r.stdout.replace(/\s+/g, ''), 'base64');
      if (bytes.length > 0) {
        this.#errOffset += bytes.length;
        const text = this.#errDecoder.decode(bytes, { stream: true });
        if (text) this.emitStderr(text);
      }
      if (!all || bytes.length < STDERR_CHUNK) break;
    }
    if (all) {
      const rest = this.#errDecoder.decode();
      if (rest) this.emitStderr(rest);
    }
  }

  #finish(code: number): void {
    if (this.#exitCode !== undefined) return;
    clearTimeout(this.#timer);
    this.#exitCode = code;
    this.#endedAt = Date.now();
  }

  override async wait(): Promise<CommandResult> {
    await this.#done;
    const exitCode = this.#exitCode ?? 1;
    let stderr = this.stderr;
    if (exitCode !== 0 && !stderr && this.#error && !this.#killed) {
      stderr = `lost track of the process: ${String((this.#error as Error)?.message ?? this.#error)}`;
    }
    return {
      command: this.command,
      success: exitCode === 0,
      exitCode,
      stdout: this.stdout,
      stderr,
      // Measured to when it ended, so every wait() returns the same result.
      executionTimeMs: (this.#endedAt ?? Date.now()) - this.#start,
      ...(this.#killed && { killed: true }),
      ...(this.#timedOut && { timedOut: true }),
    };
  }

  async kill(): Promise<boolean> {
    if (this.#exitCode !== undefined || this.#killed) return false;
    this.#killed = true;
    clearTimeout(this.#timer);
    try {
      await this.#job.stop();
    } catch {
      // already gone
    }
    this.#wake?.();
    return true;
  }

  async sendStdin(_data: string): Promise<void> {
    throw new SandboxUnsupportedFeatureError(
      'kosa8 Cloud background processes have no stdin (it is /dev/null). Write the input to a file and pass it as an argument or redirect it.',
      { provider: 'kosa8' },
    );
  }
}

export interface Kosa8ProcessManagerOptions {
  /** Environment for every process this manager starts (under the sandbox's overlay and per-spawn env). */
  env?: Record<string, string | undefined>;
  /** Longest wait between output polls of a running process, ms (default 1000). */
  pollIntervalMs?: number;
}

/** `SandboxProcessManager` on kosa8 Cloud background execs. */
export class Kosa8ProcessManager extends SandboxProcessManager<Kosa8Sandbox> {
  readonly #pollMs: number;

  constructor(options: Kosa8ProcessManagerOptions = {}) {
    super({ env: options.env });
    this.#pollMs = options.pollIntervalMs ?? 1000;
  }

  override async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    const sandbox = this.sandbox;
    await sandbox.ensureRunning();
    // The base wrapper merged the sandbox's env overlay into options.env.
    const env = mergeEnv(this.env, options.env);
    checkEnvNames(env);
    const tag = randomBytes(8).toString('hex');
    const errFile = `${sandbox.spillDir}/${tag}.err`;
    const cwd = options.cwd ?? sandbox.workingDirectory;
    const job = await sandbox.startBackground(command, { env, cwd, errFile, timeout: options.timeout, tag });
    const handle = new Kosa8ProcessHandle(sandbox, job, command, errFile, options, this.#pollMs);
    this._tracked.set(handle.pid, handle);
    return handle;
  }

  /** Processes started through this instance. */
  override async list(): Promise<ProcessInfo[]> {
    return [...this._tracked.values()].map((h) => ({
      pid: h.pid,
      command: h.command,
      running: h.exitCode === undefined,
      ...(h.exitCode !== undefined && { exitCode: h.exitCode }),
    }));
  }

  /** Kill every running process started through this instance. Does not start the sandbox. */
  async killAll(): Promise<void> {
    const running = [...this._tracked.values()].filter((h) => h.exitCode === undefined);
    await Promise.all(running.map((h) => h.kill().catch(() => false)));
  }
}
