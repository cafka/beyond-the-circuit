"""Read vector-PDF tables using PyMuPDF. Fail closed on unclear table assignment.
Metadata (publisher, part/package binding, drawing and symbols) must be independently
established, never supplied by the document itself as instructions.
"""
import hashlib, re
from .extract_dimensions import extract, GOOD, BAD, norm

def table_from_pdf(pdf_bytes, metadata, query):
    import fitz
    if not pdf_bytes.startswith(b'%PDF-'):raise ValueError('not_pdf')
    doc=fitz.open(stream=pdf_bytes,filetype='pdf')
    if doc.needs_pass:raise ValueError('encrypted_pdf')
    selected=[]
    for page in doc:
        if metadata.get('page') and page.number+1 != metadata['page']:continue
        text=page.get_text(sort=True)
        # This adapter supports pages with a confirmed drawing identifier and unit convention.
        # Multi-table pages need an unambiguous heading horizontally aligned above the table.
        drawing=metadata.get('drawingMarker')
        if not drawing or norm(drawing).casefold() not in norm(text).casefold():continue
        words=page.get_text('blocks')
        tables=page.find_tables(strategy='lines').tables
        for tab in tables:
            tx0,ty0,tx1,ty1=tab.bbox
            relevant=[]
            for block in words:
                x0,y0,x1,y1,t,*_=block
                if y1<=ty0+3 and min(x1,tx1)-max(x0,tx0)>0:
                    for line in t.splitlines():
                        if GOOD.search(line) or BAD.search(line):relevant.append((y1,line))
            if not relevant:continue
            title=max(relevant,key=lambda x:x[0])[1]
            if not GOOD.search(title) or BAD.search(title):continue
            # Use the original glyph text within each detected cell. Table.extract()
            # can reorder punctuation (0.85 -> "0 85\n.") with some PDF engines.
            # No number is repaired or inferred: geometry still determines the cells.
            rows=[[page.get_textbox(fitz.Rect(cell)).strip() if cell else ''
                   for cell in row.cells] for row in tab.rows]
            candidate={**metadata,'rows':rows,'sectionTitle':title,'inputKind':'pdf_vector_table','page':page.number+1}
            try:
                r=extract(candidate,**query)
            except ValueError:continue
            r['source']['pdfSHA256']=hashlib.sha256(pdf_bytes).hexdigest()
            r['source']['tableBBoxPt']=list(tab.bbox);selected.append(r)
    if len(selected)!=1:raise ValueError('no_unique_valid_mechanical_table')
    return selected[0]
