import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {DIR,saveJSON} from './catalog.mjs';
import {hash} from './glb.mjs';
import {subprocess} from './pipeline.mjs';
import {links,assetKind,coverage} from './discovery.mjs';
import {createPublicFetcher} from './public-fetch.mjs';
import {addCopperSurfaces} from './ecad-reader-pipeline.mjs';
import {enrichCADGraphics} from './cad-graphics-enrichment.mjs';
import {productPage} from './product-evidence.mjs';
export const enrichmentPolicy=JSON.parse(fs.readFileSync(path.join(DIR,'enrichment-policy.json')));
export function selfContainedVector(bytes){
 const text=bytes.toString();
 if(/<!DOCTYPE|<!ENTITY|<script|<foreignObject|@import/i.test(text))return false;
 const references=[...text.matchAll(/(?:\b(?:xlink:)?href\s*=\s*["']([^"']*)["']|\burl\(\s*["']?([^)'"\s]+))/gi)].map(m=>m[1]??m[2]);
 return references.every(v=>v.startsWith('#')||/^data:image\/(?:png|jpeg|webp);base64,/i.test(v));
}

// Known profiles supply an official product page, not a hand-authored finish recipe.
// Reuse the same link/parser and bounded HTTPS transport as name-driven discovery.
export async function acquireEnrichmentSources(directory,profile,{pageBytes=null,client=createPublicFetcher(directory,enrichmentPolicy)}={}){
 const resources=[],errors=[],url=profile.source.pageUrl;
 if(!['official','linked_publisher'].includes(profile.source.authority)||!url)return {resources,errors:['authoritative_source_page_missing']};
 try{
  const page=pageBytes?{bytes:pageBytes,url,sha256:hash(pageBytes)}:await client.get(url,6*1024*1024);
  if(!page.file){page.file='http/'+page.sha256+'.bin';fs.mkdirSync(path.join(directory,'http'),{recursive:true});fs.writeFileSync(path.join(directory,page.file),page.bytes);}
  if(page.file)resources.push({url:page.url,file:page.file,sha256:page.sha256,kind:'html',status:'downloaded',role:'linked_document',authority:'official_page_link'});
  const pages=[page],seenPages=new Set([page.url]);
  // Product and datasheet pages already verified by discovery are equally useful
  // for images. A design archive alone cannot supply its product photography.
  for(const p of profile.onboarding?.discovery?.pages||[]){
   if(seenPages.has(p.url)||!p.file||!productPage(p,url))continue;
   const f=path.resolve(directory,p.file);if(!f.startsWith(path.resolve(directory)+path.sep)||!fs.existsSync(f))continue;
   const bytes=fs.readFileSync(f);if(hash(bytes)!==p.sha256)continue;pages.push({...p,bytes});seenPages.add(p.url);
  }
  const seenLinks=new Set(),candidates=pages.flatMap(p=>links(p.bytes.toString(),p.url).map(l=>({...l,kind:assetKind(l.url,l.text),parent:p.url,parentSHA256:p.sha256}))).filter(l=>{
   if(seenLinks.has(l.url)||l.url===profile.source.url)return false;seenLinks.add(l.url);
   return ['cad','step','schematic','documentation','pinout','layout'].includes(l.kind)||l.kind==='image'&&!/\b(?:logo|icon|favicon|sprite|avatar)\b/i.test(l.text+' '+new URL(l.url).pathname)&&(coverage(profile.identity.model,l.text)>=.75||!l.text.trim());
  });
  // Keep source design priority, then interleave photos and other documents so
  // a long list of PDF links cannot starve visual evidence within the bound.
  const design=candidates.filter(c=>['cad','step'].includes(c.kind)),photos=candidates.filter(c=>c.kind==='image'),docs=candidates.filter(c=>!['cad','step','image'].includes(c.kind));
  candidates.splice(0,candidates.length,...design,...Array.from({length:Math.max(photos.length,docs.length)},(_,i)=>[photos[i],docs[i]]).flat().filter(Boolean));
  for(const c of candidates.slice(0,enrichmentPolicy.maxLinkedAssets)){
   try{const r=await client.get(c.url);resources.push({...c,url:r.url,file:r.file,sha256:r.sha256,bytes:r.bytes.length,status:'downloaded',role:'linked_document',authority:'official_page_link',license:{id:null,status:'inspect_archive_or_pending',redistributionAuthorized:false}});}
   catch(e){errors.push({url:c.url,reason:e.message});}
  }
 }catch(e){errors.push({url,reason:e.message});}
 saveJSON(path.join(directory,'enrichment-acquisition.json'),{policy:enrichmentPolicy.version,resources,errors,network:client.stats()});return {resources,errors};
}

export async function enrichCAD(directory,inventory,resources,{authority,onEvent=()=>{},baseSource=null,baseProvenance=null}={}){
 const start=performance.now(),audit={version:enrichmentPolicy.version,sourceGLBSHA256:inventory.sourceHash,sourceGeometryChanged:false,composition:'not_inferred',presentation:{lighting:'shared_viewer_environment',finishes:'shared_visual_material_library',status:'presentation_only_not_physical_evidence'},candidates:[],errors:[]};
 const finish=async(surfaces=null,ecad=[],physicalData=null)=>{
  if(['official','linked_publisher'].includes(authority)){
   // ECAD layers already cover both faces. Preserve them and avoid duplicate ink.
   if(surfaces?.files?.some(f=>f.kind==='silk'))audit.cadGraphics={status:'not_needed',reason:'verified_ecad_artwork_retained'};
   else{
    const graphics=await enrichCADGraphics(directory,inventory,resources,{baseSource,baseProvenance,onEvent});audit.cadGraphics=graphics.audit;
    if(graphics.layers.length)surfaces={schema:'automatic-board-surfaces/2',baseGLBSHA256:inventory.sourceHash,registration:{status:'verified',policy:'additive-cad-graphics/1',bindings:[]},sourceURL:graphics.audit.sourceURL,sourceType:'step_graphics',files:graphics.layers,limitations:['Source CAD graphics in a verified shared frame; raster detail is finite.']};
   }
  }
  if(surfaces)saveJSON(path.join(directory,'surfaces','surfaces.json'),surfaces);
  if(fs.existsSync(path.join(directory,'model.glb'))&&hash(fs.readFileSync(path.join(directory,'model.glb')))!==inventory.sourceHash)throw Error('enrichment_mutated_source_CAD');
  audit.totalMs=performance.now()-start;audit.applied={surfaceLayers:surfaces?.files?.length||0,physicalDetails:surfaces?.presentationGeometry?.status||'not_available',colour:surfaces?.appearance?.status||'original_CAD_preserved',registration:surfaces?.registration?.status||'not_determined'};saveJSON(path.join(directory,'enrichment.json'),audit);return {surfaces,ecad,physicalData,audit};
 };
 if(!['official','linked_publisher'].includes(authority)){audit.errors.push({reason:'source_authority_unverified'});return finish();}
 const ecad=[],seen=new Set();
 for(const asset of resources.filter(a=>a.status==='downloaded'&&a.kind==='cad'&&!['related_variant','part_or_template'].includes(a.role)).sort((a,b)=>Number(!!a.normalizedECAD)-Number(!!b.normalizedECAD))){
  try{
   const file=path.join(directory,asset.file),bytes=fs.readFileSync(file);if(hash(bytes)!==asset.sha256)throw Error('source_hash_mismatch');
   if(asset.normalizedECAD){
    // Preserve the richer original Altium reader when both describe the same source.
    const data=JSON.parse(bytes);if(!['kicad-normalized/1','delivered-ecad/1'].includes(data.adapter)||data.geometry?.units!=='mm')throw Error('invalid_normalized_ecad');
    const originalSHA=asset.normalizedFrom?.sha256||data.sha256;
    if(ecad.some(e=>e.sourceDesignSHA256===originalSHA)){audit.candidates.push({sourceSHA256:asset.sha256,originalSourceSHA256:originalSHA,reason:'equivalent_normalization_richer_original_reader_preserved'});continue;}
    if(!seen.has(originalSHA)){seen.add(originalSHA);ecad.push({asset,data,sourceDesignSHA256:originalSHA});}
    continue;
   }
   if(bytes.subarray(0,2).toString()!=='PK'){audit.errors.push({url:asset.url,reason:'ecad_format_not_supported',kind:asset.kind});continue;}
   const inspectionFile=path.join(directory,'inspection-'+asset.sha256+'.json');
   if(!fs.existsSync(inspectionFile))await subprocess('python',[path.join(DIR,'inspect-documents.py'),file,inspectionFile]);
   const inspection=JSON.parse(fs.readFileSync(inspectionFile));
   if(!inspection.members?.some(m=>/\.pcbdoc$/i.test(m.name)))continue;
   if(seen.has(asset.sha256))continue;seen.add(asset.sha256);
   if(ecad.length>=enrichmentPolicy.maxECADCandidates){audit.errors.push({reason:'ecad_candidate_budget'});break;}
   const target=path.join(directory,'ecad-'+asset.sha256+'.json');await subprocess('python',[path.join(DIR,'inspect-ecad.py'),file,target]);
   const data=JSON.parse(fs.readFileSync(target));
   if(ecad.some(e=>e.sourceDesignSHA256===data.sha256)){audit.candidates.push({sourceSHA256:asset.sha256,originalSourceSHA256:data.sha256,reason:'same_original_design_in_another_container'});continue;}
   seen.add(data.sha256);ecad.push({asset:{...asset,archiveLicenses:inspection.licenses||[]},data,sourceDesignSHA256:data.sha256});
  }catch(e){audit.errors.push({url:asset.url,reason:e.message});}
 }
 if(!ecad.length){audit.errors.push({reason:'no_supported_source_ECAD'});return finish();}
 const imagesFile=path.join(directory,'appearance-images.json'),images=[];
 for(const a of resources.filter(a=>a.kind==='image'&&a.status==='downloaded')){
  try{
   const file=path.join(directory,a.file),bytes=fs.readFileSync(file);if(hash(bytes)!==a.sha256)throw Error('image_source_hash_mismatch');
   const meta=await sharp(bytes,{limitInputPixels:16000000}).metadata();
   if(meta.format==='svg'){
    if(!selfContainedVector(bytes))throw Error('external_vector_content_not_supported');
    const png=await sharp(bytes,{density:144,limitInputPixels:16000000}).resize({width:640,height:640,fit:'inside'}).flatten({background:'#ffffff'}).png().toBuffer(),output=path.join(directory,'reference-'+hash(png)+'.png');fs.writeFileSync(output,png);
    images.push({url:a.url,path:output,sha256:a.sha256,decodedSHA256:hash(png),sourceKind:'official_linked_vector_drawing'});
   }else images.push({url:a.url,path:file,sha256:a.sha256,sourceKind:'official_linked_raster_reference'});
  }catch(e){audit.errors.push({url:a.url,reason:e.message});}
 }
 saveJSON(imagesFile,images);
 const accepted=[];
 for(const item of ecad){
  const out=path.join(directory,'surface-candidate-'+item.asset.sha256.slice(0,16));
  try{
   if(item.asset.normalizedECAD&&!item.data.geometry?.bodies?.length){
    audit.candidates.push({sourceSHA256:item.asset.sha256,sourceURL:item.asset.url,registration:{status:'not_determined',reason:'no_independent_package_body_extents'},physicalDetails:'retained_in_native_design',reason:'native_ECAD_export_contains_available_layers_without_overlaying_an_unverified_CAD_frame'});
    continue;
   }
   onEvent({stage:'appearance',status:'progress',detail:'source_registration_and_details'});
   await subprocess('python',[path.join(DIR,'prepare-board-surfaces.py'),path.join(directory,item.asset.file),path.join(directory,'model.glb'),out,imagesFile]);
   const surfaces=JSON.parse(fs.readFileSync(path.join(out,'surfaces.json')));surfaces.sourceURL=item.asset.url;
   if(surfaces.registration.status==='verified'){try{await addCopperSurfaces(out,JSON.parse(fs.readFileSync(path.join(out,'ecad-geometry.json'))),surfaces);}catch(error){audit.errors.push({url:item.asset.url,stage:'copper_artwork',reason:error.message});}}
   audit.candidates.push({sourceSHA256:item.asset.sha256,sourceURL:item.asset.url,registration:surfaces.registration,physicalDetails:surfaces.presentationGeometry?.status||'not_available',reason:surfaces.presentationGeometry?.reason||surfaces.registration.reason});
   if(surfaces.registration.status==='verified')accepted.push({item,surfaces,out});
  }catch(e){audit.errors.push({url:item.asset.url,reason:e.message});}
 }
 if(accepted.length!==1){audit.errors.push({reason:accepted.length?'ambiguous_registered_design_sources':'no_independently_registered_design'});return finish(null,ecad);}
 const {item,surfaces,out}=accepted[0],target=path.join(directory,'surfaces');fs.mkdirSync(target,{recursive:true});
 for(const name of [...surfaces.files.map(f=>f.file),'ecad-geometry.json',...(surfaces.presentationGeometry?.status==='source_ecad_supplement'?['pcb-details.glb']:[])])fs.copyFileSync(path.join(out,name),path.join(target,name));
 saveJSON(path.join(target,'surfaces.json'),surfaces);
 if(hash(fs.readFileSync(path.join(directory,'model.glb')))!==inventory.sourceHash)throw Error('enrichment_mutated_source_CAD');
 return finish(surfaces,[item],JSON.parse(fs.readFileSync(path.join(out,'ecad-geometry.json'))));
}
