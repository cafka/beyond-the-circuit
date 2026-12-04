"""One vector-PDF index per hash. Explicit dimension descriptions only.

This adapter never assumes D/A/B mean length/height/width. A symbol needs a
literal legend on the mechanical page; otherwise the document remains pending.
External metadata may propose a page, but cannot confer verification by itself.
"""
import hashlib, json, re
from pathlib import Path
from .extract_dimensions import extract, GOOD, BAD, norm

SEMANTICS={
 'bodyLength':r'\b(?:body|case)\s+length\b',
 'bodyWidth':r'\b(?:body|case)\s+width\b',
 'bodyHeight':r'\b(?:body|case)\s+(?:height|thickness)\b',
 'mountedHeight':r'\b(?:mounted|seated)\s+height\b',
 'standoff':r'\b(?:stand[ -]?off|seating plane clearance)\b',
 'leadLength':r'\b(?:lead|terminal)\s+length\b',
 'leadWidth':r'\b(?:lead|terminal)\s+width\b',
 'leadPitch':r'\b(?:lead|terminal)\s+pitch\b',
}
def identity_token(value):return re.sub(r'[^A-Z0-9]','',str(value).upper())

def index_pdf(file,cache):
 import fitz
 raw=Path(file).read_bytes();sha=hashlib.sha256(raw).hexdigest();cache=Path(cache);cache.mkdir(parents=True,exist_ok=True);target=cache/(sha+'.json')
 if target.is_file():
  saved=json.loads(target.read_text(encoding='utf-8'))
  if saved.get('schema')=='mechanical-vector-index/1' and saved.get('sha256')==sha:return saved
 if not raw.startswith(b'%PDF-'):raise ValueError('not_pdf')
 with fitz.open(stream=raw,filetype='pdf') as doc:
  if doc.needs_pass:raise ValueError('encrypted_pdf')
  pages=[]
  for page in doc:
   text=page.get_text(sort=True)
   if not GOOD.search(text):continue
   rows=[];blocks=page.get_text('blocks')
   for table in page.find_tables(strategy='lines').tables:
    x0,y0,x1,y1=table.bbox
    headings=[(b[3],line) for b in blocks if b[3]<=y0+3 and min(b[2],x1)>max(b[0],x0) for line in b[4].splitlines() if GOOD.search(line) or BAD.search(line)]
    title=max(headings,default=(0,''))[1]
    if GOOD.search(title) and not BAD.search(title):rows.append({'title':title,'bbox':list(table.bbox),'rows':table.extract()})
   pages.append({'page':page.number+1,'text':text,'tables':rows})
 result={'schema':'mechanical-vector-index/1','sha256':sha,'pages':pages};target.write_text(json.dumps(result,ensure_ascii=False),encoding='utf-8');return result

def extract_index(index,source,query):
 if source.get('authorityBasis') not in ('publisher_link','component_publisher_link','source_ECAD_datasheet_link'):
  raise ValueError('publisher_or_ECAD_link_not_verified')
 if not query.get('part') or not query.get('package') or not query.get('pins') or query.get('mounting') not in ('TH','SMD'):
  raise ValueError('exact_part_package_and_mount_binding_missing')
 accepted=[]
 for page in index['pages']:
  text=page['text'];compact=identity_token(text)
  # Package equality also needs the separately checked footprint envelope.
  part=re.escape(query['part']);package=r'[-_\s]*'.join(map(re.escape,re.findall(r'[A-Za-z]+|[0-9]+',query['package'])))
  if not re.search(r'(?<![A-Za-z0-9])'+part+r'(?![A-Za-z0-9])',text,re.I) or not package or not re.search(r'(?<![A-Za-z0-9])'+package+r'(?![A-Za-z0-9])',text,re.I):continue
  if not re.search(r'\b'+str(query['pins'])+r'[-\s]*(?:pins?|leads?|terminals?)\b',text,re.I):continue
  symbols={};semanticEvidence={}
  for line in text.splitlines():
   quantities=[key for key,pattern in SEMANTICS.items() if re.search(pattern,line,re.I)]
   if len(quantities)!=1:continue
   m=re.match(r'^\s*([A-Za-z][A-Za-z0-9]*)\s*(?:[:=–—-]|\s{2,})\s*',line)
   if m:symbols[m[1]]=quantities[0];semanticEvidence[m[1]]=line
  for table in page['tables']:
   rows=table['rows']
   if len(rows)<2:continue
   # Descriptive row labels establish semantics directly; no symbol guessing.
   tableMap=dict(symbols)
   for row in rows[1:]:
    if not row or not row[0]:continue
    quantities=[key for key,pattern in SEMANTICS.items() if re.search(pattern,str(row[0]),re.I)]
    if len(quantities)==1:tableMap[norm(row[0])]=quantities[0];semanticEvidence[norm(row[0])]=row[0]
   units=re.findall(r'(?:dimensions?\s+(?:are\s+)?in|units?\s*[:=])\s*(millimeters|millimetres|mm|inches|inch)\b',text,re.I)
   if len(set(u.lower() for u in units))!=1:continue
   # Description rows are equivalent to named dimensions; retain original cells.
   hdr=[norm(v).lower().rstrip('.') for v in rows[0]]
   if hdr and hdr[0] in ('description','parameter'):rows=[['dimension',*rows[0][1:]],*rows[1:]]
   metadata={'publisherVerified':True,'drawingSemanticsVerified':True,'applicableParts':[query['part']],'applicablePackages':[query['package']],'pinCounts':[query['pins']],'mounting':query['mounting'],'symbolMap':tableMap,'sectionTitle':table['title'],'rows':rows,'unit':units[0].lower(),'url':source['url'],'page':page['page'],'drawing':table['title'],'inputKind':'pdf_vector_table_with_literal_semantics'}
   try:
    out=extract(metadata,**query);out['source'].update(pdfSHA256=index['sha256'],tableBBoxPt=table['bbox'],semanticEvidence=semanticEvidence,authorityBasis=source['authorityBasis'],origins=source.get('origins',[]),license=source.get('license'))
    accepted.append(out)
   except ValueError:continue
 if len(accepted)!=1:raise ValueError('no_unique_documented_body_dimensions_with_literal_semantics')
 return accepted[0]

def main(request_file,output):
 import time
 start=time.perf_counter();request=json.loads(Path(request_file).read_text(encoding='utf-8'));result={'schema':'documented-mechanical-dimensions/1','components':[],'documents':[],'errors':[]}
 indices={}
 for source in request['documents']:
  try:
   index=indices.get(source['sha256']) or index_pdf(source['file'],request['indexDirectory'])
   if index['sha256']!=source['sha256']:raise ValueError('document_hash_mismatch')
   indices[source['sha256']]=index
   result['documents'].append({k:v for k,v in source.items() if k!='file'})
  except Exception as e:result['errors'].append({'sha256':source.get('sha256'),'reason':str(e)})
 # Equivalent instances share a parsed document; each compatibility decision is retained.
 for item in request['queries']:
  candidates=[];rejections=[]
  for source in request['documents']:
   if source['sha256'] not in indices:continue
   for package in item.get('packages',[]):
    query={k:item[k] for k in ('part','pins','mounting')};query['package']=package
    try:candidates.append(extract_index(indices[source['sha256']],source,query))
    except ValueError as e:rejections.append({'sha256':source['sha256'],'package':package,'reason':str(e)})
  unique={json.dumps(c['dimensions'],sort_keys=True):c for c in candidates}
  result['components'].append({'component':item['component'],'designator':item.get('designator'),'status':'documented_candidate' if len(unique)==1 else 'pending','evidence':next(iter(unique.values())) if len(unique)==1 else None,'sources':list({c['source']['pdfSHA256']:c['source'] for c in candidates}.values()),'rejections':rejections,'reason':None if len(unique)==1 else 'incompatible_or_missing_unambiguous_dimensions'})
 result['elapsedMs']=(time.perf_counter()-start)*1000
 Path(output).write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
