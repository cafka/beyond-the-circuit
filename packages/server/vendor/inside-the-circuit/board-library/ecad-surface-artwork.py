"""Compose delivered copper artwork in the existing, verified surface frame."""
import sys,json,math
from pathlib import Path
sys.path.insert(0,str(Path(__file__).with_name('ecad-readers')))
import common

def prepare(data,surfaces,out):
 if surfaces['registration']['status']!='verified':raise ValueError('unverified_surface_frame')
 d={**common.blank('compatible_ecad',b''),**data}
 if not d['artwork']:
  for t in d['tracks']:
   if common.role(t['layer']):common.stroke(d,[t['start'],t['end']],t['width'],*common.role(t['layer']))
  for a in d['arcs']:
   if a['layer'] not in (1,32):continue
   sweep=(a['end']-a['start'])%360 or (360 if a['end']!=a['start'] else 0)
   pts=[[a['center'][0]+a['radius']*math.cos(math.radians(a['start']+sweep*i/128)),a['center'][1]+a['radius']*math.sin(math.radians(a['start']+sweep*i/128))] for i in range(129)]
   common.stroke(d,pts,a['width'],*common.role(a['layer']))
 # Overlay textures use one ECAD coordinate frame on both faces. The existing
 # normal controls back-face visibility; a mirrored bottom-view image here
 # would mirror it a second time. Generate bottom content with top orientation.
 for side in ('top','bottom'):
  text=common.svg(d,side,copper_only=True)
  if side=='bottom':
   x0=min(p[0] for p in d['outline']);x1=max(p[0] for p in d['outline']);text=text.replace(f'translate({x0+x1},0) scale(-1,-1)','scale(1,-1)',1)
  (Path(out)/(side+'-copper.svg')).write_text(text,encoding='utf-8')
if __name__=='__main__':
 if sys.argv[1]=='--mask':
  from PIL import Image,ImageChops
  out=Path(sys.argv[2])
  for side in ('top','bottom'):
   file=out/(side+'-copper.png');im=Image.open(file).convert('RGBA');mask=Image.open(out/(side+'-pcb-mask.png')).convert('L')
   if im.size!=mask.size:raise ValueError('surface_mask_size_mismatch')
   im.putalpha(ImageChops.multiply(im.getchannel('A'),mask));im.save(file,optimize=True)
 else:prepare(json.loads(Path(sys.argv[1]).read_text(encoding='utf-8')),json.loads(Path(sys.argv[2]).read_text(encoding='utf-8')),sys.argv[3])
