/** 「tasks」面の文言（zh-CN/tasks.ts と同構造）：タスク画面とタスクのグループ分け。 */
import type { tasks as zh } from '../zh-CN/tasks';
import type { Shape } from '../zh-CN';

export const tasks: Shape<typeof zh> = {
  description: 'バックグラウンドがこなした仕事。セッションごとにまとめています',
  listTitle: 'タスク一覧',
  tabs: {
    background: 'バックグラウンド',
    todo: 'やること',
    cron: '定期実行',
  },
  filters: {
    bySession: 'セッション別',
    active: (n: number): string => (n > 0 ? `進行中 ${n}` : '進行中'),
    failed: (n: number): string => (n > 0 ? `失敗 ${n}` : '失敗'),
    activeHint: '進行中のタスクは一覧から外れません（メモリから落ちない）。この件数は全件です',
    failedHintAll: '最も古いタスクまで読み込み済みなので、この件数は全件です',
    failedHintPartial: '読み込み済みのタスクだけを数えています。もっと古い失敗は一覧下部の「古いタスクを読み込む」から',
  },
  row: {
    pendingSends: (n: number): string => `追加 ${n}`,
    openPipes: (n: number): string => `パイプ ${n}`,
    ago: (seconds: number): string => `（${seconds}秒前）`,
  },
  group: {
    currentTag: '現在のセッション',
    continuingTag: 'セッション終了 · バックグラウンド継続',
    backToSession: 'セッションに戻る',
    replay: '振り返り',
    sessionFallback: (id: string): string => `セッション ${id}`,
    continued: '終了時に「バックグラウンドで続ける」を選択',
    doneAfterEnd: (n: number): string => `セッション終了後にさらに ${n} 件完了`,
    cron: {
      title: '定期実行タスク',
      meta: '時刻になると自動で開始 · どの音声セッションにも属しません',
    },
    orphan: {
      title: '自動化 / 外部 API',
      meta: 'どの音声セッションにも属しません',
    },
  },
  empty: {
    active: 'いま動いているタスクはありません。',
    failedAll: '失敗したタスクはありません。',
    failedLoaded: '読み込み済みのタスクに失敗はありません。',
    none: 'バックグラウンドのタスクはまだありません。会話で少し重めの仕事を頼むと、ここに並びます。',
  },
  attention: {
    title: '確認してほしいこと',
    failed: (reason: string): string => `は完了しませんでした：${reason}`,
    unknownReason: '原因不明',
  },
  ledger: {
    loaded: (n: number): string => `${n} 件読み込み済み`,
    total: (n: number): string => `全 ${n} 件`,
    hint: '一覧にはまずメモリ上のタスクが出ます：進行中のもの、開いているセッションのもの、それに会話から始まったタスクと、定期実行 / ルール / 外部 API から始まったタスクの直近 200 件ずつ（サブタスクは親に従い、最終活動時刻順。再起動直後は直近 200 行）。それより古いものはローカル DB（brain_tasks）にあり、一覧下部の「古いタスクを読み込む」で取り出せます。件数は読み込み済みのトップレベルのタスクのみ。サブタスクは親の下に折りたたまれます',
  },
  earlier: {
    button: '古いタスクを読み込む',
    loading: 'さかのぼって検索中…',
    noneNew: '今回は新しく見つかりませんでした。もう一度押すとさらにさかのぼります',
    added: (n: number): string => `古いタスクを ${n} 件見つけ、上のグループに追加しました`,
    addedWithFailed: (n: number, failed: number): string => `古いタスクを ${n} 件（うち失敗 ${failed} 件）見つけ、上のグループに追加しました`,
    pending: 'もっと古いタスクはローカル DB にあります',
    exhausted: '最も古いタスクまで読み込みました。この一覧が全件です',
    scopeNote: 'グループ分け・絞り込み・件数は読み込み済みの分だけが対象です',
    note: (lead: string, tail: string): string => `${lead}。${tail}`,
    loadFailed: (reason: string): string => `古いタスクを読み込めませんでした：${reason}`,
  },
};
