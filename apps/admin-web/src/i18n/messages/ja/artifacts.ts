/** 「artifacts」面の文言（zh-CN/artifacts.ts と同構造）：成果物画面。 */
import type { artifacts as zh } from '../zh-CN/artifacts';
import type { Shape } from '../zh-CN';

export const artifacts: Shape<typeof zh> = {
  description: 'バックグラウンドが作ったものと撮った写真：アーティファクト、ノート、コマンド出力、写真を日付ごとに',
  searchPlaceholder: '全文 + 意味検索',
  all: (n: number): string => `すべて ${n}`,
  empty: 'まだ成果物はありません。会話で何か頼んでみてください。',
  emptyFiltered: '条件に合う成果物はありません。',
  taskRef: (id: string): string => `タスク ${id}`,
  runNotExited: '[正常終了しませんでした]',
  resizeHandle: 'ドラッグで詳細パネルの幅を調整',
  closeDetail: '詳細を閉じる',
  loadingBody: '全文を取得中…',
  bodyUnavailable: '（全文を取得できません：整理済みか、現在のメモリ空間にない可能性があります。表示しているのはプレビューです）',
};
