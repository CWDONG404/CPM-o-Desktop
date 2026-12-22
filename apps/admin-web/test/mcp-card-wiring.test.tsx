/**
 * server 卡片与工具清单的接线（McpServerCard / McpToolList）：
 * - 删除必须经 Popconfirm，文案写明「会断开并注销其 N 个工具」；菜单里点「删除」只打开确认、不直接删；确认后才调 onDelete；
 *   配置文件提供 mcp.servers 时编辑 / 删除置灰；
 * - 「全部停用 / 全部启用」一次把当前列出的全部注册名交给 setBackground（一次批量写），不逐个调。
 * 静态渲染拿不到 antd 弹层（走 portal）、也点不了按钮，这里把 Popconfirm / Dropdown / Button 换成记录 props 的薄壳，直接检查接线。
 */
import type { MenuProps } from 'antd';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  popconfirm: [] as Array<Record<string, unknown>>,
  dropdown: [] as Array<{ menu: MenuProps }>,
  button: [] as Array<Record<string, unknown>>,
}));

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  const React = await import('react');
  const passthrough = (store: Array<Record<string, unknown>>) =>
    function Stub(props: Record<string, unknown>) {
      store.push(props);
      return React.createElement(React.Fragment, null, props.children as never);
    };
  return {
    ...actual,
    Popconfirm: passthrough(captured.popconfirm),
    Dropdown: passthrough(captured.dropdown as never),
    Button: passthrough(captured.button),
  };
});

import { McpServerCard, type McpServerCardProps } from '../src/components/capabilities/mcp/McpServerCard';
import { McpToolList } from '../src/components/capabilities/mcp/McpToolList';
import type { McpToolControls } from '../src/components/capabilities/mcp/useMcpToolControls';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { docs, github } from './mcp-fixtures';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').mcp;

const controls: McpToolControls = {
  background: () => true,
  backgroundBlocked: undefined,
  switchesLoading: false,
  switchesError: null,
  backgroundPending: () => false,
  bulkPending: false,
  setBackground: async () => undefined,
  directAvailable: true,
  directFailed: false,
  directLocked: false,
  direct: () => false,
  directPending: () => false,
  directWriting: false,
  setDirect: async () => undefined,
  needsAuthorization: () => false,
  brainTool: () => undefined,
  counts: () => ({ backgroundOn: 2, total: 2, direct: 0 }),
};

function renderCard(overrides: Partial<McpServerCardProps> = {}) {
  captured.popconfirm.length = 0;
  captured.dropdown.length = 0;
  const onDelete = vi.fn();
  const onRefresh = vi.fn();
  const onEdit = vi.fn();
  renderToStaticMarkup(
    <McpServerCard
      server={docs}
      controls={controls}
      expanded={false}
      onExpandedChange={() => undefined}
      toggling={false}
      refreshing={false}
      deleting={false}
      onToggle={() => undefined}
      onRefresh={onRefresh}
      onEdit={onEdit}
      onDelete={onDelete}
      {...overrides}
    />,
  );
  const popconfirm = captured.popconfirm.at(-1) as Record<string, unknown> & { onConfirm: () => void; okButtonProps: { danger?: boolean } };
  const menu = (captured.dropdown.at(-1) as { menu: MenuProps }).menu;
  const click = (key: string) => menu.onClick?.({ key, keyPath: [key], domEvent: { stopPropagation: () => undefined } } as never);
  const item = (key: string) => (menu.items ?? []).find((entry) => entry !== null && 'key' in entry && entry.key === key) as { disabled?: boolean; danger?: boolean };
  return { popconfirm, click, item, onDelete, onRefresh, onEdit };
}

beforeEach(() => seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' }));

describe('McpServerCard · 删除确认', () => {
  it('Popconfirm 文案写明会断开并注销其 N 个工具；初始不打开；确认按钮为危险样式', () => {
    const { popconfirm } = renderCard();
    expect(popconfirm.title).toBe(zh.server.deleteTitle('Docs Search'));
    expect(popconfirm.description).toBe(zh.server.deleteBody(2));
    expect(String(popconfirm.description)).toContain('注销其 2 个工具');
    expect(popconfirm.open).toBe(false);
    expect(popconfirm.okButtonProps.danger).toBe(true);
  });

  it('菜单点「删除」只打开确认，不直接删；确认后才调 onDelete（一次）', () => {
    const { popconfirm, click, onDelete } = renderCard();
    click('delete');
    expect(onDelete).not.toHaveBeenCalled();
    popconfirm.onConfirm();
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('菜单的刷新 / 编辑直接生效；停用的 server 不能刷新；配置文件锁定时编辑 / 删除置灰', () => {
    const { click, item, onRefresh, onEdit } = renderCard();
    click('refresh');
    click('edit');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(item('delete').danger).toBe(true);
    expect(renderCard({ server: { ...docs, enabled: false } }).item('refresh').disabled).toBe(true);
    const locked = renderCard({ fileHint: 'mcp.servers 由配置文件提供' });
    expect(locked.item('edit').disabled).toBe(true);
    expect(locked.item('delete').disabled).toBe(true);
  });
});

describe('McpToolList · 整组开关', () => {
  it('「全部停用」把当前列出的 9 个注册名一次交给 setBackground(…, false)；「全部启用」同理', () => {
    captured.button.length = 0;
    const setBackground = vi.fn(async () => undefined);
    renderToStaticMarkup(<McpToolList server={github} controls={{ ...controls, setBackground }} />);
    const bulk = (which: string) => captured.button.find((props) => props['data-bulk'] === which) as { onClick: () => void; disabled?: boolean };
    // 全部开着：「全部启用」禁用、「全部停用」可点
    expect(bulk('on').disabled).toBe(true);
    expect(bulk('off').disabled).toBe(false);
    bulk('off').onClick();
    expect(setBackground).toHaveBeenCalledTimes(1);
    expect(setBackground).toHaveBeenCalledWith(github.tools.map((tool) => tool.registeredName), false);
    bulk('on').onClick();
    expect(setBackground).toHaveBeenLastCalledWith(github.tools.map((tool) => tool.registeredName), true);
  });
});
