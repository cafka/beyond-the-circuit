export interface CatalogProgressProps {
  readonly loading: boolean;
  readonly completed: number;
  readonly total: number;
  readonly label: string;
}

export function CatalogProgress({ loading, completed, total, label }: CatalogProgressProps) {
  if (!loading) return null;
  return (
    <div role="status" aria-live="polite" className="bc-progress" data-completed={completed} data-total={total}>
      <span className="bc-spinner" aria-hidden="true" />
      <p>{label}</p>
    </div>
  );
}
