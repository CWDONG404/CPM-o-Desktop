/** 「pet」 면 (ko): 데스크톱 펫 페이지(pet.html)에 추가된 문구. 구조는 zh-CN과 같아야 합니다. */
import type { pet as zh } from '../zh-CN/pet';
import type { Shape } from '../zh-CN';

export const pet: Shape<typeof zh> = {
  wake: {
    armed: '대기 중 · 이름을 부르세요',
    kwsUnavailable: '대기 중 · 웨이크 워드 꺼짐',
    micDenied: '대기 중 · 마이크 권한이 없어 이름을 불러도 깨지 않아요',
  },
};
