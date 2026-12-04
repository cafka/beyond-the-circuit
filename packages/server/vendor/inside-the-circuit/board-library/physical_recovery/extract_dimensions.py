"""Deterministic mechanical dimension extraction, stage after source discovery.
Inputs: a scoped mechanical table + verified drawing semantics and part/package binding.
No board-specific keys, no LLM, no implied acceptance of an unverified document.
"""
import argparse, hashlib, json, re, math, zipfile
from pathlib import Path
from urllib.parse import urlsplit

NUM=r'(?:\d+(?:[.,]\d+)?|[.,]\d+)'
BAD=re.compile(r'\b(?:tape\s*(?:and|&)\s*reel|reel\s*(?:box|diameter)|shipping|packing|carrier\s*(?:tape|material)|land\s*pattern|pad\s*layout|pcb\s*layout|electrical\s*characteristics|thermal\s*characteristics)\b',re.I)
GOOD=re.compile(r'\b(?:mechanical\s+(?:case\s+)?outline|package\s+dimensions|product\s+dimensions|package\s+outline|mechanical\s+dimensions)\b',re.I)
UNIT={'mm':1,'millimeters':1,'millimetres':1,'inch':25.4,'inches':25.4,'in':25.4}

def fnum(x):
    if not re.fullmatch(NUM,str(x).strip()): raise ValueError('non_numeric_or_ambiguous_cell')
    return float(str(x).replace(',','.'))

def norm(s):return re.sub(r'\s+',' ',str(s or '').strip())

def clean_id(s):return re.sub(r'\s+','',str(s)).upper()

def range_cell(c):
    # An explicitly selected primary unit column. Never infer units from magnitude.
    s=norm(c).replace('−','-').replace('–','-').replace('±','+/-')
    # Parenthesized second unit: allowed only when the scoped table declares dual-unit order.
    m=re.fullmatch(rf'({NUM})\s*\+/-\s*({NUM})',s)
    if m:
        v,t=map(fnum,m.groups());return [v-t,v,v+t]
    m=re.fullmatch(rf'({NUM})\s*(?:-|to)\s*({NUM})',s,re.I)
    if m:
        a,b=map(fnum,m.groups());return [a,None,b]
    m=re.fullmatch(rf'({NUM})\s*(?:MAX\.?|maximum)',s,re.I)
    if m:return [None,None,fnum(m[1])]
    m=re.fullmatch(rf'({NUM})\s*(?:NOM\.?|TYP\.?|BSC|nominal|typical)',s,re.I)
    if m:return [None,fnum(m[1]),None]
    raise ValueError('missing_explicit_value_basis')

def read_table(doc):
    title=doc['sectionTitle'];
    if not GOOD.search(title) or BAD.search(title):raise ValueError('not_mechanical_body_section')
    if doc.get('unit') not in UNIT:raise ValueError('unit_missing_or_unknown')
    rows=doc['rows']; hdr=[norm(x).lower().rstrip('.') for x in rows[0]]
    if not hdr or hdr[0] not in ('dim','dimension','symbol','dimensional symbol'):raise ValueError('unknown_table_header')
    scale=UNIT[doc['unit']]; data={}; evidence={}
    for i,row in enumerate(rows[1:],2):
        if not row or len(row)!=len(hdr):continue
        key=norm(row[0]);
        if key not in doc['symbolMap']:continue
        if key in data:raise ValueError('duplicate_dimension_symbol')
        if hdr[1:]==['min','nom','max']:
            values=[None if norm(x) in ('','—','-','N/A') else fnum(x) for x in row[1:]]
        elif len(hdr)==2:values=range_cell(row[1])
        else:raise ValueError('unsupported_column_layout')
        values=[None if x is None else round(x*scale,9) for x in values]
        present=[x for x in values if x is not None]
        if not present or present!=sorted(present) or any(not math.isfinite(x) or x<0 for x in present):raise ValueError('invalid_dimension_interval')
        data[key]=values; evidence[key]={'tableRow':i,'sourceCells':row,'symbol':key,'quantity':doc['symbolMap'][key],'unit':doc['unit']}
    out={}
    for k,v in data.items():
        semantic=doc['symbolMap'][k]
        if semantic in out:raise ValueError('duplicate_semantic_dimension')
        out[semantic]={'minMm':v[0],'nominalMm':v[1],'maxMm':v[2],'evidence':evidence[k]}
    if not {'bodyLength','bodyWidth'}<=set(out) or not ({'mountedHeight','bodyHeight'} & set(out)):raise ValueError('missing_body_dimensions')
    return out

def extract(doc,part,package,pins,mounting):
    # Trust is a separate boundary: the acquisition stage must establish publisher and exact binding.
    if not doc.get('publisherVerified') or not doc.get('drawingSemanticsVerified'):raise ValueError('unverified_source_or_drawing')
    if urlsplit(doc['url']).scheme!='https' or not urlsplit(doc['url']).hostname:raise ValueError('invalid_source_url')
    if clean_id(part) not in [clean_id(x) for x in doc['applicableParts']]:raise ValueError('part_identity_not_bound')
    if clean_id(package) not in [clean_id(x) for x in doc['applicablePackages']] or pins not in doc['pinCounts'] or mounting!=doc['mounting']:raise ValueError('package_or_mount_mismatch')
    dims=read_table(doc)
    # Nominal is not synthesized from an interval. A max-only value remains max-only.
    for key in ('bodyLength','bodyWidth',*sorted({'mountedHeight','bodyHeight'} & set(dims))):
        d=dims[key];
        if not any(x is not None and x>0 for x in (d['nominalMm'],d['maxMm'])):raise ValueError('no_positive_model_dimension')
    gap=dims.get('standoff');h=dims.get('mountedHeight');
    if gap and h and gap['nominalMm'] is not None and h['nominalMm'] is not None and gap['nominalMm']>=h['nominalMm']:raise ValueError('invalid_seating_plane')
    return {'part':part,'package':package,'pins':pins,'mounting':mounting,'dimensions':dims,'status':'documented_candidate_not_geometry_validated','source':{'url':doc['url'],'page':doc['page'],'drawing':doc['drawing'],'kind':doc['inputKind'],'inputSHA256':hashlib.sha256(json.dumps(doc,sort_keys=True,ensure_ascii=False).encode()).hexdigest()},'identityScope':doc.get('identityScope','exact_part')}

def archive_audit(path):
    import fitz
    docs=[]
    with zipfile.ZipFile(path) as z:
        for n in z.namelist():
            if not n.lower().endswith('.pdf'):continue
            data=z.read(n); pdf=fitz.open(stream=data,filetype='pdf');pages=[]
            for j,p in enumerate(pdf,1):
                text=p.get_text(sort=True); headings=[x for x in text.splitlines() if GOOD.search(x) and not BAD.search(x)];
                # Locate actual physical-dimension headings; not acceptance by heading alone.
                if headings:pages.append({'page':j,'headings':headings[:8]})
            docs.append({'path':n,'sha256':hashlib.sha256(data).hexdigest(),'pages':len(pdf),'possibleMechanicalHeadings':pages,'componentDimensionsAccepted':0,'reason':'no_verified_component_mechanical_table_binding'})
    return docs

def main():
    ap=argparse.ArgumentParser();ap.add_argument('fixtures');ap.add_argument('--archive');ap.add_argument('--out',required=True);a=ap.parse_args();fs=json.loads(Path(a.fixtures).read_text());res=[]
    for f in fs:
        try:r=extract(f['doc'],**f['query']);res.append({'id':f['id'],'accepted':True,'result':r})
        except ValueError as e:res.append({'id':f['id'],'accepted':False,'reason':str(e)})
    report={'results':res,'archiveAudit':archive_audit(a.archive) if a.archive else [],'inferences':0,'repoModified':False};Path(a.out).write_text(json.dumps(report,indent=2,ensure_ascii=False));print([(r['id'],r['accepted']) for r in res])
if __name__=='__main__':main()
