export function MensajeError({ texto, accion }: { texto: string; accion?: { etiqueta: string; onClick: () => void } }) {
  return (
    <div role="alert" className="error">
      <span aria-hidden="true">⚠ </span>
      {texto}
      {accion && (
        <button type="button" className="secundario" onClick={accion.onClick}>
          {accion.etiqueta}
        </button>
      )}
    </div>
  );
}
