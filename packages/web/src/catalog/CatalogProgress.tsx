export interface CatalogProgressProps {
  readonly loading: boolean;
  readonly completed: number;
  readonly total: number;
  readonly label: string;
}

export function CatalogProgress({ loading, completed, total, label }: CatalogProgressProps) {
  if (!loading) return null;
  return (
    <div role="status" aria-live="polite">
      <p>{label}</p>
      <progress value={completed} max={total} aria-label={label}>
        {completed}/{total}
      </progress>
    </div>
  );
}
