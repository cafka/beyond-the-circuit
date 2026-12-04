/*
 * Adapted from Inside the Circuit (MIT, https://github.com/cafka/inside-the-circuit-demo):
 * board-library/source-visual-finish.mjs and material-policy.json. Rules live in
 * materialPolicy.json; no board names or coordinates are used.
 */
import { SRGBColorSpace, type MeshStandardMaterial } from "three";
import policyJson from "./materialPolicy.json";
import type { ClassificationRule, MaterialHints, MaterialPolicy, Range } from "./types";

export const MATERIAL_POLICY = policyJson as unknown as MaterialPolicy;

const compiled = new WeakMap<ClassificationRule, RegExp>();

function inRange(value: number, range: Range | undefined): boolean {
  if (range === undefined) return true;
  return (range.min === undefined || value >= range.min) && (range.max === undefined || value <= range.max);
}

function nameMatches(rule: ClassificationRule, name: string): boolean {
  if (rule.name === undefined) return true;
  let expression = compiled.get(rule);
  if (expression === undefined) {
    expression = new RegExp(rule.name, "i");
    compiled.set(rule, expression);
  }
  return expression.test(name);
}

/** Returns the first matching presentation class, or null to keep the source material. */
export function classifyMaterial(
  material: MeshStandardMaterial,
  policy: MaterialPolicy = MATERIAL_POLICY,
  hints: MaterialHints = { slab: false },
): string | null {
  const hsl = { h: 0, s: 0, l: 0 };
  material.color.getHSL(hsl, SRGBColorSpace);
  const name = material.name;
  for (const rule of policy.rules) {
    const constrained = rule.metalness !== undefined || rule.hue !== undefined
      || rule.saturation !== undefined || rule.lightness !== undefined || rule.slab === true;
    if (rule.slab === true && !hints.slab) continue;
    // A rule with neither a name nor colour constraint would match everything.
    if (rule.name === undefined && !constrained) continue;
    if (rule.name !== undefined && name.length === 0) continue;
    if (!nameMatches(rule, name)) continue;
    if (rule.ignoreMetalness !== true && !inRange(material.metalness, rule.metalness)) continue;
    if (!inRange(hsl.h, rule.hue)
        || !inRange(hsl.s, rule.saturation) || !inRange(hsl.l, rule.lightness)) continue;
    return rule.finish;
  }
  return null;
}
