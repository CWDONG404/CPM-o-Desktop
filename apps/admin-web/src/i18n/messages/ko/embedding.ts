/** "embedding" 화면 문구(zh-CN/embedding.ts와 같은 구조): 설정 › 검색 / 설치 안내 Embedding 단계 아래의 기기 내 Embedding 모델 카드. */
import type { embedding as zh } from '../zh-CN/embedding';
import type { Shape } from '../zh-CN';

export const embedding: Shape<typeof zh> = {
  card: {
    title: '기기 내 Embedding 모델',
    intro:
      '메모리 검색은 기본적으로 이 컴퓨터에서 Embedding을 계산합니다. 텍스트는 외부로 나가지 않고 API 키도 필요 없습니다. 모델은 자동으로 내려받지 않습니다 — 여기서 "다운로드"를 눌러 주세요(기본 모델 약 129MB, 완료되면 자동으로 적용됩니다). 내려받지 않아도 정상적으로 쓸 수 있으며, 다만 메모리 검색이 키워드 전문 일치만 사용하고 의미 기반 회상은 하지 않습니다.',
    loadFailed: '기기 내 Embedding 상태를 읽지 못했습니다',
    state: {
      remote: '외부 엔드포인트 사용 중',
      notDownloaded: '모델 미다운로드',
      downloading: '다운로드 중',
      downloadFailed: '다운로드 실패',
      failed: '사용 불가',
      ready: '준비됨',
    },
    downloadDefault: (mb) => `기본 모델 다운로드(약 ${mb}MB)`,
    downloadSelected: (mb) => `선택한 모델 다운로드(약 ${mb}MB)`,
    retryDownload: '다운로드 다시 시도',
    skipHint: '내려받지 않아도 사용할 수 있습니다: 메모리 검색은 키워드 전문 일치만 사용합니다.',
    remoteNote: '현재 Embedding 방식은 외부 엔드포인트입니다. 메모리 텍스트가 해당 엔드포인트로 전송되어 벡터화됩니다. 기기 내로 되돌리려면 위의 "임베딩 방식"에서 "local"을 선택하세요. 기기 내 모델은 여기서 미리 내려받거나 삭제할 수 있습니다.',
    downloadStarted: '다운로드를 시작했습니다. 완료되면 자동으로 적용됩니다',
    removed: '모델을 삭제했습니다',
    models: '모델',
    inUse: '사용 중',
    selected: '선택됨',
    installed: '다운로드됨',
    notInstalled: '미다운로드',
    size: (mb) => `${mb}MB`,
    dim: (n) => `${n}차원`,
    resident: (mb) => `로드 후 약 ${mb}MB 상주`,
    download: '다운로드',
    redownload: '다시 다운로드',
    remove: '삭제',
    removeConfirm: (label) => `"${label}"을(를) 삭제할까요? 의미 기반 회상에 다시 쓰려면 다시 내려받아야 하며, 삭제 후 메모리 검색은 키워드 전문 일치로 돌아갑니다.`,
    retry: '다시 시도',
    progress: (receivedMb, totalMb, speedMb, source) => `${receivedMb}/${totalMb}MB${speedMb !== '' ? ` · ${speedMb}MB/s` : ''}${source !== '' ? ` · ${source}` : ''}`,
    verifying: '다운로드 완료, SHA256 검증 중…',
    failed: (error) => `다운로드 실패: ${error}`,
    engine: {
      title: '벡터 엔진: ',
      idle: '로드되지 않음(메모리를 쓰지 않음, 모델이 갖춰지면 첫 검색 때 자동으로 로드)',
      loading: '로드 중…',
      ready: '로드됨',
      failed: (detail) => `사용 불가: ${detail}`,
      loadMs: (ms) => `로드 ${ms}ms`,
      lastEmbed: (ms) => `최근 벡터화 ${ms}ms`,
    },
    vector: {
      on: '의미 기반 회상이 켜져 있습니다: 메모리 검색 = 키워드 전문 일치 + 벡터 유사도 융합.',
      off: '현재는 키워드 전문 일치만 사용합니다(벡터 회상 없음).',
    },
    dir: '모델 폴더: ',
    source: '모델은 공개 소스(Hugging Face 미러인 hf-mirror 또는 huggingface.co)에서 직접 내려받아 SHA256을 검증하며, 설치 패키지에는 포함되지 않습니다.',
  },
  modelNames: {
    'multilingual-e5-small': 'multilingual-e5-small int8(기본)',
    'multilingual-e5-large': 'multilingual-e5-large q8',
  },
};
