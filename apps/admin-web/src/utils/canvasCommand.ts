/**
 * 画布模板的后台复现口令（画布页模板详情「一行可复制」用）：show_canvas 的 template 填 `tpl:<模板 id>` 引用收藏模板，
 * title 是工具必填参数；data 照模板的数据示例形状由调用方另填（免数据画板不用传）。
 * 参数名与 core plugins/canvas 的 show_canvas 工具定义一致；字符串按 JSON 转义（模板名里有引号也能原样粘贴）。
 */
export const TEMPLATE_REF_PREFIX = 'tpl:';

export function templateRef(id: string): string {
  return `${TEMPLATE_REF_PREFIX}${id}`;
}

export function showCanvasCommand(template: { id: string; name: string }): string {
  return `show_canvas(template=${JSON.stringify(templateRef(template.id))}, title=${JSON.stringify(template.name)})`;
}
