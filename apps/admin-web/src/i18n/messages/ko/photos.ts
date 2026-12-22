/** "photos" 화면 문구 (zh-CN/photos.ts 와 구조가 같아야 함). */
import type { photos as zh } from '../zh-CN/photos';
import type { Shape } from '../zh-CN';

export const photos: Shape<typeof zh> = {
  kind: '사진',
  takenToast: '사진을 찍었어요. 「산출물」에 저장했어요',
  alt: (time: string): string => `${time}에 찍은 사진`,
  previewHint: '클릭하면 원본 크기로 보기',
  missing: '이 사진은 더 이상 없어요',
  save: '저장',
  saveHint: '「다운로드」 폴더에 저장',
  savedToast: (file: string): string => `「다운로드」에 저장했어요: ${file}`,
  saveFailed: (reason: string): string => `저장하지 못했어요: ${reason}`,
  delete: '삭제',
  deleteConfirm: '이 사진을 삭제할까요?',
  deleteConfirmHint: '이미지 파일도 함께 삭제되며 되돌릴 수 없어요.',
  deleteOk: '삭제',
  deleteCancel: '취소',
  deletedToast: '사진을 삭제했어요',
  deleteFailed: (reason: string): string => `삭제하지 못했어요: ${reason}`,
  artifacts: {
    filter: (n: number): string => `사진 ${n}`,
    title: (time: string): string => `${time} 사진`,
    resolution: '해상도',
    size: '크기',
    takenAt: '촬영 시각',
    openSession: '세션 열기',
  },
  shutter: {
    countdownLabel: (seconds: number): string => `${seconds}초 후 촬영`,
  },
};
