/** "pageSettings" surface (must mirror zh-CN/pageSettings.ts). */
import type { pageSettings as zh } from '../zh-CN/pageSettings';
import type { Shape } from '../zh-CN';

export const pageSettings: Shape<typeof zh> = {
  button: '設定',
  buttonHint: (title: string) => `「${title}」を開く`,
  close: '設定を閉じる',
  empty: 'このページで調整できる項目はまだありません：対応する設定パネルが設定レジストリにありません（プラグインが無効、またはサーバーが古いバージョンです）。',
  registry: '設定レジストリ',
  where: {
    memoryNamespace: 'このページの「設定」› メモリセンター › メモリ名前空間',
    memoryCenter: 'このページの「設定」› メモリセンター',
    perception: 'このページの「設定」›「ウェイクワードと顔検出」',
  },
  pages: {
    memory: {
      title: 'メモリの設定',
      description: 'メモリセンター（名前空間、長期記憶の注入件数と token 予算、L2 の抽出）と、フォアグラウンドセッションメモリの圧縮周期・上限。変更は即保存・即反映されます。',
    },
    automation: {
      title: '自動化の設定',
      description: 'ウェイクワードと顔検出のオン／オフ・しきい値・ヒステリシス、ルールゲートの入力フィルターのしきい値と自動トリガー動作のパラメーター。変更は即保存・即反映されます。',
    },
    capabilities: {
      title: '機能の設定',
      description: '組み込みツールのサービス設定（検索プロバイダーとキー、read_web のタイムアウトなど）、サブエージェントの既定プロファイル・プロファイル上書き・同時実行上限、ホット登録ツールの審査方式。ツールごとのスイッチは各タブにあります。ブラウザ読書コンパニオンは「設定 › ブラウザ読書コンパニオン」にあります。',
    },
    canvas: {
      title: 'キャンバスの設定',
      description: 'バックグラウンドモデルが作るキャンバスのルール：カスタムコードを許可するか、コードサイズとセッションあたりのキャンバス数の上限、キャンバスのイベントをバックグラウンドへ戻すか。テンプレートはこのページで管理します。',
    },
  },
  notes: {
    brainTools: 'ツールごとのスイッチはこのページの「バックグラウンドツール」タブにあります。ここにはサービス設定だけを置いています。',
    agentRunner: '各プロファイルのローカル検出・実行モード・有効化はこのページの「サブエージェント」タブで切り替えます。ここは既定プロファイル、プロファイル上書きの生 JSON、同時実行上限です。',
    toolRegistry: '審査待ちのホット登録ツールは、このページの「ホット登録」タブで承認または却下します。',
  },
};
