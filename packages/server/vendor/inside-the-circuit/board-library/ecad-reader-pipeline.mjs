import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {DIR,saveJSON} from './catalog.mjs';
import {hash} from './glb.mjs';
import {subprocess} from './pipeline.mjs';

// Only deterministic technical artifacts within this operation. Identity, consent,
// inference and educational decisions are never recovered from this receipt.
const readerVersion=()=>hash(Buffer.concat(fs.readdirSync(path.join(DIR,'ecad-readers')).filter(n=>n.endsWith('.py')).sort().map(n=>fs.readFileSync(path.join(DIR,'ecad-readers',n)))));
export async function readDeliveredECAD(directory,candidate,{run=subprocess}={}){
 const start=performance.now(),input=path.join(directory,candidate.file),version=readerVersion();
 const out=path.join(directory,'r',candidate.sha256.slice(0,24)),receiptFile=path.join(out,'receipt.json');
 fs.mkdirSync(out,{recursive:true});
 let receipt;try{receipt=JSON.parse(fs.readFileSync(receiptFile));}catch{}
 // Gerber companions affect the result: hash every regular sibling, not just the profile.
 const inputs=candidate.format==='gerber'?fs.readdirSync(path.dirname(input)).filter(n=>fs.statSync(path.join(path.dirname(input),n)).isFile()).sort().map(n=>[n,hash(fs.readFileSync(path.join(path.dirname(input),n)))]):[[path.basename(input),hash(fs.readFileSync(input))]];
 const key=hash(JSON.stringify({version,inputs}));
 const reused=receipt?.key===key&&receipt.files?.every(f=>fs.existsSync(path.join(out,f.name))&&hash(fs.readFileSync(path.join(out,f.name)))===f.sha256);
 if(!reused){
  await run('python',[path.join(DIR,'ecad-readers','common.py'),input,out]);
  for(const side of ['top','bottom'])for(const kind of ['full','copper'])await sharp(path.join(out,`${side}-${kind}.svg`),{density:300,limitInputPixels:32000000}).resize({width:2048,height:2048,fit:'inside'}).png().toFile(path.join(out,`${side}-${kind}.png`));
  const names=['ecad.json','geometry.json','reader-report.json',...['top','bottom'].flatMap(s=>['full','copper'].flatMap(k=>[`${s}-${k}.svg`,`${s}-${k}.png`]))];
  receipt={schema:'technical-reader-cache/1',key,version,inputs,files:names.map(name=>({name,sha256:hash(fs.readFileSync(path.join(out,name)))})),generatedUTC:new Date().toISOString(),scope:'same_operation_technical_artifacts_only'};saveJSON(receiptFile,receipt);
 }
 const file=path.join(out,'ecad.json'),data=JSON.parse(fs.readFileSync(file));
 return {asset:{...candidate.asset,file:path.relative(directory,file).replaceAll('\\','/'),sha256:hash(fs.readFileSync(file)),kind:'cad',status:'downloaded',role:candidate.role,normalizedECAD:true,normalizedFrom:candidate,readerVersion:version},data,output:out,audit:{...JSON.parse(fs.readFileSync(path.join(out,'reader-report.json'))),artifactCacheHit:!!reused,inferenceResultsReused:false,elapsedMs:performance.now()-start,cacheKey:key}};
}

export async function addCopperSurfaces(directory,data,surfaces,{run=subprocess}={}){
 if(surfaces.registration?.status!=='verified'||!data.tracks?.some(t=>[1,32].includes(t.layer))&&!data.copperPrimitives?.length)return;
 const geometry=path.join(directory,'ecad-geometry.json');
 await run('python',[path.join(DIR,'ecad-surface-artwork.py'),geometry,path.join(directory,'surfaces.json'),directory]);
 for(const side of ['top','bottom']){
  const file=side+'-copper.png';
  // The existing artwork mask already respects actual CAD holes and face orientation.
  const mask=await sharp(path.join(directory,side+'-silk.png')).metadata();
  await sharp(path.join(directory,side+'-copper.svg'),{density:300,limitInputPixels:32000000}).resize(mask.width,mask.height).png().toFile(path.join(directory,file));
  const template=surfaces.files.find(f=>f.side===side&&f.kind==='silk');if(!template)continue;
  // Draw beneath the existing contacts/ink; all remain in the same verified frame.
  surfaces.files.unshift({...template,file,kind:'copper',material:{metalness:0,roughness:.42},purpose:'documented_copper_under_illustrative_soldermask_not_inferred_connections'});
 }
 await run('python',[path.join(DIR,'ecad-surface-artwork.py'),'--mask',directory]);
 for(const f of surfaces.files.filter(f=>f.kind==='copper'))Object.assign(f,{sha256:hash(fs.readFileSync(path.join(directory,f.file))),bytes:fs.statSync(path.join(directory,f.file)).size});
 surfaces.fabricationArtwork={reader:'delivered-ecad-readers/1',copperPrimitives:data.copperPrimitives?.length||data.tracks.filter(t=>[1,32].includes(t.layer)).length,limits:data.omissions||['Altium copper fills, vias and complete pad stacks remain unsupported.']};
 saveJSON(path.join(directory,'surfaces.json'),surfaces);
}
