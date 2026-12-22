/**
 * 子智能体审批的口头批准档：low / medium 可以在语音里说「可以」批准（只给单次允许）；high 只能在屏幕上点。
 * high = 删除 / 推送 / 改写历史 / 提权 / 越出工作区（escalateRisk 判成 unknown）/ 改写配置 / 谨慎档下的联网 /
 * CLI 自己要求人工确认（forceAsk）。拿不准一律 high：语音可能误听，也可能是旁人在说话。
 */
import type { AuthorizeRisk } from '@cpmo/protocol';
import type { AgentPermissionAsk } from './types';

const DESTRUCTIVE_COMMAND = new RegExp(
  [
    String.raw`(^|[\s;&|(])(sudo|doas|su)\s`,
    String.raw`(^|[\s;&|(])(rm|rmdir|unlink|shred|mkfs\S*|dd|truncate|del|erase|rd)\s`,
    String.raw`remove-item`,
    String.raw`git\s+(\S+\s+)*?(push|reset\s+--hard|clean|rebase|filter-branch|filter-repo|reflog\s+expire|gc\s+--prune|update-ref\s+-d|stash\s+(drop|clear))`,
    String.raw`git\s+(\S+\s+)*?(checkout|restore)\s+(\S+\s+)*?(--\s|\.\s*$|--source)`,
    String.raw`git\s+(\S+\s+)*?branch\s+(\S+\s+)*?-[a-zA-Z]*D`,
    String.raw`git\s+(\S+\s+)*?tag\s+(\S+\s+)*?-d`,
    String.raw`(curl|wget|iwr|invoke-webrequest)\b[^|]*\|\s*(sudo\s+)?(ba|z|fi)?sh\b`,
    String.raw`\b(npm|pnpm|yarn|cargo|twine|gem)\s+(\S+\s+)*?publish\b`,
    String.raw`\b(kubectl|helm)\s+(\S+\s+)*?(delete|uninstall)\b`,
    String.raw`\bdocker\s+(\S+\s+)*?(rm|rmi|prune|system\s+prune|volume\s+rm)\b`,
    String.raw`\bfind\b.*\s-delete\b`,
    String.raw`\bchmod\s+(-\S+\s+)*-R\b|\bchown\b`,
    String.raw`\b(drop\s+(table|database|schema)|truncate\s+table)\b`,
    String.raw`\b(shutdown|reboot|halt|killall|pkill)\b|\bkill\s+-9\b`,
    String.raw`>\s*/dev/(sd|disk|nvme)`,
  ].join('|'),
  'i',
);

const DESTRUCTIVE_TOOL = /(^|[_\-\s.])(delete|remove|rm|move|rename|push)([_\-\s.]|$)/i;

export interface VoiceRiskInput {
  /** escalateRisk 之后的风险（越界读写已是 unknown，配置路径已是 config）。 */
  risk: AgentPermissionAsk['risk'];
  tool: string;
  /** 命令原文 / 参数摘要（判定删除、推送等）。 */
  input: string;
  forceAsk?: boolean;
  /** 用户当前权限档（cautious 下联网升 high）。 */
  tier?: string;
}

export function approvalVoiceRisk(request: VoiceRiskInput): AuthorizeRisk {
  if (request.forceAsk === true) return 'high';
  if (DESTRUCTIVE_TOOL.test(request.tool)) return 'high';
  switch (request.risk) {
    case 'config':
    case 'unknown':
      return 'high';
    case 'network':
      return request.tier === 'cautious' ? 'high' : 'medium';
    case 'exec':
      return DESTRUCTIVE_COMMAND.test(request.input) ? 'high' : 'medium';
    case 'write':
      return DESTRUCTIVE_COMMAND.test(request.input) ? 'high' : 'low';
    case 'read':
      return 'low';
    default:
      return 'high';
  }
}
