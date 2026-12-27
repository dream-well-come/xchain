"""Build an allowlisted Linux test payload, rehearse it, or run it via pinned SSH."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import tempfile
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[2]
PREV = ROOT.parent/'community-release-V1.1.5'
OUT = ROOT/'logs/r4-team'
ARCHIVE = OUT/'private/team-tests.tgz'
RUNTIMES = {
    'outputs/01-node/linux-x86_64/bin/bitcoind':'a0885d8802e0519d11d03071774f4f7b2d22f27a47d0062cd6410fdb5dc3617b',
    'libcrypto.so.3':'a4e00ad0bb09d820ba5c41672567e965d4ca03153f7842751ef243355a569805',
}
PATTERNS = (
    'market/community/rc2/*.py', 'market/community/rc2/server.mjs', 'market/community/rc2/team-auth.mjs',
    'market/community/package.json',
    'market/community/src/*.js', 'market/community/test/*.test.js',
    'market/community/demo/*.js', 'xchain/04-sdk-python/xchain/**/*.py',
    'xchain/04-sdk-python/tests/test_*.py','xchain/04-sdk-python/vectors/*.json',
    'xchain/05-testnet/testnet.py','xchain/05-testnet/network.json','xchain/05-testnet/genesis.hex',
    'scripts/qa/mode-matrix.test.mjs', 'scripts/qa/test_order_boundaries.py',
    'scripts/qa/test_budget_control.py', 'scripts/qa/team_runner.py', 'scripts/qa/team_readonly.py',
)


def team_config():
    """Load only on actual remote operations, never for a local build or dry run."""
    home = Path.home()
    path = home / '.config/web3ai/team.json'
    try:
        folder, meta = path.parent.lstat(), path.lstat()
        if (not stat.S_ISDIR(folder.st_mode) or not stat.S_ISREG(meta.st_mode)
                or any(item.st_uid != os.getuid() or item.st_mode & 0o077 for item in (folder, meta))
                or path != path.resolve() or meta.st_nlink != 1 or meta.st_size > 4096):
            raise ValueError
        data = json.loads(path.read_bytes())
        if not isinstance(data, dict) or set(data) != {'host', 'account', 'fingerprint', 'identity'}:
            raise ValueError
        host, account, pin, identity = (data[name] for name in ('host', 'account', 'fingerprint', 'identity'))
        if (not all(isinstance(x, str) for x in data.values()) or len(host) > 253
                or not all(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', part)
                           for part in host.split('.'))
                or not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', account)
                or not re.fullmatch(r'SHA256:[A-Za-z0-9+/]{43}', pin)
                or not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}', identity)
                or not re.fullmatch(r'/[A-Za-z0-9_./-]+', str(home))):
            raise ValueError
        return host, account, pin, home / '.ssh' / identity, path.parent
    except FileNotFoundError:
        raise ValueError('缺少 ~/.config/web3ai/team.json，请按 scripts/team/README.md 配置团队 SSH。') from None
    except (OSError, ValueError, RecursionError):
        raise ValueError('团队 SSH 配置格式或权限有误，请核对 scripts/team/README.md。') from None


def team_ssh(*, host=None, identity=None, known_hosts=None):
    """Return the pinned SSH command and checked remote prefix as one pair."""
    target, account, pin, key, folder = team_config()
    if (host is not None and host != target) or (identity is not None and identity != key):
        raise ValueError('远程参数与本机团队 SSH 配置不一致。')
    # Cache only a single verified host key outside the checkout. Never use a
    # host list supplied by the caller as the trust root for an SSH connection.
    known = folder / ('known_hosts-' + sha((target + ':' + pin).encode()))
    if known_hosts is not None:
        raw = subprocess.check_output(['/usr/bin/ssh-keygen', '-F', target, '-f', str(known_hosts)])
    elif known.exists():
        if known.is_symlink() or not known.is_file() or known.stat().st_size > 4096:
            raise ValueError('团队 SSH 主机公钥缓存无效。')
        raw = known.read_bytes()
    else:
        raw = subprocess.check_output(['/usr/bin/ssh-keyscan', '-T', '10', '-t', 'ed25519', target],
                                      stderr=subprocess.DEVNULL)
    rows = [line.split() for line in raw.splitlines() if line and not line.startswith(b'#')]
    if (len(rows) != 1 or len(rows[0]) < 3 or rows[0][1] != b'ssh-ed25519'
            or not re.fullmatch(rb'[A-Za-z0-9+/=]+', rows[0][2])):
        raise ValueError('团队 SSH 主机公钥不唯一或格式无效。')
    content = target.encode() + b' ssh-ed25519 ' + rows[0][2] + b'\n'
    fingerprint = subprocess.check_output(['/usr/bin/ssh-keygen', '-E', 'sha256', '-lf', '-'], input=content)
    if fingerprint.split()[1:2] != [pin.encode()]:
        raise ValueError('团队 SSH 主机指纹不匹配，已拒绝连接。')
    if known_hosts is not None or raw != content or not known.exists():
        # Publish atomically. The three local services may start at once.
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as tmp:
            tmp.write(content)
        os.replace(tmp.name, known)
    cmd = ['/usr/bin/ssh', '-T', '-F', '/dev/null', '-p', '22']
    for option in ('BatchMode=yes', 'IdentitiesOnly=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes',
                   'ConnectTimeout=12', 'StrictHostKeyChecking=yes', 'ServerAliveInterval=15',
                   'ServerAliveCountMax=4', 'HostKeyAlgorithms=ssh-ed25519', 'UpdateHostKeys=no',
                   'GlobalKnownHostsFile=/dev/null', 'UserKnownHostsFile=' + str(known)):
        cmd.extend(['-o', option])
    cmd.extend(['-i', str(key), account + '@' + target])
    prefix = 'set -eu; umask 077; test "$(id -un)" = ' + shlex.quote(account) + '; cd "$HOME/work"; '
    return cmd, prefix


def sha(data):
    return hashlib.sha256(data).hexdigest()


def build(with_node):
    data = {}
    for pattern in PATTERNS:
        files = sorted(ROOT.glob(pattern))
        assert files,pattern
        for path in files:
            assert path.is_file() and path.resolve()==path
            data[str(path.relative_to(ROOT))] = path.read_bytes()
    with tarfile.open(PREV/'server-test.tgz') as previous:
        for key,expected in RUNTIMES.items():
            blob = previous.extractfile(key).read()
            assert sha(blob) == expected, key
            data['linux/'+Path(key).name] = blob
    # Only public transaction identifiers and heights. No original receipt, signer, or wallet.
    proof = json.loads((PREV/'team-live/shared-report.json').read_text())['proof']
    rows = [(t['height'],t['txId']) for t in proof['rows']]
    assert len(rows)==len(set(rows))==17 and proof['height']==808
    assert all(762<h<=808 and re.fullmatch('[0-9a-f]{64}',t) for h,t in rows)
    assert re.fullmatch('[0-9a-f]{64}',proof['tip'])
    data['history.json'] = json.dumps(dict(tip=proof['tip'],rows=rows)).encode()
    if with_node:
        dist = ROOT/'logs/qa/private/node-v24.24.0-linux-x64.tar.xz'
        raw = dist.read_bytes()
        assert sha(raw)=='e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17'
        data['linux/node.tar.xz']=raw
        data['scripts/qa/http-budget.mjs']=(ROOT/'scripts/qa/http-budget.mjs').read_bytes()
    manifest = {name:sha(blob) for name,blob in sorted(data.items())}
    data['MANIFEST.json'] = json.dumps(manifest,sort_keys=True,indent=2).encode()
    ARCHIVE.parent.mkdir(parents=True,exist_ok=True)
    with gzip.GzipFile(str(ARCHIVE),'wb',mtime=0,compresslevel=2) as compressed:
        with tarfile.open(fileobj=compressed, mode='w') as archive:
            for name,blob in sorted(data.items()):
                member = tarfile.TarInfo(name)
                member.size = len(blob)
                member.mode = 0o700 if name=='linux/bitcoind' else 0o600
                archive.addfile(member,io.BytesIO(blob))
    (OUT/(ARCHIVE.stem+'-files.json')).write_bytes(data['MANIFEST.json'])
    (OUT/(ARCHIVE.stem+'.sha256')).write_text(sha(ARCHIVE.read_bytes())+'  private/'+ARCHIVE.name+'\n')
    print('payload',len(manifest),'files',ARCHIVE.stat().st_size,'bytes',sha(ARCHIVE.read_bytes()),flush=True)


BOOTSTRAP = r"""
import os,hashlib,io,json,platform,subprocess,sys,tarfile,tempfile
from pathlib import Path
os.umask(0o077)
assert __debug__
expected,mode=sys.argv[1:]
assert mode in ('--rehearse','--team','--isolated-only')
if mode!='--rehearse':
    assert platform.system()=='Linux' and platform.machine()=='x86_64'
    assert Path.cwd()==Path.home()/'work'
blob=sys.stdin.buffer.read(64*1024*1024)
assert hashlib.sha256(blob).hexdigest()==expected
with tempfile.TemporaryDirectory(prefix='qa-',dir='.' if mode!='--rehearse' else '/tmp') as d:
    root=Path(d).resolve()
    seen={}
    with tarfile.open(fileobj=io.BytesIO(blob),mode='r:gz') as archive:
        for m in archive:
            path=root/m.name
            assert m.isfile() and not m.linkname and root in path.resolve().parents
            path.parent.mkdir(parents=True,exist_ok=True)
            with path.open('xb') as file:
                file.write(archive.extractfile(m).read())
            if m.name=='linux/bitcoind':
                path.chmod(0o700)
            if m.name!='MANIFEST.json':
                seen[m.name]=hashlib.sha256(path.read_bytes()).hexdigest()
    assert seen==json.loads((root/'MANIFEST.json').read_text())
    print('MANIFEST verified',len(seen),'files',expected,flush=True)
    status=subprocess.run([sys.executable,'-IB','scripts/qa/team_runner.py',mode],cwd=root,stdin=subprocess.DEVNULL).returncode
assert not root.exists()
print('TEMPORARY_WORKSPACE_CLEARED',flush=True)
sys.exit(status)
"""


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['build','rehearse','team','isolated-only'])
    parser.add_argument('--with-node',action='store_true')
    parser.add_argument('--host')
    parser.add_argument('--known-hosts',type=Path)
    parser.add_argument('--identity',type=Path)
    args=parser.parse_args()
    global ARCHIVE
    if args.with_node:
        ARCHIVE=ARCHIVE.with_name('team-node-tests.tgz')
    if args.action=='build':
        build(args.with_node)
        return
    expected=(OUT/(ARCHIVE.stem+'.sha256')).read_text().split()[0]
    assert sha(ARCHIVE.read_bytes())==expected
    env=os.environ.copy()
    if args.action=='rehearse':
        env.update(QA_LOCAL_NODE=str(ROOT/'.runtime/node/src/bitcoind'),
                   QA_LOCAL_CRYPTO=str(ROOT/'.runtime/lib/libcrypto.3.dylib'))
        cmd=[sys.executable,'-IB','-c',BOOTSTRAP,expected,'--rehearse']
    else:
        cmd, prefix = team_ssh(host=args.host, identity=args.identity, known_hosts=args.known_hosts)
        cmd.append(prefix + 'exec python3 -IB -c ' + shlex.quote(BOOTSTRAP) + ' ' + expected + ' --' + args.action)
    with ARCHIVE.open('rb') as f:
        return subprocess.run(cmd,stdin=f,env=env).returncode


if __name__=='__main__':
    if not __debug__:
        raise SystemExit('assertions required')
    sys.exit(main())
