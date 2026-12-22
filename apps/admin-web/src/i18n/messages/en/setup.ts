/** "setup" surface strings (must mirror zh-CN/setup.ts): the readiness checklist shared by the start page, Settings › Quick start and the onboarding finish step. */
import type { setup as zh } from '../zh-CN/setup';
import type { Shape } from '../zh-CN';

/** "A, B is/are" — pick the verb by count. */
const verb = (count: number, singular: string, plural: string): string => (count === 1 ? singular : plural);

export const setup: Shape<typeof zh> = {
  essentials: {
    o5Adapter: { title: 'Voice model (MiniCPM-o 5.5)', why: 'The conversational model behind voice sessions; without it you cannot start talking' },
    brain: { title: 'Task model', why: 'Reasons over tasks handed to the background, calls tools and reports back' },
    asr: { title: 'Speech-to-text (ASR)', why: 'Turns what you say into text so session logs can be searched and reviewed' },
    embedding: { title: 'Embedding (memory retrieval)', why: 'Recalls long-term memory by meaning; the on-device model needs one click to download, without it only keyword full-text matching remains' },
    perceptionKws: { title: 'Wake word', why: 'Powers the pet\'s "Call its name to talk": once you turn it on in Settings › Desktop pet (off by default), say the name to start talking, no need to reach for a button' },
    executor: { title: 'Sub-agents (CLI agents)', why: 'Lets the background hand heavy work to command-line agents such as Claude Code and Codex; their questions and approval requests come to you' },
    promptFreshness: { title: 'Prompts may be outdated', why: 'A stored prompt has details of one past session baked in, references retired tools or keeps old rules; restoring the default is recommended' },
  },
  o5AdapterGptLive: { title: 'Voice model (GPT-Live)', why: 'The conversational model behind voice sessions (OpenAI GPT-Live); without it you cannot start talking' },
  state: {
    ready: 'Ready',
    unknown: 'Unknown',
  },
  action: {
    ok: 'View settings',
    off: 'Turn on',
    warn: 'Open settings',
    fail: 'Open settings',
    unknown: 'Open settings',
  },
  detail: {
    missing: 'Not reported by the readiness check (the matching plugin is not loaded)',
    loading: 'Reading readiness check results…',
  },
  summary: {
    checking: 'Checking readiness…',
    blocked: (missing: string[]): string => `Cannot start yet: ${missing.join(', ')} ${verb(missing.length, 'is', 'are')} not ready`,
    ready: (ok: number, total: number): string => `Required items ready, ${ok}/${total} available`,
    attention: (names: string[]): string => `Ready to start; ${names.join(', ')} ${verb(names.length, 'needs', 'need')} attention`,
  },
  checklist: {
    title: 'Readiness checklist',
    readyCount: (ok: number, total: number): string => `${ok}/${total} ready`,
    runGuide: 'Run setup guide',
    expand: 'Expand',
    collapse: 'Collapse',
  },
  /** Stale-prompt reminder: shared by the checklist row and the settings field notice (reasons come from the structured precheck details). */
  promptFreshness: {
    action: 'Restore defaults',
    fields: {
      brain: { systemPrompt: 'Task model system prompt' },
      interaction: { taskPrompt: 'Voice model task prompt', delegationContract: 'Delegation rules', taskPromptEn: 'Voice model task prompt (English)', delegationContractEn: 'Delegation rules (English)' },
    },
    runtimeContext: 'contains the runtime context of one past session (session_id / current_time_iso …)',
    retiredTools: (tools: string): string => `references retired tools ${tools}`,
    legacyRules: {
      'delegate-all-facts': 'keeps the old delegation rule "delegate every objective fact" (simple search, math and light cards now use foreground tools first)',
      'cron-for-time': 'keeps the old advice "use cron_schedule to get the current time" (the time now comes with the session runtime context)',
      'legacy-default': 'is an old default text word for word (the default has changed since)',
    },
    fromFile: (line: string): string => `${line} (provided by the config file; edit it there)`,
    line: (field: string, reasons: string): string => `${field}: ${reasons}`,
    listSep: '; ',
    reasonSep: ', ',
    toolSep: ', ',
    notice: (reasons: string): string => `This prompt may be outdated: ${reasons}. Restoring the default is recommended (nothing is changed automatically).`,
    fileHint: 'This value comes from the config file: change it there (or remove it to fall back to the default).',
    restore: 'Restore default',
    restoreConfirm: 'Replace this prompt with the default? The current text stays in History so you can get it back.',
    restoreConfirmOk: 'Restore',
    restored: 'Default restored',
  },
};
