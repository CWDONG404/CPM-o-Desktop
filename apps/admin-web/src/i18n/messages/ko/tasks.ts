/** "tasks" 화면 문구 (zh-CN/tasks.ts 와 구조가 같아야 함): 작업 화면과 작업 그룹 묶기. */
import type { tasks as zh } from '../zh-CN/tasks';
import type { Shape } from '../zh-CN';

export const tasks: Shape<typeof zh> = {
  description: '백그라운드가 대신 해준 일을 세션별로 묶었어요',
  listTitle: '작업 목록',
  tabs: {
    background: '백그라운드 작업',
    todo: '할 일',
    cron: '예약',
  },
  filters: {
    bySession: '세션별',
    active: (n: number): string => (n > 0 ? `진행 중 ${n}` : '진행 중'),
    failed: (n: number): string => (n > 0 ? `실패 ${n}` : '실패'),
    activeHint: '진행 중인 작업은 목록에서 빠지지 않아요(메모리에서 내려가지 않음). 이 개수는 전체예요',
    failedHintAll: '가장 오래된 작업까지 불러왔으니 이 개수는 전체예요',
    failedHintPartial: '불러온 작업만 세요. 더 오래된 실패는 목록 아래 「이전 작업 불러오기」로 찾아보세요',
  },
  row: {
    pendingSends: (n: number): string => `추가 ${n}`,
    openPipes: (n: number): string => `파이프 ${n}`,
    ago: (seconds: number): string => ` (${seconds}초 전)`,
  },
  group: {
    currentTag: '현재 세션',
    continuingTag: '세션 종료 · 백그라운드 계속',
    backToSession: '세션으로 돌아가기',
    replay: '다시 보기',
    sessionFallback: (id: string): string => `세션 ${id}`,
    continued: '끝낼 때 「백그라운드에서 마저 하기」를 선택했어요',
    doneAfterEnd: (n: number): string => `세션이 끝난 뒤 ${n}개 더 완료`,
    cron: {
      title: '예약 작업',
      meta: '시간이 되면 자동 시작 · 어떤 음성 세션에도 속하지 않아요',
    },
    orphan: {
      title: '자동화 / 외부 API',
      meta: '어떤 음성 세션에도 속하지 않아요',
    },
  },
  empty: {
    active: '지금 진행 중인 작업이 없어요.',
    failedAll: '실패한 작업이 없어요.',
    failedLoaded: '불러온 작업 중에는 실패가 없어요.',
    none: '아직 백그라운드 작업이 없어요 — 대화에서 좀 묵직한 일을 맡겨 보면 여기에 쌓여요.',
  },
  attention: {
    title: '한번 봐주세요',
    failed: (reason: string): string => `— 끝내지 못했어요: ${reason}`,
    unknownReason: '원인 불명',
  },
  ledger: {
    loaded: (n: number): string => `${n}개 불러옴`,
    total: (n: number): string => `전체 ${n}개`,
    hint: '목록에는 먼저 메모리에 있는 작업이 나와요: 진행 중인 것, 열려 있는 세션의 것, 그리고 대화에서 시작한 작업과 예약 / 규칙 / 외부 API가 시작한 작업 각각 최근 200개(하위 작업은 상위 작업을 따르고, 마지막 활동 시각 기준이에요. 서비스를 막 다시 켰다면 최근 200행). 그보다 오래된 것은 로컬 DB(brain_tasks)에 있고, 목록 아래 「이전 작업 불러오기」로 꺼낼 수 있어요. 개수는 불러온 최상위 작업만 세고, 하위 작업은 상위 작업 아래에 접혀 있어요',
  },
  earlier: {
    button: '이전 작업 불러오기',
    loading: '더 거슬러 찾는 중…',
    noneNew: '이번에는 새로 나온 게 없어요 — 한 번 더 누르면 계속 거슬러 올라가요',
    added: (n: number): string => `이전 작업 ${n}개를 찾아 위 그룹에 넣었어요`,
    addedWithFailed: (n: number, failed: number): string => `이전 작업 ${n}개(그중 실패 ${failed}개)를 찾아 위 그룹에 넣었어요`,
    pending: '더 오래된 작업은 아직 로컬 DB에 있어요',
    exhausted: '가장 오래된 작업까지 불러왔어요. 이 목록이 전부예요',
    scopeNote: '그룹·필터·개수는 불러온 것만 대상으로 해요',
    note: (lead: string, tail: string): string => `${lead}. ${tail}`,
    loadFailed: (reason: string): string => `이전 작업을 불러오지 못했어요: ${reason}`,
  },
};
