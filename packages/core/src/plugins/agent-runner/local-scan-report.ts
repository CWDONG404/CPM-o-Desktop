/**
 * 本机 CLI 进程扫描结果 → 大脑可直接转述的文本（scan_local_agents 全文；agent_status 的一句话尾巴 + 「本机其它进程」一节）。
 * 口径要钉死：这些进程**不是 CPM-o Desktop 派出的**、**不是经 ACP 查到的**、只能看不能从这里停。
 */
import type { LocalAgentActivity, LocalAgentProcess, LocalAgentProfileScan, LocalAgentScan } from '@cpmo/protocol';
import { truncateUtf8 } from '../../services/executor';
import { flatClip } from './run-views';
import { formatClock, formatDuration } from './status-report';

/** scan_local_agents 结果上限（字节；后台内部工具结果）。 */
export const LOCAL_SCAN_MAX_BYTES = 6_144;

const ACTIVITY_LABELS: Readonly<Record<LocalAgentActivity, string>> = { busy: '忙碌', idle: '空闲', unknown: '忙闲不明' };

/** 「13 个会话进程（4 个忙碌、9 个空闲）」/「1 个服务进程（0 个线程在跑）」。 */
export function profileCountText(profile: LocalAgentProfileScan): string {
  const total = profile.processes.length + profile.omitted;
  if (total === 0) return '0 个进程';
  const service = profile.processes.find((item) => item.kind === 'desktop-service');
  if (service !== undefined && total === 1) {
    return `1 个服务进程（${service.threads !== undefined ? `${service.threads.running} 个线程在跑` : '线程数不明'}）`;
  }
  const parts: string[] = [];
  if (profile.busy > 0) parts.push(`${profile.busy} 个忙碌`);
  if (profile.idle > 0) parts.push(`${profile.idle} 个空闲`);
  if (profile.unknown > 0) parts.push(`${profile.unknown} 个忙闲不明`);
  return `${total} 个进程${parts.length > 0 ? `（${parts.join('、')}）` : ''}`;
}

/** agent_status 一句话里的尾巴：「本机另有（非 CPM-o Desktop 派出）：Claude Code 13 个进程（4 个忙碌、9 个空闲）；Codex 1 个服务进程（0 个线程在跑）」。 */
export function localScanHeadline(scan: LocalAgentScan): string {
  const scanned = scan.profiles.filter((profile) => profile.scanned);
  if (scanned.length === 0) return '';
  const parts = scanned.filter((profile) => profile.processes.length + profile.omitted > 0).map((profile) => `${profile.label} ${profileCountText(profile)}`);
  if (parts.length === 0) return `本机没有其它 ${scanned.map((profile) => profile.label).join(' / ')} 进程在跑`;
  return `本机另有（非 CPM-o Desktop 派出）：${parts.join('；')}`;
}

function processLine(item: LocalAgentProcess, now: number, timeZone: string | undefined): string {
  const parts = [`- ${item.kind === 'desktop-service' ? '服务进程' : ACTIVITY_LABELS[item.activity]}`];
  if (item.title !== undefined) parts.push(`「${flatClip(item.title, 40)}」`);
  parts.push(`pid ${item.pid}`);
  if (item.host !== undefined) parts.push(item.host);
  parts.push(`已运行 ${formatDuration(item.elapsedMs)}${item.startedAt !== undefined ? `（${formatClock(item.startedAt, timeZone, now)} 起）` : ''}`);
  if (item.cwd !== undefined) parts.push(`目录 ${flatClip(item.cwd, 60)}`);
  if (item.threads !== undefined) parts.push(`线程：${item.threads.running} 个在跑 / 最近 24 小时 ${item.threads.recent} 个会话`);
  if (item.activityBasis !== '') parts.push(item.activityBasis);
  if (item.note !== undefined) parts.push(item.note);
  return parts.join('｜');
}

/** agent_status 里的「本机其它进程」一节（每档一行，忙碌的点名最多 3 个；全文用 scan_local_agents）。 */
export function localScanSectionLines(scan: LocalAgentScan): string[] {
  const lines = ['本机其它进程（非 CPM-o Desktop 派出，只能看、不能从这里停；数据来自进程表与各 CLI 的会话登记，不是 ACP 查询）：'];
  for (const profile of scan.profiles) {
    if (!profile.scanned) {
      lines.push(`- ${profile.label}：未启用，没有扫`);
      continue;
    }
    const total = profile.processes.length + profile.omitted;
    if (total === 0) {
      lines.push(`- ${profile.label}：没有在跑的进程`);
      continue;
    }
    const busy = profile.processes.filter((item) => item.activity === 'busy' && item.kind !== 'desktop-service');
    const named = busy
      .slice(0, 3)
      .map((item) => `${item.title !== undefined ? `「${flatClip(item.title, 24)}」` : `pid ${item.pid}`}（已运行 ${formatDuration(item.elapsedMs)}）`)
      .join('、');
    const service = profile.processes.find((item) => item.kind === 'desktop-service');
    const extra = service?.threads !== undefined ? `；桌面应用服务进程：${service.threads.running} 个线程在跑` : '';
    lines.push(`- ${profile.label}：${profileCountText(profile)}${named !== '' ? `——忙碌的：${named}${busy.length > 3 ? ` 等 ${busy.length} 个` : ''}` : ''}${extra}`);
    for (const note of profile.notes) lines.push(`  ${note}`);
  }
  for (const problem of scan.problems) lines.push(`- 注意：${problem}`);
  lines.push('（逐个看：scan_local_agents；它们不归 CPM-o Desktop 管，cancel_agent 停不了。）');
  return lines;
}

/** scan_local_agents 的输出。 */
export function formatLocalAgentScan(scan: LocalAgentScan, options: { timeZone?: string; now?: number; includeIdle?: boolean } = {}): string {
  const now = options.now ?? scan.generatedAt;
  const includeIdle = options.includeIdle !== false;
  const headline = localScanHeadline(scan);
  const lines: string[] = [];
  lines.push(`一句话：${headline !== '' ? `${headline}。这些都不是 CPM-o Desktop 派出的子智能体，只能看、不能从这里停` : '没有扫到可查的档位（都未启用）'}。`);
  lines.push(`数据来源：${scan.sources.join(' + ')}；不是 ACP 查询（ACP 没有列会话的能力）。`);
  for (const profile of scan.profiles) {
    const total = profile.processes.length + profile.omitted;
    lines.push(`${profile.label}（${profile.name}）：${profile.scanned ? profileCountText(profile) : '未启用，没有扫'}`);
    for (const note of profile.notes) lines.push(`  ${note}`);
    if (!profile.scanned || total === 0) continue;
    const shown = includeIdle ? profile.processes : profile.processes.filter((item) => item.activity !== 'idle');
    for (const item of shown) lines.push(processLine(item, now, options.timeZone));
    const hidden = profile.processes.length - shown.length;
    if (hidden > 0) lines.push(`- ……${hidden} 个空闲的没列（include_idle=true 可列出）`);
    if (profile.omitted > 0) lines.push(`- ……另有 ${profile.omitted} 个没列出（limit）`);
  }
  if (scan.ownProcesses > 0) lines.push(`（CPM-o Desktop 自己派出的子智能体进程 ${scan.ownProcesses} 个没重复列，见 agent_status。）`);
  for (const problem of scan.problems) lines.push(`注意：${problem}`);
  return truncateUtf8(lines.join('\n'), LOCAL_SCAN_MAX_BYTES);
}
