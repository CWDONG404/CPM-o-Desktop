/** "readiness" surface (must mirror zh-CN/readiness.ts). */
import type { readiness as zh } from '../zh-CN/readiness';
import type { Shape } from '../zh-CN';

export const readiness: Shape<typeof zh> = {
  title: '준비 상태',
  refresh: '다시 점검',
  close: '닫기',
  cadence: '30초마다 자동 점검',
  summary: {
    checking: '점검 중…',
    unavailable: '상태 점검을 사용할 수 없음',
    unavailableHint: '/health/precheck에 연결할 수 없습니다. 서버가 실행 중인지 확인한 뒤 「다시 점검」을 누르세요.',
    ready: '모두 준비됨, 시작할 수 있습니다',
    pending: (n) => `시작할 수 있음 · 처리할 항목 ${n}개`,
    blocked: (n) => `시작하려면 ${n}개 항목이 남았습니다`,
    blockedNames: (names) => `준비 안 됨: ${names.join(', ')}`,
    counts: (ok, total) => `${ok}/${total}개 정상`,
  },
  goHandle: '처리하기',
  link: {
    title: '음성 연결',
    line: (state) => `현재 연결: ${state}`,
    lineWithReason: (state, reason) => `현재 연결: ${state} (${reason})`,
    idle: '대기',
    unknown: '알 수 없음',
  },
  entry: {
    open: '클릭하여 준비 상태 열기',
  },
  footer: {
    rerunGuide: '설치 가이드 다시 실행',
    rerunGuideHint: '처음부터 다시 진행합니다: 음성 모델 선택, 엔드포인트 입력, 시험 발화.',
  },
};
