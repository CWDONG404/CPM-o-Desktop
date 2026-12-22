/** 「embedding」画面の文言（zh-CN/embedding.ts と同じ構造）：設定 › 検索 / セットアップ Embedding ステップ下の端末内 Embedding モデルカード。 */
import type { embedding as zh } from '../zh-CN/embedding';
import type { Shape } from '../zh-CN';

export const embedding: Shape<typeof zh> = {
  card: {
    title: '端末内の Embedding モデル',
    intro:
      'メモリ検索はデフォルトでこのコンピューター上で Embedding を計算します。テキストは外に出ず、API キーも不要です。モデルは自動ではダウンロードされません——ここで「ダウンロード」を押してください（デフォルト版は約 129MB、完了すると自動で有効になります）。ダウンロードしなくても問題なく使えますが、メモリ検索はキーワードの全文一致のみとなり、意味による呼び出しは行われません。',
    loadFailed: '端末内 Embedding の状態を読み取れませんでした',
    state: {
      remote: '外部エンドポイントを使用中',
      notDownloaded: 'モデル未ダウンロード',
      downloading: 'ダウンロード中',
      downloadFailed: 'ダウンロード失敗',
      failed: '利用不可',
      ready: '準備完了',
    },
    downloadDefault: (mb) => `デフォルトモデルをダウンロード（約 ${mb}MB）`,
    downloadSelected: (mb) => `選択中のモデルをダウンロード（約 ${mb}MB）`,
    retryDownload: 'ダウンロードを再試行',
    skipHint: 'ダウンロードしなくても使えます：メモリ検索はキーワードの全文一致のみになります。',
    remoteNote: '現在の Embedding 方式は外部エンドポイントです。メモリのテキストはそのエンドポイントに送られてベクトル化されます。端末内に戻すには上の「Embedding 方式」で「local」を選んでください。端末内モデルはここで事前にダウンロードしたり削除したりできます。',
    downloadStarted: 'ダウンロードを開始しました。完了すると自動で有効になります',
    removed: 'モデルを削除しました',
    models: 'モデル',
    inUse: '使用中',
    selected: '選択中',
    installed: 'ダウンロード済み',
    notInstalled: '未ダウンロード',
    size: (mb) => `${mb}MB`,
    dim: (n) => `${n} 次元`,
    resident: (mb) => `読み込み後は約 ${mb}MB を常駐`,
    download: 'ダウンロード',
    redownload: '再ダウンロード',
    remove: '削除',
    removeConfirm: (label) => `「${label}」を削除しますか？意味による呼び出しに再び使うには再ダウンロードが必要で、削除後のメモリ検索はキーワードの全文一致に戻ります。`,
    retry: '再試行',
    progress: (receivedMb, totalMb, speedMb, source) => `${receivedMb}/${totalMb}MB${speedMb !== '' ? ` · ${speedMb}MB/s` : ''}${source !== '' ? ` · ${source}` : ''}`,
    verifying: 'ダウンロード完了、SHA256 を検証中…',
    failed: (error) => `ダウンロードに失敗しました：${error}`,
    engine: {
      title: 'ベクトルエンジン：',
      idle: '未読み込み（メモリを使いません。モデルが揃うと最初の検索時に自動で読み込みます）',
      loading: '読み込み中…',
      ready: '読み込み済み',
      failed: (detail) => `利用不可：${detail}`,
      loadMs: (ms) => `読み込み ${ms}ms`,
      lastEmbed: (ms) => `直近のベクトル化 ${ms}ms`,
    },
    vector: {
      on: '意味による呼び出しが有効です：メモリ検索 = キーワード全文一致 + ベクトル類似度の融合。',
      off: '現在はキーワードの全文一致のみです（ベクトルによる呼び出しなし）。',
    },
    dir: 'モデルフォルダー：',
    source: 'モデルは公開ソース（Hugging Face ミラーの hf-mirror、または huggingface.co）から直接ダウンロードし、SHA256 を検証します。インストーラーには同梱されません。',
  },
  modelNames: {
    'multilingual-e5-small': 'multilingual-e5-small int8（デフォルト）',
    'multilingual-e5-large': 'multilingual-e5-large q8',
  },
};
