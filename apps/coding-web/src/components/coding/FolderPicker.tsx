/**
 * 选工作区目录：服务端列子目录（GET /coding/browse，只读、只列文件夹），逐级点进去，「选这个文件夹」把路径交回表单。
 * 浏览器与桌面客户端同一套（admin-server 就在本机）；手填路径照样可用。
 */
import { useEffect, useState } from 'react';
import { ArrowUpOutlined, FolderOutlined, BranchesOutlined } from '@ant-design/icons';
import { Button, Spin, Tag, Typography } from 'antd';
import type { CodingDirListing } from '@cpmo/protocol';
import { browseCodingDirectory } from '../../api/coding';
import { useMessages } from '../../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';

interface FolderPickerProps {
  /** 从哪里开始（缺省 = 主目录；不存在时回落主目录）。 */
  start?: string;
  onChoose: (dir: string) => void;
}

const basename = (dir: string): string => dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;

export function FolderPicker({ start, onChoose }: FolderPickerProps) {
  const words = useMessages().coding.workspaces;
  const [listing, setListing] = useState<CodingDirListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = async (dir?: string, fallbackHome = false): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setListing(await browseCodingDirectory(dir));
    } catch (err) {
      if (fallbackHome && dir !== undefined) {
        await open(undefined);
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void open(start !== undefined && start.trim() !== '' ? start.trim() : undefined, true);
    // 只在挂载时按起点打开一次；之后由用户点击导航
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="cpm-coding-folder-picker" style={{ border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 10, padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {listing !== null && listing.shortcuts.length > 0 && (
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {listing.shortcuts.map((shortcut) => (
            <Button key={shortcut.path} size="small" autoInsertSpace={false} onClick={() => void open(shortcut.path)} type={shortcut.path === listing.path ? 'primary' : 'default'}>
              {words.picker.shortcuts[shortcut.key] ?? shortcut.key}
            </Button>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Button size="small" autoInsertSpace={false} icon={<ArrowUpOutlined />} disabled={listing?.parent === undefined || loading} onClick={() => listing?.parent !== undefined && void open(listing.parent)}>
          {words.picker.up}
        </Button>
        <span style={{ flex: 1, minWidth: 0, fontFamily: FONT_UTILITY, fontSize: 12, overflowWrap: 'anywhere' }}>{listing?.path ?? ''}</span>
        {listing?.git === true && <Tag style={{ margin: 0 }}>{words.kindGit}</Tag>}
      </div>
      <div style={{ maxHeight: 240, overflowY: 'auto', display: 'flex', flexDirection: 'column' }} aria-busy={loading}>
        {loading && listing === null ? (
          <div style={{ padding: 16, textAlign: 'center' }}>
            <Spin size="small" /> <span style={{ color: TEXT_SECONDARY, fontSize: 12 }}>{words.picker.loading}</span>
          </div>
        ) : error !== null ? (
          <Typography.Text type="danger" style={{ fontSize: 12 }}>
            {error}
          </Typography.Text>
        ) : listing !== null && listing.entries.length === 0 ? (
          <span style={{ color: TEXT_SECONDARY, fontSize: 12, padding: '8px 4px' }}>{words.picker.empty}</span>
        ) : (
          listing?.entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="cpm-coding-folder-row"
              onClick={() => void open(entry.path)}
              onDoubleClick={() => onChoose(entry.path)}
              title={entry.path}
            >
              {entry.git ? <BranchesOutlined /> : <FolderOutlined />}
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{entry.name}</span>
              {entry.git && <Tag style={{ margin: 0 }}>{words.kindGit}</Tag>}
              {entry.registered && (
                <Tag color="blue" style={{ margin: 0 }}>
                  {words.picker.registered}
                </Tag>
              )}
            </button>
          ))
        )}
        {listing?.truncated === true && <span style={{ color: TEXT_SECONDARY, fontSize: 12, padding: '6px 4px' }}>{words.picker.truncated}</span>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Button type="primary" size="small" disabled={listing === null || !listing.selectable || loading} onClick={() => listing !== null && onChoose(listing.path)}>
          {words.picker.choose(listing !== null && listing.selectable ? basename(listing.path) : undefined)}
        </Button>
        <span style={{ fontSize: 12, color: listing !== null && !listing.selectable ? STATUS_WARNING : TEXT_SECONDARY }}>
          {listing !== null && !listing.selectable ? words.picker.notSelectable : words.picker.openHint}
        </span>
      </div>
    </div>
  );
}
