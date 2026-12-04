import fs from 'node:fs';
import path from 'node:path';
import {hash} from './glb.mjs';
import {saveJSON} from './catalog.mjs';
import {publisherDocument,hasPublisherEvidence,structuredData,plain,links,normalizeName} from './discovery.mjs';
import {searchPublicWeb} from './web-discovery.mjs';
import {discreteComponent} from './physical-entity.mjs';
import {throwIfStopped} from './operation-control.mjs';
const dimensionRegistry=JSON.parse(fs.readFileSync(new URL('./physical_recovery/dimensiones.json',import.meta.url)));
const componentKey=s=>normalizeName(s||'').replaceAll(' ','');
export function componentPublisher(q,response){
 const html=response.bytes.toString(),data=structuredData(html),part=String(q.part||'').trim(),matches=value=>new RegExp('(^|[^a-z0-9])'+part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'([^a-z0-9]|$)','i').test(String(value||''));
 if(!part)return null;
 const product=data.find(d=>[d['@type']].flat().includes('Product')&&[d.mpn,d.sku,d.name].some(matches));
 const maker=product?.manufacturer||product?.brand,manufacturer=q.manufacturer||maker?.name||maker;
 if(typeof manufacturer!=='string'||!manufacturer.trim())return null;
 const brand=componentKey(manufacturer),host=new URL(response.url).hostname.split('.');let documentedHomepage=false;
 // Explicit manufacturer URL handles multiword corporate names without guessing
 // domain abbreviations or treating a distributor's Product metadata as authority.
 if(maker?.url&&(!q.manufacturer||componentKey(maker.name)===brand))try{const publisher=new URL(maker.url).hostname.replace(/^www\./,''),actual=new URL(response.url).hostname;documentedHomepage=actual===publisher||actual.endsWith('.'+publisher);}catch{}
 if((!host.some(p=>componentKey(p)===brand)&&!documentedHomepage)||!matches(plain(html)))return null;
 return {manufacturer,url:response.url,sha256:response.sha256,basis:documentedHomepage?'structured_component_manufacturer_URL_and_exact_part_identity':'component_manufacturer_domain_and_retrieved_part_identity'};
}
export const electricalValue=s=>/^\s*\d+(?:[.,]\d+)?\s*(?:[pnumkmgµ]?\s*(?:[Ωohmva%fw]|hz|henry|farad)|[pnumkµ]|[rkm](?:\d+)?)\s*$/i.test(s||'');

// The same fetched PDF can serve equivalent packages. No inference response or
// generated model is reused here: the cache is a content-hash document index.
export async function discoverMechanicalDimensions({directory,out,document,matches,discovery,assets,client,runPython,limit}){
 const started=performance.now(),g=document.geometry,audit={schema:'mechanical-document-acquisition/1',search:[],documents:[],queries:[],pending:[],errors:[],inferences:0};
 const matchByIndex=new Map((matches?.components||[]).map(m=>[m.component??m.index,m]));
 const groups=new Map(),root=path.resolve(directory),file=path.join(out,'mechanical-dimensions.json');
 for(const c of g.components||[]){
  if(!discreteComponent(c))continue;
  const m=matchByIndex.get(c.index)||(matches?.components||[]).find(m=>m.designator===c.designator);
  if(['preserved_native','compatible','excluded'].includes(m?.status))continue;
  const pads=(g.pads||[]).filter(p=>p.component===c.index&&String(p.pin||'').trim()),part=c.partNumber||c.value,packages=[c.package,m?.geometryCandidate?.footprint?.split(':').at(-1),c.footprint?.split(':').at(-1)].filter(Boolean);
  const registry=dimensionRegistry.filter(d=>new RegExp('^(?:'+d.footprintRegex+')$','i').test(c.footprint?.split(':').at(-1)||'')&&new RegExp('^(?:'+d.valueRegex+')$','i').test(c.value||'')&&d.padCounts.includes(pads.length)&&d.mounting===(pads.every(p=>p.plated)?'through_hole':pads.every(p=>!p.hole)?'smd':'mixed'));
  if(registry.length===1||/^\d+x1F-H\d+(?:\.\d+)?$/i.test(c.value||'')){audit.pending.push({component:c.index,reason:'external_registry_or_explicit_ECAD_candidate_requires_geometric_validation',registryId:registry[0]?.id||null});continue;}
  if(typeof part!=='string'||part.length<3||!/[a-z]/i.test(part)||!/[0-9]/.test(part)||electricalValue(part)||!pads.length){audit.pending.push({component:c.index,reason:'exact_part_number_not_documented'});continue;}
  const query={component:c.index,designator:c.designator,manufacturer:c.manufacturer||null,part,packages:[...new Set(packages)],pins:new Set(pads.map(p=>p.pin)).size,mounting:pads.every(p=>p.plated)?'TH':pads.every(p=>!p.hole)?'SMD':'unknown',datasheet:c.datasheet||null};audit.queries.push(query);
  const key=JSON.stringify([query.manufacturer,part,query.packages,query.pins,query.mounting]);if(!groups.has(key))groups.set(key,query);
 }
 const documents=new Map(),seenURL=new Set();
 const add=async(url,basis,origin)=>{
  throwIfStopped();if(seenURL.has(url))return;seenURL.add(url);
  try{
   const r=await client.get(url),isPDF=r.bytes.subarray(0,5).toString()==='%PDF-';
   if(!isPDF){audit.pending.push({url,reason:'not_a_mechanical_PDF'});return;}
   const entry={url:r.url,sha256:r.sha256,file:path.join(directory,r.file),authorityBasis:basis,origins:[origin],license:origin.license||{status:'undetermined',redistributionAuthorized:false}};
   const prior=documents.get(r.sha256);if(prior){prior.origins.push(origin);if(!prior.authorityBasis&&basis)prior.authorityBasis=basis;}else documents.set(r.sha256,entry);
  }catch(error){throwIfStopped();audit.errors.push({url,reason:error.message});}
 };
 // Manufacturer-linked resources and ECAD datasheet links are stronger than search ranking.
 for(const a of assets.filter(a=>a.status==='downloaded'&&a.file)){
  const p=path.resolve(directory,a.file);if(!p.startsWith(root+path.sep)||!fs.existsSync(p)||hash(fs.readFileSync(p))!==a.sha256)continue;
  const fd=fs.openSync(p,'r');let bytes;try{bytes=Buffer.alloc(5);fs.readSync(fd,bytes,0,5,0);}finally{fs.closeSync(fd);}
  if(bytes.toString()!=='%PDF-')continue;
  const basis=publisherDocument(discovery,a)||a.parent&&publisherDocument(discovery,{url:a.parent})?'publisher_link':null;
  const entry={url:a.url,sha256:a.sha256,file:p,authorityBasis:basis,origins:[{url:a.url,parent:a.parent,sha256:a.sha256,license:a.license}],license:a.license};
  if(documents.has(a.sha256))documents.get(a.sha256).origins.push(...entry.origins);else documents.set(a.sha256,entry);
 }
 let searches=0;
 for(const q of groups.values()){
  throwIfStopped();
  if(q.datasheet?.startsWith('https://')&&hasPublisherEvidence(discovery))await add(q.datasheet,'source_ECAD_datasheet_link',{sourceSHA256:g.sha256,part:q.part,field:'Datasheet',sourceURL:discovery.selectedPage});
  if(searches>=limit){audit.pending.push({part:q.part,reason:'document_search_bound_reached'});continue;}searches++;
  const query=[q.manufacturer,q.part,q.packages[0],'mechanical dimensions datasheet'].filter(Boolean).join(' ');
  try{
   const leads=await searchPublicWeb(query,client,audit,{webResultsPerQuery:3,queries:[query]});
   for(const lead of leads){
    // Search-only PDFs are retained/indexed, but cannot certify their own issuer.
    if(/\.pdf(?:[?#]|$)/i.test(lead.url))await add(lead.url,publisherDocument(discovery,lead)?'publisher_link':null,{query,part:q.part,lead});
    else{
     const response=await client.get(lead.url,2*1024*1024),publisher=componentPublisher(q,response);
     if(!publisher){audit.pending.push({part:q.part,url:lead.url,reason:'component_publisher_relation_unverified'});continue;}
     for(const link of links(response.bytes.toString(),response.url).filter(l=>/\.pdf(?:[?#]|$)/i.test(l.url)))await add(link.url,'component_publisher_link',{...publisher,part:q.part,link:link.url});
    }
   }
  }catch(error){throwIfStopped();audit.errors.push({part:q.part,reason:error.message});}
 }
 audit.documents=[...documents.values()];const request=path.join(out,'mechanical-request.json');
 saveJSON(request,{queries:audit.queries,documents:audit.documents,indexDirectory:path.join(directory,'mechanical-index')});
 try{await runPython('mechanical-dimensions.py',[request,file]);}catch(error){throwIfStopped();audit.errors.push({reason:error.message});}
 audit.elapsedMs=performance.now()-started;saveJSON(path.join(out,'mechanical-acquisition.json'),audit);
 return {file:fs.existsSync(file)?file:null,audit};
}
