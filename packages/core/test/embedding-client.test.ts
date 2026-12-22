import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiEmbeddingClient } from '../src/services/embedding';

afterEach(() => vi.unstubAllGlobals());
const client = () => new OpenAiEmbeddingClient(() => ({ endpoint: 'https://embedding.invalid/v1', model: 'test-model', dim: 2 }), () => 'test-key');

describe('embedding client alignment and cancellation', () => {
  it('aligns shuffled vectors with the input titles', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] })));
    const result = await client().embed(['first title', 'second title']);
    expect(result.map((value) => [...value])).toEqual([[1, 0], [0, 1]]);
  });

  it.each([[0, 0], [0], [0, 2]])('rejects missing or duplicate response indices %j', async (...indices) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: indices.map((index) => ({ index, embedding: [1, 0] })) })));
    await expect(client().embed(['first title', 'second title'])).rejects.toThrow('indices do not match');
  });

  it('propagates caller cancellation to the HTTP request', async () => {
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      requestSignal = init.signal!;
      requestSignal.addEventListener('abort', () => reject(requestSignal!.reason), { once: true });
    })));
    const abort = new AbortController();
    const pending = client().embed(['title'], abort.signal);
    abort.abort(new Error('tool cancelled'));
    await expect(pending).rejects.toThrow('tool cancelled');
    expect(requestSignal?.aborted).toBe(true);
  });
});
