"""Read-only Altium CFB and geometry adapter.
Adapted from the repository's extract-pcb-presentation.py and ecad-geometry.py,
branch integration/adaptive-educational-enrichment (see README).
No board-specific rules. Distinguish raw layer ids and unsupported geometry.
"""
import struct, zipfile, hashlib, math
u32=lambda b,p=0:struct.unpack_from('<I',b,p)[0]
def streams(data):
    if data[:8]!=bytes.fromhex('d0cf11e0a1b11ae1'): raise ValueError('Not CFB')
    size=1<<struct.unpack_from('<H',data,30)[0]
    block=lambda i:data[(i+1)*size:(i+2)*size]
    ids=list(struct.unpack_from('<109I',data,76)); nxt=u32(data,68); seen=set()
    while nxt<0xfffffffa:
        if nxt in seen: raise ValueError('cyclic DIFAT')
        seen.add(nxt); b=block(nxt); ids+=list(struct.unpack_from('<'+str(size//4-1)+'I',b)); nxt=u32(b,size-4)
    fat=[]
    for i in ids:
        if i<0xfffffffa: fat+=list(struct.unpack('<'+str(size//4)+'I',block(i)))
    def chain(i,table,fetch):
        chunks=[]; seen=set()
        while i<0xfffffffa:
            if i in seen or i>=len(table): raise ValueError('Invalid CFB chain')
            seen.add(i); chunks.append(fetch(i)); i=table[i]
        return b''.join(chunks)
    directory=chain(u32(data,48),fat,block); entries=[]
    for p in range(0,len(directory),128):
        b=directory[p:p+128]; n=struct.unpack_from('<H',b,64)[0]
        entries.append(dict(name=b[:max(0,n-2)].decode('utf-16le'),type=b[66],left=u32(b,68),right=u32(b,72),child=u32(b,76),start=u32(b,116),size=struct.unpack_from('<Q',b,120)[0]))
    mini=chain(entries[0]['start'],fat,block); raw=chain(u32(data,60),fat,block); mfat=struct.unpack('<'+str(len(raw)//4)+'I',raw); result={}; visited=set()
    def walk(i,parent):
        if i>=len(entries):return
        if i in visited: raise ValueError('cyclic directory')
        visited.add(i); e=entries[i];walk(e['left'],parent);name=parent+'/'+e['name']
        if e['type']==2:result[name]=(chain(e['start'],mfat,lambda s:mini[s*64:(s+1)*64]) if e['size']<4096 else chain(e['start'],fat,block))[:e['size']]
        if e['type']==1:walk(e['child'],name)
        walk(e['right'],parent)
    walk(entries[0]['child'],'');return result
def properties(data):
    p=0; result=[]
    while p<len(data):
        n=u32(data,p);p+=4
        if p+n>len(data):raise ValueError('truncated properties')
        result.append(dict(s.split('=',1) for s in data[p:p+n].decode('latin1').strip('\0').split('|') if '=' in s));p+=n
    return result
def records(data,tag,count):
    p=0
    while p<len(data):
        if data[p]!=tag:raise ValueError(('unsupported record',p,data[p],tag))
        p+=1; parts=[]
        for _ in range(count):
            n=u32(data,p);p+=4
            if p+n>len(data):raise ValueError('truncated record')
            parts.append(data[p:p+n]);p+=n
        yield parts
mm=lambda x:float(str(x).replace('mil',''))*.0254
unit=.00000254
def read_ecad(archive):
    with zipfile.ZipFile(archive) as z:
        entries=[i for i in z.infolist() if i.filename.lower().endswith('.pcbdoc') and not i.filename.startswith('__MACOSX/') and not i.filename.rsplit('/',1)[-1].startswith('._')]
        if len(entries)!=1 or entries[0].file_size>=64*1024**2:raise ValueError('ambiguous or oversized PcbDoc')
        data=z.read(entries[0]);s=streams(data)
    board=properties(s['/Board6/Data'])[0];origin=[mm(board['ORIGINX']),mm(board['ORIGINY'])]
    xy=lambda v:[v[j]*unit-origin[j] for j in range(2)]
    components=properties(s['/Components6/Data']);nets=properties(s['/Nets6/Data'])
    safe=[dict(index=i,designator=c.get('SOURCEDESIGNATOR'),description=c.get('SOURCEDESCRIPTION'),footprint=c.get('PATTERN'),side=c.get('LAYER'),center=[mm(c['X'])-origin[0],mm(c['Y'])-origin[1]],rotation=float(c.get('ROTATION',0)),height=mm(c.get('HEIGHT','0mil'))) for i,c in enumerate(components)]
    outline=[];i=0
    while 'VX'+str(i) in board:
        outline.append([mm(board['VX'+str(i)])-origin[0],mm(board['VY'+str(i)])-origin[1]]);i+=1
    bodies=[]
    for (v,) in records(s.get('/ComponentBodies6/Data',b''),12,1):
        ci=struct.unpack_from('<H',v,7)[0];p=properties(v[18:22+u32(v,18)])[0];q=22+u32(v,18);n=u32(v,q);q+=4
        points=[xy(struct.unpack_from('<dd',v,q+16*j)) for j in range(n)]
        if ci>=len(safe) or not points:continue
        ident=''.join(chr(int(a)) for a in p.get('IDENTIFIER','').split(',') if a.isdigit())
        bodies.append(dict(component=ci,polygon=points,modelType=p.get('MODEL.MODELTYPE'),modelName=p.get('MODEL.NAME'),identifier=ident,minZ=mm(p.get('MODEL.EXTRUDED.MINZ',p.get('STANDOFFHEIGHT','0mil'))),maxZ=mm(p.get('MODEL.EXTRUDED.MAXZ',p.get('OVERALLHEIGHT','0mil')))))
    pads=[]
    for parts in records(s.get('/Pads6/Data',b''),2,6):
        v=parts[4];ci=struct.unpack_from('<H',v,7)[0];ni=struct.unpack_from('<H',v,3)[0]
        pads.append(dict(layer=v[0],center=xy(struct.unpack_from('<ii',v,13)),component=ci if ci<len(safe) else None,pin=parts[0][1:].decode('latin1'),net=nets[ni].get('NAME') if ni<len(nets) else None,size=[n*unit for n in struct.unpack_from('<ii',v,21)],hole=struct.unpack_from('<i',v,45)[0]*unit,shape=v[49],rotation=struct.unpack_from('<d',v,52)[0],plated=bool(v[60])))
    regions=[]
    for (v,) in records(s.get('/Regions6/Data',b''),11,1):
        if v[0] not in (33,34):continue
        nh=struct.unpack_from('<H',v,14)[0];q=22+u32(v,18);contours=[]
        for _ in range(nh+1):
            n=u32(v,q);q+=4;contours.append([xy(struct.unpack_from('<dd',v,q+16*j)) for j in range(n)]);q+=16*n
        if q!=len(v):raise ValueError('unsupported region fields')
        regions.append(dict(layer=v[0],contours=contours))
    tracks=[];arcs=[];texts=[]
    # Same documented fields as prior reader; retain all layer IDs instead of only overlay.
    for (v,) in records(s.get('/Tracks6/Data',b''),4,1):
        tracks.append(dict(layer=v[0],start=xy(struct.unpack_from('<ii',v,13)),end=xy(struct.unpack_from('<ii',v,21)),width=struct.unpack_from('<i',v,29)[0]*unit))
    for (v,) in records(s.get('/Arcs6/Data',b''),1,1):
        arcs.append(dict(layer=v[0],center=xy(struct.unpack_from('<ii',v,13)),radius=struct.unpack_from('<i',v,21)[0]*unit,start=struct.unpack_from('<d',v,25)[0],end=struct.unpack_from('<d',v,33)[0],width=struct.unpack_from('<i',v,41)[0]*unit))
    for v,t in records(s.get('/Texts6/Data',b''),5,2):
        if v[0] not in (33,34):continue
        ci=struct.unpack_from('<H',v,7)[0];value=t[1:].decode('latin1').rstrip('\0')
        if len(v)>43 and ci<len(components):
            if v[41] and components[ci].get('NAMEON')=='FALSE':continue
            if v[40] and components[ci].get('COMMENTON')=='FALSE':continue
        texts.append(dict(layer=v[0],center=xy(struct.unpack_from('<ii',v,13)),height=struct.unpack_from('<i',v,21)[0]*unit,rotation=struct.unpack_from('<d',v,27)[0],mirrored=bool(v[35]),text=value,component=ci if ci<len(safe) else None))
    return dict(sha256=hashlib.sha256(data).hexdigest(),member=entries[0].filename,origin=origin,outline=outline,curvedOutline=any(board.get('KIND'+str(j))!='0' for j in range(i)),components=safe,bodies=bodies,pads=pads,regions=regions,tracks=tracks,arcs=arcs,texts=texts,streams={k:len(v) for k,v in s.items()})
