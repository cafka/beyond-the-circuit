import type { TechnicalAttributePath, TechnicalAttributeValue } from "@btc/shared";
import type { EcadComponent, EcadModel } from "./ecadModel";

export const MAX_ECAD_CARD_COMPONENTS = 150;

export interface EcadFactSpec {
  readonly path: TechnicalAttributePath;
  readonly value: TechnicalAttributeValue;
  readonly pointer: string;
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** Board facts that the design file itself states. Thickness appears only when the file or its job file records it. */
export function boardFacts(model: EcadModel): EcadFactSpec[] {
  const facts: EcadFactSpec[] = [];
  const source = model.inputs.map((input) => input.name).join(", ");
  if (model.board.width_mm !== null) facts.push({ path: "dimensions.width", value: round(model.board.width_mm), pointer: `ECAD board profile bounding box (${source})` });
  if (model.board.length_mm !== null) facts.push({ path: "dimensions.length", value: round(model.board.length_mm), pointer: `ECAD board profile bounding box (${source})` });
  if (model.board.thickness_mm !== null) {
    facts.push({ path: "dimensions.thickness", value: round(model.board.thickness_mm), pointer: `ECAD ${model.board.thickness_source ?? "design"} board thickness (${source})` });
  }
  return facts;
}

/** Display name from documented designator, value and footprint. Missing parts are omitted, never guessed. */
export function componentDisplayName(component: EcadComponent): string {
  const detail = [component.value, component.footprint].filter((part): part is string => part !== null && part.trim().length > 0);
  return detail.length === 0 ? component.designator : `${component.designator} (${detail.join(", ")})`;
}

export function componentFacts(component: EcadComponent): EcadFactSpec[] {
  const pointer = `ECAD component ${component.designator}`;
  const facts: EcadFactSpec[] = [
    { path: "component.name", value: componentDisplayName(component), pointer },
    { path: "face.name", value: component.face, pointer },
    { path: "position.x", value: round(component.x_mm), pointer },
    { path: "position.y", value: round(component.y_mm), pointer },
    { path: "orientation.rotation_z", value: round(component.rotation_deg), pointer },
  ];
  const envelope = "terminal land envelope in the design, not the package body";
  if (component.footprint_width_mm !== null) facts.push({ path: "dimensions.width", value: round(component.footprint_width_mm), pointer: `${pointer}, ${envelope}` });
  if (component.footprint_height_mm !== null) facts.push({ path: "dimensions.length", value: round(component.footprint_height_mm), pointer: `${pointer}, ${envelope}` });
  if (component.body_height_mm !== null && component.representation === "documented_volume") {
    facts.push({ path: "dimensions.height", value: round(component.body_height_mm), pointer: `${pointer}, extruded body height documented in the design (${component.height_basis ?? "source"})` });
  }
  return facts;
}

/** Components that have a marker in the GLB, bounded for card generation. Order follows the design. */
export function mappableComponents(model: EcadModel): EcadComponent[] {
  return model.components.filter((component) => component.node_name !== null).slice(0, MAX_ECAD_CARD_COMPONENTS);
}
