/**
 * 自带语音模型预设：MOSS Live（2026-12-22 起对外发行与内部发行同样随包提供）。
 *
 * 起因（10-13 用户 0.2.25 实测，端点级设置的设计说明 §0 / §3）：换一个端点要同时改 WS 地址、协议、
 * TLS、standalone 和一整套配方，手填极易漏——「把这个变成一份配置……在设置前台模型里提供一个小配置」。
 *
 * 取值口径：指 MOSS Live 的 ruiyu 直连实时端点（MOSS_DEFAULT_ENDPOINT = ruiyumaas.com），协议固定 moss-live，
 * Bearer Token 鉴权（voiceProviders 的 needsToken；预设不带 Key，用户在编辑器里粘自己的）。
 * 该服务商不支持配方快照，MiniCPM-o 5.5 专属四项（standalone / 壳 / unit policy / 解码策略）与两个音频留空——
 * 非 MiniCPM-o 5.5 条目保存时 settleEntrySettings 本来就会丢掉它们，这里给空值只是让预设与保存结果一致。
 *
 * 文案原先住在 settings.modelsPanel.presets.items['moss-live']（六语）；随预设走之后，
 * 「装不装这条预设」不再是通用文案包的结构差异。取值一字未改，只改了存放位置（文案随 provider 自带）。
 */
import { MOSS_DEFAULT_ENDPOINT, MOSS_LIVE_DIALECT } from '../../../components/settings/models/voiceProviders';
import { SOURCE_LOCALE, type Locale } from '../../../i18n/locale';
import { registerVoicePreset, type VoicePresetWords } from '../registry';

const WORDS: Record<Locale, VoicePresetWords> = {
  'zh-CN': {
    label: 'MOSS Live',
    action: '一键添加 MOSS Live',
    help: 'MOSS Live 的 ruiyu 直连实时端点 ruiyumaas.com：打开编辑器并填好地址与协议，你再粘上自己的 API Key，点「保存并使用」即可开会话；不会自动改正在用的配置。自建或组内部署的地址请用「新增」手填，或走「拉取原生配方」整套带入',
  },
  en: {
    label: 'MOSS Live',
    action: 'Add MOSS Live',
    help: 'The ruiyu MOSS Live realtime endpoint ruiyumaas.com: opens the editor with the address and the protocol filled in; paste your own API key and click "Save & use" to start a session. The configuration in use is not changed automatically. For a self-hosted or private deployment, use "Add" and type the address, or pull a native recipe',
  },
  fr: {
    label: 'MOSS Live',
    action: 'Ajouter MOSS Live',
    help: 'Point de terminaison temps réel MOSS Live via ruiyu ruiyumaas.com : ouvre l’éditeur avec l’adresse et le protocole déjà remplis ; collez votre propre clé API puis cliquez sur « Enregistrer et utiliser » pour démarrer une session. La configuration en cours n’est pas modifiée automatiquement. Pour un déploiement auto-hébergé ou interne, utilisez « Ajouter » et saisissez l’adresse, ou récupérez une recette native',
  },
  ja: {
    label: 'MOSS Live',
    action: 'MOSS Live をワンクリック追加',
    help: 'MOSS Live の ruiyu 直結リアルタイムエンドポイント ruiyumaas.com：エディターを開き、アドレスとプロトコルを入力済みにします。ご自身の API キーを貼り付けて「保存して使う」を押せばセッションを始められます。使用中の設定は自動では変わりません。自前・社内のデプロイは「追加」でアドレスを手入力するか、ネイティブレシピの取得をご利用ください',
  },
  ko: {
    label: 'MOSS Live',
    action: 'MOSS Live 원클릭 추가',
    help: 'MOSS Live ruiyu 직결 실시간 엔드포인트 ruiyumaas.com: 편집기를 열고 주소와 프로토콜을 채워 둡니다. 본인의 API 키를 붙여 넣고 "저장 후 사용"을 누르면 세션을 시작할 수 있습니다. 사용 중인 설정은 자동으로 바뀌지 않습니다. 자체 구축이나 사내 배포 주소는 "추가"에서 직접 입력하거나 네이티브 레시피 가져오기를 이용하세요',
  },
  ru: {
    label: 'MOSS Live',
    action: 'Добавить MOSS Live',
    help: 'Realtime-точка MOSS Live через ruiyu ruiyumaas.com: открывает редактор с уже заполненными адресом и протоколом; вставьте свой API-ключ и нажмите «Сохранить и использовать», чтобы начать сессию. Используемая конфигурация автоматически не меняется. Для собственного или внутреннего развёртывания введите адрес через «Добавить» либо загрузите нативный рецепт',
  },
};

export const MOSS_LIVE_PRESET_ID = 'moss-live';

registerVoicePreset({
  id: MOSS_LIVE_PRESET_ID,
  provider: 'moss-live',
  backendWsUrl: MOSS_DEFAULT_ENDPOINT,
  dialect: MOSS_LIVE_DIALECT,
  tlsInsecureSkipVerify: false,
  standaloneEnabled: false,
  systemSegments: [],
  systemRefAudioPath: '',
  ttsPromptAudioPath: '',
  unitPolicy: {},
  checkpointProfileId: '',
  decodingPolicy: 'constrained_decoding',
  words: (locale: Locale): VoicePresetWords => WORDS[locale] ?? WORDS[SOURCE_LOCALE],
});
