/** "setup" 표면 문구(구조는 zh-CN/setup.ts 와 일치해야 합니다): 시작 페이지 / 설정 › 빠른 시작 / 가이드 마무리 단계가 함께 쓰는 준비 체크리스트. */
import type { setup as zh } from '../zh-CN/setup';
import type { Shape } from '../zh-CN';

export const setup: Shape<typeof zh> = {
  essentials: {
    o5Adapter: { title: '음성 모델(MiniCPM-o 5.5)', why: '음성 세션의 대화 모델입니다. 이 모델이 없으면 대화를 시작할 수 없습니다' },
    brain: { title: '작업 모델', why: '"백그라운드에 맡기기"한 작업을 추론하고 도구를 호출해 결론을 냅니다' },
    asr: { title: '음성 인식(ASR)', why: '말한 내용을 텍스트로 바꿔 세션 기록을 검색하고 다시 볼 수 있게 합니다' },
    embedding: { title: 'Embedding(메모리 검색)', why: '장기 메모리를 의미 기반으로 회상합니다. 기기 내 모델은 한 번 눌러 내려받아야 하며, 없으면 키워드 전문 일치만 남습니다' },
    perceptionKws: { title: '호출어', why: '펫의 「이름을 불러 대화 시작」에 쓰입니다. 설정 › 데스크톱 펫에서 켜면(기본은 꺼짐) 이름을 부르기만 해도 대화가 시작됩니다' },
    executor: { title: '서브 에이전트(CLI 에이전트)', why: '백그라운드가 무거운 작업을 Claude Code, Codex 등 명령줄 에이전트에 맡깁니다. 질문과 승인 요청은 당신에게 전달됩니다' },
    promptFreshness: { title: '프롬프트가 오래되었을 수 있음', why: '저장된 프롬프트에 지난 세션 정보가 박혀 있거나, 없어진 도구를 언급하거나, 예전 규칙이 남아 있습니다. 기본값으로 되돌리는 것을 권장합니다' },
  },
  o5AdapterGptLive: { title: '음성 모델(GPT-Live)', why: '음성 세션의 대화 모델(OpenAI GPT-Live)입니다. 이 모델이 없으면 대화를 시작할 수 없습니다' },
  state: {
    ready: '준비 완료',
    unknown: '알 수 없음',
  },
  action: {
    ok: '설정 보기',
    off: '켜기',
    warn: '설정으로 이동',
    fail: '설정으로 이동',
    unknown: '설정으로 이동',
  },
  detail: {
    missing: '준비 점검이 이 항목을 반환하지 않았습니다 (해당 플러그인이 로드되지 않음)',
    loading: '준비 점검 결과를 읽는 중…',
  },
  summary: {
    checking: '준비 상태를 확인하는 중…',
    blocked: (missing: string[]): string => `아직 시작할 수 없습니다: ${missing.join(', ')} 항목이 준비되지 않았습니다`,
    ready: (ok: number, total: number): string => `필수 항목 준비 완료, ${ok}/${total}개 항목 사용 가능`,
    attention: (names: string[]): string => `시작할 수 있습니다. ${names.join(', ')} 항목은 확인이 필요합니다`,
  },
  checklist: {
    title: '준비 체크리스트',
    readyCount: (ok: number, total: number): string => `${ok}/${total}개 준비 완료`,
    runGuide: '설정 가이드 실행',
    expand: '펼치기',
    collapse: '접기',
  },
  /** Stale-prompt reminder: shared by the checklist row and the settings field notice (reasons come from the structured precheck details). */
  promptFreshness: {
    action: '기본값으로 되돌리기',
    fields: {
      brain: { systemPrompt: '작업 모델 시스템 프롬프트' },
      interaction: { taskPrompt: '음성 모델 작업 프롬프트', delegationContract: '위임 규칙', taskPromptEn: '음성 모델 작업 프롬프트 (English)', delegationContractEn: '위임 규칙 (English)' },
    },
    runtimeContext: '지난 세션의 런타임 컨텍스트(session_id / current_time_iso 등)가 박혀 있습니다',
    retiredTools: (tools: string): string => `없어진 도구 ${tools}을(를) 언급합니다`,
    legacyRules: {
      'delegate-all-facts': '예전 위임 규칙 "객관적 사실은 모두 백그라운드에 위임"이 남아 있습니다(이제 간단한 검색·계산·가벼운 카드는 포그라운드 도구를 먼저 씁니다)',
      'cron-for-time': '예전 안내 "현재 시간은 cron_schedule로 가져오기"가 남아 있습니다(현재 시간은 세션 런타임 컨텍스트에 포함됩니다)',
      'legacy-default': '예전 기본 문구와 글자 하나까지 같습니다(기본값은 그 뒤로 바뀌었습니다)',
    },
    fromFile: (line: string): string => `${line} (설정 파일에서 제공됨, 설정 파일에서 수정하세요)`,
    line: (field: string, reasons: string): string => `${field}: ${reasons}`,
    listSep: '; ',
    reasonSep: ', ',
    toolSep: ', ',
    notice: (reasons: string): string => `이 프롬프트는 오래되었을 수 있습니다: ${reasons}. 기본값으로 되돌리는 것을 권장합니다(자동으로 바꾸지 않습니다).`,
    fileHint: '이 값은 설정 파일에서 제공됩니다. 설정 파일에서 수정하세요(지우면 기본값으로 돌아갑니다).',
    restore: '기본값으로 되돌리기',
    restoreConfirm: '이 프롬프트를 기본값으로 덮어쓸까요? 지금 내용은 "기록"에 남아 있어 되찾을 수 있습니다.',
    restoreConfirmOk: '되돌리기',
    restored: '기본값으로 되돌렸습니다',
  },
};
