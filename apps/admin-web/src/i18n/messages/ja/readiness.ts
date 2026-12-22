/** "readiness" surface (must mirror zh-CN/readiness.ts). */
import type { readiness as zh } from '../zh-CN/readiness';
import type { Shape } from '../zh-CN';

export const readiness: Shape<typeof zh> = {
  title: '準備状況',
  refresh: '再チェック',
  close: '閉じる',
  cadence: '30 秒ごとに自動チェック',
  summary: {
    checking: 'チェック中…',
    unavailable: 'ヘルスチェックを利用できません',
    unavailableHint: '/health/precheck に接続できません。サーバーが動いているか確認してから「再チェック」を押してください。',
    ready: 'すべて準備完了、開始できます',
    pending: (n) => `開始できます（要対応 ${n} 件）`,
    blocked: (n) => `開始まであと ${n} 件`,
    blockedNames: (names) => `${names.join('、')} が未準備`,
    counts: (ok, total) => `${ok}/${total} 件正常`,
  },
  goHandle: '対応する',
  link: {
    title: '音声リンク',
    line: (state) => `現在の接続：${state}`,
    lineWithReason: (state, reason) => `現在の接続：${state}（${reason}）`,
    idle: '待機中',
    unknown: '不明',
  },
  entry: {
    open: 'クリックで準備状況を開く',
  },
  footer: {
    rerunGuide: 'セットアップガイドをもう一度実行',
    rerunGuideHint: '最初からやり直します：音声モデルを選び、エンドポイントを入力し、試しに話してみます。',
  },
};
