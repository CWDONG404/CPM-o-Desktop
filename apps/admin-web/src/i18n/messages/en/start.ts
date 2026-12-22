/** "start" surface strings (must mirror zh-CN/start.ts). */
import type { start as zh } from '../zh-CN/start';
import type { Shape } from '../zh-CN';

export const start: Shape<typeof zh> = {
  greeting: {
    night: 'Up late.',
    morning: 'Good morning.',
    afternoon: 'Good afternoon.',
    evening: 'Good evening.',
  },
  brief: {
    lastTime: (brief: string): string => `Last time: ${brief}`,
    firstMeeting: 'This is your first time meeting. Say something, and it will gradually get to know you.',
    seeMemory: 'See what it remembers',
  },
  backgroundRecap: {
    lead: (done: number, failed: number, afterSession = true): string => {
      const since = afterSession ? 'After your last session, ' : '';
      return done > 0 && failed > 0
        ? `${since}${done} background ${done === 1 ? 'task' : 'tasks'} finished and ${failed} failed`
        : done > 0
          ? `${since}${done} background ${done === 1 ? 'task' : 'tasks'} finished`
          : `${since}${failed} background ${failed === 1 ? 'task' : 'tasks'} failed`;
    },
    list: (items: string[], more: number): string =>
      `: ${items.join('; ')}${more > 0 ? `${items.length > 1 ? ';' : ''} and ${more} more` : ''}.`,
    view: 'Take a look',
    dismiss: 'Do not remind me again',
  },
  mic: {
    startTalking: 'Start talking',
    connecting: 'Connecting…',
    sharedMemory: 'Shared memory',
  },
  pet: {
    label: 'Desktop pet',
    tooltip: {
      on: 'Desktop pet: on. Click to turn off',
      off: 'Desktop pet: off. Click to turn on',
      hidden: 'Desktop pet: temporarily hidden. Click to show',
    },
    state: {
      on: 'Desktop pet: on',
      off: 'Desktop pet: off',
      hidden: 'Desktop pet: temporarily hidden',
    },
    toggleFailed: (reason: string): string => `Could not switch the desktop pet: ${reason}`,
  },
  summary: {
    thisSession: (parts: string): string => `This session: ${parts}`,
    showOptions: 'Session options',
    hideOptions: 'Hide options',
  },
  group: {
    label: 'Group for the new session',
    defaultGroup: 'Default group',
  },
  channels: {
    text: 'Text',
    voice: 'Voice',
    video: 'Video',
    toolCalls: 'Tool calls',
    tripleComingSoon: 'Text + voice + video coming soon',
    voiceWith: (model: string): string => `Voice (${model})`,
    videoUnsupported: 'GPT-Live does not support video',
    toolCallsGptLive: 'GPT-Live calls no tools in the foreground: lookups and actions are still handed to the background as usual',
  },
  request: {
    label: 'This session requests',
    hint: '· Video on sets mode=video; with tool calls off the session runs as plain duplex and "Hand to background" is unavailable',
    tooltip: 'mode: the input modality of this session — audio = voice only, video = voice + picture. fc: function calling — whether the foreground voice model can call tools (including "Hand to background").',
  },
  options: {
    videoSource: 'Video source',
    camera: 'Camera',
    screenShare: 'Screen share',
    screenWithCamera: 'Screen + camera',
    memorySpace: 'Memory space',
    sharedMemory: 'Shared memory',
    sharedMemoryEmpty: 'Shared memory · empty',
    sharedMemoryWithCount: (n: number): string => `Shared memory · ${n} ${n === 1 ? 'entry' : 'entries'}`,
    sharedMemoryAtLeast: (n: number): string => `Shared memory · ${n}+ entries`,
    separateSpace: (name: string): string => `Separate space · ${name}`,
    newSpacePlaceholder: 'New separate space name (e.g. test)',
    useIt: 'Use it',
    permission: 'Permission',
    permissionGlobal: 'Global',
    permissionGlobalHint: 'Changing this is the same as changing Settings › Permissions & security: it applies to all sessions and background tasks',
    promptLanguage: 'Language',
    promptLanguageAuto: (label: string): string => `Follow interface language (${label})`,
    promptLanguageCustom: (label: string, tag: string): string => `${label} · ${tag}`,
    promptLanguageHint: 'Which language this session\'s system prompts use (edit the prompts of each language under Settings › System prompts)',
    muteOnConnect: 'Start muted',
    shareFullText: 'Share full text with background tasks',
  },
  running: {
    title: 'Still running in background',
    count: (n: number): string => `${n}`,
    startedAtStep: (clock: string, step: number): string => `Started ${clock} · step ${step}`,
  },
};
