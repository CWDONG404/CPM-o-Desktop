/**
 * 请求层：统一解 ApiResponse 壳（组件里禁止直接 fetch）。
 */
import type { ApiResponse } from '../types/api';
import { intlTag, useLocaleStore } from '../i18n/locale';

const API_BASE = '/api/v1';

/** 每个请求带上当前界面语言（Accept-Language），服务端文案本地化时据此选语言；现阶段服务端仍回原文。 */
function baseHeaders(extra?: Record<string, string>): Record<string, string> {
  return { 'Accept-Language': intlTag(useLocaleStore.getState().locale), ...extra };
}

/**
 * 接口错误：message 仍是服务端 msg（既有 `error.message` 用法不变），另带 HTTP 状态码——
 * 调用方据此区分「资源已不在」（404，如停止已结束的任务）与真失败。
 */
export class ApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(message: string, status: number, path: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.path = path;
  }
}

async function unwrap<T>(response: Response, path: string): Promise<T> {
  const body = (await response.json().catch(() => null)) as ApiResponse<T> | null;
  if (body === null) {
    throw new ApiError(`HTTP ${response.status}: ${path}`, response.status, path);
  }
  if (body.code !== 0) {
    throw new ApiError(body.msg, response.status, path);
  }
  return body.data;
}

export async function apiGet<T>(path: string): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, { headers: baseHeaders() });
  return unwrap<T>(response, path);
}

export async function apiPost<T>(path: string, payload?: unknown): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: baseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload ?? {}),
  });
  return unwrap<T>(response, path);
}

export async function apiPut<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'PUT',
    headers: baseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return unwrap<T>(response, path);
}

export async function apiPatch<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'PATCH',
    headers: baseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return unwrap<T>(response, path);
}

export async function apiDelete<T>(path: string): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, { method: 'DELETE', headers: baseHeaders() });
  return unwrap<T>(response, path);
}

/** 二进制端点（如照片原图 image/jpeg）：不走 ApiResponse 壳；非 2xx 抛 ApiError（带状态码）。 */
export async function apiGetBlob(path: string): Promise<Blob> {
  const response = await fetch(`${API_BASE}${path}`, { headers: baseHeaders() });
  if (!response.ok) throw new ApiError(`HTTP ${response.status}: ${path}`, response.status, path);
  return response.blob();
}

/** 纯文本端点（如 /docs.md 接口文档）：不走 ApiResponse 壳。 */
export async function apiGetText(path: string): Promise<string> {
  const response = await fetch(`${API_BASE}${path}`, { headers: baseHeaders() });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${path}`);
  return response.text();
}
