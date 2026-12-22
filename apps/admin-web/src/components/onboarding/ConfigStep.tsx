/**
 * 引导向导 · 配置步骤通用容器：useConfig 加载 → 子集形态 ConfigForm（only 字段平铺）→ 保存后失效体检缓存并进下一步。
 *
 * - onSave 收到 `{}`（没改动）直接下一步；有改动走 useConfigMutation，成功 toast「已保存」+ 失效 ['health','precheck']
 *   （步骤栏状态小图标随之刷新）+ 下一步；失败原样弹服务端 msg（含「由配置文件提供」的 400 拒写）。
 * - descriptor.checkable 的 namespace 出「测试连接」按钮（ConfigForm 自带），结果用 Alert 显示连通 / 不通 + detail。
 * - only 里有 source='file' 的字段时顶部一行提示「以下 N 项由配置文件提供，这里只读」（控件本身已由 ConfigForm 置只读并打标签）。
 * - 字段说明用 ConfigForm 的就地渲染。文案走 useMessages()（m.onboarding.config / m.common）。
 * - prepareChanges：有改动时保存前再加工一次（进阶的语音 / 任务模型步用它把账户来源的 activeEntryId 一并清空，见 customChoice.ts）。
 */
import { type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Spin, Typography, message } from 'antd';
import { ConfigForm } from '../ConfigForm';
import { useConfig, useConfigCheck, useConfigMutation } from '../../hooks/useConfig';
import { PRECHECK_QUERY_KEY } from '../../hooks/useSetupChecklist';
import { useMessages } from '../../i18n/messages';
import { TEXT_SECONDARY } from '../../theme/tokens';
import type { ConfigNamespaceDescriptor } from '../../types/api';
import type { OnboardingStep } from './steps';

export interface ConfigStepProps {
  step: OnboardingStep;
  /** 保存成功 / 无改动时进入下一步。 */
  onNext: () => void;
  /** 「跳过这一步」：不保存、不标记完成，直接下一步。 */
  onSkip: () => void;
  /** 表单上方的追加内容（如权限档位卡）。 */
  above?: ReactNode;
  /** 表单下方的追加内容（如 MiniCPM-o 5.5 原生配方拉取）。 */
  below?: ReactNode;
  /** 挂载后滚到并高亮的字段。 */
  focusField?: string;
  /** 枚举选项显示名（透传 ConfigForm，如语音转写的「转写方式 / 本机模型」）。 */
  enumLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** 有改动时保存前的加工（拿到改动与当前配置面，返回真正要写的键值）。 */
  prepareChanges?: (changed: Record<string, unknown>, descriptor: ConfigNamespaceDescriptor | undefined) => Record<string, unknown>;
}

export function ConfigStep({ step, onNext, onSkip, above, below, focusField, enumLabels, prepareChanges }: ConfigStepProps) {
  const m = useMessages();
  const namespace = step.namespace ?? '';
  const only = step.only ?? [];
  const { data, isLoading, error, refetch } = useConfig(namespace);
  const mutation = useConfigMutation(namespace);
  const check = useConfigCheck(namespace);
  const queryClient = useQueryClient();

  const handleSave = (changed: Record<string, unknown>): void => {
    if (Object.keys(changed).length === 0) {
      onNext();
      return;
    }
    mutation.mutate(prepareChanges !== undefined ? prepareChanges(changed, data) : changed, {
      onSuccess: (result) => {
        void message.success(m.common.savedVersion(result.version));
        // 体检结果跟着刷新：步骤栏小图标与完成页清单立刻反映新配置
        void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
        onNext();
      },
      onError: (mutationError) => void message.error(String(mutationError.message)),
    });
  };

  if (isLoading) return <Spin style={{ display: 'block', margin: '64px auto' }} />;
  if (error) {
    return (
      <Alert
        type="error"
        showIcon
        message={m.onboarding.config.loadFailed(namespace)}
        description={String(error)}
        action={
          <Button size="small" onClick={() => void refetch()}>
            {m.common.retry}
          </Button>
        }
      />
    );
  }
  if (!data) return null;

  // only 范围内由配置文件提供的字段（配置文件 > 设置页 > 默认：这些项在此只读）
  const fileFields = data.fields.filter((field) => only.includes(field.key) && field.source === 'file');
  const fileSources = [...new Set(fileFields.map((field) => field.sourceFile ?? m.onboarding.config.fileFallbackName))];

  return (
    <div className="cpm-onboarding-config-step" data-namespace={namespace}>
      {step.intro !== '' && (
        <Typography.Paragraph style={{ color: TEXT_SECONDARY, fontSize: 13.5, lineHeight: 1.7, marginBottom: 18 }}>{step.intro}</Typography.Paragraph>
      )}
      {above}
      {fileFields.length > 0 && (
        <Alert
          style={{ marginBottom: 16 }}
          type="info"
          showIcon
          message={m.onboarding.config.fileProvided(fileFields.length)}
          description={
            <>
              {m.onboarding.config.fileProvidedEdit(fileFields.map((field) => field.uiHint.label))}
              {fileSources.map((file) => (
                <Typography.Text key={file} code style={{ marginInline: 4, wordBreak: 'break-all' }}>
                  {file}
                </Typography.Text>
              ))}
              {m.onboarding.config.fileProvidedRestart}
            </>
          }
        />
      )}
      {check.data !== undefined && (
        <Alert
          style={{ marginBottom: 16 }}
          type={check.data.ok ? 'success' : 'warning'}
          showIcon
          message={check.data.ok ? m.onboarding.config.reachable(check.data.latencyMs) : m.onboarding.config.unreachable}
          description={check.data.detail}
          closable
          onClose={() => check.reset()}
        />
      )}
      {check.error !== null && (
        <Alert style={{ marginBottom: 16 }} type="error" showIcon message={m.onboarding.config.checkFailed} description={String(check.error)} closable onClose={() => check.reset()} />
      )}
      {/* key 绑定版本：保存 / 刷新后表单状态与服务端对齐 */}
      <ConfigForm
        key={`${data.namespace}:v${data.version}`}
        descriptor={data}
        only={only}
        saving={mutation.isPending}
        submitLabel={m.common.saveAndContinue}
        extraActions={
          <Button onClick={onSkip} disabled={mutation.isPending}>
            {m.common.skipStep}
          </Button>
        }
        onSave={handleSave}
        onCheck={(draft) => check.mutate(draft)}
        checking={check.isPending}
        {...(focusField !== undefined ? { focusField } : {})}
        {...(enumLabels !== undefined ? { enumLabels } : {})}
      />
      {below !== undefined && <div style={{ marginTop: 20 }}>{below}</div>}
    </div>
  );
}
