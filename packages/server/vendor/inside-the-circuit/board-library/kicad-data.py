"""Normalize native/imported KiCad PCB data without guessing missing package bodies.

The retained native file is authoritative for arcs, polygons, custom pads, net
topology and text effects. The summary is not used to invent these in a mesh.
"""
import argparse, hashlib, json, math, re, copy
from pathlib import Path
from technical_paths import resolve_member
from ecad_coordinates import kicad_world, footprint_world
class Atom(str):pass

def parse(text):
 stack=[];root=None
 for m in re.finditer(r'"(?:\\.|[^"\\])*"|[()]|[^\s()]+',text):
  token=m.group()
  if token=='(':
   node=[]
   if stack:stack[-1].append(node)
   stack.append(node)
   if len(stack)>100:raise ValueError('sexpr_depth_limit')
  elif token==')':
   if not stack:raise ValueError('invalid_sexpr')
   root=stack.pop()
  else:
   if not stack:raise ValueError('invalid_sexpr')
   stack[-1].append(json.loads(token) if token.startswith('"') else Atom(token))
 if stack or not root or root[0]!='kicad_pcb':raise ValueError('invalid_kicad_pcb')
 return root

def children(node,key):return [v for v in node if isinstance(v,list) and v and v[0]==key]
def one(node,key,default=None):return next(iter(children(node,key)),default if default is not None else [key])
def val(node,key,default=None):return one(node,key,[key,default])[1]
def nums(node,key):return [float(v) for v in one(node,key)[1:] if not isinstance(v,list)]
def dump(node):return '('+' '.join(dump(v) if isinstance(v,list) else str(v) if isinstance(v,Atom) else json.dumps(str(v),ensure_ascii=False) for v in node)+')'
def position(node):return (nums(node,'at')+[0,0,0])[:3]

def exportable_layers(board):
 """Keep unresolved layer records as evidence, never guess their physical side.

 The design summary and original import remain intact. Only this derived export
 omits records that KiCad itself cannot load. Missing electrical/outline layer
 assignments are a blocker; annotation and non-net zone omissions are explicit.
 """
 result=copy.deepcopy(board);quarantined=[]
 generator=one(result,'generator');
 if len(generator)>1:generator[1]=Atom('inside_the_circuit')
 def visit(node,ancestry):
  for child in list(node):
   if not isinstance(child,list) or not child:continue
   refs=children(child,'layer')+children(child,'layers')
   if any('UNDEFINED' in r or 'Rescue' in r for r in refs):
    critical=child[0] in ('footprint','module','pad','segment','arc','via') or child[0]=='zone' and bool(val(child,'net'))
    entry={'path':ancestry+[str(child[0])],'record':child,'reason':'importer_unresolved_layer','critical':critical}
    quarantined.append(entry);node.remove(child)
   else:visit(child,ancestry+[str(child[0])])
 visit(result,['kicad_pcb'])
 return result,{'schema':'ecad-export-layer-audit/1','quarantined':quarantined,'count':len(quarantined),'blocked':any(x['critical'] for x in quarantined),'sourceModified':False,'reassignedLayers':[],'limitation':'Unresolved-layer graphics are not displayed. No physical layer, side or electrical connectivity is inferred.'}

def normalize(source,output,root,model_map=None,imported=False,reference_source=None):
 text=source.read_text(encoding='utf-8');board=parse(text);components=[];records=[];pads=[];texts=[];models=[];tracks=[];outlines=[];bodies=[];model_map=model_map or {}
 layerids={'F.Cu':1,'B.Cu':32,'F.SilkS':33,'B.SilkS':34,'*.Cu':74}
 def world(point,origin):
  return kicad_world(point,origin,origin[2])
 for fp in children(board,'footprint')+children(board,'module'):
  i=len(components);origin=position(fp);props={p[1]:p[2] for p in children(fp,'property') if len(p)>2};ftext=children(fp,'fp_text')
  ref=props.get('Reference',next((p[2] for p in ftext if p[1]=='reference'),None));value=props.get('Value',next((p[2] for p in ftext if p[1]=='value'),None));desc=val(fp,'descr') or value
  side='TOP' if val(fp,'layer')=='F.Cu' else 'BOTTOM' if val(fp,'layer')=='B.Cu' else 'UNKNOWN'
  components.append({'index':i,'designator':ref,'description':desc,'value':value,'attributes':one(fp,'attr')[1:],'notPopulated':'dnp' in one(fp,'attr'),'footprint':fp[1],'side':side,'center':origin[:2],'rotation':origin[2],'height':None,'heightBasis':'not_documented'})
  components[-1].update(entityKind='discrete_component',manufacturer=props.get('Manufacturer'),partNumber=props.get('MPN') or props.get('Manufacturer Part Number'),package=props.get('Package'),datasheet=props.get('Datasheet') or val(fp,'datasheet'))
  # A closed fabrication rectangle is physical evidence; text/courtyards are not.
  for shape in children(fp,'fp_rect')+children(fp,'fp_poly'):
   if val(shape,'layer') not in ('F.Fab','B.Fab'):continue
   if shape[0]=='fp_rect':
    a=nums(shape,'start');b=nums(shape,'end');polygon=[[a[0],a[1]],[b[0],a[1]],[b[0],b[1]],[a[0],b[1]]]
   else:polygon=[[float(v) for v in p[1:]] for p in children(one(shape,'pts'),'xy')]
   if len(polygon)<3:continue
   angle=-math.radians(origin[2]);co=math.cos(angle);si=math.sin(angle)
   bodies.append({'component':i,'polygon':[[origin[0]+x*co-y*si,origin[1]+x*si+y*co] for x,y in polygon],'minZ':0,'maxZ':0,'basis':'source_closed_fabrication_outline','heightBasis':'not_documented'})
  records.append({'SOURCEDESIGNATOR':ref,'SOURCEDESCRIPTION':desc,'PATTERN':fp[1],'LAYER':side,'X':origin[0],'Y':origin[1],'ROTATION':origin[2],'HEIGHT':None,'SOURCELIBREFERENCE':value})
  for pad in children(fp,'pad'):
   at=position(pad);size=nums(pad,'size');drill=one(pad,'drill')[1:];drill_values=[float(x) for x in drill if not isinstance(x,list) and x!='oval'];layers=one(pad,'layers')[1:];layer=74 if '*.Cu' in layers else next((layerids[l] for l in layers if l in layerids),None)
   pads.append({'component':i,'pin':pad[1],'center':world(at,origin),'rotation':at[2],'rotationBasis':'KiCad_serialized_absolute_pad_angle','size':size,'hole':min(drill_values) if drill_values else 0,'drillShape':drill,'shape':1 if pad[3]=='circle' else 2,'sourceShape':pad[3],'layer':layer,'layers':layers,'plated':pad[2]=='thru_hole','net':one(pad,'net')[2:] or None,'nativeRecord':pad})
  for t in ftext:
   layer=val(t,'layer');at=position(t)
   if layer not in ('F.SilkS','B.SilkS') or 'hide' in t:continue
   effects=one(t,'effects');font=one(effects,'font');size=nums(font,'size')
   texts.append({'component':i,'text':t[2],'center':world(at,origin),'height':size[1] if len(size)>1 else None,'rotation':origin[2]+at[2],'layer':layerids[layer],'mirrored':'mirror' in one(effects,'justify'),'nativeRecord':t})
  for m in children(fp,'model'):
   uri=m[1];item={'component':i,'designator':ref,'uri':uri,'offset':one(m,'offset'),'scale':one(m,'scale'),'rotate':one(m,'rotate'),'status':'missing'}
   local=model_map.get(uri)
   if not local:
    # Only archive-local references; no author machine paths, environment expansion or network reads.
    relative=uri.replace('${KIPRJMOD}/','')
    if not re.search(r'\$|^[A-Za-z]:|^/|://',relative):
     try:local=str(resolve_member(reference_source or source,relative,root))
     except ValueError as error:item['resourceReason']=str(error)
   if local:
    target=Path(local).resolve()
    if not target.is_relative_to(root.resolve()) or not target.is_file():raise ValueError('component_model_outside_workspace')
    item.update(status='available',file=str(target.relative_to(root)),sha256=hashlib.sha256(target.read_bytes()).hexdigest());m[1]=str(target)
   else:
    # The exporter must not resolve arbitrary paths or environment variables.
    fp.remove(m)
   models.append(item)
 for node in board:
  if not isinstance(node,list) or not node:continue
  if node[0] in ('gr_line','gr_arc','gr_circle','gr_poly','gr_rect') and val(node,'layer')=='Edge.Cuts':outlines.append(node)
  if node[0] in ('segment','arc','via'):tracks.append(node)
  if node[0]=='gr_text':texts.append({'text':node[1],'layer':layerids.get(val(node,'layer')),'center':position(node)[:2],'nativeRecord':node})
 thickness=val(one(board,'general'),'thickness');sha=hashlib.sha256(source.read_bytes()).hexdigest()
 geometry={'schema':'normalized-ecad/1','coordinateConvention':'kicad-y-down-placement-v2','units':'mm','sha256':sha,'member':source.name,'origin':[0,0],'outline':[],'outlinePrimitives':outlines,'components':components,'bodies':bodies,'pads':pads,'texts':texts,'tracks':[],'copperPrimitives':tracks,'zones':children(board,'zone'),'regions':[],'arcs':[],'models':models,'thicknessMm':float(thickness) if thickness is not None else None,'thicknessBasis':'importer_nominal_not_independently_verified' if imported else 'source_design_nominal','limitations':['Native records retained for curved edges and custom pads; no invented package heights or connections.','Missing model bodies are omitted, not replaced by invented solids.']}
 export_board,layer_audit=exportable_layers(board)
 (output/'layer-audit.json').write_text(json.dumps(layer_audit,ensure_ascii=False,indent=2),encoding='utf-8')
 geometry['exportLayerAudit']={k:v for k,v in layer_audit.items() if k!='quarantined'}
 original_counts={'sourceSHA256':hashlib.sha256((reference_source or source).read_bytes()).hexdigest(),'format':'native_kicad' if not imported else 'imported_source','counts':None,'reason':'source_format_counts_not_available'}
 if not imported:original_counts.update(counts={'segments':len(children(board,'segment')),'arcs':len(children(board,'arc')),'vias':len(children(board,'via')),'zones':len(children(board,'zone'))},reason=None)
 elif reference_source:
  raw=reference_source.read_bytes()
  if b'<eagle' in raw[:4096].lower():
   try:
    import xml.etree.ElementTree as ET
    tree=ET.fromstring(raw);signals=tree.findall('.//board/signals/signal')
    original_counts.update(format='eagle_xml',counts={'signalWires':sum(len(x.findall('wire')) for x in signals),'signalPolygons':sum(len(x.findall('polygon')) for x in signals),'vias':sum(len(x.findall('via')) for x in signals)},reason=None)
   except (ET.ParseError,ValueError):original_counts['reason']='original_xml_counts_unavailable'
 geometry['originalCopperPrimitives']=original_counts

 if layer_audit['count']:geometry['limitations'].append(layer_audit['limitation'])
 sanitized=output/'safe.kicad_pcb';sanitized.write_text(dump(export_board),encoding='utf-8')
 document={'adapter':'kicad-normalized/1','units':'mm','sha256':sha,'member':source.name,'components':records,'geometryFrameStatus':'native_design_frame_not_independent_CAD_registration','geometry':geometry}
 (output/'ecad.json').write_text(json.dumps(document,ensure_ascii=False,indent=2),encoding='utf-8')
 return document

if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('source');p.add_argument('output');p.add_argument('workspace');p.add_argument('--models');p.add_argument('--reference-source');p.add_argument('--imported',action='store_true');a=p.parse_args();out=Path(a.output);out.mkdir(parents=True,exist_ok=True)
 normalize(Path(a.source),out,Path(a.workspace),json.loads(Path(a.models).read_text()) if a.models else {},a.imported,Path(a.reference_source) if a.reference_source else None)
