/** CPM-o Desktop 小钢炮图标。完整字标资源见同目录的 cpmo-desktop-xiaogangpao-lockup.svg。 */
import logoUrl from './cpmo-desktop-xiaogangpao.svg';

export function ModelBestLogo({ height = 14, label, className }: { height?: number; label?: string; className?: string }) {
  return (
    <img
      className={className}
      src={logoUrl}
      alt={label ?? ''}
      aria-hidden={label ? undefined : true}
      width={height}
      height={height}
      draggable={false}
      style={{ display: 'block', flex: 'none' }}
    />
  );
}
