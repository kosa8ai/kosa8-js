# @kosa8/mastra

**[kosa8](https://kosa8.com): Zero Trust cybersecurity infrastructure for AI agents.**

A [kosa8](https://kosa8.com) sandbox provider for [Mastra](https://mastra.ai) workspaces. Your agent's commands run in a kosa8 Cloud microVM with its own kernel, and its network is closed except for the hosts you allow. The same named sandbox is reused across sessions: it sleeps between runs with its files kept and wakes on the next command.

It implements Mastra's `WorkspaceSandbox` on top of `MastraSandbox` from `@mastra/core/workspace`, in the same shape as the E2B and Daytona providers, and is built on [`@kosa8/sdk`](https://www.npmjs.com/package/@kosa8/sdk).

## Requirements

- Node.js 22.13 or later, and `@mastra/core` 1.80 or later (below 2).
- A kosa8 Cloud API key (`k8c_live_...`). Sign up at [app.kosa8.com](https://app.kosa8.com) (the Starter plan needs no card) and make a key there. Put it in `KOSA8_API_KEY` or pass `apiKey`. If you signed in with `kosa8 login`, that key is used.

## Install

```sh
npm install @kosa8/mastra @mastra/core
```

## Use it in an agent

```ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { Kosa8Sandbox } from '@kosa8/mastra';

// KOSA8_API_KEY in the environment
const workspace = new Workspace({
  sandbox: new Kosa8Sandbox({
    id: 'support-agent', // reused across sessions
    template: 'node',
    egress: { internet: false, allow: ['registry.npmjs.org', 'github.com'] },
  }),
});

const agent = new Agent({
  id: 'fixer',
  name: 'Fixer',
  instructions: 'Clone the repo, run the tests and fix what fails.',
  model: 'openai/gpt-5-mini',
  workspace,
});

const res = await agent.generate('The tests in /workspace/app fail. Fix them.');
console.log(res.text);

await workspace.destroy(); // or keep it: the sandbox sleeps and wakes next time
```

The agent gets Mastra's sandbox tools: `execute_command` (foreground, or in the background with `background: true`), `get_process_output` and `kill_process`.

## What it does

| Mastra | kosa8 |
| --- | --- |
| `start()` | Gets or creates the sandbox: with `sandboxId` it attaches to that one; otherwise it reuses the newest live kosa8 sandbox named `id` (`connected`), or creates one (`created`), from the newest ready checkpoint when there is one. A sleeping sandbox is woken. |
| `stop()` | Kills background processes started through this instance and puts the sandbox to sleep, files kept (`onStopBehavior: 'keep'` leaves it running). |
| `destroy()` | Deletes the sandbox. Its checkpoints are kept. |
| `executeCommand(cmd, args, opts)` | A streamed exec (`sh -c`), args shell-quoted, `cwd`, `env`, `onStdout` / `onStderr`, `timeout` (exit 124, `timedOut`), `abortSignal`, `maxRetainedBytes`. |
| `processes` | Background execs: output while it runs, stdout and stderr apart, `kill()`, `timeout`, `list()` / `get()`. |
| `writeFiles(files)` | Writes files (and missing folders), with `mode`. |
| `networking.getPortUrl(port)` | An https preview URL for the port: a signed private link, or public with `publicPorts: true`. |
| `snapshot()` | Saves memory, processes and disk as the kosa8 snapshot `checkpointName`, replacing the previous one. `supportsCheckpoints` is true. |
| `clone(opts)` | A new sandbox with the same settings, seeded from this one's checkpoint. |
| `setEnv()` / `getEnv()` | An env overlay sent with every command (never stored in the sandbox). |
| `getInfo()` / `getInstructions()` | State, size and timeout; a description for the agent (persistence, network, limits). |

If the sandbox is gone when a command runs (deleted at its timeout, for example), the provider starts a new one by the same name, or from the checkpoint, and runs the command again.

`sandbox.kosa8` is the `@kosa8/sdk` `CloudSandbox` for everything else kosa8 does (fork, checkpoint and rewind, egress changes, metrics, logs). `sandbox.cloud` is the `Kosa8Cloud` client.

## Options

| option | default | |
| --- | --- | --- |
| `id` | `mastra-<random>` | kosa8 sandbox name: 1-64 letters, digits, `.`, `_` or `-`, starting with a letter or digit |
| `sandboxId` | | attach to this sandbox (`sbx_...`) |
| `apiKey`, `baseUrl`, `cloud` | `KOSA8_API_KEY`, `https://api.kosa8.com` | or pass a `Kosa8Cloud` client as `cloud` |
| `template` / `image` / `size` / `diskGb` | the org's default template | e.g. `python`, `node`; `size: '4x8'` |
| `region` | the org's default | `us-ash1` |
| `persistent` | `false` | one long-lived container, so installs, `$HOME` and background processes survive between commands |
| `egress` | the org's policy | `{ internet: false, allow: ['pypi.org'] }`, `{ internet: true, deny: [...] }`, `presets` |
| `secrets` | | names of org secrets the sandbox may use as placeholders |
| `labels` | | labels stored with the sandbox |
| `sleepAfterS` | the org's setting | idle seconds before it sleeps |
| `ttlS`, `onTimeout` | | its timeout from creation, and whether it then sleeps or is deleted |
| `timeout` | `300000` | foreground command timeout, ms |
| `workingDirectory` | `/workspace` | default `cwd` |
| `env` | | env overlay for every command |
| `onStopBehavior` | `'sleep'` | or `'keep'` |
| `checkpointName` | `mastra-<id>` | snapshot that `snapshot()` writes and a new sandbox boots from |
| `seedCheckpointName` | | snapshot to boot from when `checkpointName` has none |
| `publicPorts` | `false` | public port URLs instead of signed links |
| `pollIntervalMs` | `1000` | longest wait between output polls of a background process |
| `instructions` | | a string, or `({ defaultInstructions }) => string` |
| `onStart`, `onStop`, `onDestroy` | | Mastra lifecycle hooks |

### MastraEditor

```ts
import { kosa8SandboxProvider } from '@kosa8/mastra';

const editor = new MastraEditor({ sandboxes: [kosa8SandboxProvider] }); // provider id 'kosa8'
```

## Limits

- **Only `/workspace` persists by default.** Without `persistent: true`, each command runs in a fresh container that shares only `/workspace`, so packages installed elsewhere and files in `$HOME` or `/tmp` do not carry over. Keep work under `/workspace`, or set `persistent: true` (limited by plan).
- **No stdin for background processes.** It is `/dev/null`; `sendStdin()` throws `SandboxUnsupportedFeatureError`.
- **Abort stops waiting, not always the command.** An aborted `executeCommand` returns at once with `killed: true`; in the sandbox the command runs until it ends or reaches its timeout (sent to kosa8 as `timeout_s`). Background processes are stopped for real by `kill()` and their `abortSignal`.
- **Background stderr arrives in steps.** stdout streams as it is written; stderr is read about every 2 s and at exit.
- **Mounts and computer use** are not supported. The provider has no `mount()` and no `computer`.
- **Files**: `writeFiles` uses the files API for files under `/workspace` up to 8 MiB, and exec (base64, in 36 KB parts) for other paths and bigger files.
- **Timeouts**: whole seconds on the kosa8 side (a 400 ms timeout is enforced by the client and becomes 1 s in the sandbox).
- **One region today** (`us-ash1`). Usage counts toward your kosa8 plan; see [kosa8.com/pricing](https://kosa8.com/pricing/).

## Security notes

- No install scripts. The only runtime dependency is `@kosa8/sdk`.
- The API key is sent only to the kosa8 Cloud address (`https://api.kosa8.com` unless you set `baseUrl` or `KOSA8_CLOUD_URL`); the SDK refuses a non-https address other than localhost.
- Arguments are shell-quoted; the command, working directory and env travel as environment variables of the exec, not spliced into a script.
- Published from a developer machine, so the npm package has no provenance attestation yet.

## Tests

```sh
npm test -w @kosa8/mastra                        # unit tests against a fake kosa8 Cloud API
KOSA8_API_KEY=k8c_live_... npm test -w @kosa8/mastra -- test/live.test.ts   # live, on kosa8 Cloud
```

The unit tests run the real `@kosa8/sdk` client against a fake API whose commands run for real on the test machine, and include a scripted Mastra `Agent` that writes and runs a script, starts a background process and kills it through the workspace tools. The live tests do the same on kosa8 Cloud; every sandbox they make is deleted at a 10 minute timeout.

## License

MIT
