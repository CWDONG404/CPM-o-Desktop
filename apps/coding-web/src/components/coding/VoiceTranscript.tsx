import { AI_CONTENT_LABEL, contentLabellingEnabled } from '../compliance/contentLabel';
        {/* AI 身份标签：只在承担境内发行合规义务的发行版出（判断读发行口径），其余发行版只剩说话人名 */}
        {entry.role === 'user' ? you : contentLabellingEnabled() ? `${assistant} · ${AI_CONTENT_LABEL}` : assistant}
