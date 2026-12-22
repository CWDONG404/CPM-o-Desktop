/** 「desktop」面の文言（zh-CN/desktop.ts と同じ構造）：デスクトップクライアントの操作の OS ごとの表記と失敗理由、画面共有の案内。 */
import type { desktop as zh } from '../zh-CN/desktop';
import type { Shape } from '../zh-CN';

export const desktop: Shape<typeof zh> = {
  reveal: {
    mac: 'Finder で表示',
    windows: 'エクスプローラーで表示',
    linux: 'ファイルマネージャーで開く',
  },
  revealFailed: (reason) => `場所を開けませんでした：${reason}`,
  openLinkFailed: (reason) => `リンクをブラウザで開けませんでした：${reason}`,
  errors: {
    platform_unsupported: 'このシステムではこの操作を利用できません',
    opener_unavailable: '開くためのプログラムがシステムに見つかりません（Linux では xdg-open が必要です。通常は xdg-utils に含まれます）',
    opener_failed: 'システムが開く操作を完了できませんでした',
  },
  screenShare: {
    mac: '画面共有を開始できませんでした：macOS 15 より前ではデスクトップクライアント内の画面共有に対応していません。「設定 › 情報とアップデート」で「ブラウザで開く」をクリックしてから共有してください。',
    windows: '画面共有を開始できませんでした：システムがデスクトップクライアントの画面共有を許可しませんでした。「設定 › 情報とアップデート」で「ブラウザで開く」をクリックしてから共有できます。',
    linux: '画面共有を開始できませんでした：Linux ではデスクトップクライアント内の画面共有に対応していません。「設定 › 情報とアップデート」で「ブラウザで開く」をクリックしてから共有してください。',
    browser: 'このブラウザは画面共有に対応していません。最新の Chrome / Edge / Safari をお使いください。',
  },
};
