/** 「네이티브 레시피 가져오기」 대화상자 문구 (zh-CN/o5-recipe.ts와 같은 구조). */
import type { o5Recipe as zh } from '../zh-CN/o5-recipe';
import type { Shape } from '../zh-CN';

const checkAddress = (kind: string): string =>
  '주소가 레시피 카탈로그 JSON 파일({"version":1,"recipes":[…]} 형태)을 가리키는지 확인하세요';
/** 읽지 못할 때의 안내처: 앱에 함께 들어 있는 카탈로그(core의 builtin 소스)는 항상 있으므로 언제나 통하는 유일한 안내입니다. */
const BUILTIN_FALLBACK = '「내장 예시 레시피」로 바꿔 앱에 함께 들어 있는 한 벌부터 사용하세요';
const network = (kind: string): string =>
  kind === 'deployment'
      ? `먼저 「연결 테스트」로 배포가 실행 중이고 주소가 맞는지 확인하세요(내부 배포는 VPN 필요). 연결되는데도 가져오지 못하면 ${BUILTIN_FALLBACK}`
      : '주소와 네트워크를 확인한 뒤 다시 시도하세요(내부 주소는 회사 네트워크나 VPN이 필요합니다)';

export const o5Recipe: Shape<typeof zh> = {
  button: '네이티브 레시피 가져오기',
  modalTitle: '네이티브 레시피 가져오기',
  intro: '먼저 소스를 고르고 레시피를 고르세요. 이전 값과 새 값을 확인한 뒤 쓸 그룹을 선택합니다. 쓴 뒤에는 「기록」에서 되돌릴 수 있습니다.',
  sourceLabel: '레시피 소스',
  recipeLabel: '레시피',
  sourceTypes: { url: 'URL', deployment: '배포', builtin: '내장' },
  builtinSources: { deployment: '음성 모델 배포 자체 보고', 'custom-url': '사용자 지정 URL(JSON)', builtin: '내장 예시 레시피' },
  noSources: '활성화된 레시피 소스가 없습니다. 음성 모델 고급 설정의 「네이티브 레시피 소스」에서 하나 이상 켜세요.',
  loadingSources: '레시피 소스를 불러오는 중…',
  urlLabel: '카탈로그 주소',
  urlPlaceholder: 'https://…/catalog.json',
  useSuggested: '홈페이지 카탈로그 사용',
  pull: '가져오기',
  repull: '다시 가져오기',
  pulling: '가져오는 중…',
  defaultTag: '기본',
  location: (where: string): string => `읽은 위치: ${where}`,
  skippedEntries: (n: number): string => `카탈로그에서 ${n}개 항목을 건너뛰었습니다`,
  notes: '비고',
  groups: { o5: 'MiniCPM-o 5.5 레시피', prompts: '프롬프트', router: '라우터', other: '쓰기 범위 밖' },
  groupHints: {
    o5: '셸 텍스트, 참조 오디오, checkpoint, unit 정책, 기능 스위치',
    prompts: '전면 작업 프롬프트, 위임 규칙, 백그라운드 시스템 프롬프트',
    router: '위임 라우터(선택, 기본은 선택 안 함). 판정 엔드포인트가 작업 모델과 같은 출처일 때만 작업 모델의 키를 씁니다. 다르면 「위임 라우터」에서 판정 모델 API 키를 따로 입력하세요. 없으면 규칙으로 판정합니다',
    other: '레시피는 이 항목을 쓸 수 없으며 확인용으로만 표시합니다',
  },
  groupCounts: (write: number, total: number): string => (write > 0 ? `${write}개 쓰기 / 총 ${total}개` : `쓸 항목 없음 / 총 ${total}개`),
  columns: { field: '항목', current: '현재 값', next: '레시피 값', status: '처리' },
  status: { write: '쓰기', same: '변경 없음', 'locked-file': '설정 파일로 고정', rejected: '쓰기 거부' },
  rejectReasons: {
    'bad-path': '키가 「네임스페이스.키」 형식이 아닙니다',
    'out-of-scope': '레시피는 MiniCPM-o 5.5 레시피 / 프롬프트 / 라우터 세 그룹만 쓸 수 있습니다',
    'unknown-key': '이 버전에는 해당 설정 항목이 없습니다(CPM-o Desktop 업데이트가 필요할 수 있음)',
    'not-allowed': '엔드포인트, 자격 증명, 소스 설정은 레시피로 쓸 수 없습니다',
    secret: '레시피에 비밀 값을 넣을 수 없습니다',
    locked: '학습으로 고정된 항목이라 읽기 전용입니다',
    invalid: '값이 올바르지 않습니다',
  },
  lockedFile: (file: string): string => `설정 파일 ${file}에서 제공합니다(설정 파일이 이 화면보다 우선). 덮어쓰지 않습니다`,
  emptyValue: '(비어 있음)',
  expand: '펼치기',
  collapse: '접기',
  previewOnly: '미리보기일 뿐입니다. 그룹을 선택하고 「쓰기」를 눌러야 설정이 바뀝니다',
  preferIntro: (label: string, dialect: string): string => `"${label}"(${dialect})에 맞는 추천 레시피를 미리 선택했습니다. 드롭다운에서 바꿀 수 있습니다`,
  preferNoMatch: (dialect: string): string => `이 출처에는 ${dialect} 프로토콜 레시피가 없습니다. 드롭다운에는 다른 프로토콜의 레시피만 있으니 쓰기 전에 확인하세요`,
  rememberToEntry: (label: string): string => `"${label}"에도 기록: 이후 "사용"하면 셸 텍스트, 참조 오디오, unit policy 등 레시피 항목이 자동으로 복원됩니다`,
  confirm: (n: number): string => (n > 0 ? `쓰기(${n}개)` : '쓸 항목이 없습니다'),
  applied: (summary: string): string => `썼습니다: ${summary}(「기록」에서 되돌릴 수 있음)`,
  appliedPart: (label: string, version: number): string => `${label} v${version}`,
  refreshedAfterChange: '미리보기 후 레시피가 바뀌어 다시 가져왔습니다. 새 미리보기를 확인한 뒤 쓰세요',
  failureTitle: (source: string, step: string): string => `「${source}」 ${step} 실패`,
  nextStep: (text: string): string => `다음 단계: ${text}`,
  technicalDetail: (text: string): string => `기술 세부 정보: ${text}`,
  steps: { prepare: '사전 점검', connect: '소스 연결', read: '레시피 읽기', validate: '레시피 검증', apply: '설정 쓰기' },
  failures: {
    'source-unknown': (): string => '이 레시피 소스는 지금 사용할 수 없습니다(꺼졌거나 삭제되었을 수 있고, 이 머신에 읽을 어댑터가 없을 수도 있습니다)',
    'missing-url': (): string => '카탈로그 주소를 아직 입력하지 않았습니다',
    'missing-endpoint': (): string => '「모델 엔드포인트」가 비어 있어 어느 배포에서 가져올지 알 수 없습니다',
    'invalid-config': (p): string =>
      p.kind === 'url' ? `카탈로그 주소가 올바르지 않습니다: ${p.url}(http / https만 지원)` : p.kind === 'deployment' ? `모델 엔드포인트가 올바른 주소가 아닙니다: ${p.endpoint}` : '이 소스의 설정이 불완전하거나 올바르지 않습니다',
    unreachable: (p): string =>
      p.kind === 'deployment' ? `배포(${p.host})에 연결할 수 없습니다` : `${p.host}에 연결할 수 없습니다`,
    timeout: (p): string =>
      `${p.host}가 ${p.seconds}초 안에 응답하지 않습니다`,
    tls: (p): string => `${p.host}의 인증서 검증에 실패했습니다`,
    auth: (): string => '이 주소는 로그인이 필요합니다(HTTP 401)',
    forbidden: (): string => '이 주소가 접근을 거부했습니다(HTTP 403)',
    'not-open': (p): string => `이 레시피 카탈로그(${p.target})는 아직 키 없이 읽도록 공개되지 않았습니다`,
    'not-found': (): string => '이 주소에 파일이 없습니다(HTTP 404)',
    'http-status': (p): string => `${p.host}가 HTTP ${p.status}을(를) 반환했습니다`,
    'too-large': (p): string => `응답이 너무 큽니다(${p.megabytes}MB 초과). 레시피 카탈로그가 아닌 것 같습니다`,
    'not-json': (): string => '응답이 JSON이 아닙니다(로그인 페이지나 오류 페이지일 수 있음)',
    'bad-response': (): string => '카탈로그 JSON 구조가 올바르지 않습니다',
    empty: (): string => '카탈로그에 레시피가 없습니다',
    'invalid-catalog': (): string => '레시피 카탈로그 형식이 올바르지 않습니다',
    'no-native-recipe': (p): string =>
      `배포가 네이티브 레시피 인터페이스를 제공하지 않습니다(agent_tools_v2 ${p.status !== '' ? `가 HTTP ${p.status} 반환` : '을(를) 읽을 수 없음'})`,
    'recipe-not-found': (): string => '소스에 이 레시피가 더 이상 없습니다',
    changed: (): string => '미리보기 후 레시피가 바뀌었습니다',
    'nothing-to-write': (): string => '선택한 그룹에 쓸 항목이 없습니다',
    'write-failed': (): string => '설정을 쓰는 중 오류가 발생했습니다',
  },
  nextSteps: {
    'source-unknown': (): string => '다른 소스를 고르세요. 이 머신에서 다룰 수 없는 종류라면 목록에서 이 항목을 꺼 두면 됩니다',
    // 推荐目录地址为空（本发行没有在线目录）时不拼那半句括号，改指随包内置目录
    'missing-url': (p): string =>
      p.suggestedUrl !== ''
        ? `레시피 카탈로그 JSON 주소를 입력한 뒤 가져오세요(회사 네트워크에서는 홈페이지 카탈로그 ${p.suggestedUrl} 사용 가능)`
        : `레시피 카탈로그 JSON 주소를 입력한 뒤 가져오세요. 쓸 수 있는 주소가 없으면 ${BUILTIN_FALLBACK}`,
    'missing-endpoint': (): string => `먼저 이 화면에서 「모델 엔드포인트」를 입력하거나 ${BUILTIN_FALLBACK}`,
    'invalid-config': (p): string =>
      p.kind === 'url' ? '주소 철자를 확인하세요(https:// 또는 http://로 시작)' : p.kind === 'deployment' ? '먼저 이 화면의 「모델 엔드포인트」를 고치세요' : '음성 모델 고급 설정의 「네이티브 레시피 소스」에서 이 항목을 고치세요',
    unreachable: (p): string => network(p.kind),
    timeout: (p): string => network(p.kind),
    tls: (p): string =>
      p.kind === 'deployment'
        ? `${p.selfSigned ? '자체 서명 인증서입니다' : '자체 서명 또는 사내 CA 인증서입니다'}: 「설정 › 모델 및 엔드포인트 › 음성 모델(전면)」에서 이 엔드포인트를 편집해 「TLS 인증서 검증 건너뛰기」를 체크한 뒤 「저장 후 사용」을 누르거나, 섹션의 「고급 설정」에 있는 같은 이름의 스위치를 켜세요. 검증을 유지하려면 시작할 때 NODE_EXTRA_CA_CERTS=<CA 인증서 경로>를 지정하세요. 고친 뒤 다시 가져오세요`
        : '컴퓨터 시간과 회사 루트 인증서를 확인하세요. 내부 자체 서명 인증서라면 NODE_EXTRA_CA_CERTS를 지정해 시작하세요',
    auth: (): string => '로그인이 필요 없는 카탈로그 주소를 사용하세요',
    forbidden: (): string => '공개적으로 읽을 수 있는 카탈로그 주소를 사용하세요',
    'not-open': (): string =>
      '이 카탈로그의 관리자에게 키 없이 읽을 수 있도록 공개해 달라고 하세요. 또는 「사용자 지정 URL(JSON)」을 선택하세요',
    'not-found': (): string => `철자를 확인하세요. 또는 ${BUILTIN_FALLBACK}`,
    'http-status': (): string => '주소를 확인하고 잠시 후 다시 시도하세요',
    'too-large': (p): string => checkAddress(p.kind),
    'not-json': (p): string => checkAddress(p.kind),
    'bad-response': (p): string => checkAddress(p.kind),
    empty: (): string => '카탈로그 관리자에게 레시피를 추가해 달라고 하세요',
    'invalid-catalog': (): string => '카탈로그 관리자에게 레시피 카탈로그 형식에 맞게 고쳐 달라고 하세요',
    'no-native-recipe': (): string =>
      `${BUILTIN_FALLBACK}. 또는 모델 쪽에 이 배포의 레시피(TTS 프롬프트 오디오 경로, 시스템 참조 오디오 경로, System Segments, Checkpoint Profile ID, FC Unit Policy)를 요청하세요`,
    'recipe-not-found': (): string => '다시 가져와 새 미리보기를 확인한 뒤 쓰세요',
    changed: (): string => '다시 가져와 새 미리보기를 확인한 뒤 쓰세요',
    'nothing-to-write': (): string => '다른 그룹을 선택하세요. 또는 이 레시피가 이미 사용 중입니다',
    'write-failed': (): string => '오류 내용을 관리자에게 보내세요. 이미 쓴 부분은 설정 화면의 「기록」에서 되돌릴 수 있습니다',
  },
  deployment: {
    title: '배포 자체 보고(확인용, 쓰지 않음)',
    taskPrompt: '배포 기본 작업 프롬프트',
    toolSurface: '도구 구성: ',
    notReported: '(보고 없음)',
    delegation: '위임 분포 추정(도구 구성 기준, 제안일 뿐)',
    fcBoard: 'fc_board 자체 보고(FC profile과 unit 예산)',
    v4Info: 'v4 배포 /v1/info 자체 보고(원본)',
  },
};
