/** "artifacts" 화면 문구 (zh-CN/artifacts.ts 와 구조가 같아야 함): 산출물 화면. */
import type { artifacts as zh } from '../zh-CN/artifacts';
import type { Shape } from '../zh-CN';

export const artifacts: Shape<typeof zh> = {
  description: '백그라운드가 만들어 낸 것과 찍어 둔 사진: 아티팩트, 노트, 명령 출력, 사진을 날짜별로',
  searchPlaceholder: '전문 + 의미 검색',
  all: (n: number): string => `전체 ${n}`,
  empty: '아직 산출물이 없어요 — 대화에서 뭔가 맡겨 보세요.',
  emptyFiltered: '조건에 맞는 산출물이 없어요.',
  taskRef: (id: string): string => `작업 ${id}`,
  runNotExited: '[정상 종료되지 않음]',
  resizeHandle: '끌어서 상세 패널 너비 조절',
  closeDetail: '상세 닫기',
  loadingBody: '전문을 가져오는 중…',
  bodyUnavailable: '(전문을 가져올 수 없어요: 정리되었거나 현재 메모리 공간에 없을 수 있어요. 지금 보이는 건 미리보기예요)',
};
