import type { Request, Response } from 'express';

/** Single-range delivery for label-aware WAV bytes, including suffix/open ranges. */
export function sendRecordingBytes(req: Request, res: Response, bytes: Buffer): void {
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-cache');
  const range = req.headers.range;
  // Ignore multi-range/unknown unit requests (RFC 9110 permits a full response).
  if (range === undefined || !range.startsWith('bytes=') || range.includes(',')) {
    res.send(bytes);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const invalid = (): void => { res.status(416).setHeader('Content-Range', `bytes */${bytes.length}`); res.end(); };
  if (match === null || (match[1] === '' && match[2] === '')) { invalid(); return; }
  const suffix = match[1] === '';
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) { invalid(); return; }
  const start = suffix ? Math.max(0, bytes.length - last) : first;
  const end = suffix || match[2] === '' ? bytes.length - 1 : Math.min(last, bytes.length - 1);
  if (start >= bytes.length || end < start || (suffix && last === 0)) { invalid(); return; }
  res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
  res.send(bytes.subarray(start, end + 1));
}
