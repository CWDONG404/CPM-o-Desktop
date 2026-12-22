/**
 * 桌面壳能力（外观契约：壳 → sidecar 环境变量 CPM_DESKTOP_SHELL_FEATURES）→ GET /api/v1/app/info 的 shell 字段：
 * 解析（去空白 / 去重 / 保序、未知 material 按 none、overlay 与原生玻璃标志）、非桌面或未注入 → null、路由原样回传。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAppInfo,
  parseShellFeatures,
  resolveAppEnvironment,
  SHELL_FEATURES_ENV,
  SHELL_NATIVE_GLASS_FEATURE,
  type AppVersionInfo,
} from '../src/app-info';
import { createAppRouter } from '../src/routes-app';

const VERSION: AppVersionInfo = {
  product: 'cpm-harness',
  version: '0.1.3',
  commit: 'abc1234',
  builtAt: '2026-09-29T00:00:00Z',
  channel: 'darwin-arm64',
  node: 'v22.23.3',
  fromPackage: true,
};

describe('parseShellFeatures', () => {
  it('macOS 26+：liquid-glass + overlay + 原生玻璃开关', () => {
    expect(parseShellFeatures('appearance-v1,material=liquid-glass,titlebar=overlay,native-glass')).toEqual({
      features: ['appearance-v1', 'material=liquid-glass', 'titlebar=overlay', 'native-glass'],
      material: 'liquid-glass',
      titlebarOverlay: true,
      nativeGlass: true,
    });
    expect(SHELL_NATIVE_GLASS_FEATURE).toBe('native-glass');
  });

  it('老壳 / 本机 WKWebView 没有原生玻璃开关：不带 native-glass → nativeGlass=false', () => {
    expect(parseShellFeatures('appearance-v1,material=liquid-glass,titlebar=overlay')).toEqual({
      features: ['appearance-v1', 'material=liquid-glass', 'titlebar=overlay'],
      material: 'liquid-glass',
      titlebarOverlay: true,
      nativeGlass: false,
    });
    // 只认整词：别的写法不算
    expect(parseShellFeatures('appearance-v1,native-glass=1,nativeglass')?.nativeGlass).toBe(false);
    expect(parseShellFeatures(' native-glass ,appearance-v1')?.nativeGlass).toBe(true);
  });

  it('macOS 13–25 / Windows 11 / Windows 10', () => {
    expect(parseShellFeatures('appearance-v1,material=vibrancy,titlebar=overlay')?.material).toBe('vibrancy');
    expect(parseShellFeatures('appearance-v1,material=mica')).toEqual({
      features: ['appearance-v1', 'material=mica'],
      material: 'mica',
      titlebarOverlay: false,
      nativeGlass: false,
    });
    expect(parseShellFeatures('appearance-v1,material=acrylic')?.material).toBe('acrylic');
  });

  it('只有 appearance-v1 / 未知材质 → none；去空白、去重、保序', () => {
    expect(parseShellFeatures('appearance-v1')).toEqual({
      features: ['appearance-v1'],
      material: 'none',
      titlebarOverlay: false,
      nativeGlass: false,
    });
    expect(parseShellFeatures(' appearance-v1 , ,material=plasma,appearance-v1,future-x ')).toEqual({
      features: ['appearance-v1', 'material=plasma', 'future-x'],
      material: 'none',
      titlebarOverlay: false,
      nativeGlass: false,
    });
  });

  it('非桌面、未设置、全空 → null', () => {
    expect(parseShellFeatures('appearance-v1,material=mica', false)).toBeNull();
    expect(parseShellFeatures(undefined)).toBeNull();
    expect(parseShellFeatures('')).toBeNull();
    expect(parseShellFeatures(' , ,')).toBeNull();
  });
});

describe('resolveAppEnvironment / buildAppInfo 的 shell', () => {
  // 故意用旧名：这组用例顺带覆盖「仓外还在设 CPM_HARNESS_HOME」的回落路径（新名口径见 env-names.test.ts）
  const base = { CPM_HARNESS_HOME: path.join(os.tmpdir(), 'cpmh-shell-info-home') };

  it('桌面 + 注入了能力 → shell 对象', () => {
    const env = { ...base, CPM_DESKTOP: '1', [SHELL_FEATURES_ENV]: 'appearance-v1,material=liquid-glass,titlebar=overlay,native-glass' };
    const environment = resolveAppEnvironment(env);
    expect(environment.shell).toEqual({
      features: ['appearance-v1', 'material=liquid-glass', 'titlebar=overlay', 'native-glass'],
      material: 'liquid-glass',
      titlebarOverlay: true,
      nativeGlass: true,
    });
    expect(buildAppInfo(VERSION, environment, { canAutoInstall: false }).shell).toEqual(environment.shell);
  });

  it('非桌面（即使环境变量在）/ 桌面但壳没注入（旧壳）→ null', () => {
    expect(resolveAppEnvironment({ ...base, [SHELL_FEATURES_ENV]: 'appearance-v1,material=mica' }).shell).toBeNull();
    const oldShell = resolveAppEnvironment({ ...base, CPM_DESKTOP: '1' });
    expect(oldShell.shell).toBeNull();
    expect(buildAppInfo(VERSION, oldShell, { canAutoInstall: false }).shell).toBeNull();
  });

  it('environment 不带 shell 字段（测试 / 旧调用方）→ null', () => {
    const environment = resolveAppEnvironment({ ...base, CPM_DESKTOP: '1' });
    delete environment.shell;
    expect(buildAppInfo(VERSION, environment, { canAutoInstall: false }).shell).toBeNull();
  });
});

describe('GET /api/v1/app/info', () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function info(env: NodeJS.ProcessEnv): Promise<any> {
    const app = express();
    app.use(
      '/api/v1/app',
      createAppRouter({
        environment: resolveAppEnvironment(env),
        version: VERSION,
        evaluateInstall: () => ({ canAutoInstall: false, reason: '测试' }),
      }),
    );
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/app/info`);
    return ((await res.json()) as { data: unknown }).data;
  }

  it('shell 原样回传；非桌面为 null', async () => {
    const home = path.join(os.tmpdir(), 'cpmh-shell-info-route');
    const desktop = await info({ CPM_HARNESS_HOME: home, CPM_DESKTOP: '1', [SHELL_FEATURES_ENV]: 'appearance-v1,material=vibrancy,titlebar=overlay' });
    expect(desktop.shell).toEqual({
      features: ['appearance-v1', 'material=vibrancy', 'titlebar=overlay'],
      material: 'vibrancy',
      titlebarOverlay: true,
      nativeGlass: false,
    });
    const mac26 = await info({
      CPM_HARNESS_HOME: home,
      CPM_DESKTOP: '1',
      [SHELL_FEATURES_ENV]: 'appearance-v1,material=liquid-glass,titlebar=overlay,native-glass',
    });
    expect(mac26.shell.nativeGlass).toBe(true);
    expect(mac26.shell.features).toContain('native-glass');
    expect((await info({ CPM_HARNESS_HOME: home })).shell).toBeNull();
  });
});
