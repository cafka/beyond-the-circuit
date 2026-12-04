/*
 * Adapted from Inside the Circuit (MIT, https://github.com/cafka/inside-the-circuit-demo):
 * board-library/viewer-depth.mjs. Tight near/far planes reduce depth quantisation
 * (z-fighting) at every orbit/zoom without moving any vertex.
 */
import { Vector3, type Box3, type PerspectiveCamera } from "three";

const point = new Vector3();

export function fitDepthRange(camera: PerspectiveCamera, bounds: Box3): void {
  if (bounds.isEmpty()) return;
  const radius = Math.max(bounds.getSize(point).length() / 2, 0.000001);
  camera.updateMatrixWorld(true);
  let closest = Infinity;
  let farthest = -Infinity;
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        point.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
        closest = Math.min(closest, -point.z);
        farthest = Math.max(farthest, -point.z);
      }
    }
  }
  camera.near = Math.max(radius * 1e-4, closest * 0.5);
  camera.far = Math.max(camera.near * 2, farthest + radius);
  camera.updateProjectionMatrix();
}
