import { derivePetStatus, type ConnectingDetail, type PetStatus, type PetStatusInput } from '../../pet/status';
export function deriveVoiceOrbState(input: VoiceOrbInput): { state: VoiceOrbState; pet: PetStatus; errorText?: string; connecting?: ConnectingDetail } {
    // 连接中：带上细分（排队 / 模型准备中 / 上下文处理中），状态行据此如实显示，而不是一律「正在连接…」
    case 'connecting':
      return { state: 'connecting', pet: 'connecting', ...(view.connecting !== undefined ? { connecting: view.connecting } : {}) };
