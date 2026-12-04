"""Resolve compact archive members using their original, verified path manifest.

Never expand host environment variables or read outside the current operation.
The source bytes and hashes remain unchanged; derived importer inputs may rebase
only external resource references, with a separate provenance receipt.
"""
import json, posixpath, re, hashlib
from pathlib import Path
from urllib.parse import unquote


def resolve_member(source, uri, workspace):
 source=Path(source).resolve();workspace=Path(workspace).resolve()
 if not source.is_relative_to(workspace):raise ValueError('reference_source_outside_workspace')
 uri=unquote(str(uri)).replace('\\','/')
 if re.search(r'^[A-Za-z]:|^/|://|\$|\x00',uri):raise ValueError('external_model_resource')
 directory=source.parent
 while directory.is_relative_to(workspace):
  manifest=directory/'inspection.json'
  if manifest.is_file():
   report=json.loads(manifest.read_text(encoding='utf-8'))
   if report.get('pathLayout')=='compact-archive-members/1':
    rows=report['files'];relative=source.relative_to(directory).as_posix()
    origin=next((r for r in rows if r['file']==relative),None)
    if origin:
     member=posixpath.normpath(posixpath.join(posixpath.dirname(origin['memberPath']),uri))
     if member=='..' or member.startswith('../'):raise ValueError('archive_reference_outside_container')
     matches=[r for r in rows if r.get('archiveId')==origin.get('archiveId') and r.get('memberPath')==member]
     if not matches:matches=[r for r in rows if r.get('archiveId')==origin.get('archiveId') and r.get('memberPath','').casefold()==member.casefold()]
     if len(matches)!=1:raise ValueError('missing_or_ambiguous_archive_resource')
     row=matches[0];target=(directory/row['file']).resolve()
     if not target.is_relative_to(workspace) or not target.is_file() or target.is_symlink():raise ValueError('unsafe_archive_resource')
     if hashlib.sha256(target.read_bytes()).hexdigest()!=row['sha256']:raise ValueError('archive_resource_hash_mismatch')
     return target
  if directory==workspace:break
  directory=directory.parent
 target=(source.parent/uri).resolve()
 if not target.is_relative_to(workspace) or not target.is_file() or target.is_symlink():raise ValueError('missing_or_unsafe_model_resource')
 return target
