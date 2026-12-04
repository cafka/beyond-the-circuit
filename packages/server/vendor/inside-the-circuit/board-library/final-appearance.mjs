import {classifyMaterials} from './catalog.mjs';
export function finalizeAppearance(record){
 if(record.modelAvailable===false||!record.inventory?.nodes)return record;
 const previous=new Map((record.materials||[]).map(m=>[m.nodeId,m]));
 const candidates=classifyMaterials(record.inventory);
 record.materials=candidates.map(c=>{const old=previous.get(c.nodeId);previous.delete(c.nodeId);return old?.finish?old:c.finish?c:old||c;}).concat([...previous.values()]);
 const unknown=record.materials.filter(m=>!m.finish).length;
 record.finalAppearance={status:unknown?'partial':'complete',renderer:'shared_semantic_pbr',classified:record.materials.length-unknown,unknown,sourceColorsPreserved:true,geometryUnchanged:true,nativeTexturesPreserved:true,registeredSurfacesPreserved:!!record.automaticSurfaces,photoSurfacesPreserved:!!record.reconstruction,limitations:unknown?['material_semantics_missing_no_colour_based_identity']:[]};
 return record;
}
export function improvementSummary(before,after){
 const visible=r=>({materials:r.materials,components:r.components,surfaces:r.automaticSurfaces?{files:r.automaticSurfaces.files,appearance:r.automaticSurfaces.appearance,presentationGeometry:r.automaticSurfaces.presentationGeometry}:null,model:r.inventory?.sourceHash,backside:r.reconstruction?.backside});
 const a=visible(before),b=visible(after),changed=Object.keys(a).filter(k=>JSON.stringify(a[k])!==JSON.stringify(b[k]));
 return {status:changed.length?'changed':'no_verified_improvements',changed};
}
