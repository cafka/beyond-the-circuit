import { describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIMITES_IMAGEN_POR_DEFECTO } from "@btc/shared";
import { CaptureView } from "../src/components/CaptureView";
import { decodificadorFijo, png, renderCon } from "./util";

const lim = LIMITES_IMAGEN_POR_DEFECTO;

function medios(getUserMedia: () => Promise<MediaStream>, dispositivos: Partial<MediaDeviceInfo>[] = []) {
  return {
    getUserMedia: vi.fn(getUserMedia),
    enumerateDevices: vi.fn(async () => dispositivos as MediaDeviceInfo[]),
  };
}
const flujo = () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream;

describe("CaptureView (tarea 10.3)", () => {
  it("ofrece cámara y carga de archivo, y recomienda vista cenital sin exigir desmontar nada", () => {
    renderCon(<CaptureView limites={lim} onImagen={() => {}} seguro medios={medios(async () => flujo())} />);
    expect(screen.getByRole("button", { name: "Usar la cámara" })).toBeInTheDocument();
    expect(screen.getByText("Cargar una imagen")).toBeInTheDocument();
    expect(screen.getByText(/vista desde arriba.*No hace falta quitar disipadores/)).toBeInTheDocument();
  });

  it("pide la cámara trasera (facingMode environment)", async () => {
    const m = medios(async () => flujo());
    renderCon(<CaptureView limites={lim} onImagen={() => {}} seguro medios={m} />);
    await userEvent.click(screen.getByRole("button", { name: "Usar la cámara" }));
    await waitFor(() => expect(m.getUserMedia).toHaveBeenCalled());
    expect(m.getUserMedia.mock.calls[0]).toEqual([{ video: { facingMode: { ideal: "environment" } }, audio: false }]);
    expect(await screen.findByRole("button", { name: "Tomar foto" })).toBeInTheDocument();
  });

  it("permite cambiar de cámara cuando hay más de una", async () => {
    const m = medios(async () => flujo(), [
      { kind: "videoinput", deviceId: "trasera" },
      { kind: "videoinput", deviceId: "frontal" },
    ]);
    renderCon(<CaptureView limites={lim} onImagen={() => {}} seguro medios={m} />);
    await userEvent.click(screen.getByRole("button", { name: "Usar la cámara" }));
    await userEvent.click(await screen.findByRole("button", { name: "Cambiar de cámara" }));
    await waitFor(() => expect(m.getUserMedia).toHaveBeenCalledTimes(2));
    expect(m.getUserMedia.mock.calls[1]).toEqual([{ video: { deviceId: { exact: "frontal" } }, audio: false }]);
  });

  it.each([
    ["permiso denegado", Object.assign(new Error("x"), { name: "NotAllowedError" }), /No se otorgó permiso/],
    ["sin cámara", Object.assign(new Error("x"), { name: "NotFoundError" }), /No se encontró ninguna cámara/],
  ])("%s: informa la causa y mantiene la carga de archivos", async (_n, err, texto) => {
    renderCon(<CaptureView limites={lim} onImagen={() => {}} seguro medios={medios(async () => Promise.reject(err))} />);
    await userEvent.click(screen.getByRole("button", { name: "Usar la cámara" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(texto);
    expect(screen.getByTestId("entrada-archivo")).toBeEnabled();
  });

  it("contexto no seguro o navegador sin cámara: mensaje claro y carga disponible", async () => {
    const { unmount } = renderCon(<CaptureView limites={lim} onImagen={() => {}} seguro={false} medios={medios(async () => flujo())} />);
    await userEvent.click(screen.getByRole("button", { name: "Usar la cámara" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/HTTPS/);
    unmount();
    renderCon(<CaptureView limites={lim} onImagen={() => {}} seguro medios={undefined} />);
    await userEvent.click(screen.getByRole("button", { name: "Usar la cámara" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/no permite usar la cámara/);
    expect(screen.getByTestId("entrada-archivo")).toBeEnabled();
  });

  it("una imagen inválida no se envía y muestra la causa", async () => {
    const onImagen = vi.fn();
    renderCon(<CaptureView limites={lim} onImagen={onImagen} seguro medios={undefined} decodificar={decodificadorFijo(100, 100)} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png(100, 100) as BlobPart], "chica.png", { type: "image/png" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/lado menor debe tener al menos 128 píxeles y el lado mayor al menos 128/);
    expect(onImagen).not.toHaveBeenCalled();
  });

  it("una imagen bajo la resolución recomendada pero sobre el mínimo se acepta (vertical u horizontal)", async () => {
    const onImagen = vi.fn();
    const { unmount } = renderCon(<CaptureView limites={lim} onImagen={onImagen} seguro medios={undefined} decodificar={decodificadorFijo(261, 575)} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png(261, 575) as BlobPart], "v.png", { type: "image/png" }));
    await waitFor(() => expect(onImagen).toHaveBeenCalledTimes(1));
    unmount();
    renderCon(<CaptureView limites={lim} onImagen={onImagen} seguro medios={undefined} decodificar={decodificadorFijo(575, 261)} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png(575, 261) as BlobPart], "h.png", { type: "image/png" }));
    await waitFor(() => expect(onImagen).toHaveBeenCalledTimes(2));
  });

  it("una imagen válida se entrega con sus bytes y formato", async () => {
    const onImagen = vi.fn();
    renderCon(<CaptureView limites={lim} onImagen={onImagen} seguro medios={undefined} decodificar={decodificadorFijo()} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png() as BlobPart], "placa.png", { type: "image/png" }));
    await waitFor(() => expect(onImagen).toHaveBeenCalledWith(expect.any(Uint8Array), "image/png"));
  });
});
