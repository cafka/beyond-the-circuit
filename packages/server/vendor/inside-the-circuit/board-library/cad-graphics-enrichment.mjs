import fs from 'node:fs';
import path from 'node:path';
import {DIR,saveJSON} from './catalog.mjs';
import {hash} from './glb.mjs';
import {subprocess} from './pipeline.mjs';
import {createPublicFetcher} from './public-fetch.mjs';
const policy=JSON.parse(fs.readFileSync(path.join(DIR,'enrichment-policy.json')));

// Both sources must agree physically. Filenames rank work; they never validate it.
export async function enrichCADGraphics(directory,inventory,resources,{baseSource,baseProvenance,onEvent=()=>{}}={}){
 const start=performance.now(),work=path.join(directory,'cad-graphics'),audit={status:'not_available',candidates:[],sourceGeometryChanged:false};
 fs.mkdirSync(work,{recursive:true});
 const finish=layers=>{audit.totalMs=performance.now()-start;saveJSON(path.join(work,'audit.json'),audit);return {audit,layers:layers||[]};};
 const candidates=[],seenSources=new Set();
 for(const candidate of resources.filter(a=>a.status==='downloaded'&&['cad','step'].includes(a.kind)&&!['related_variant','part_or_template'].includes(a.role)&&a.url!==baseSource?.url).sort((a,b)=>Number(/graphics|artwork|silk/i.test(b.text+' '+b.url))-Number(/graphics|artwork|silk/i.test(a.text+' '+a.url)))){
  try{
   if(seenSources.has(candidate.sha256))continue;seenSources.add(candidate.sha256);
   const file=path.join(directory,candidate.file),bytes=fs.readFileSync(file);if(hash(bytes)!==candidate.sha256)throw Error('graphics_source_hash_mismatch');
   if(bytes.subarray(0,200).includes(Buffer.from('ISO-10303-21'))){candidates.push(candidate);continue;}
   if(bytes.subarray(0,2).toString()==='PK'){
    const inspectionFile=path.join(directory,'inspection-'+candidate.sha256+'.json');
    if(!fs.existsSync(inspectionFile))await subprocess('python',[path.join(DIR,'inspect-documents.py'),file,inspectionFile]);
    const inspection=JSON.parse(fs.readFileSync(inspectionFile));
    if(inspection.members?.some(m=>/\.(?:stp|step)$/i.test(m.name)&&!/(?:^|\/)__MACOSX\//.test(m.name)&&!/(?:^|\/)\._/.test(m.name))){candidates.push(candidate);continue;}
   }
   audit.candidates.push({url:candidate.url,sha256:candidate.sha256,status:'not_applicable',reason:'source_contains_no_STEP_graphics; native_ECAD_layers_preserved'});
  }catch(error){audit.candidates.push({url:candidate.url,status:'blocked',reason:error.message});}
 }
 candidates.splice(policy.maxGraphicsCandidates);
 if(!candidates.length){audit.reason='no_additive_cad_source';return finish();}
 async function convert(source,out,expected=null){
  fs.mkdirSync(out,{recursive:true});const input=path.join(out,'input.step');
  await subprocess('python',[path.join(DIR,'extract-graphics-source.py'),source,input,String(policy.maxExpandedSTEPBytes)]);
  const evidence=JSON.parse(fs.readFileSync(path.join(out,'input.source.json')));
  if(expected&&evidence.sha256!==expected)throw Error('base_step_provenance_mismatch');
  onEvent({stage:'appearance',status:'progress',detail:'converting_source_CAD_graphics'});
  const file=path.join(out,'native.glb');await subprocess('python',[path.join(DIR,'convert-step.py'),input,file,'--sha256',evidence.sha256],()=>{},{timeoutMs:policy.graphicsConversionTimeoutMs});
  return {file,evidence,conversion:JSON.parse(fs.readFileSync(path.join(out,'native.conversion.json')))};
 }
 let baseline=path.join(directory,'model.glb');
 try{
  if(baseProvenance){
   // Rebuild the native baseline from this operation's source, never from a
   // conversion left by another incorporation. Keep the triangle-frame check.
    if(!baseSource?.url||!baseProvenance.sourceSHA256)throw Error('native_base_source_missing');
    const client=createPublicFetcher(work,policy),download=await client.get(baseSource.url);
    const converted=await convert(path.join(work,download.file),path.join(work,'base'),baseProvenance.sourceSHA256);baseline=converted.file;audit.baseline={mode:'fresh_native_conversion',sourceURL:baseSource.url,...converted.evidence,conversion:converted.conversion};
   const provenanceFile=path.join(work,'render-provenance.json');saveJSON(provenanceFile,baseProvenance);
   await subprocess('python',[path.join(DIR,'verify-graphics-frame.py'),baseline,path.join(directory,'model.glb'),provenanceFile,path.join(work,'frame.json'),String(policy.float32RoundtripULPs)]);
   audit.renderFrame=JSON.parse(fs.readFileSync(path.join(work,'frame.json')));
  }else audit.baseline={mode:'native_model_input',sha256:inventory.sourceHash};
 }catch(e){audit.status='blocked';audit.reason=e.message;return finish();}
 const accepted=[];
 for(const candidate of candidates){
  const item={url:candidate.url,sha256:candidate.sha256};audit.candidates.push(item);
  try{
   const file=path.join(directory,candidate.file);if(hash(fs.readFileSync(file))!==candidate.sha256)throw Error('graphics_source_hash_mismatch');
   const out=path.join(work,candidate.sha256.slice(0,16)),converted=await convert(file,out);item.source=converted.evidence;item.conversion=converted.conversion;
   if(accepted.some(a=>a.sourceSHA256===converted.evidence.sha256)){item.status='equivalent_source_preserved';continue;}
   await subprocess('python',[path.join(DIR,'extract-surface-markings.py'),baseline,converted.file,out,'--max-ink-mm',String(policy.graphicsMaxInkMm),'--resolution',String(policy.graphicsResolution)]);
   const report=JSON.parse(fs.readFileSync(path.join(out,'markings-extraction.json')));item.status='verified';item.extraction=report;accepted.push({out,report,url:candidate.url,sourceSHA256:converted.evidence.sha256});
  }catch(e){item.status='blocked';item.reason=e.message;}
 }
 if(accepted.length!==1){audit.status='blocked';audit.reason=accepted.length?'ambiguous_additive_cad_sources':'no_verified_additive_graphics';return finish();}
 const {out,report,url}=accepted[0],target=path.join(directory,'surfaces');fs.mkdirSync(target,{recursive:true});
 const layers=report.layers.map(l=>({...l,kind:'silk',sourceType:'step_graphics',sourceURL:url}));
 for(const layer of layers)fs.copyFileSync(path.join(out,layer.file),path.join(target,layer.file));
 audit.status='verified';audit.sourceURL=url;audit.generatedLayers=layers.length;audit.physicalMeshesUnchanged=report.physicalMeshesUnchanged;
 return finish(layers);
}
