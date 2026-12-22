/** "onboarding" surface strings (must mirror zh-CN/onboarding.ts): the post-install setup guide. */
import type { onboarding as zh } from '../zh-CN/onboarding';
import type { Shape } from '../zh-CN';

export const onboarding: Shape<typeof zh> = {
  shell: {
    title: 'Setup guide',
    progress: (index: number, total: number): string => `Step ${index} of ${total}`,
  },
  steps: {
    welcome: { title: 'Welcome', brief: 'About 3 minutes' },
    models: {
      title: 'Models',
      brief: 'Required · sign in or set it up yourself',
      intro: 'Voice sessions need a front-end voice model, and tasks handed to the background need a back-end task model. Pick one way to connect them:',
    },
    voice: {
      title: 'Voice model (MiniCPM-o 5.5)',
      brief: 'Required · conversational model for voice sessions',
      intro:
        'This model listens to you and answers out loud in voice sessions; without it you cannot start talking. Enter the address of the voice model service, plus a token if it requires authentication. ' +
        'Spoken replies are on by default, so you also need a reference audio (TTS prompt audio). If you are not sure about the protocol or the audio, use "Fetch native recipe" below to fill them in.',
    },
    brain: {
      title: 'Task model',
      brief: 'Required · background reasoning and tool calls',
      intro: 'Tasks handed to the background are reasoned over, executed with tools and concluded by this model: enter an OpenAI-compatible endpoint, a model name and an API key.',
    },
    asr: {
      title: 'Speech-to-text (ASR)',
      brief: 'Recommended · on by default, searchable session logs',
      intro: 'On-device transcription is on by default: it turns what you say into text so session logs become searchable and reviewable. The first time, a model of about 228 MB (about 78 MB on machines with ≤8 GB of memory) downloads automatically in the background; audio never leaves this computer. Turn it off here if you do not want it.',
    },
    embedding: {
      title: 'Embedding memory retrieval',
      brief: 'Optional · recall long-term memory by meaning',
      intro: 'Long-term memory is recalled by meaning through this. It runs on this computer by default and text never leaves the machine; the model (about 129 MB) is never downloaded automatically — click "Download" in the model card below. Skipping is fine: memory retrieval then falls back to keyword full-text matching.',
    },
    preferences: {
      title: 'Preferences',
      brief: 'Optional · wake word and permission tier',
      intro: 'The wake word works with the pet\'s "Call its name to talk" (turn it on in Settings › Desktop pet; off by default); the permission tier decides whether the background asks before acting. Both can be changed later in Settings.',
    },
    appearance: {
      title: 'Appearance',
      brief: 'Optional · Liquid Glass and palette',
      intro: 'Pick an interface style and a color palette. Each choice applies right away: the window refreshes once and you stay on this step. You can change both any time in Settings › Appearance; turning off Liquid Glass (choose "Standard") lowers GPU and battery use.',
    },
    finish: { title: 'Done', brief: 'See where things stand' },
  },
  welcome: {
    title: 'Welcome to CPM-o Desktop',
    titleRestart: 'Walk through setup again',
    lead: 'Before you start, set up four things: ',
    leadRestart: 'Next, review four things in order: ',
    body: 'the voice model, the task model, speech-to-text and memory retrieval. It takes about 3 minutes and only the first two are required; every step can be skipped, and you can run this again any time from Settings › About & updates › Rerun the setup guide.',
    essentials: {
      voice: { title: 'Voice model', note: 'Conversational model for voice sessions (required)' },
      brain: { title: 'Task model', note: 'Background reasoning and tool calls (required)' },
      asr: { title: 'Speech-to-text', note: 'Searchable session logs (on by default, audio stays on this computer)' },
      embedding: { title: 'Memory retrieval', note: 'Embedding-based semantic recall (optional)' },
    },
    start: 'Start setup',
  },
  config: {
    loadFailed: (namespace: string): string => `Failed to load settings: ${namespace}`,
    fileFallbackName: 'config file',
    fileProvided: (count: number): string => `${count} ${count === 1 ? 'item is' : 'items are'} provided by the config file and read-only here`,
    fileProvidedEdit: (labels: string[]): string => `${labels.join(', ')}: to change ${labels.length === 1 ? 'it' : 'them'}, edit`,
    fileProvidedRestart: 'and restart the app.',
    reachable: (latencyMs: number): string => `Reachable (${latencyMs} ms)`,
    unreachable: 'Unreachable',
    checkFailed: 'Connection test request failed',
  },
  permission: {
    title: 'Permission tier',
    hint: 'Whether the background asks before acting; saved on selection, the next tool round follows the new tier',
  },
  preferences: {
    kwsTitle: 'Wake word',
    kwsHint: 'Once "Call its name to talk" is on in Settings › Desktop pet (off by default), saying a wake word here starts a conversation; when off, the wake-word worker does not run',
  },
  voice: {
    recipeTitle: 'Fill in automatically (optional)',
    recipeHint: 'If the voice model service can provide its own recommended settings (reference audio, prompt segments and so on), fetch them in one click: you preview them first, and nothing is written until you confirm. Save the model endpoint above before fetching.',
  },
  appearance: {
    continueHint: 'You can still continue: go on to the next step and adjust this later in Settings › Appearance.',
  },
  finish: {
    titleReady: 'Setup complete',
    titlePending: "Let's see what is still missing",
    checklistTitle: 'Current readiness',
    note: 'Every row opens the matching setting. You will find this checklist again at the top of Settings › Models & endpoints; to go through the guide again, use Settings › Models & endpoints › Run setup guide.',
    start: 'Get started',
    settings: 'Open settings',
  },
};
