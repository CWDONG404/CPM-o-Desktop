/** "pageSettings" surface (must mirror zh-CN/pageSettings.ts). */
import type { pageSettings as zh } from '../zh-CN/pageSettings';
import type { Shape } from '../zh-CN';

export const pageSettings: Shape<typeof zh> = {
  button: '설정',
  buttonHint: (title: string) => `「${title}」 열기`,
  close: '설정 닫기',
  empty: '이 페이지에서 조정할 항목이 아직 없습니다: 해당 설정 패널이 설정 레지스트리에 없습니다(플러그인 비활성화 또는 이전 버전 서버).',
  registry: '설정 레지스트리',
  where: {
    memoryNamespace: '이 페이지의 「설정」› 메모리 센터 › 메모리 네임스페이스',
    memoryCenter: '이 페이지의 「설정」› 메모리 센터',
    perception: '이 페이지의 「설정」›「호출어 및 얼굴 감지」',
  },
  pages: {
    memory: {
      title: '메모리 설정',
      description: '메모리 센터(네임스페이스, 장기 기억 주입 개수와 token 예산, L2 추출)와 포그라운드 세션 메모리의 압축 주기·한도. 변경 즉시 저장되고 바로 적용됩니다.',
    },
    automation: {
      title: '자동화 설정',
      description: '웨이크 워드와 얼굴 인식의 켜기/끄기·임계값·히스테리시스, 그리고 규칙 게이트의 입력 필터 임계값과 자동 트리거 동작 매개변수. 변경 즉시 저장되고 바로 적용됩니다.',
    },
    capabilities: {
      title: '기능 설정',
      description: '내장 도구의 서비스 설정(검색 제공자와 키, read_web 시간 제한 등), 서브 에이전트의 기본 프로필·프로필 재정의·동시 실행 한도, 핫 등록 도구의 검토 방식. 도구별 스위치는 각 탭에 있으며, 브라우저 읽기 도우미는 「설정 › 브라우저 읽기 도우미」에 있습니다.',
    },
    canvas: {
      title: '캔버스 설정',
      description: '백그라운드 모델이 만드는 캔버스의 규칙: 사용자 정의 코드 허용 여부, 코드 크기와 세션당 캔버스 수 한도, 캔버스 이벤트를 백그라운드로 돌려보낼지 여부. 템플릿은 이 페이지에서 관리합니다.',
    },
  },
  notes: {
    brainTools: '도구별 스위치는 이 페이지의 「백그라운드 도구」 탭에 있습니다. 여기에는 서비스 설정만 둡니다.',
    agentRunner: '각 프로필의 로컬 감지·실행 모드·사용 여부는 이 페이지의 「서브 에이전트」 탭에서 바꿉니다. 여기는 기본 프로필, 프로필 재정의 원본 JSON, 동시 실행 한도입니다.',
    toolRegistry: '검토 대기 중인 핫 등록 도구는 이 페이지의 「핫 등록」 탭에서 승인하거나 거절합니다.',
  },
};
