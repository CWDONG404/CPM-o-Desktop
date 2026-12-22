/**
 * 照片（admin-server /api/v1/photos）：MiniCPM-o 5.5 用 take_photo 拍下的高清照片；coding 前台只用来显示随委派交给 agent 的那几张。
 */

/** 图片地址（image/jpeg，原尺寸；直接给 <img src>）。内容不可变，浏览器可长期缓存。 */
export const photoImageUrl = (id: string): string => `/api/v1/photos/${encodeURIComponent(id)}/image`;
