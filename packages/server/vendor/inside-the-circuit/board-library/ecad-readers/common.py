"""Adapters for the delivered readers. Source geometry in mm, never board recipes.

The compatibility fields feed the existing rigid registration and CAD builder.
Artwork retains unsupported-layer diagnostics instead of claiming full fidelity.
"""
import argparse, hashlib, json, math, tempfile, time, zipfile, re
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape
import altium, eagle, kicad, gerber, excellon

VERSION='delivered-ecad-readers/1'
PALETTE={'substrate':'#107c80','copper':'#43a6a0','contact':'#d8b772','silk':'#ecf7ef'}
def sha(b):return hashlib.sha256(b).hexdigest()
def blank(fmt,raw):
 return dict(units='mm',sourceFormat=fmt,sha256=sha(raw),origin=[0,0],outline=[],cutouts=[],curvedOutline=False,components=[],bodies=[],pads=[],regions=[],tracks=[],arcs=[],texts=[],models=[],outlinePrimitives=[],copperPrimitives=[],drillSlots=[],artwork=[],omissions=[],thicknessMm=None,thicknessBasis='not_documented')
def xml_node(e):
 out={'type':e.tag,'attributes':dict(e.attrib),'children':[xml_node(c) for c in e]}
 if e.text and e.text.strip():out['text']=e.text
 return out
def polygon_area(points):return abs(sum(a[0]*b[1]-a[1]*b[0] for a,b in zip(points,points[1:]+points[:1])))/2
def within(p,polygon):
 x,y=p;inside=False
 for a,b in zip(polygon,polygon[1:]+polygon[:1]):
  if (a[1]>y)!=(b[1]>y) and x<(b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0]:inside=not inside
 return inside
def set_outline(d,paths):
 closed,opened,branches=kicad.loops(paths)
 if opened or branches or not closed:raise ValueError('outline_not_closed_or_branching')
 closed=sorted(closed,key=polygon_area,reverse=True);outer=[list(p) for p in closed[0]]
 if any(not within(p[0],outer) for p in closed[1:]):raise ValueError('multiple_disjoint_board_outlines')
 d.update(outline=outer,cutouts=[[list(p) for p in ring] for ring in closed[1:]],outlinePrimitives=paths)
def role(layer):return {1:('top','copper'),32:('bottom','copper'),33:('top','silk'),34:('bottom','silk')}.get(layer)
def path_svg(points,close=False):return 'M '+' L '.join(f'{x:.8f} {y:.8f}' for x,y in points)+(' Z' if close else '')
def shape(d,side,kind,svg):d['artwork'].append(dict(side=side,kind=kind,svg=svg))
def stroke(d,points,width,side,kind):
 if width>0:shape(d,side,kind,f'<path d="{path_svg(points)}" fill="none" stroke="currentColor" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"/>')

def read_eagle(raw):
 root=ET.fromstring(raw);board=root.find('./drawing/board')
 if board is None:raise ValueError('not_an_eagle_board')
 d=blank('eagle_xml',raw);b=xml_node(board);plain=eagle.children(eagle.child(b,'plain'));signals=eagle.children(eagle.child(b,'signals'),'signal')
 set_outline(d,[eagle.wire(eagle.a(n)).tolist() for n in plain if n['type']=='wire' and eagle.a(n).get('layer')=='20'])
 packages={(eagle.a(l)['name'],eagle.a(p)['name']):p for l in eagle.children(eagle.child(b,'libraries'),'library') for p in eagle.children(eagle.child(l,'packages'),'package')}
 layer_ids={'1':1,'16':32,'21':33,'22':34,'25':33,'26':34}
 def item(n,el=None,ci=None):
  a=eagle.a(n);kind=n['type'];layer=a.get('layer');mirror=el and 'M' in el.get('rot','');local=lambda p:eagle.transform(p,el).tolist() if el else p
  if mirror:layer={'1':'16','16':'1','21':'22','22':'21','25':'26','26':'25'}.get(layer,layer)
  target=role(layer_ids.get(layer));num=lambda k,default=0:float(a.get(k,default))
  if kind=='wire' and target:
   pts=local(eagle.wire(a).tolist());stroke(d,pts,num('width'),*target);d['tracks'].extend(dict(layer=layer_ids[layer],start=p,end=q,width=num('width')) for p,q in zip(pts,pts[1:]))
  elif kind in ('rectangle','circle') and target:
   if kind=='rectangle':pts=local([[num('x1'),num('y1')],[num('x2'),num('y1')],[num('x2'),num('y2')],[num('x1'),num('y2')]]);shape(d,*target,f'<path d="{path_svg(pts,True)}"/>')
   else:
    cx,cy=local([[num('x'),num('y')]])[0];shape(d,*target,f'<circle cx="{cx}" cy="{cy}" r="{num("radius")}" fill="none" stroke="currentColor" stroke-width="{num("width")}"/>')
  elif kind in ('pad','smd','via','hole'):
   center=local([[num('x'),num('y')]])[0];drill=num('drill');diam=num('diameter');size=[num('dx'),num('dy')] if kind=='smd' else [diam,diam]
   # EAGLE auto diameter depends on design rules. Never invent drill + a ring.
   if kind!='smd' and kind!='hole' and not diam:d['omissions'].append('automatic_pad_diameter_requires_design_rule_resolution')
   p=dict(layer=layer_ids.get(layer,74) if kind=='smd' else 74,center=center,size=size,hole=drill,shape=2 if kind=='smd' or a.get('shape')=='square' else 1,rotation=eagle.angle(a.get('rot','R0'))+(eagle.angle(el.get('rot','R0')) if el else 0),plated=kind!='hole',component=ci,pin=a.get('name'),net=None)
   d['pads'].append(p)
  elif kind=='text' and target:
   text=n.get('text','');text=(el.get('name','') if text=='>NAME' else el.get('value','') if text=='>VALUE' else text) if el else text
   d['texts'].append(dict(layer=layer_ids[layer],center=local([[num('x'),num('y')]])[0],height=num('size'),rotation=eagle.angle(a.get('rot','R0'))+(eagle.angle(el.get('rot','R0')) if el else 0),mirrored=bool(mirror),text=text,component=ci))
  elif kind=='polygon':d['omissions'].append('unresolved_eagle_pour_not_a_fabricated_copper_fill')
 for n in plain:item(n)
 for signal in signals:
  for n in eagle.children(signal):item(n)
 for ci,n in enumerate(eagle.children(eagle.child(b,'elements'),'element')):
  a=eagle.a(n);d['components'].append(dict(index=ci,designator=a['name'],description=a.get('value'),footprint=a.get('package'),side='BOTTOM' if 'M' in a.get('rot','') else 'TOP',center=[float(a['x']),float(a['y'])],rotation=eagle.angle(a.get('rot','R0')),height=None))
  for primitive in eagle.children(packages[(a['library'],a['package'])]):item(primitive,a,ci)
 d['omissions']+=['Package heights and embedded component models are not supplied by this EAGLE subset.','Stackup-derived board thickness remains pending; native importer may supply additional data.']
 return d

def read_kicad(raw):
 root=kicad.parse(raw.decode('utf-8-sig'));d=blank('kicad_pcb',raw);paths=[]
 if root[0]!='kicad_pcb':raise ValueError('not_a_kicad_board')
 for n in root[1:]:
  if not isinstance(n,list) or not n:continue
  kind=n[0];layer=kicad.val(n,'layer','');target={'F.Cu':('top','copper'),'B.Cu':('bottom','copper'),'F.SilkS':('top','silk'),'B.SilkS':('bottom','silk')}.get(layer)
  if kind.startswith('gr_') or kind in ('segment','arc'):
   try:
    pts=[[x,-y] for x,y in kicad.primitive(n)]
    if layer=='Edge.Cuts':paths.append(pts)
    elif target:stroke(d,pts,float(kicad.val(n,'width',kicad.val(kicad.child(n,'stroke'),'width',.15))),*target)
   except (ValueError,IndexError,TypeError,ZeroDivisionError) as e:d['omissions'].append(f'{layer}:{kind}:{e}')
  elif kind in ('footprint','module'):
   at=kicad.child(n,'at');designators=[p for p in n if isinstance(p,list) and (p[:2]==['property','Reference'] or p[:2]==['fp_text','reference'])];ref=designators[0][2] if len(designators)==1 else None
   d['components'].append(dict(index=len(d['components']),designator=ref,description=None,footprint=n[1],center=[float(at[1]),-float(at[2])],rotation=-float(at[3]) if len(at)>3 else 0,side='BOTTOM' if layer.startswith('B.') else 'TOP',height=None))
  elif kind=='zone':
   for fill in [p for p in n if isinstance(p,list) and p and p[0]=='filled_polygon']:
    fl=kicad.val(fill,'layer',layer);side={'F.Cu':'top','B.Cu':'bottom'}.get(fl)
    pts=[[float(v[1]),-float(v[2])] for v in kicad.child(fill,'pts')[1:] if v[0]=='xy']
    if side and pts:shape(d,side,'copper',f'<path d="{path_svg(pts,True)}"/>')
 set_outline(d,paths)
 general=kicad.child(root,'general');thickness=kicad.val(general,'thickness')
 if thickness is not None:d.update(thicknessMm=float(thickness),thicknessBasis='native_ECAD_general_thickness')
 d['omissions']+=['Delivered KiCad geometry subset: footprint graphics, pad stacks, drills, text and masks remain in the existing native KiCad export, not this renderer.']
 return d

def read_altium(source):
 raw=Path(source).read_bytes()
 if raw[:4]==b'PK\x03\x04':d=altium.read_ecad(source)
 else:
  with tempfile.TemporaryDirectory() as temp:
   archive=Path(temp)/'source.zip'
   with zipfile.ZipFile(archive,'w') as z:z.writestr('source.PcbDoc',raw)
   d=altium.read_ecad(archive)
 original=d;d={**blank('altium_pcbdoc',raw),**d}
 if d['curvedOutline']:raise ValueError('altium_curved_outline_not_supported_by_delivered_reader')
 d['outlinePrimitives']=[d['outline']];d['artwork']=[]
 for t in d['tracks']:
  if role(t['layer']):stroke(d,[t['start'],t['end']],t['width'],*role(t['layer']))
 for a in d['arcs']:
  if not role(a['layer']):continue
  sweep=(a['end']-a['start'])%360
  if sweep==0 and a['end']!=a['start']:sweep=360
  pts=[[a['center'][0]+a['radius']*math.cos(math.radians(a['start']+sweep*i/128)),a['center'][1]+a['radius']*math.sin(math.radians(a['start']+sweep*i/128))] for i in range(129)]
  stroke(d,pts,a['width'],*role(a['layer']))
 for r in d['regions']:
  if role(r['layer']):shape(d,*role(r['layer']),f'<path d="{" ".join(path_svg(p,True) for p in r["contours"])}" fill-rule="evenodd"/>')
 d['omissions']+=['Delivered Altium subset: copper fills, vias, slots, full pad stacks and mask openings are not interpreted.','Text fonts are approximated unless the existing renderer recovers an embedded source font.']
 return d

def read_gerber(source):
 source=Path(source);raw=source.read_bytes();d=blank('gerber_excellon',raw);profiles=[]
 for p in sorted(source.parent.iterdir()):
  if not p.is_file() or p.stat().st_size>64*1024*1024:continue
  s=p.read_text(encoding='ascii',errors='replace');function=re.search(r'TF.FileFunction,([^*]+)',s)
  if function and not s.lstrip().startswith('M48'):
   fields=function[1].split(',');kind=fields[0];side=next(({'Top':'top','Bot':'bottom'}[f] for f in fields if f in ('Top','Bot')),None)
   if kind=='Profile':profiles.append(excellon.profile(s));continue
   if not side or kind not in ('Copper','Legend','Soldermask'):continue
   try:
    shapes=gerber.parse(s)
    if not all(dark for dark,_ in shapes):raise ValueError('clear_polarity_not_composited')
    for _,svg in shapes:shape(d,side,{'Copper':'copper','Legend':'silk','Soldermask':'mask'}[kind],svg)
   except (ValueError,AssertionError,KeyError) as error:d['omissions'].append(p.name+':'+str(error))
  elif p.suffix.lower() in ('.drl','.xln') or s.startswith('M48'):
   try:
    for a,b,diameter in excellon.drills(s):
     if a==b:d['pads'].append(dict(layer=74,center=list(a),hole=diameter,size=[0,0],shape=1,rotation=0,plated='TF.FileFunction,Plated,' in s,component=None,pin=None))
     else:d['drillSlots'].append(dict(start=list(a),end=list(b),diameter=diameter))
   except (ValueError,TypeError,KeyError) as error:d['omissions'].append(p.name+':'+str(error))
 if len(profiles)!=1:raise ValueError('manufacturing_directory_requires_one_unambiguous_profile')
 set_outline(d,[[list(a),list(b)] for a,b in profiles[0]])
 d['omissions']+=['Manufacturing layers do not provide component identity or verified board thickness.','Reader supports declared X2 roles, restricted RS-274X, decimal absolute Excellon and linear routed slots. Unsupported operations are reported.']
 return d

def svg(d,side,copper_only=False,substrate=None):
 points=d['outline'];x0=min(p[0] for p in points);x1=max(p[0] for p in points);y0=min(p[1] for p in points);y1=max(p[1] for p in points);w,h=x1-x0,y1-y0
 if min(w,h)<=0:raise ValueError('degenerate_outline')
 board=path_svg(points,True)+' '+' '.join(path_svg(c,True) for c in d['cutouts'])
 holes=[]
 for p in d['pads']:
  if p['hole']>0 and p['layer']==74:holes.append(f'<circle cx="{p["center"][0]}" cy="{p["center"][1]}" r="{p["hole"]/2}" fill="black"/>')
 for slot in d['drillSlots']:holes.append(f'<path d="{path_svg([slot["start"],slot["end"]])}" fill="none" stroke="black" stroke-width="{slot["diameter"]}" stroke-linecap="round"/>')
 transform='scale(1,-1)' if side=='top' else f'translate({x0+x1},0) scale(-1,-1)'
 art=[]
 if not copper_only:art.append(f'<path d="{board}" fill="{substrate or PALETTE["substrate"]}" fill-rule="evenodd"/>')
 for item in d['artwork']:
  if item['side']!=side or item['kind']=='mask' or copper_only and item['kind']!='copper':continue
  color=PALETTE[item['kind']];art.append(f'<g fill="{color}" color="{color}">{item["svg"]}</g>')
 if not copper_only:
  for p in d['pads']:
   if p['layer'] not in ([1,74] if side=='top' else [32,74]) or min(p['size'])<=0 or p['shape'] not in (1,2):continue
   w1,h1=p['size'];x,y=p['center'];rx=min(w1,h1)/2 if p['shape']==1 else 0
   art.append(f'<rect x="{-w1/2}" y="{-h1/2}" width="{w1}" height="{h1}" rx="{rx}" fill="{PALETTE["contact"]}" transform="translate({x},{y}) rotate({p["rotation"]})"/>')
  for t in d['texts']:
   if role(t['layer'])!=(side,'silk'):continue
   x,y=t['center'];a=t['rotation'];mirror=-1 if t['mirrored'] else 1
   art.append(f'<text transform="translate({x},{y}) rotate({a}) scale({mirror},-1)" fill="{PALETTE["silk"]}" font-family="sans-serif" font-size="{t["height"]}">{escape(t["text"])}</text>')
 return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{x0} {-y1} {w} {h}" width="{w}mm" height="{h}mm"><g transform="{transform}"><defs><mask id="board-mask" maskUnits="userSpaceOnUse" x="{x0}" y="{y0}" width="{w}" height="{h}"><path d="{board}" fill="white" fill-rule="evenodd"/>{"".join(holes)}</mask></defs><g mask="url(#board-mask)">{"".join(art)}</g></g></svg>'

def read(source):
 source=Path(source);raw=source.read_bytes();text=raw[:4096].decode('utf-8',errors='replace').lstrip()
 if '<eagle' in text:return read_eagle(raw)
 if text.startswith('(kicad_pcb'):return read_kicad(raw)
 if raw.startswith(bytes.fromhex('d0cf11e0')) or source.suffix.lower()=='.zip':return read_altium(source)
 if 'TF.FileFunction,Profile' in text or '%FS' in text:return read_gerber(source)
 raise ValueError('delivered_reader_does_not_support_source')

def run(source,out):
 start=time.perf_counter();source=Path(source);out=Path(out);out.mkdir(parents=True,exist_ok=True);d=read(source)
 d['fabricationReader']=VERSION;d['models']=d.get('models',[]);d['copperPrimitives']=[p for p in d['artwork'] if p['kind']=='copper']
 for t in d['texts']:
  t.setdefault('font',None);t.setdefault('fontType',0);t.setdefault('textBoundsMm',None)
 doc={'adapter':'delivered-ecad/1','sha256':d['sha256'],'geometry':d,'components':[{'SOURCEDESIGNATOR':c['designator'],'SOURCEDESCRIPTION':c.get('description'),'SOURCELIBREFERENCE':c.get('footprint')} for c in d['components']]}
 (out/'ecad.json').write_text(json.dumps(doc,ensure_ascii=False,allow_nan=False),encoding='utf-8')
 (out/'geometry.json').write_text(json.dumps(d,ensure_ascii=False,allow_nan=False),encoding='utf-8')
 for side in ('top','bottom'):
  for kind in ('full','copper'):(out/f'{side}-{kind}.svg').write_text(svg(d,side,copper_only=kind=='copper'),encoding='utf-8')
 report=dict(reader=VERSION,format=d['sourceFormat'],sourceSHA256=sha(source.read_bytes()),units='mm',counts={k:len(d[k]) for k in ['components','pads','tracks','arcs','artwork','cutouts','drillSlots']},omissions=sorted(set(d['omissions'])),thicknessMm=d['thicknessMm'],totalMs=(time.perf_counter()-start)*1000)
 (out/'reader-report.json').write_text(json.dumps(report,indent=2),encoding='utf-8');return report
if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('source');p.add_argument('output');a=p.parse_args();print(json.dumps(run(a.source,a.output)))
