
export function ModelBestLogo({ height = 14, label, className }: { height?: number; label?: string; className?: string }) {
  return (
      className={className}
      aria-hidden={label ? undefined : true}
      style={{ display: 'block', flex: 'none' }}
  );
}
