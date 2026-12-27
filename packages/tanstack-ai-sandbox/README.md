# @kosa8/tanstack-ai-sandbox

**[kosa8](https://kosa8.com): Zero Trust cybersecurity infrastructure for AI agents.**

A [kosa8](https://kosa8.com) sandbox provider for [TanStack AI](https://tanstack.com/ai). It implements the `SandboxProvider` contract from `@tanstack/ai-sandbox`, so harness adapters run in a kosa8 Cloud microVM with its own kernel instead of on your machine. kosa8 enforces egress on the host, outside the guest, so a process inside the sandbox cannot lift its own network policy.

## Install

```sh
npm install @kosa8/tanstack-ai-sandbox @tanstack/ai-sandbox
```

You need a kosa8 Cloud API key (`k8c_live_…`) in `KOSA8_API_KEY`, or passed as `apiKey`. kosa8 Cloud needs a paid plan, from $1 a month: sign up at [app.kosa8.com](https://app.kosa8.com/signup?utm_source=tanstack-ai-sandbox).

## Use

```ts
import { defineSandbox } from '@tanstack/ai-sandbox'
import { kosa8Sandbox } from '@kosa8/tanstack-ai-sandbox'

const sandbox = defineSandbox(
  kosa8Sandbox({
    template: 'node',
    egress: { internet: false, presets: ['npm'] },
  }),
)
```

## Options

| Option | What it does |
| --- | --- |
| `apiKey` | kosa8 Cloud API key. Defaults to `KOSA8_API_KEY`. |
| `baseUrl` | API address. Defaults to `KOSA8_CLOUD_URL`, then `https://api.kosa8.com`. |
| `template` | Template to create from, such as `base`, `node`, `python` or `universal`. |
| `size` | Size such as `2x4` (2 vCPU, 4 GiB). |
| `image`, `docker` | Boot another image, or run a Docker daemon inside. |
| `workdir` | Working directory. Defaults to `/workspace`. |
| `sleepAfterS` | Idle seconds before the sandbox sleeps, keeping files and memory. The next command wakes it. |
| `ttlS` | Seconds after start before the sandbox is deleted. |
| `egress` | `internet`, `allow`, `deny` and `presets` (such as `npm` or `pypi`). |
| `region`, `labels` | Where to create it, and labels recorded in kosa8's audit log. |

## Capabilities

| Capability | |
| --- | --- |
| `fs`, `exec`, `env`, `ports`, `backgroundProcesses` | yes |
| `killableProcesses` | yes: `kill()` stops the whole process group on the host |
| `snapshots`, `fork`, `durableFilesystem` | yes |
| `networkPolicy` | yes: a policy whose `network` capability is `deny` blocks all egress |
| `writableStdin` | no: kosa8 exec has no stdin channel, so write input to a file and redirect it |

A background process's stdout and stderr arrive together on `stdout`, because kosa8 writes them to one output file.

## Testing

```sh
npm test                          # unit tests, no network
KOSA8_API_KEY=k8c_live_… npm test # adds the @tanstack/ai-sandbox journal conformance suite against real sandboxes
```

## License

MIT
