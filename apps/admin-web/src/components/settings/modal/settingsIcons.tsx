/**
 * 设置弹窗的图标（唯一来源）：左栏 11 个分组各一个，开发者组的 8 个观测页各一个。
 * 分组 key 与 settingsSections.SETTINGS_SECTION_KEYS 一一对应（Record 类型保证不漏；单测再钉一遍）。
 */
import {
  ApartmentOutlined,
  ApiOutlined,
  BgColorsOutlined,
  CodeOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  FileSearchOutlined,
  GlobalOutlined,
  HistoryOutlined,
  InfoCircleOutlined,
  MessageOutlined,
  MonitorOutlined,
  NodeIndexOutlined,
  ProfileOutlined,
  ReadOutlined,
  SafetyCertificateOutlined,
  SmileOutlined,
  SoundOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import type { ReactNode } from 'react';
import type { DiagPageKey, SettingsSectionKey } from '../settingsSections';

export const SETTINGS_SECTION_ICONS: Readonly<Record<SettingsSectionKey, ReactNode>> = {
  models: <ApiOutlined />,
  voice: <SoundOutlined />,
  conversation: <MessageOutlined />,
  prompts: <ProfileOutlined />,
  permission: <SafetyCertificateOutlined />,
  data: <DatabaseOutlined />,
  appearance: <BgColorsOutlined />,
  pet: <SmileOutlined />,
  browser: <GlobalOutlined />,
  diagnostics: <MonitorOutlined />,
  about: <InfoCircleOutlined />,
};

export const DIAG_PAGE_ICONS: Readonly<Record<DiagPageKey, ReactNode>> = {
  topology: <ApartmentOutlined />,
  monitoring: <DashboardOutlined />,
  interaction: <SwapOutlined />,
  trace: <FileSearchOutlined />,
  sessions: <HistoryOutlined />,
  executor: <CodeOutlined />,
  bus: <NodeIndexOutlined />,
  'api-docs': <ReadOutlined />,
};

export function sectionIcon(key: SettingsSectionKey): ReactNode {
  return SETTINGS_SECTION_ICONS[key];
}

export function diagPageIcon(page: DiagPageKey): ReactNode {
  return DIAG_PAGE_ICONS[page];
}
