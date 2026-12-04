/*
 * Adapted from Inside the Circuit (MIT, https://github.com/cafka/inside-the-circuit-demo):
 * board-library/viewer-framing.mjs. Fits real model bounds to a (optionally inset) viewport
 * rectangle; no board-specific dimensions.
 */
import { Vector3, type Box3, type PerspectiveCamera } from "three";

/** Fraction of the viewport (0..1) left usable on each axis. Defaults to the full viewport. */
export interface UsableViewport {
  readonly x: number;
  readonly y: number;
}

/** Exact tangent fit of the 8 box corners against horizontal and vertical FOV. */
export function fitDistance(
  camera: PerspectiveCamera,
  bounds: Box3,
  direction: Vector3,
  usable: UsableViewport = { x: 1, y: 1 },
): number {
  const center = bounds.getCenter(new Vector3());
  const forward = direction.clone().negate();
  const right = new Vector3().crossVectors(forward, camera.up).normalize();
  if (right.lengthSq() < 0.5) right.set(1, 0, 0);
  const up = new Vector3().crossVectors(right, forward).normalize();
  const tanV = Math.tan((camera.fov * Math.PI / 180) / 2) * Math.max(usable.y, 0.05);
  const tanH = Math.tan((camera.fov * Math.PI / 180) / 2) * Math.max(camera.aspect, 0.000001) * Math.max(usable.x, 0.05);
  let distance = 0;
  const corner = new Vector3();
  for (let i = 0; i < 8; i += 1) {
    corner.set(
      i & 1 ? bounds.max.x : bounds.min.x,
      i & 2 ? bounds.max.y : bounds.min.y,
      i & 4 ? bounds.max.z : bounds.min.z,
    ).sub(center);
    distance = Math.max(
      distance,
      corner.dot(direction) + Math.abs(corner.dot(right)) / tanH,
      corner.dot(direction) + Math.abs(corner.dot(up)) / tanV,
    );
  }
  return distance;
}
