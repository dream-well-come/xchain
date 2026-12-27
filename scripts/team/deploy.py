"""Install only the pinned Linux follower, SDK and the team application worker."""
from pathlib import Path
import hashlib,io,tarfile,sys,subprocess,shlex,json,os
ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'scripts/qa'))
from team_bundle import PREV, RUNTIMES, team_ssh


def ssh(command):
    cmd, prefix = team_ssh()
    return cmd + [prefix + command]


def worker(action):
    if action not in ('status','run','start','audit'):raise ValueError('unknown task')
    return ssh('cd web3ai-r9; exec python3 -IBu worker.py '+action)
def release():
    files={}
    with tarfile.open(PREV/'server-test.tgz') as archive:
        for key,h in RUNTIMES.items():
            data=archive.extractfile(key).read()
            if hashlib.sha256(data).hexdigest()!=h:raise ValueError('Linux runtime mismatch')
            files[Path(key).name]=data
    sdk=ROOT/'wallet/upstream/sdk'
    for p in (sdk/'xchain').rglob('*.py'):
        files[str(p.relative_to(sdk))]=p.read_bytes()
    for f in ['network.json','genesis.hex','testnet.py']:
        files['testnet/'+f]=(ROOT/'xchain/05-testnet'/f).read_bytes()
    files['worker.py']=(ROOT/'scripts/team/worker.py').read_bytes()
    out=io.BytesIO()
    with tarfile.open(fileobj=out,mode='w:gz',compresslevel=2) as a:
        for name,blob in sorted(files.items()):
            m=tarfile.TarInfo(name);m.size=len(blob);m.mode=0o700 if name=='bitcoind' else 0o600
            a.addfile(m,io.BytesIO(blob))
    return out.getvalue()
INSTALL='''
import sys,hashlib,os,tarfile,io
from pathlib import Path
b=sys.stdin.buffer.read(25000000)
if hashlib.sha256(b).hexdigest()!=sys.argv[1]:raise ValueError('payload mismatch')
p=Path('web3ai-r9')
p.mkdir(mode=0o700,exist_ok=True)
if p.is_symlink() or p.stat().st_mode & 0o077:raise ValueError('private working directory required')
with tarfile.open(fileobj=io.BytesIO(b)) as archive:
    for f in archive:
        t=p/f.name
        if not f.isfile() or p.resolve() not in t.resolve().parents: raise ValueError('unsafe archive path')
        t.parent.mkdir(parents=True,exist_ok=True)
        data=archive.extractfile(f).read()
        if t.exists() and t.read_bytes()==data:continue
        tmp=t.with_suffix('.r9tmp')
        with tmp.open('xb') as fp:fp.write(data)
        tmp.chmod(f.mode)
        tmp.replace(t)
print('Verified follower application',sys.argv[1])
'''
if __name__=='__main__':
    if sys.argv[1]=='update':
        b=(ROOT/'scripts/team/worker.py').read_bytes()
        subprocess.run(ssh('cd web3ai-r9; cat > worker.py.next; echo '+hashlib.sha256(b).hexdigest()+'  worker.py.next | sha256sum -c -; mv worker.py.next worker.py'),input=b,check=True)
    elif sys.argv[1]=='install':
        b=release()
        subprocess.run(ssh('exec python3 -IB -c '+shlex.quote(INSTALL)+' '+hashlib.sha256(b).hexdigest()),input=b,check=True)
    else:subprocess.run(worker(sys.argv[1]),check=True)
