import { randomUUID } from 'node:crypto';
import type { O5ServerEvent, SessionInitEvent } from '@cpmo/protocol';
import { O5WsClient } from './ws-client';
import type { LocalContextEstimator } from './context-estimator';

/** Owns the standby until promotion. No user output or tool execution subscriptions. */
export class PreparedSession {
  readonly id = randomUUID();
  serverSessionId = '';
  units = 0;
  archiveGeneration = 0;
  private readonly lifetime = new AbortController();
  private readonly cleanups: Array<() => void> = [];
  constructor(readonly ws: O5WsClient, readonly estimator: LocalContextEstimator | undefined) {
    this.cleanups.push(ws.onClose(() => this.lifetime.abort(new Error('预热连接关闭'))));
    this.cleanups.push(ws.onEvent((event) => {
      if (event.type === 'response.spoken.delta' || event.type.startsWith('response.tool_call.')) {
        this.lifetime.abort(new Error('预热产生口播或工具调用，废弃该连接'));
      }
    }));
    this.cleanups.push(ws.onLifecycle((event) => {
      if (event.type === 'session.closed') this.lifetime.abort(new Error(event.message ?? event.reason));
      if (event.type === 'session.created') this.serverSessionId = event.sessionId;
    }));
  }
  hold(cleanup: () => void): void { this.cleanups.push(cleanup); }
  get signal(): AbortSignal { return this.lifetime.signal; }
  async initialize(init: SessionInitEvent, signal: AbortSignal): Promise<void> {
    await this.wait(signal, (resolve) => this.ws.onLifecycle((event) => {
      if (event.type === 'session.created') resolve();
    }), () => { this.ws.send(init); void this.ws.connect().catch((error) => this.lifetime.abort(error)); });
  }
  async prefill(text: string, signal: AbortSignal): Promise<void> {
    const eventId = `memory_${this.id}_${this.units}`;
    const inputId = `unit_${String(this.units + 1).padStart(3, '0')}`;
    let consumedUnit: number | undefined;
    await this.wait(signal, (resolve, reject) => this.ws.onEvent((event: O5ServerEvent) => {
      if (event.type === 'response.spoken.delta' || event.type.startsWith('response.tool_call.')) {
        reject(new Error('预热产生口播或工具调用，废弃该连接'));
      }
      if (event.type === 'response.unit.started' && event.input_id === inputId &&
          event.standalone_events?.some((item) => item.event_id === eventId)) consumedUnit = event.unit_index;
      if (event.type === 'response.unit.committed' && consumedUnit !== undefined && event.unit_index === consumedUnit) resolve();
    }), () => {
      this.ws.send({ type: 'input.standalone', text, origin: 'notice', event_id: eventId });
      this.ws.send({ type: 'input.append', input_id: inputId,
        input: { input_id: inputId, audio: Buffer.alloc(16000 * 4).toString('base64') } });
    });
    this.units++;
  }
  private wait(signal: AbortSignal, subscribe: (resolve: () => void, reject: (error: Error) => void) => () => void,
    send: () => void): Promise<void> {
    const combined = AbortSignal.any([signal, this.signal]);
    return new Promise((resolve, reject) => {
      let off = (): void => {};
      const finish = (error?: unknown): void => { off(); combined.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
      const abort = (): void => finish(combined.reason);
      off = subscribe(() => finish(), (error) => finish(error));
      combined.addEventListener('abort', abort, { once: true });
      if (combined.aborted) { abort(); return; }
      try { send(); } catch (error) { finish(error); }
    });
  }
  detach(): void { for (const off of this.cleanups.splice(0)) off(); }
  close(): void { this.lifetime.abort(new Error('预热已取消')); this.detach(); this.ws.close(); }
}
