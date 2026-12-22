/** 「photos」画面の文言（zh-CN/photos.ts と同じ構造であること）。 */
import type { photos as zh } from '../zh-CN/photos';
import type { Shape } from '../zh-CN';

export const photos: Shape<typeof zh> = {
  kind: '写真',
  takenToast: '撮影しました。「成果物」に保存しました',
  alt: (time: string): string => `${time} に撮影した写真`,
  previewHint: 'クリックで元のサイズを表示',
  missing: 'この写真はもうありません',
  save: '保存',
  saveHint: '「ダウンロード」フォルダに保存',
  savedToast: (file: string): string => `「ダウンロード」に保存しました：${file}`,
  saveFailed: (reason: string): string => `保存できませんでした：${reason}`,
  delete: '削除',
  deleteConfirm: 'この写真を削除しますか？',
  deleteConfirmHint: '画像ファイルも削除され、元に戻せません。',
  deleteOk: '削除',
  deleteCancel: 'キャンセル',
  deletedToast: '写真を削除しました',
  deleteFailed: (reason: string): string => `削除できませんでした：${reason}`,
  artifacts: {
    filter: (n: number): string => `写真 ${n}`,
    title: (time: string): string => `${time} の写真`,
    resolution: '解像度',
    size: 'サイズ',
    takenAt: '撮影日時',
    openSession: 'セッションを開く',
  },
  shutter: {
    countdownLabel: (seconds: number): string => `${seconds} 秒後に撮影`,
  },
};
