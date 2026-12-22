/**
 * wire-ledger 插件 —— wire-events 台账（实现见 services/wire-ledger.ts）。
 *
 * 提供 ctx.wireLedger：o5-adapter（可选依赖）把上下行 wire 事件接入 record()；
 * admin-server 经 createWireLedgerGateway 注入调用（session bridge 落账浏览器侧上下行帧）。
 */
import { Context } from 'cordis';
import { WireLedgerService } from '../../services/wire-ledger';

export { createWireLedgerGateway, sanitizeWireEvent, wireLedgerConfigSpec, WireLedgerService } from '../../services/wire-ledger';

export const name = 'wire-ledger';
export const inject = ['sqlite', 'configCenter', 'configRegistry'];

export function apply(ctx: Context): void {
  ctx.provide('wireLedger', new WireLedgerService(ctx));
}
