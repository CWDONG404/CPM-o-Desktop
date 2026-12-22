/** 「ネイティブレシピを取得」ダイアログの文言（zh-CN/o5-recipe.ts と同じ構造）。 */
import type { o5Recipe as zh } from '../zh-CN/o5-recipe';
import type { Shape } from '../zh-CN';

const checkAddress = (kind: string): string =>
  'アドレスがレシピカタログの JSON ファイル（{"version":1,"recipes":[…]} の形）を指しているか確認してください';
/** 読めないときの行き先：アプリ同梱のカタログ（core の builtin ソース）は常にあるので、唯一確実に案内できる先。 */
const BUILTIN_FALLBACK = '「同梱のサンプルレシピ」に切り替えて、アプリ同梱の一式から始めてください';
const network = (kind: string): string =>
  kind === 'deployment'
      ? `まず「接続テスト」でデプロイが稼働中でアドレスが正しいか確認してください（社内デプロイは VPN が必要）。接続できても取得できない場合は${BUILTIN_FALLBACK}`
      : 'アドレスとネットワークを確認してから再試行してください（社内アドレスには社内ネットワークか VPN が必要です）';

export const o5Recipe: Shape<typeof zh> = {
  button: 'ネイティブレシピを取得',
  modalTitle: 'ネイティブレシピを取得',
  intro: 'ソースを選び、次にレシピを選びます。新旧の値を確認し、書き込むグループにチェックを入れてください。書き込み後は「履歴」から元に戻せます。',
  sourceLabel: 'レシピのソース',
  recipeLabel: 'レシピ',
  sourceTypes: { url: 'URL', deployment: 'デプロイ', builtin: '同梱' },
  builtinSources: { deployment: '音声モデルのデプロイ自己申告', 'custom-url': 'カスタム URL（JSON）', builtin: '同梱のサンプルレシピ' },
  noSources: '有効なレシピのソースがありません。音声モデルの詳細設定「ネイティブレシピのソース」で少なくとも 1 つ有効にしてください。',
  loadingSources: 'レシピのソースを読み込み中…',
  urlLabel: 'カタログのアドレス',
  urlPlaceholder: 'https://…/catalog.json',
  useSuggested: 'ホームページのカタログを使う',
  pull: '取得',
  repull: '再取得',
  pulling: '取得中…',
  defaultTag: '既定',
  location: (where: string): string => `取得元：${where}`,
  skippedEntries: (n: number): string => `カタログ内の ${n} 件をスキップしました`,
  notes: '備考',
  groups: { o5: 'MiniCPM-o 5.5 レシピ', prompts: 'プロンプト', router: 'ルーター', other: '書き込み範囲外' },
  groupHints: {
    o5: 'シェルテキスト、参照音声、checkpoint、unit ポリシー、機能スイッチ',
    prompts: 'フロントのタスクプロンプト、委任ルール、バックグラウンドのシステムプロンプト',
    router: '委任ルーター（任意、既定ではチェックなし）。判定エンドポイントがタスクモデルと同じオリジンのときだけタスクモデルのキーを使います。異なる場合は「委任ルーター」で判定モデルの API キーを別途入力してください。未入力ならルールで判定します',
    other: 'レシピはこれらの項目を書き込めません。確認用に表示しています',
  },
  groupCounts: (write: number, total: number): string => (write > 0 ? `${write} 件を書き込み / 全 ${total} 件` : `書き込み不要 / 全 ${total} 件`),
  columns: { field: '項目', current: '現在の値', next: 'レシピの値', status: '処理' },
  status: { write: '書き込む', same: '変更なし', 'locked-file': '設定ファイルで固定', rejected: '書き込み拒否' },
  rejectReasons: {
    'bad-path': 'キーが「名前空間.キー」の形式ではありません',
    'out-of-scope': 'レシピが書き込めるのは MiniCPM-o 5.5 レシピ / プロンプト / ルーターの 3 グループだけです',
    'unknown-key': 'このバージョンにはこの設定項目がありません（CPM-o Desktop の更新が必要かもしれません）',
    'not-allowed': 'エンドポイント・認証情報・ソース設定はレシピから書き込めません',
    secret: 'レシピに秘密情報を含めることはできません',
    locked: '学習で固定された項目のため読み取り専用です',
    invalid: '値が不正です',
  },
  lockedFile: (file: string): string => `設定ファイル ${file} が提供しています（設定ファイルがこの画面より優先）。上書きしません`,
  emptyValue: '（空）',
  expand: '展開',
  collapse: '折りたたむ',
  previewOnly: 'プレビューのみ：グループにチェックを入れて「書き込む」を押すまで設定は変わりません',
  preferIntro: (label: string, dialect: string): string => `「${label}」（${dialect}）に合う推奨レシピを事前選択しました。ドロップダウンで変更できます`,
  preferNoMatch: (dialect: string): string => `このソースには ${dialect} プロトコルのレシピがありません。ドロップダウンは他のプロトコルのものなので、書き込む前に確認してください`,
  rememberToEntry: (label: string): string => `「${label}」にも記録：今後「使う」とシェル、参照音声、unit policy などのレシピ項目が自動で復元されます`,
  confirm: (n: number): string => (n > 0 ? `書き込む（${n} 件）` : '書き込む項目がありません'),
  applied: (summary: string): string => `書き込みました：${summary}（「履歴」から元に戻せます）`,
  appliedPart: (label: string, version: number): string => `${label} v${version}`,
  refreshedAfterChange: 'プレビュー後にレシピが更新されたため再取得しました。新しいプレビューを確認してから書き込んでください',
  failureTitle: (source: string, step: string): string => `「${source}」の${step}に失敗しました`,
  nextStep: (text: string): string => `次の手順：${text}`,
  technicalDetail: (text: string): string => `技術的な詳細：${text}`,
  steps: { prepare: '事前チェック', connect: 'ソースへの接続', read: 'レシピの読み込み', validate: 'レシピの検証', apply: '設定の書き込み' },
  failures: {
    'source-unknown': (): string => 'このレシピソースは現在使えません（無効化・削除された、またはこのマシンに読み取り用のアダプターがない可能性があります）',
    'missing-url': (): string => 'カタログのアドレスがまだ入力されていません',
    'missing-endpoint': (): string => '「モデルのエンドポイント」が空のため、取得先のデプロイがわかりません',
    'invalid-config': (p): string =>
      p.kind === 'url' ? `カタログのアドレスが不正です：${p.url}（http / https のみ）` : p.kind === 'deployment' ? `モデルのエンドポイントが正しいアドレスではありません：${p.endpoint}` : 'このソースの設定が不完全か不正です',
    unreachable: (p): string =>
      p.kind === 'deployment' ? `デプロイ（${p.host}）に接続できません` : `${p.host} に接続できません`,
    timeout: (p): string =>
      `${p.host} が ${p.seconds} 秒以内に応答しません`,
    tls: (p): string => `${p.host} の証明書の検証に失敗しました`,
    auth: (): string => 'このアドレスはログインが必要です（HTTP 401）',
    forbidden: (): string => 'このアドレスはアクセスを拒否しました（HTTP 403）',
    'not-open': (p): string => `このレシピカタログ（${p.target}）はまだキーなしの読み取りに公開されていません`,
    'not-found': (): string => 'このアドレスにファイルがありません（HTTP 404）',
    'http-status': (p): string => `${p.host} が HTTP ${p.status} を返しました`,
    'too-large': (p): string => `応答が大きすぎます（${p.megabytes} MB 超）。レシピカタログではないようです`,
    'not-json': (): string => '応答が JSON ではありません（ログインページやエラーページの可能性）',
    'bad-response': (): string => 'カタログ JSON の構造が正しくありません',
    empty: (): string => 'カタログにレシピがありません',
    'invalid-catalog': (): string => 'レシピカタログの形式が正しくありません',
    'no-native-recipe': (p): string =>
      `デプロイがネイティブレシピのインターフェースを提供していません（agent_tools_v2 ${p.status !== '' ? `が HTTP ${p.status} を返しました` : 'を読めません'}）`,
    'recipe-not-found': (): string => 'このレシピはソースにもうありません',
    changed: (): string => 'プレビュー後にレシピが更新されました',
    'nothing-to-write': (): string => 'チェックしたグループに書き込む項目がありません',
    'write-failed': (): string => '設定の書き込み中にエラーが発生しました',
  },
  nextSteps: {
    'source-unknown': (): string => '別のソースを選んでください。このマシンでは扱えない種類のソースなら、一覧でこの項目をオフにできます',
    // 推荐目录地址为空（本发行没有在线目录）时不拼那半句括号，改指随包内置目录
    'missing-url': (p): string =>
      p.suggestedUrl !== ''
        ? `レシピカタログ JSON のアドレスを入力して取得してください（社内ネットワークならホームページのカタログ ${p.suggestedUrl} が使えます）`
        : `レシピカタログ JSON のアドレスを入力して取得してください。アドレスの当てがなければ${BUILTIN_FALLBACK}`,
    'missing-endpoint': (): string => `まずこの画面で「モデルのエンドポイント」を入力するか、${BUILTIN_FALLBACK}`,
    'invalid-config': (p): string =>
      p.kind === 'url' ? 'アドレスのつづりを確認してください（https:// または http:// で始まります）' : p.kind === 'deployment' ? 'まずこの画面の「モデルのエンドポイント」を修正してください' : '音声モデルの詳細設定「ネイティブレシピのソース」でこの項目を修正してください',
    unreachable: (p): string => network(p.kind),
    timeout: (p): string => network(p.kind),
    tls: (p): string =>
      p.kind === 'deployment'
        ? `${p.selfSigned ? 'これは自己署名証明書です' : '自己署名または社内 CA の証明書です'}：「設定 › モデルとエンドポイント › 音声モデル（前面）」でこのエンドポイントを編集し、「TLS 証明書検証をスキップ」にチェックして「保存して使う」を押すか、セクションの「詳細設定」にある同名のスイッチをオンにしてください。検証を続けるなら起動時に NODE_EXTRA_CA_CERTS=<CA 証明書のパス> を指定します。直したらもう一度取得してください`
        : 'PC の時刻と社内ルート証明書を確認してください。社内の自己署名証明書なら NODE_EXTRA_CA_CERTS を指定して起動してください',
    auth: (): string => 'ログイン不要のカタログアドレスを使ってください',
    forbidden: (): string => '公開で読めるカタログアドレスを使ってください',
    'not-open': (): string =>
      'このカタログのメンテナーにキーなしの読み取りを公開してもらってください。または「カスタム URL（JSON）」を選んでください',
    'not-found': (): string => `つづりを確認してください。または${BUILTIN_FALLBACK}`,
    'http-status': (): string => 'アドレスを確認し、時間をおいて再試行してください',
    'too-large': (p): string => checkAddress(p.kind),
    'not-json': (p): string => checkAddress(p.kind),
    'bad-response': (p): string => checkAddress(p.kind),
    empty: (): string => 'カタログのメンテナーにレシピを追加してもらってください',
    'invalid-catalog': (): string => 'カタログのメンテナーにレシピカタログの形式で修正してもらってください',
    'no-native-recipe': (): string =>
      `${BUILTIN_FALLBACK}。またはモデル側にこのデプロイのレシピ（TTS プロンプト音声のパス、システム参照音声のパス、System Segments、Checkpoint Profile ID、FC Unit Policy）を問い合わせてください`,
    'recipe-not-found': (): string => '再取得し、新しいプレビューを確認してから書き込んでください',
    changed: (): string => '再取得し、新しいプレビューを確認してから書き込んでください',
    'nothing-to-write': (): string => '別のグループにチェックを入れてください。またはこのレシピはすでに使われています',
    'write-failed': (): string => 'エラー内容をメンテナーに送ってください。書き込み済みの分は設定画面の「履歴」から元に戻せます',
  },
  deployment: {
    title: 'デプロイの自己申告（確認用のみ、書き込みません）',
    taskPrompt: 'デプロイ既定のタスクプロンプト',
    toolSurface: 'ツール構成：',
    notReported: '（申告なし）',
    delegation: '委任分布の推定（ツール構成から。提案のみ）',
    fcBoard: 'fc_board の自己申告（FC profile と unit 予算）',
    v4Info: 'v4 デプロイの /v1/info 自己申告（そのまま）',
  },
};
