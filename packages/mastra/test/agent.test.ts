import { Kosa8Cloud } from '@kosa8/sdk';
import { WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Kosa8Sandbox } from '../src/index.js';
import { FakeCloud, TEST_KEY } from './fake-cloud.js';
import { runScriptedAgent } from './scripted-agent.js';

let fake: FakeCloud;
beforeEach(() => {
  fake = new FakeCloud();
});
afterEach(() => fake.close());

describe('a Mastra Agent with a kosa8 workspace (fake kosa8 Cloud)', () => {
  it('runs the workspace sandbox tools end to end', async () => {
    const cloud = new Kosa8Cloud({ apiKey: TEST_KEY, env: {}, fetch: fake.fetch, retry: false });
    const sandbox = new Kosa8Sandbox({ id: 'agent-run', cloud, pollIntervalMs: 50 });
    const run = await runScriptedAgent(sandbox);
    try {
      expect(run.tools).toEqual(expect.arrayContaining([
        WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
        WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT,
        WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS,
      ]));
      expect(run.seen[0]).toMatch(/2 3 5 7 11 13 17 19 23 29/);
      expect(run.seen[1]).toMatch(/PID: bg_\d+/);
      expect(run.seen[2]).toMatch(/bg_\d+ has been killed/);
      expect(run.text).toBe('The script printed: 2 3 5 7 11 13 17 19 23 29');
      expect((await sandbox.executeCommand('cat primes.sh')).stdout).toMatch(/seq 2 29/);
      expect(fake.calls('POST', '/stop').length).toBeGreaterThanOrEqual(1);
    } finally {
      await run.workspace.destroy().catch(() => undefined);
    }
    expect(fake.sandboxes.get('sbx_1')!.state).toBe('deleted');
  });
});
