# Changelog

## 0.1.0 - unreleased

- `Kosa8Sandbox`: a Mastra `WorkspaceSandbox` (extends `MastraSandbox`) on kosa8 Cloud. `start()` gets or creates the sandbox by `id` (`created` / `connected`), `stop()` sleeps it with its files kept, `destroy()` deletes it. Streamed `executeCommand` with shell-quoted args, `cwd`, env overlay, streaming callbacks, timeouts and abort; `Kosa8ProcessManager` for background processes (output, separate stderr, kill, timeout); `writeFiles` with modes; `networking.getPortUrl` through kosa8 previews; `snapshot()` to a named kosa8 snapshot that seeds new sandboxes (`checkpointName`, `seedCheckpointName`); `clone()`; `getInfo()` and `getInstructions()`. A command on a sandbox that is gone starts a new one and runs again.
- `kosa8SandboxProvider`: the `SandboxProvider` for MastraEditor (`id: 'kosa8'`).
- Peer `@mastra/core >=1.80 <2`; depends on `@kosa8/sdk ^0.11.0`.
