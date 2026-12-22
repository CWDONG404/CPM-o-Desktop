/** 「desktop」 영역 문구(zh-CN/desktop.ts와 같은 구조): 데스크톱 클라이언트 동작의 OS별 표기와 실패 이유, 화면 공유 안내. */
import type { desktop as zh } from '../zh-CN/desktop';
import type { Shape } from '../zh-CN';

export const desktop: Shape<typeof zh> = {
  reveal: {
    mac: 'Finder에서 보기',
    windows: '파일 탐색기에서 보기',
    linux: '파일 관리자에서 열기',
  },
  revealFailed: (reason) => `위치를 열 수 없습니다: ${reason}`,
  openLinkFailed: (reason) => `링크를 브라우저에서 열 수 없습니다: ${reason}`,
  errors: {
    platform_unsupported: '이 시스템에서는 사용할 수 없는 동작입니다',
    opener_unavailable: '시스템에서 열 때 쓸 프로그램을 찾을 수 없습니다(Linux에는 xdg-open이 필요하며 보통 xdg-utils와 함께 설치됩니다)',
    opener_failed: '시스템이 열기 동작을 완료하지 못했습니다',
  },
  screenShare: {
    mac: '화면 공유를 시작하지 못했습니다: macOS 15 미만에서는 데스크톱 클라이언트 안의 화면 공유를 지원하지 않습니다. 「설정 › 정보 및 업데이트」에서 「브라우저에서 열기」를 누른 뒤 공유하세요.',
    windows: '화면 공유를 시작하지 못했습니다: 시스템이 데스크톱 클라이언트의 화면 공유를 허용하지 않았습니다. 「설정 › 정보 및 업데이트」에서 「브라우저에서 열기」를 누른 뒤 공유할 수 있습니다.',
    linux: '화면 공유를 시작하지 못했습니다: Linux에서는 데스크톱 클라이언트 안의 화면 공유를 지원하지 않습니다. 「설정 › 정보 및 업데이트」에서 「브라우저에서 열기」를 누른 뒤 공유하세요.',
    browser: '이 브라우저는 화면 공유를 지원하지 않습니다. 최신 Chrome / Edge / Safari를 사용하세요.',
  },
};
