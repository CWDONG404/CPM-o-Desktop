/** 「pet」面（ja）：デスクトップペットのページ（pet.html）に追加した文言。構造は zh-CN に合わせる。 */
import type { pet as zh } from '../zh-CN/pet';
import type { Shape } from '../zh-CN';

export const pet: Shape<typeof zh> = {
  wake: {
    armed: '待機中 · 名前を呼んでね',
    kwsUnavailable: '待機中 · ウェイクワード停止中',
    micDenied: '待機中 · マイクの許可がないため、名前を呼んでも起きません',
  },
};
