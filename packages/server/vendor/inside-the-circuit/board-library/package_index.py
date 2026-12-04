"""Installed library metadata, not previous board/inference results.

One incremental SQLite index per library path. Each row is invalidated when the
source file changes. Full compatibility is always rechecked against this ECAD.
"""
import bisect,hashlib,json,os,re,sqlite3,tempfile,time
from pathlib import Path

def library_cache():
 root=Path(os.environ.get('ITC_LIBRARY_CACHE') or Path(os.environ.get('ITC_WORK_ROOT') or Path(tempfile.gettempdir())/'itc-work')/'library')
 root.mkdir(parents=True,exist_ok=True);return root

def package_records(text,details=False):
 # Do not parse thousands of unrelated silkscreen polygon vertices to count
 # pads. KiCad library records are line-delimited; preserve each complete pad
 # (including nested/custom primitives) and model S-expression verbatim.
 records=[];end=0
 kinds='pad|model|descr|attr'+('|fp_rect|fp_line' if details else '')
 for match in re.finditer(r'(?m)^[ \t]*\((?:'+kinds+r')\s',text):
  start=text.index('(',match.start())
  if start<end:continue
  depth=0;quoted=False;escaped=False
  for at in range(start,len(text)):
   c=text[at]
   if quoted:
    if escaped:escaped=False
    elif c=='\\':escaped=True
    elif c=='"':quoted=False
   elif c=='"':quoted=True
   elif c=='(':depth+=1
   elif c==')':
    depth-=1
    if not depth:end=at+1;records.append(text[start:end]);break
  else:raise ValueError('unterminated_package_record')
 # Nonstandard/minified source keeps the existing full parser as a fallback.
 return '(kicad_pcb '+''.join(records)+')' if records else None

class PackageIndex:
 def __init__(self,root,native,canonical):
  self.root=Path(root).resolve();self.native=native;self.canonical=canonical
  self.files=sorted(self.root.glob('*.pretty/*.kicad_mod'));self.names={};self.fresh=set();self.reads=0;self.hits=0
  for f in self.files:self.names.setdefault(canonical(f.stem),[]).append(f)
  self.keys=sorted(self.names)
  ident=hashlib.sha256(str(self.root).encode()).hexdigest()[:24]
  self.db=sqlite3.connect(library_cache()/('pads-v2-'+ident+'.sqlite'),timeout=5)
  self.db.execute('PRAGMA journal_mode=WAL');self.db.execute('PRAGMA synchronous=NORMAL')
  self.db.execute('CREATE TABLE IF NOT EXISTS footprints (path TEXT PRIMARY KEY, stamp TEXT, count INTEGER, data TEXT)')
  self.db.execute('CREATE INDEX IF NOT EXISTS pad_count ON footprints(count)')
  self.stamps=dict(self.db.execute('SELECT path,stamp FROM footprints'))
  self.complete=False
 def named(self,name):
  if not name:return []
  lo=bisect.bisect_left(self.keys,name);hi=bisect.bisect_left(self.keys,name+chr(0x10ffff))
  names=set(self.keys[lo:hi]);names.update(name[:i] for i in range(1,len(name)+1) if name[:i] in self.names)
  return [f for key in sorted(names) for f in self.names[key]]
 def summary(self,file):
  file=Path(file);key=file.relative_to(self.root).as_posix();s=file.stat();stamp=f'{s.st_mtime_ns}:{s.st_size}'
  cached=self.db.execute('SELECT stamp,data FROM footprints WHERE path=?',(key,)).fetchone()
  if cached and cached[0]==stamp:self.hits+=1;self.fresh.add(key);return json.loads(cached[1])
  raw=file.read_bytes();self.reads+=1;n=self.native
  try:
   text=raw.decode('utf-8');records=package_records(text)
   fp=n.parse(records) if records else n.parse('(kicad_pcb '+text+')')[1]
   pads=[{'pin':str(p[1]),'center':[n.position(p)[0],-n.position(p)[1]],'rotation':-n.position(p)[2],'size':n.nums(p,'size'),'hole':min([float(v) for v in n.one(p,'drill')[1:] if not isinstance(v,list) and v!='oval'],default=0),'mounting':str(p[2])} for p in n.children(fp,'pad')]
   points=[]
   for p in n.children(fp,'fp_rect')+n.children(fp,'fp_line'):
    if n.val(p,'layer') not in ('F.Fab','B.Fab'):continue
    points.extend([n.nums(p,'start')[:2],n.nums(p,'end')[:2]])
   size=[max(v[a] for v in points)-min(v[a] for v in points) for a in (0,1)] if points else None
   data={'pads':pads,'models':n.children(fp,'model'),'description':n.val(fp,'descr',''),'attributes':n.one(fp,'attr')[1:],'bodySizeMm':size,'bodyBasis':'library_fabrication_outline' if size else None,'sha256':hashlib.sha256(raw).hexdigest()}
  except (ValueError,IndexError,TypeError,UnicodeError) as e:data={'pads':[],'models':[],'error':str(e),'sha256':hashlib.sha256(raw).hexdigest()}
  self.db.execute('INSERT OR REPLACE INTO footprints VALUES (?,?,?,?)',(key,stamp,len(data['pads']),json.dumps(data,separators=(',',':'))));self.fresh.add(key)
  self.stamps[key]=stamp
  return data
 def body_geometry(self,file):
  n=self.native;text=Path(file).read_text(encoding='utf-8');records=package_records(text,details=True);fp=n.parse(records) if records else n.parse('(kicad_pcb '+text+')')[1];points=[]
  for p in n.children(fp,'fp_rect')+n.children(fp,'fp_line'):
   if n.val(p,'layer') in ('F.Fab','B.Fab'):points.extend([n.nums(p,'start')[:2],n.nums(p,'end')[:2]])
  return {'size':[max(v[a] for v in points)-min(v[a] for v in points) for a in (0,1)],'center':[(max(v[a] for v in points)+min(v[a] for v in points))/2*(1 if a==0 else -1) for a in (0,1)]} if points else {'size':[0,0],'center':[0,0]}
 def by_count(self,count,deadline):
  if not self.complete:
   for i,f in enumerate(self.files):
    if time.monotonic()>=deadline:self.db.commit();return None
    key=f.relative_to(self.root).as_posix()
    if key not in self.fresh:
     stat=f.stat();stamp=f'{stat.st_mtime_ns}:{stat.st_size}'
     if self.stamps.get(key)==stamp:self.fresh.add(key);self.hits+=1
     else:self.summary(f)
    if i%256==0:self.db.commit()
   live={f.relative_to(self.root).as_posix() for f in self.files}
   self.db.executemany('DELETE FROM footprints WHERE path=?',[(p,) for (p,) in self.db.execute('SELECT path FROM footprints') if p not in live])
   self.db.commit();self.complete=True
  return [self.root/p for (p,) in self.db.execute('SELECT path FROM footprints WHERE count=? ORDER BY path',(count,))]
 def close(self):self.db.commit();self.db.close()
