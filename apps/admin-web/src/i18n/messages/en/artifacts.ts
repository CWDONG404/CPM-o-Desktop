/** "artifacts" surface strings (must mirror zh-CN/artifacts.ts): the Artifacts page. */
import type { artifacts as zh } from '../zh-CN/artifacts';
import type { Shape } from '../zh-CN';

export const artifacts: Shape<typeof zh> = {
  description: 'What the background made and what it photographed: artifacts, notes, command output and photos, filed by day',
  searchPlaceholder: 'Full-text + semantic search',
  all: (n: number): string => `All ${n}`,
  empty: 'Nothing here yet — ask the assistant to take something on in a conversation.',
  emptyFiltered: 'Nothing matches.',
  taskRef: (id: string): string => `Task ${id}`,
  runNotExited: '[did not exit cleanly]',
  resizeHandle: 'Drag to resize the detail panel',
  closeDetail: 'Close details',
  loadingBody: 'Fetching the full text…',
  bodyUnavailable: '(Full text unavailable: it may have been cleaned up, or it is not in the current memory namespace — this is the preview)',
};
