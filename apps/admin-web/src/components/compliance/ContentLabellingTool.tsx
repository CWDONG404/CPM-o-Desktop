import { useRef, useState } from 'react';
import { Button, Input, Modal, Space, message } from 'antd';
import { saveJsonFile } from '../../desktop/download';
import { AI_CONTENT_LABEL, contentProvenance } from './contentLabel';

/** Only produces labelled copies. There is deliberately no removal/disable option. */
export function ContentLabellingTool() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const id = useRef('');
  const metadata = () => contentProvenance(id.current);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`【${AI_CONTENT_LABEL}】\n${text}\n\n来源：CPM-o Desktop · 内容编号：${id.current}`);
      void message.success('已复制含 AI 标识的文本');
    } catch {
      void message.error('复制失败，请使用导出功能');
    }
  };
  const download = async () => {
    setBusy(true);
    try {
      await saveJsonFile(`ai-content-${id.current}.json`, { metadata: { content_provenance: metadata() }, content: text });
    } finally { setBusy(false); }
  };
  return <>
    <Button onClick={() => { id.current = crypto.randomUUID(); setText(''); setOpen(true); }}>为内容添加 AI 标识</Button>
    <Modal title="为内容添加 AI 标识" open={open} onCancel={() => setOpen(false)} footer={null}>
      <p>将 AI 生成文本粘贴到下方。复制时添加可见标识；导出 JSON 时写入来源、内容编号等元数据。</p>
      <Input.TextArea aria-label="需要添加 AI 标识的内容" value={text} rows={8} onChange={(event) => { id.current = crypto.randomUUID(); setText(event.target.value); }} />
      <Space wrap style={{ marginTop: 12 }}>
        <Button disabled={text.trim() === ''} onClick={() => void copy()}>复制含标识文本</Button>
        <Button type="primary" loading={busy} disabled={text.trim() === ''} onClick={() => void download()}>导出带标识 JSON</Button>
      </Space>
    </Modal>
  </>;
}
