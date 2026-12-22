/** "onboarding" 표면 문구(구조는 zh-CN/onboarding.ts 와 일치해야 합니다): 설치 후 초기 설정 가이드. */
import type { onboarding as zh } from '../zh-CN/onboarding';
import type { Shape } from '../zh-CN';

export const onboarding: Shape<typeof zh> = {
  shell: {
    title: '초기 설정 가이드',
    progress: (index: number, total: number): string => `${index}단계 / 총 ${total}단계`,
  },
  steps: {
    welcome: { title: '환영합니다', brief: '약 3분' },
    models: {
      title: '모델 연결',
      brief: '필수 · 로그인 또는 직접 설정',
      intro: '음성 세션에는 프런트 음성 모델이, "백그라운드에 맡기기"한 작업에는 백그라운드 작업 모델이 필요합니다. 연결 방법을 선택하세요:',
    },
    voice: {
      title: '음성 모델(MiniCPM-o 5.5)',
      brief: '필수 · 음성 세션의 대화 모델',
      intro:
        '음성 세션에서 사용자의 말을 듣고 목소리로 답하는 모델입니다. 이 모델이 없으면 대화를 시작할 수 없습니다. 음성 모델 서비스 주소를 입력하고, 인증이 필요하면 Token도 입력하세요. ' +
        '기본적으로 음성으로 답하므로 참조 오디오(TTS Prompt 오디오)도 지정해야 합니다. 프로토콜이나 오디오를 잘 모르겠다면 아래 "네이티브 레시피 가져오기"로 자동 입력할 수 있습니다.',
    },
    brain: {
      title: '작업 모델',
      brief: '필수 · 백그라운드 추론과 도구 호출',
      intro: '"백그라운드에 맡기기"한 작업은 이 모델이 추론하고 도구를 호출해 결론을 냅니다. OpenAI-compatible 엔드포인트, 모델 이름, API 키를 입력하세요.',
    },
    asr: {
      title: '음성 인식(ASR)',
      brief: '추천 · 기본으로 켜짐, 세션 기록 검색 가능',
      intro: '기기 내 음성 인식은 기본으로 켜져 있습니다. 말한 내용을 텍스트로 바꿔 세션 기록을 검색하고 다시 볼 수 있게 합니다. 처음에는 약 228MB(메모리 8GB 이하 기기는 약 78MB) 모델을 백그라운드에서 자동으로 내려받으며, 오디오는 이 컴퓨터 밖으로 나가지 않습니다. 원하지 않으면 여기서 끌 수 있습니다.',
    },
    embedding: {
      title: 'Embedding 메모리 검색',
      brief: '선택 · 장기 메모리를 의미 기반으로 회상',
      intro: '장기 메모리를 의미 기반으로 회상하는 데 쓰입니다. 기본적으로 이 컴퓨터에서 계산하며 텍스트는 외부로 나가지 않습니다. 모델(약 129MB)은 자동으로 내려받지 않으니 아래 모델 카드에서 "다운로드"를 눌러 주세요. 건너뛰어도 쓸 수 있지만, 메모리 검색은 키워드 전문 일치로 돌아갑니다.',
    },
    preferences: {
      title: '환경 설정',
      brief: '선택 · 호출어와 권한 등급',
      intro: '호출어는 펫의 「이름을 불러 대화 시작」과 함께 쓰입니다(설정 › 데스크톱 펫에서 켜기, 기본은 꺼짐). 권한 등급은 백그라운드가 일하기 전에 물어볼지 결정합니다. 둘 다 나중에 설정에서 바꿀 수 있습니다.',
    },
    appearance: {
      title: '외관과 색상',
      brief: '선택 · 리퀴드 글래스와 색상',
      intro: '인터페이스 스타일과 색상 테마를 고릅니다. 고르면 바로 적용되며 화면이 한 번 새로 고쳐지지만 이 단계에 그대로 머뭅니다. 나중에 "설정 › 외관"에서 언제든 바꿀 수 있고, 리퀴드 글래스를 끄면("표준" 선택) GPU와 배터리 사용이 줄어듭니다.',
    },
    finish: { title: '완료', brief: '현재 준비 상태 확인' },
  },
  welcome: {
    title: 'CPM-o Desktop에 오신 것을 환영합니다',
    titleRestart: '설정 다시 진행하기',
    lead: '시작하기 전에 네 가지를 먼저 설정합니다: ',
    leadRestart: '이어서 네 가지를 순서대로 확인합니다: ',
    body: '음성 모델, 작업 모델, 음성 인식, 메모리 검색입니다. 약 3분이 걸리며 앞의 두 항목만 필수입니다. 모든 단계는 건너뛸 수 있고, 나중에 "설정 › 정보 및 업데이트 › 설치 가이드 다시 실행"에서 언제든 다시 진행할 수 있습니다.',
    essentials: {
      voice: { title: '음성 모델', note: '음성 세션의 대화 모델 (필수)' },
      brain: { title: '작업 모델', note: '백그라운드 추론과 도구 호출 (필수)' },
      asr: { title: '음성 인식', note: '세션 기록 검색 가능 (기본으로 켜짐, 오디오는 이 컴퓨터에만 저장)' },
      embedding: { title: '메모리 검색', note: 'Embedding 의미 기반 회상 (선택)' },
    },
    start: '설정 시작',
  },
  config: {
    loadFailed: (namespace: string): string => `구성을 불러오지 못했습니다: ${namespace}`,
    fileFallbackName: '구성 파일',
    fileProvided: (count: number): string => `아래 ${count}개 항목은 구성 파일에서 제공되며 여기서는 읽기 전용입니다`,
    fileProvidedEdit: (labels: string[]): string => `${labels.join(', ')}: 변경하려면`,
    fileProvidedRestart: '을(를) 수정한 뒤 앱을 다시 시작하세요.',
    reachable: (latencyMs: number): string => `연결됨 (${latencyMs} ms)`,
    unreachable: '연결 안 됨',
    checkFailed: '연결 테스트 요청에 실패했습니다',
  },
  permission: {
    title: '권한 등급',
    hint: '백그라운드가 일하기 전에 물어볼지 여부입니다. 선택하면 바로 저장되며, 다음 도구 라운드부터 새 등급에 따라 묻습니다',
  },
  preferences: {
    kwsTitle: '호출어',
    kwsHint: '설정 › 데스크톱 펫에서 「이름을 불러 대화 시작」을 켜면(기본은 꺼짐) 여기의 호출어를 부르기만 해도 대화가 시작됩니다. 끄면 호출어 worker를 실행하지 않습니다',
  },
  voice: {
    recipeTitle: '자동으로 채우기 (선택)',
    recipeHint: '음성 모델 서비스가 자체 추천 설정(참조 오디오, 프롬프트 세그먼트 등)을 제공하면 한 번에 가져올 수 있습니다. 먼저 미리 보고, 확인하기 전에는 아무것도 저장되지 않습니다. 가져오기 전에 위의 모델 엔드포인트를 먼저 저장하세요.',
  },
  appearance: {
    continueHint: '그래도 계속할 수 있습니다. 다음 단계로 넘어가고 나중에 "설정 › 외관"에서 조정하세요.',
  },
  finish: {
    titleReady: '설정 완료',
    titlePending: '무엇이 더 필요한지 먼저 확인하세요',
    checklistTitle: '현재 준비 상태',
    note: '각 행을 누르면 해당 설정 항목으로 이동합니다. 이 체크리스트는 "설정 › 모델 및 엔드포인트" 상단에서도 볼 수 있으며, 가이드는 "설정 › 모델 및 엔드포인트 › 설정 가이드 실행"에서 언제든 다시 실행할 수 있습니다.',
    start: '시작하기',
    settings: '설정으로 이동',
  },
};
