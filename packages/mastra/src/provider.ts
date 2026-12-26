/**
 * `SandboxProvider` for MastraEditor: lets a stored workspace config use the
 * `kosa8` provider.
 *
 * ```ts
 * import { kosa8SandboxProvider } from '@kosa8/mastra';
 *
 * const editor = new MastraEditor({ sandboxes: [kosa8SandboxProvider] });
 * ```
 */

import type { SandboxProvider } from '@mastra/core/editor';
import { KOSA8_PROVIDER_ID, Kosa8Sandbox, type Kosa8SandboxOptions } from './sandbox.js';

/** The serializable subset of {@link Kosa8SandboxOptions}. */
export type Kosa8ProviderConfig = Pick<
  Kosa8SandboxOptions,
  | 'id'
  | 'sandboxId'
  | 'apiKey'
  | 'baseUrl'
  | 'template'
  | 'image'
  | 'size'
  | 'region'
  | 'persistent'
  | 'egress'
  | 'secrets'
  | 'sleepAfterS'
  | 'ttlS'
  | 'timeout'
  | 'workingDirectory'
  | 'checkpointName'
  | 'publicPorts'
> & { env?: Record<string, string> };

export const kosa8SandboxProvider: SandboxProvider<Kosa8ProviderConfig> = {
  id: KOSA8_PROVIDER_ID,
  name: 'kosa8 Cloud Sandbox',
  description: 'A kosa8 Cloud microVM with its own kernel and an egress allow-list; sleeps with its files kept',
  configSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Sandbox name; the newest live sandbox with this name is reused (letters, digits, . _ -)' },
      sandboxId: { type: 'string', description: 'Attach to this kosa8 sandbox id (sbx_...) instead' },
      apiKey: { type: 'string', description: 'kosa8 Cloud API key (falls back to KOSA8_API_KEY)' },
      baseUrl: { type: 'string', description: 'API address (default https://api.kosa8.com)' },
      template: { type: 'string', description: 'Template key, e.g. base, python or node' },
      image: { type: 'string', description: 'OCI image to boot instead of a template' },
      size: { type: 'string', description: 'vCPU x GiB, e.g. 2x4 or 4x8' },
      region: { type: 'string', description: 'Region id, e.g. us-ash1' },
      persistent: { type: 'boolean', description: 'One long-lived container: installs and $HOME survive between commands' },
      egress: {
        type: 'object',
        description: 'Network policy',
        properties: {
          internet: { type: 'boolean' },
          allow: { type: 'array', items: { type: 'string' } },
          deny: { type: 'array', items: { type: 'string' } },
          presets: { type: 'array', items: { type: 'string' } },
        },
      },
      secrets: { type: 'array', items: { type: 'string' }, description: 'Names of org secrets the sandbox may use' },
      sleepAfterS: { type: 'number', description: 'Idle seconds before the sandbox sleeps (0 never)' },
      ttlS: { type: 'number', description: 'Seconds from creation until its timeout' },
      timeout: { type: 'number', description: 'Default command timeout in ms', default: 300000 },
      workingDirectory: { type: 'string', description: 'Default working directory (default /workspace)' },
      checkpointName: { type: 'string', description: 'Name of the snapshot snapshot() writes and a new sandbox boots from' },
      publicPorts: { type: 'boolean', description: 'Port URLs are public instead of signed private links' },
      env: { type: 'object', description: 'Environment variables', additionalProperties: { type: 'string' } },
    },
  },
  createSandbox: (config) => new Kosa8Sandbox(config),
};
