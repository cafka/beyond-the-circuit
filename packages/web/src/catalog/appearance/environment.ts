/*
 * Adapted from Inside the Circuit (MIT, https://github.com/cafka/inside-the-circuit-demo):
 * cad-viewer/metal-materials.mjs (metalStudio) and board-library/appearance.mjs.
 * A lighting-only softbox studio is baked once through PMREM; it never enters the board scene.
 */
import {
  Color,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  PMREMGenerator,
  Scene,
  type Texture,
  type WebGLRenderer,
} from "three";
import type { EnvironmentProfile } from "./types";

export interface StudioEnvironment {
  readonly texture: Texture;
  dispose(): void;
}

export function createStudioEnvironment(renderer: WebGLRenderer, profile: EnvironmentProfile): StudioEnvironment {
  const studio = new Scene();
  studio.background = new Color().setRGB(profile.background, profile.background, profile.background);
  const resources: { dispose(): void }[] = [];
  for (const panel of profile.panels) {
    const geometry = new PlaneGeometry(panel.size[0], panel.size[1]);
    const material = new MeshBasicMaterial({
      color: new Color().setRGB(panel.radiance, panel.radiance, panel.radiance),
      side: DoubleSide,
    });
    const plane = new Mesh(geometry, material);
    plane.position.set(panel.position[0], panel.position[1], panel.position[2]);
    plane.lookAt(0, 0, 0);
    studio.add(plane);
    resources.push(geometry, material);
  }
  const pmrem = new PMREMGenerator(renderer);
  const target = pmrem.fromScene(studio, profile.blurRadians, 0.1, 20, { size: profile.faceSize });
  pmrem.dispose();
  for (const resource of resources) resource.dispose();
  let disposed = false;
  return {
    texture: target.texture,
    dispose() {
      if (disposed) return;
      disposed = true;
      target.dispose();
    },
  };
}
