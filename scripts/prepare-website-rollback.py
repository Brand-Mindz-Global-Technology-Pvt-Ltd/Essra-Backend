"""Build local schema-019-compatible rollback sources; never deploys or includes secrets."""
import argparse,hashlib,io,json,subprocess,uuid,zipfile
from pathlib import Path
BASE=Path(__file__).resolve().parents[1]
def git(repo,*args):
 return subprocess.check_output(['git','-c','safe.directory='+repo.as_posix(),'-C',str(repo),*args])
def sha(data):return hashlib.sha256(data).hexdigest()
def main():
 p=argparse.ArgumentParser();p.add_argument('--backend-ref',required=True);p.add_argument('--frontend-ref',required=True);a=p.parse_args()
 out=BASE/'tmp'/'section2-rollback'/str(uuid.uuid4());out.mkdir(parents=True)
 m={'instructions':'Rollback frontend first, then schema019-compatible backend. Keep 001–019, consent, challenges, reports, financial evidence, identities and ledger. Registration/Google entry and account mutations other than locked checkout are paused by rollback guard; do not re-enable unverified mobile edits. Existing financial APIs remain schema018 implementations. Never restore the whole DB automatically or run down migrations.'}
 for label,repo,ref in [('backend',BASE,a.backend_ref),('frontend',BASE.parent/'Essra-Frontend',a.frontend_ref)]:
  commit=git(repo,'rev-parse','--verify',ref+'^{commit}').decode().strip();source=zipfile.ZipFile(io.BytesIO(git(repo,'archive','--format=zip',commit)));data=io.BytesIO()
  with zipfile.ZipFile(data,'w',zipfile.ZIP_DEFLATED) as z:
   for name in source.namelist():
    path=Path(name)
    if path.is_absolute() or '..' in path.parts or any(x in {'tmp','node_modules','dist','.aws','.codex'} for x in path.parts):raise ValueError('Unsafe archive path')
    if path.name.startswith('.env') and path.name!='.env.example':raise ValueError('Private environment file')
    content=source.read(name)
    if label=='backend' and name=='src/db.js':
     old=content.replace(b'\r\n',b'\n')
     tested=(BASE/'src/db.js').read_bytes().replace(b'\r\n',b'\n')
     expected=old.replace(b'["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"]',b'["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT", "ER_CHECKREAD"]')
     if tested!=expected:raise ValueError('Unreviewed rollback database override')
     content=tested;m['compatibilityOverrides']={'src/db.js':sha(content)}
    if label=='backend' and name=='src/app.js':
     content=content.replace(b'  app.disable("x-powered-by");',b'''  app.disable("x-powered-by");
  // Reviewed rollback guard: old profile code must not allow unverified mobile edits.
  app.use((req,res,next)=>{
    if ((!['GET','HEAD','OPTIONS'].includes(req.method) && /^\\/api\\/v1\\/account(?:\\/|$)/.test(req.path) && !(req.method==='POST' && /^\\/api\\/v1\\/account\\/orders\\/?$/.test(req.path))) || (req.method==='POST' && /^\\/api\\/v1\\/auth\\/(signup(?:\\/(verify|resend))?|google)$/.test(req.path))) return res.status(503).json({error:{code:'RELEASE_MAINTENANCE',message:'This account operation is temporarily paused during release recovery.'}});
    next();
  });''')
    z.writestr(name,content)
   if label=='backend':
    for path in sorted((BASE/'migrations').glob('*.sql')):
     if path.name.startswith('019_'):
      if 'migrations/'+path.name in source.namelist():raise ValueError('Choose the verified schema018 base')
      content=path.read_bytes();z.writestr('migrations/'+path.name,content);m['migration019Checksum']=sha(content.replace(b'\r\n',b'\n'))
     else:
      if content:=source.read('migrations/'+path.name):
       if content.replace(b'\r\n',b'\n')!=path.read_bytes().replace(b'\r\n',b'\n'):raise ValueError('Historical migration mismatch '+path.name)
  filename=label+'-rollback.zip';blob=data.getvalue();(out/filename).write_bytes(blob);m[label+'BaseCommit']=commit;m[label+'Archive']=filename;m[label+'ArchiveSha256']=sha(blob)
  with zipfile.ZipFile(io.BytesIO(blob)) as z:
   assert z.testzip() is None;z.extractall(out/(label+'-review'))
 (out/'manifest.json').write_text(json.dumps(m,indent=2),encoding='utf-8');print(str(out))
if __name__=='__main__':main()
