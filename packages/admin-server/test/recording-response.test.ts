import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { sendRecordingBytes } from '../src/recording-response';

const servers: http.Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); });

describe('label-aware recording delivery', () => {
  it('supports seek ranges, suffix/open ranges and invalid requests over the complete labelled bytes', async () => {
    const app = express(); const bytes = Buffer.from('0123456789');
    app.get('/audio', (req, res) => sendRecordingBytes(req, res, bytes));
    const server = app.listen(0, '127.0.0.1'); servers.push(server);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/audio`;
    for (const [range, status, body, contentRange] of [
      [undefined, 200, '0123456789', null], ['bytes=2-5', 206, '2345', 'bytes 2-5/10'],
      ['bytes=-3', 206, '789', 'bytes 7-9/10'], ['bytes=7-', 206, '789', 'bytes 7-9/10'],
      ['bytes=50-', 416, '', 'bytes */10'], ['bytes=-0', 416, '', 'bytes */10'],
    ] as const) {
      const response = await fetch(url, { headers: range === undefined ? {} : { Range: range } });
      expect(response.status).toBe(status);
      expect(response.headers.get('content-range')).toBe(contentRange);
      expect(await response.text()).toBe(body);
    }
  });
});
