"""Run inside a verified disposable copy. Isolated node and P2P observer never share data."""
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time
import tarfile

ROOT = Path(__file__).resolve().parents[2]
os.chdir(ROOT)
if not __debug__ or sys.argv[1:] not in (['--rehearse'], ['--team'], ['--isolated-only']):
    raise SystemExit('explicit mode and assertions required')
live = sys.argv[1] != '--rehearse'
assert not live or (platform.system(),platform.machine()) == ('Linux','x86_64')
exe = ROOT/'linux/bitcoind' if live else Path(os.environ['QA_LOCAL_NODE'])
lib = ROOT/'linux/libcrypto.so.3' if live else Path(os.environ['QA_LOCAL_CRYPTO'])
env = dict(PATH=os.environ['PATH'],HOME=str(ROOT),TMPDIR=str(ROOT),LC_ALL='C',
           PYTHONUTF8='1',PYTHONNOUSERSITE='1',XCHAIN_OPENSSL_LIB=str(lib),
           PYTHONPATH=os.pathsep.join(str(ROOT/path) for path in ('xchain/04-sdk-python','market/community/rc2')))
py = [sys.executable,'-B','-u']
extended=(ROOT/'linux/node.tar.xz').is_file()
if live and extended:
    with tarfile.open(ROOT/'linux/node.tar.xz') as dist:
        binary = ROOT/'linux/node'
        member = dist.getmember('node-v24.24.0-linux-x64/bin/node')
        assert member.isfile()
        with binary.open('xb') as out:
            shutil.copyfileobj(dist.extractfile(member),out)
        binary.chmod(0o700)
    env['PATH'] = str(ROOT/'linux')+os.pathsep+env['PATH']
env.update(XCHAIN_PYTHON=sys.executable,XCHAIN_BIN=str(exe))
node = shutil.which('node',path=env['PATH'])
version = tuple(map(int,subprocess.check_output([node,'-p','process.versions.node'],text=True).strip().split('.'))) if node else ()
print('ENV',sys.argv[1], platform.system(),platform.machine(),platform.python_version(),'node',version,flush=True)
results = {}


def run(name, *args, cwd=ROOT):
    print('\nBEGIN',name,flush=True)
    start = time.monotonic()
    status = subprocess.run(args,env=env,cwd=cwd,stdin=subprocess.DEVNULL,stderr=subprocess.STDOUT).returncode
    results[name] = status
    print('END',name,status,round(time.monotonic()-start,2),flush=True)


run('sdk',*py,'-m','unittest','discover','-s','xchain/04-sdk-python/tests','-v')
if version >= (20,):
    run('market-py',*py,'-m','unittest','discover','-s','market/community/rc2','-v')
else:
    run('market-py',*py,'-c',"""
import unittest,test_custody
case=test_custody.CustodyTests
case.test_webcrypto_to_operator=unittest.skip('node >= 20 unavailable')(case.test_webcrypto_to_operator)
suite=unittest.defaultTestLoader.discover('market/community/rc2')
raise SystemExit(not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful())
""")
for name in ('order_boundaries','budget_control'):
    run(name,*py,'scripts/qa/test_'+name+'.py','-v')
run('genesis',*py,'xchain/05-testnet/testnet.py','genesis')
run('isolated-ledger',*py,'market/community/rc2/verify.py',str(exe))
if version >= (22,13,1):
    run('market-js',node,'--test','--test-reporter=spec','--test-concurrency=2',cwd=ROOT/'market/community')
    run('mode-matrix',node,'--test','--test-reporter=spec','scripts/qa/mode-matrix.test.mjs')
    if extended:
        run('http-budget',node,'scripts/qa/http-budget.mjs')
else:
    results['market-js']=results['mode-matrix']='SKIP (Node >=22.13.1 required)'
if sys.argv[1]=='--team':
    run('team-readonly',*py,'scripts/qa/team_readonly.py','--team-readonly')
elif not live:
    print('REHEARSAL only. No team connectivity or Linux runtime tested.')
print('QA_RESULT',json.dumps(results),flush=True)
sys.exit(int(any(v != 0 for v in results.values())))
