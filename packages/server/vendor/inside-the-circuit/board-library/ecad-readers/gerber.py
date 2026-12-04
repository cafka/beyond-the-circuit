"""Restricted RS-274X reader. Unknown operations raise, rather than silently disappear."""
import re, math, pathlib, zipfile, sys, json, collections
from excellon import profile, drills

def parse(s):
 f=re.search(r'%FSLAX(\d)(\d)Y(\d)(\d)\*%',s); assert f
 u=25.4 if '%MOIN*%' in s else 1; assert '%MOIN*%' in s or '%MOMM*%' in s
 scales=dict(X=u/10**int(f[2]),Y=u/10**int(f[4]),I=u/10**int(f[2]),J=u/10**int(f[4]))
 macros={}; ap={}; out=[]; pos=(0,0); mode=1; sel=None; region=None; dark=True; attrs={}
 def path(pts): return ' '.join(('M' if i==0 else 'L')+f'{x:.7f} {y:.7f}' for i,(x,y) in enumerate(pts))
 def stroke(pts,w,cap='round'): return f'<path d="{path(pts)}" fill="none" stroke="currentColor" stroke-width="{w}" stroke-linecap="{cap}" stroke-linejoin="round"/>'
 def circle(x,y,d): return f'<circle cx="{x}" cy="{y}" r="{d/2}"/>'
 def polygon(pts): return f'<path d="{path(pts)} Z"/>'
 def flash(p,shape,v):
  x,y=p; a=v[0]*u; b=v[1]*u if len(v)>1 else a
  if shape=='C': assert len(v)==1; return circle(x,y,a)
  if shape in ('R','O'):
   assert len(v)==2; r=min(a,b)/2 if shape=='O' else 0
   return f'<rect x="{x-a/2}" y="{y-b/2}" width="{a}" height="{b}" rx="{r}"/>'
  parts=[]
  def val(q):
   # restricted macro arithmetic: numeric literals, variables, addition only
   return sum(float(v[int(t[1:])-1]) if t.startswith('$') else float(t) for t in q.split('+'))
  for line in macros[shape]:
   if line.startswith('0'): continue
   k,*fields=line.split(','); w=list(map(val,fields)); assert w[0]==1
   if k=='4':
    count=int(w[1]); assert len(w)==2+2*(count+1)+1; angle=math.radians(w[-1]); pts=[]
    for i in range(count+1):
     px,py=w[2+2*i:4+2*i]; pts.append((x+u*(px*math.cos(angle)-py*math.sin(angle)),y+u*(px*math.sin(angle)+py*math.cos(angle))))
    parts.append(polygon(pts))
   elif k=='1': assert len(w)==4 or w[4]==0; parts.append(circle(x+w[2]*u,y+w[3]*u,w[1]*u))
   elif k=='20': assert w[-1]==0; parts.append(stroke([(x+w[2]*u,y+w[3]*u),(x+w[4]*u,y+w[5]*u)],w[1]*u,'butt'))
   else: raise ValueError(line)
  return ''.join(parts)
 for block in re.split(r'(%[^%]*%)',s.replace('\n','').replace('\r','')):
  if block.startswith('%AM'):
   name,*lines=block[3:-1].strip('*').split('*'); macros[name]=lines; continue
  for t in block.strip('%').split('*'):
   if not t or t.startswith(('G04','TF','TA','TO','TD','FS','MO')) or t in ('G75','M02'): continue
   if t in ('LPD','LPC'): dark=t=='LPD'; continue
   m=re.fullmatch(r'ADD(\d+)([^,]+),(.+)',t)
   if m: ap[int(m[1])]=(m[2],list(map(float,m[3].split('X')))); continue
   if t=='G36': assert region is None; region=[]; continue
   if t=='G37': assert region; out.append((dark,'<path fill-rule="evenodd" d="'+' Z '.join(path(p) for p in region)+' Z"/>')); region=None; continue
   m=re.match(r'G0([123])',t)
   if m: mode=int(m[1]); t=t[3:];
   if not t: continue
   m=re.fullmatch(r'D(\d+)',t)
   if m and int(m[1])>=10: sel=int(m[1]); continue
   m=re.fullmatch(r'((?:[XYIJ][+-]?\d+)+)D0([123])',t)
   if not m: raise ValueError(t)
   q={k:int(v)*scales[k] for k,v in re.findall(r'([XYIJ])([+-]?\d+)',m[1])}; p=(q.get('X',pos[0]),q.get('Y',pos[1])); op=int(m[2]); pts=[pos,p]
   if op==1 and mode!=1:
    cx=pos[0]+q.get('I',0); cy=pos[1]+q.get('J',0); r=math.hypot(pos[0]-cx,pos[1]-cy); a=math.atan2(pos[1]-cy,pos[0]-cx); b=math.atan2(p[1]-cy,p[0]-cx); delta=(b-a)%(2*math.pi) if mode==3 else -((a-b)%(2*math.pi)); delta=delta or (2*math.pi if mode==3 else -2*math.pi); assert abs(math.hypot(p[0]-cx,p[1]-cy)-r)<.002
    n=max(2,math.ceil(abs(delta)/.025)); pts=[pos]+[(cx+r*math.cos(a+delta*i/n),cy+r*math.sin(a+delta*i/n)) for i in range(1,n)]+[p]
   if op==2:
    if region is not None: region.append([p])
   elif op==3: assert region is None; out.append((dark,flash(p,*ap[sel])))
   elif region is not None:
    if not region: region.append([pos])
    region[-1].extend(pts[1:])
   else:
    shape,v=ap[sel]; assert shape=='C' and len(v)==1; out.append((dark,stroke(pts,v[0]*u)))
   pos=p
 assert region is None
 return out

