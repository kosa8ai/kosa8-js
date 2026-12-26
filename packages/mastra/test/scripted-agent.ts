/**
 * A Mastra `Agent` with a kosa8 workspace doing a real task. The model is
 * scripted (no model API key needed): it writes and runs a script with the
 * workspace's execute_command tool, starts a background process, kills it
 * with kill_process, and answers from the tool output it read.
 */
import { Agent } from '@mastra/core/agent';
import { Workspace, WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';
import type { Kosa8Sandbox } from '../src/index.js';

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

const PRIMES = [
  "cat > primes.sh <<'EOF'",
  'for n in $(seq 2 29); do p=1; d=2; while [ $((d * d)) -le $n ]; do [ $((n % d)) -eq 0 ] && p=0; d=$((d + 1)); done; [ $p = 1 ] && printf "%s " $n; done; echo',
  'EOF',
  'sh primes.sh',
].join('\n');

type Prompt = Array<{ role: string; content: Array<{ type: string; output?: { type: string; value: unknown } }> | string }>;

function lastToolOutput(prompt: Prompt): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i]!;
    if (m.role !== 'tool' || typeof m.content === 'string') continue;
    const part = [...m.content].reverse().find((p) => p.type === 'tool-result');
    const o = part?.output;
    if (!o) continue;
    return typeof o.value === 'string' ? o.value : JSON.stringify(o.value);
  }
  return '';
}

export interface ScriptedRun {
  text: string;
  /** Tool names offered to the model on its first step. */
  tools: string[];
  /** Tool output the model saw at each step after the first. */
  seen: string[];
}

export async function runScriptedAgent(sandbox: Kosa8Sandbox): Promise<ScriptedRun & { workspace: Workspace }> {
  const workspace = new Workspace({ sandbox });
  const seen: string[] = [];
  let tools: string[] = [];
  let n = 0;
  const call = (toolName: string, input: unknown) => ({
    content: [{ type: 'tool-call' as const, toolCallId: `call_${n}`, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
  });
  function step({ prompt, tools: offered }: { prompt: Prompt; tools?: Array<{ name: string }> }) {
    const i = n++;
    if (i === 0) {
      tools = (offered ?? []).map((t) => t.name);
      return call(WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND, { command: PRIMES });
    }
    const out = lastToolOutput(prompt);
    seen.push(out);
    if (i === 1) return call(WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND, { command: 'echo serving; sleep 60', background: true });
    if (i === 2) {
      const pid = /PID: ([^)\s]+)/.exec(out)?.[1] ?? 'missing';
      return call(WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS, { pid });
    }
    const primes = /(\d+ )+\d+/.exec(seen[0] ?? '')?.[0] ?? seen[0];
    return { content: [{ type: 'text' as const, text: `The script printed: ${primes}` }], finishReason: { unified: 'stop' as const, raw: 'stop' } };
  }
  const model = new MockLanguageModelV3({
    doGenerate: async (opts) => ({ ...step(opts as never), usage, warnings: [] }) as never,
    doStream: async (opts) => {
      const r = step(opts as never);
      const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }];
      for (const c of r.content) {
        if (c.type === 'text') chunks.push({ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: c.text }, { type: 'text-end', id: 't' });
        else chunks.push(c);
      }
      chunks.push({ type: 'finish', finishReason: r.finishReason, usage });
      return { stream: convertArrayToReadableStream(chunks) } as never;
    },
  });
  const agent = new Agent({ id: 'code-agent', name: 'Code Agent', instructions: 'Use the sandbox to run code.', model, workspace });
  const res = await agent.generate('Write a shell script that lists primes below 30, run it, start a server, stop it and tell me the output.', {
    maxSteps: 6,
  });
  return { text: res.text, tools, seen, workspace };
}
