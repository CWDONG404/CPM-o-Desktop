/**
 * 前端生成文件的下载（WKWebView 兼容）：浏览器里走 blob + a[download]；
 * 桌面客户端里 WKWebView 不处理 blob 下载（点了没反应），改由后端写到「下载」文件夹。
 */
import { message } from 'antd';
import { saveDownload } from '../api/app';
import { isDesktop } from './bridge';

/** 保存文本文件（JSON/CSV/Markdown…）；返回落盘路径（浏览器里返回 undefined）。 */
export async function saveTextFile(filename: string, text: string, mime = 'text/plain;charset=utf-8'): Promise<string | undefined> {
  if (isDesktop()) {
    try {
      const { file } = await saveDownload(filename, text);
      void message.success(`已保存到「下载」：${file.split('/').pop() ?? filename}`);
      return file;
    } catch (error) {
      void message.error(`保存失败：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  // 同步 revoke 在个别浏览器会打断下载：留一拍
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return undefined;
}

/** 保存 JSON（两空格缩进）。 */
export function saveJsonFile(filename: string, payload: unknown): Promise<string | undefined> {
  return saveTextFile(filename, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
}
