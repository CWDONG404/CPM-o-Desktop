/** "pageSettings" surface (must mirror zh-CN/pageSettings.ts). */
import type { pageSettings as zh } from '../zh-CN/pageSettings';
import type { Shape } from '../zh-CN';

export const pageSettings: Shape<typeof zh> = {
  button: 'Settings',
  buttonHint: (title: string) => `Open ${title}`,
  close: 'Close settings',
  empty: 'Nothing to adjust on this page yet: its config panels are not in the config registry (the plugin is disabled, or the server is older).',
  registry: 'Config registry',
  where: {
    memoryNamespace: 'this page’s Settings › Memory center › Memory namespace',
    memoryCenter: 'this page’s Settings › Memory center',
    perception: 'this page’s Settings › Wake word & face detection',
  },
  pages: {
    memory: {
      title: 'Memory settings',
      description: 'The memory center (namespace, long-term memory injection count and token budget, L2 distillation) and how foreground session memory is compressed. Changes save immediately and apply live.',
    },
    automation: {
      title: 'Automation settings',
      description: 'Wake word and face detection switches, thresholds and hysteresis, plus the rule gate’s input filter thresholds and auto-trigger action settings. Changes save immediately and apply live.',
    },
    capabilities: {
      title: 'Capability settings',
      description: 'Service settings of built-in tools (search providers and keys, read_web timeout, …), the sub-agents’ default profile, profile overrides and concurrency limit, and how hot-registered tools are reviewed. Per-tool switches stay in the tabs; the browser reading companion is in Settings › Browser reading companion.',
    },
    canvas: {
      title: 'Canvas settings',
      description: 'Rules for canvases the background model creates: whether custom code is allowed, code size and per-session canvas limits, and whether canvas events flow back to the background. Templates are managed on this page.',
    },
  },
  notes: {
    brainTools: 'Per-tool switches are in this page’s “Background tools” tab; only service settings are here.',
    agentRunner: 'Each profile’s local detection, run mode and on/off switch are in this page’s “Sub-agents” tab; here are the default profile, the raw JSON of profile overrides and the concurrency limit.',
    toolRegistry: 'Hot-registered tools waiting for review are approved or rejected in this page’s “Hot-registered” tab.',
  },
};
