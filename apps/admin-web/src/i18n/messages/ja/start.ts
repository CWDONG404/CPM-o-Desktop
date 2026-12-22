/** 「start」面の文案（構造は zh-CN/start.ts と一致させる）。 */
import type { start as zh } from '../zh-CN/start';
import type { Shape } from '../zh-CN';

export const start: Shape<typeof zh> = {
  greeting: {
    night: '夜も遅くなりました。',
    morning: 'おはようございます。',
    afternoon: 'こんにちは。',
    evening: 'こんばんは。',
  },
  brief: {
    lastTime: (brief: string): string => `前回の話題：${brief}`,
    firstMeeting: 'これが初めての出会いです。何か話しかけてみてください。少しずつあなたのことを覚えていきます。',
    seeMemory: '何を覚えているか見る',
  },
  backgroundRecap: {
    lead: (done: number, failed: number, afterSession = true): string => {
      const since = afterSession ? '前回のセッション終了後、' : '';
      return done > 0 && failed > 0
        ? `${since}バックグラウンドタスクが ${done} 件完了し、${failed} 件は完了できませんでした`
        : done > 0
          ? `${since}バックグラウンドタスクが ${done} 件完了しました`
          : `${since}バックグラウンドタスクが ${failed} 件完了できませんでした`;
    },
    list: (items: string[], more: number): string => `：${items.join('；')}${more > 0 ? ` ほか ${more} 件` : ''}。`,
    view: '見てみる',
    dismiss: '今後は表示しない',
  },
  mic: {
    startTalking: '話し始める',
    connecting: '接続しています…',
    sharedMemory: '共有メモリ',
  },
  pet: {
    label: 'デスクトップマスコット',
    tooltip: {
      on: 'マスコット：オン（クリックでオフ）',
      off: 'マスコット：オフ（クリックでオン）',
      hidden: 'マスコット：一時的に非表示（クリックで表示）',
    },
    state: {
      on: 'マスコット：オン',
      off: 'マスコット：オフ',
      hidden: 'マスコット：一時的に非表示',
    },
    toggleFailed: (reason: string): string => `マスコットを切り替えられませんでした：${reason}`,
  },
  summary: {
    thisSession: (parts: string): string => `今回のセッション：${parts}`,
    showOptions: 'セッションのオプション',
    hideOptions: 'オプションを閉じる',
  },
  group: {
    label: '新しいセッションのグループ',
    defaultGroup: 'デフォルトグループ',
  },
  channels: {
    text: 'テキスト',
    voice: '音声',
    video: 'ビデオ',
    toolCalls: 'ツール呼び出し',
    tripleComingSoon: 'テキスト+音声+ビデオは近日対応予定',
    voiceWith: (model: string): string => `音声（${model}）`,
    videoUnsupported: 'GPT-Live はビデオに対応していません',
    toolCallsGptLive: 'GPT-Live はフォアグラウンドでツールを直接呼びません。調べもの・操作はこれまでどおりバックグラウンドに任せます',
  },
  request: {
    label: 'このセッションのリクエスト',
    hint: '· ビデオをオンにすると mode=video、ツール呼び出しをオフにすると通常のデュプレックスになり「バックグラウンドに任せる」は使えません',
    tooltip: 'mode：このセッションの入力モダリティ。audio = 音声のみ、video = 音声 + 映像。fc：function calling。前面の音声モデルがツールを呼び出せるか（「バックグラウンドに任せる」を含む）。',
  },
  options: {
    videoSource: 'ビデオソース',
    camera: 'カメラ',
    screenShare: '画面共有',
    screenWithCamera: '画面 + カメラ',
    memorySpace: 'メモリスペース',
    sharedMemory: '共有メモリ',
    sharedMemoryEmpty: '共有メモリ · まだなし',
    sharedMemoryWithCount: (n: number): string => `共有メモリ · ${n} 件`,
    sharedMemoryAtLeast: (n: number): string => `共有メモリ · ${n}+ 件`,
    separateSpace: (name: string): string => `個別スペース · ${name}`,
    newSpacePlaceholder: '新しい個別スペース名（例：test）',
    useIt: 'これを使う',
    permission: '権限',
    permissionGlobal: '全体',
    permissionGlobalHint: 'ここを変えると 設定 › 権限とセキュリティ を変えたのと同じで、すべてのセッションとバックグラウンドタスクに適用されます',
    promptLanguage: '言語',
    promptLanguageAuto: (label: string): string => `UI の言語に従う（${label}）`,
    promptLanguageCustom: (label: string, tag: string): string => `${label} · ${tag}`,
    promptLanguageHint: 'このセッションのシステムプロンプトの言語（各言語のプロンプトは 設定 › システムプロンプト で編集）',
    muteOnConnect: '接続後はミュートで開始',
    shareFullText: '全文テキストをバックグラウンドタスクに渡す',
  },
  running: {
    title: 'バックグラウンドで実行中',
    count: (n: number): string => `${n} 件`,
    startedAtStep: (clock: string, step: number): string => `${clock} 開始 · ステップ ${step}`,
  },
};
