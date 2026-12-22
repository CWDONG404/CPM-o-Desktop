/**
 * REST 统一壳对象 ApiResponse{code,msg,data}（工程要求 §7）。
 */
import { z } from 'zod';
import { API_CODE } from './constants';

export interface ApiResponse<T> {
  code: number;
  msg: string;
  data: T;
}

export const apiResponseSchema = <T extends z.ZodTypeAny>(data: T) =>
  z.object({
    code: z.number().int(),
    msg: z.string(),
    data,
  });

export function ok<T>(data: T, msg = 'ok'): ApiResponse<T> {
  return { code: API_CODE.OK, msg, data };
}

export function fail(msg: string, code: number = API_CODE.ERROR): ApiResponse<null> {
  return { code, msg, data: null };
}
