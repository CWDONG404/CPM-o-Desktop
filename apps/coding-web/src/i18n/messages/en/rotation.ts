/** "rotation" surface strings (must mirror zh-CN/rotation.ts): session continuation with memory carry-over. */
import type { rotation as zh } from '../zh-CN/rotation';
import type { Shape } from '../zh-CN';

export const rotation: Shape<typeof zh> = {
  toast: {
    switched: (generation) => `Memory carried over (part ${generation})`,
    failed: (reason) => (reason !== '' ? `Switch failed, please reconnect (${reason})` : 'Switch failed, please reconnect'),
    mediaSwitched: (generation) => `Switched to video session (part ${generation}); earlier conversation was carried over as memory`,
    mediaFailed: (reason) => (reason !== '' ? `Could not switch to video session (${reason})` : 'Could not switch to video session'),
  },
};
