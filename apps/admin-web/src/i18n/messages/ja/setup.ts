/** 「setup」面の文案（構造は zh-CN/setup.ts と一致させる）：準備チェックリスト（スタートページ / 設定 › クイックスタート / ガイド完了ページ共用）。 */
import type { setup as zh } from '../zh-CN/setup';
import type { Shape } from '../zh-CN';

export const setup: Shape<typeof zh> = {
  essentials: {
    o5Adapter: { title: '音声モデル（MiniCPM-o 5.5）', why: '音声セッションの会話モデルです。これがないと会話を始められません' },
    brain: { title: 'タスクモデル', why: '「バックグラウンドに任せる」タスクを推論し、ツールを呼び出して結論を出します' },
    asr: { title: '音声文字起こし（ASR）', why: '話した内容をテキストに変換し、セッション記録を検索・振り返りできるようにします' },
    embedding: { title: 'Embedding（メモリ検索）', why: '長期メモリを意味で呼び出します。端末内モデルはワンクリックでのダウンロードが必要で、ないとキーワードの全文一致だけになります' },
    perceptionKws: { title: 'ウェイクワード', why: 'マスコットの「名前を呼んで会話を始める」に使います。設定 › デスクトップマスコットでオンにすると（既定はオフ）、名前を呼ぶだけで会話を始められます' },
    executor: { title: 'サブエージェント（CLI エージェント）', why: 'バックグラウンドが重い作業を Claude Code・Codex などのコマンドラインエージェントに任せます。質問や承認依頼はあなたに届きます' },
    promptFreshness: { title: 'プロンプトが古くなっている可能性', why: '保存されたプロンプトに過去のセッション情報の埋め込み、廃止済みツールへの言及、または古いルールが残っています。既定値に戻すことをおすすめします' },
  },
  o5AdapterGptLive: { title: '音声モデル（GPT-Live）', why: '音声セッションの会話モデル（OpenAI GPT-Live）です。これがないと会話を始められません' },
  state: {
    ready: '準備完了',
    unknown: '不明',
  },
  action: {
    ok: '設定を見る',
    off: '有効にする',
    warn: '設定を開く',
    fail: '設定を開く',
    unknown: '設定を開く',
  },
  detail: {
    missing: '準備チェックがこの項目を返しませんでした（対応するプラグインが読み込まれていません）',
    loading: '準備チェックの結果を読み込んでいます…',
  },
  summary: {
    checking: '準備状況を確認しています…',
    blocked: (missing: string[]): string => `まだ開始できません：${missing.join('、')}が未準備です`,
    ready: (ok: number, total: number): string => `必須項目は準備完了、${ok}/${total} 項目が利用可能です`,
    attention: (names: string[]): string => `開始できます。${names.join('、')}は要対応です`,
  },
  checklist: {
    title: '準備チェックリスト',
    readyCount: (ok: number, total: number): string => `${ok}/${total} 項目が準備完了`,
    runGuide: 'セットアップガイドを実行',
    expand: '展開',
    collapse: '折りたたむ',
  },
  /** Stale-prompt reminder: shared by the checklist row and the settings field notice (reasons come from the structured precheck details). */
  promptFreshness: {
    action: '既定値に戻す',
    fields: {
      brain: { systemPrompt: 'タスクモデルのシステムプロンプト' },
      interaction: { taskPrompt: '音声モデルのタスクプロンプト', delegationContract: '委任ルール', taskPromptEn: '音声モデルのタスクプロンプト（English）', delegationContractEn: '委任ルール（English）' },
    },
    runtimeContext: '過去のセッションのランタイムコンテキスト（session_id / current_time_iso など）が埋め込まれています',
    retiredTools: (tools: string): string => `廃止済みのツール ${tools} に言及しています`,
    legacyRules: {
      'delegate-all-facts': '旧い委任ルール「客観的な事実はすべてバックグラウンドに委任」が残っています（現在は簡単な検索・計算・軽いカードはフォアグラウンドのツールを優先）',
      'cron-for-time': '旧い説明「現在時刻は cron_schedule で取得」が残っています（現在時刻はセッションのランタイムコンテキストに含まれます）',
      'legacy-default': '旧版の既定テキストとまったく同じです（既定値はその後変更されています）',
    },
    fromFile: (line: string): string => `${line}（設定ファイルで指定されています。設定ファイル側で変更してください）`,
    line: (field: string, reasons: string): string => `${field}：${reasons}`,
    listSep: '；',
    reasonSep: '、',
    toolSep: '、',
    notice: (reasons: string): string => `このプロンプトは古くなっている可能性があります：${reasons}。既定値に戻すことをおすすめします（自動では変更しません）。`,
    fileHint: 'この値は設定ファイルで指定されています。設定ファイル側で変更してください（削除すると既定値に戻ります）。',
    restore: '既定値に戻す',
    restoreConfirm: 'このプロンプトを既定値で上書きしますか？現在の内容は「履歴」に残るので元に戻せます。',
    restoreConfirmOk: '戻す',
    restored: '既定値に戻しました',
  },
};
