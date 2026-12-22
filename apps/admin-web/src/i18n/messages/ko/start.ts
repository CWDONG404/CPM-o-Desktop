/** "start" 표면 문구(구조는 zh-CN/start.ts 와 일치해야 합니다). */
import type { start as zh } from '../zh-CN/start';
import type { Shape } from '../zh-CN';

export const start: Shape<typeof zh> = {
  greeting: {
    night: '밤이 깊었네요.',
    morning: '좋은 아침입니다.',
    afternoon: '좋은 오후입니다.',
    evening: '좋은 저녁입니다.',
  },
  brief: {
    lastTime: (brief: string): string => `지난 대화: ${brief}`,
    firstMeeting: '처음 만나는 자리예요. 무엇이든 말해 보세요. 조금씩 당신을 기억해 갈 거예요.',
    seeMemory: '무엇을 기억하는지 보기',
  },
  backgroundRecap: {
    lead: (done: number, failed: number, afterSession = true): string => {
      const since = afterSession ? '지난 세션이 끝난 뒤 ' : '';
      return done > 0 && failed > 0
        ? `${since}백그라운드 작업 ${done}개가 완료되었고, ${failed}개는 완료되지 못했습니다`
        : done > 0
          ? `${since}백그라운드 작업 ${done}개가 완료되었습니다`
          : `${since}백그라운드 작업 ${failed}개가 완료되지 못했습니다`;
    },
    list: (items: string[], more: number): string => `: ${items.join('; ')}${more > 0 ? ` 외 ${more}개` : ''}.`,
    view: '확인하기',
    dismiss: '다시 알리지 않기',
  },
  mic: {
    startTalking: '말하기 시작',
    connecting: '연결하는 중…',
    sharedMemory: '공유 메모리',
  },
  pet: {
    label: '데스크톱 펫',
    tooltip: {
      on: '데스크톱 펫: 켜짐, 클릭하면 끕니다',
      off: '데스크톱 펫: 꺼짐, 클릭하면 켭니다',
      hidden: '데스크톱 펫: 잠시 숨겨짐, 클릭하면 표시합니다',
    },
    state: {
      on: '데스크톱 펫: 켜짐',
      off: '데스크톱 펫: 꺼짐',
      hidden: '데스크톱 펫: 잠시 숨겨짐',
    },
    toggleFailed: (reason: string): string => `펫을 전환하지 못했습니다: ${reason}`,
  },
  summary: {
    thisSession: (parts: string): string => `이번 세션: ${parts}`,
    showOptions: '세션 옵션',
    hideOptions: '옵션 접기',
  },
  group: {
    label: '새 세션의 그룹',
    defaultGroup: '기본 그룹',
  },
  channels: {
    text: '텍스트',
    voice: '음성',
    video: '비디오',
    toolCalls: '도구 호출',
    tripleComingSoon: '텍스트+음성+비디오는 곧 지원됩니다',
    voiceWith: (model: string): string => `음성(${model})`,
    videoUnsupported: 'GPT-Live는 비디오를 지원하지 않습니다',
    toolCallsGptLive: 'GPT-Live는 포그라운드에서 도구를 직접 호출하지 않습니다. 자료 조회·작업 실행은 그대로 백그라운드에 맡깁니다',
  },
  request: {
    label: '이번 세션 요청',
    hint: '· 비디오를 켜면 mode=video가 되고, 도구 호출을 끄면 일반 듀플렉스로 동작하며 "백그라운드에 맡기기"를 사용할 수 없습니다',
    tooltip: 'mode: 이번 세션의 입력 방식 — audio = 음성만, video = 음성 + 화면. fc: function calling — 전면 음성 모델이 도구를 호출할 수 있는지("백그라운드에 맡기기" 포함).',
  },
  options: {
    videoSource: '비디오 소스',
    camera: '카메라',
    screenShare: '화면 공유',
    screenWithCamera: '화면 + 카메라',
    memorySpace: '메모리 공간',
    sharedMemory: '공유 메모리',
    sharedMemoryEmpty: '공유 메모리 · 아직 없음',
    sharedMemoryWithCount: (n: number): string => `공유 메모리 · ${n}개`,
    sharedMemoryAtLeast: (n: number): string => `공유 메모리 · ${n}개 이상`,
    separateSpace: (name: string): string => `개별 공간 · ${name}`,
    newSpacePlaceholder: '새 개별 공간 이름 (예: test)',
    useIt: '사용',
    permission: '권한',
    permissionGlobal: '전역',
    permissionGlobalHint: '여기를 바꾸면 설정 › 권한 및 보안을 바꾸는 것과 같으며, 모든 세션과 백그라운드 작업에 적용됩니다',
    promptLanguage: '언어',
    promptLanguageAuto: (label: string): string => `UI 언어 따르기 (${label})`,
    promptLanguageCustom: (label: string, tag: string): string => `${label} · ${tag}`,
    promptLanguageHint: '이번 세션 시스템 프롬프트의 언어(각 언어의 프롬프트는 설정 › 시스템 프롬프트에서 편집)',
    muteOnConnect: '연결 후 음소거로 시작',
    shareFullText: '전체 텍스트를 백그라운드 작업에 제공',
  },
  running: {
    title: '백그라운드에서 실행 중',
    count: (n: number): string => `${n}개`,
    startedAtStep: (clock: string, step: number): string => `${clock} 시작 · ${step}단계`,
  },
};
