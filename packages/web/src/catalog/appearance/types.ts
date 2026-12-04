/*
 * Adapted from Inside the Circuit (MIT, https://github.com/cafka/inside-the-circuit-demo):
 * experiments/board-library/material-policy.json and surface-finish profiles.
 * Presentation-only: finishes are not physical evidence of material composition.
 */
export interface Range {
  readonly min?: number;
  readonly max?: number;
}

export interface ClassificationRule {
  readonly finish: string;
  readonly name?: string;
  readonly metalness?: Range;
  readonly hue?: Range;
  readonly saturation?: Range;
  readonly lightness?: Range;
  /** Requires the geometric hint "largest thin slab" (PCB substrate candidate). */
  readonly slab?: boolean;
  /** When true the source metalness is ignored (OCCT omits it, so glTF defaults it to 1). */
  readonly ignoreMetalness?: boolean;
}

/** Geometric cues gathered per source material. */
export interface MaterialHints {
  readonly slab: boolean;
}

export interface FinishParameters {
  readonly metalness: number;
  readonly roughness: number;
  readonly clearcoat: number;
  readonly clearcoatRoughness: number;
  readonly envMapIntensity: number;
  readonly lightness?: Range;
  readonly saturationMax?: number;
}

export interface EnvironmentPanel {
  readonly position: readonly [number, number, number];
  readonly size: readonly [number, number];
  readonly radiance: number;
}

export interface EnvironmentProfile {
  readonly faceSize: number;
  readonly blurRadians: number;
  readonly background: number;
  readonly sceneIntensity: number;
  readonly exposure: number;
  readonly panels: readonly EnvironmentPanel[];
}

export interface MaterialPolicy {
  readonly version: string;
  readonly rules: readonly ClassificationRule[];
  readonly finishes: Readonly<Record<string, FinishParameters>>;
  readonly environment: EnvironmentProfile;
}
