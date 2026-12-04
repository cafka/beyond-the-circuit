// Source-format metadata, never RGB similarity or board identity. These are
// presentation classes; the source does not establish an alloy composition.
const finishes=new Set(['pcb_soldermask','tin_satin','nickel_satin','soc_lid','gold_contacts','chip_package','black_polymer','connector_polymer','connector_polished','connector_brushed','silver_header','source_metal']);
export function sourceVisualFinish(material={}){
 const named=material.finish||material.name?.split(' · ')[0];
 if(finishes.has(named))return named;
 if(['metal_contact','source_copper'].includes(named))return 'source_metal';
 return Number.isFinite(material.metalness)&&material.metalness>=.5?'source_metal':null;
}
export function resolveVisualFinish(material,review,automatic){
 // Unknown catalogue entries must not mask explicit material-level source tags.
 return [review?.finish,automatic?.finish,sourceVisualFinish({finish:material.userData?.finish,name:material.name})].find(f=>finishes.has(f))||null;
}
