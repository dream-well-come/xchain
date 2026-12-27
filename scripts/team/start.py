"""Resume the existing R9 macOS team workspace. Never provision or stop services."""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
import time
from dataclasses import dataclass

ROOT = Path(__file__).resolve().parents[2]
DEFAULT = ROOT.parents[1] / '.codex-build/r9-team'
PYTHON = ROOT / '.runtime/wallet-python/bin/python'
LIB = ROOT / '.runtime/lib/libcrypto.3.dylib'
SITE = ROOT / 'scripts/team/site.py'
LOOP = '127.0.0.1'
ANCHOR = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def private(path, kind=stat.S_ISREG):
    meta = path.lstat()
    require(kind(meta.st_mode) and meta.st_uid == os.getuid() and not meta.st_mode & 0o077
            and (kind != stat.S_ISREG or meta.st_nlink == 1),
            f'请检查 {path.name} 的所有者、权限与类型')
    return meta


def validate(home):
    require(home.is_absolute() and home == home.resolve(), '请使用已经部署的私有绝对路径，不能用符号链接')
    private(home, stat.S_ISDIR)
    # Only file metadata. The original services check role identities and Keychain signers.
    for name in ('identities.json', 'profiles.json', 'operator.json', 'access.json',
                 'board.db', 'chain.db', 'operator.db', 'extension-wallet.sqlite3'):
        require(private(home/name).st_size > 0, f'{name} 为空，无法恢复')
    for name, kind in [('pulse.sock', stat.S_ISSOCK), ('claim.sock', stat.S_ISSOCK), ('mindpack', stat.S_ISDIR), ('run', stat.S_ISDIR)]:
        if os.path.lexists(home / name):
            private(home / name, kind)
    require(len(os.fsencode(home/'claim.sock')) < 104, '领款套接字路径过长')


def pause_refund(home):
    # This QA receipt contains only transaction references and public progress, never credentials.
    path = home / 'team-trade-receipt.json'
    if not os.path.lexists(path):
        require(not os.path.lexists(home / 'team-trade.bin'), '原验收回执丢失，禁止启动领款服务')
        return False
    require(private(path).st_size <= 65536, '团队退款验收回执过大')
    data = json.loads(path.read_bytes())
    require(isinstance(data, dict) and data.get('mode') == '--team' and data.get('version') == 1 and
            data.get('network') == 'xctest2' and isinstance(data.get('orders'), dict), '团队验收回执不匹配')
    refund = data['orders'].get('refund', {})
    return not (data.get('completedAt') and isinstance(refund, dict) and refund.get('refundCannotOpen') is True)


@dataclass(frozen=True)
class Service:
    name: str
    port: int
    command: tuple
    cwd: Path
    database: str = ''


def services(home, node):
    qa = ('--qa-refund',) if pause_refund(home) else ()
    return (
        Service('claim', 0, (str(PYTHON), '-Bu', 'scripts/team/claim.py', *qa), ROOT, 'operator.db'),
        Service('workbench', 4197, (node, 'market/community/rc2/server.mjs', '--provider', str(SITE)),
                ROOT, 'board.db'),
        Service('mindpack', 4797, (node, str(ROOT/'mindpack/dist/cli.js'), 'serve', '--port', '4797'),
                home/'mindpack'),
        Service('extension', 24961, (str(PYTHON), '-B', 'scripts/team/extension_api.py'),
                ROOT, 'extension-wallet.sqlite3'),
    )


def local_env(home, item=None):
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'TMPDIR', 'HOME', 'SSH_AUTH_SOCK') if k in os.environ}
    if item and item.name == 'mindpack':
        env.pop('SSH_AUTH_SOCK', None)
        return dict(env, HOME=str(item.cwd), MINDPACK_HOME=str(item.cwd), WEB3AI_MARKET_PORT='4197')
    return dict(env, WEB3AI_HOME=str(home), WEB3AI_TEAM='1', PORT='4197', ICE_SERVERS='[]',
                XCHAIN_STORE=str(home/'board.db'), XCHAIN_OPENSSL_LIB=str(LIB), XCHAIN_PYTHON=str(PYTHON),
                PYTHONPATH=str(ROOT/'market/community/rc2'), PYTHONNOUSERSITE='1', PYTHONDONTWRITEBYTECODE='1')


def lsof(*args):
    res = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-Fpun', *args], capture_output=True, text=True)
    if res.returncode == 1 and not res.stdout and not res.stderr:
        return []
    require(res.returncode == 0, '无法确认本机监听者，未启动新进程')
    return res.stdout.splitlines()


def listener(home, item):
    if item.port:
        data = lsof('-iTCP:'+str(item.port), '-sTCP:LISTEN')
        endpoint = f'{LOOP}:{item.port}'
    else:
        endpoint = str(home/'claim.sock')
        if not os.path.lexists(endpoint):
            return None
        private(Path(endpoint), stat.S_ISSOCK)
        data = lsof('-U', endpoint)
    if not data:
        return None
    ids = [int(line[1:]) for line in data if line.startswith('p')]
    require(len(ids) == 1 and 'u'+str(os.getuid()) in data and
            [s[1:] for s in data if s.startswith('n')] == [endpoint],
            f'{item.name} 监听地址或所有者不符')
    return ids[0]


def command_ok(home, item, command, cwd):
    allowed = [item.command]
    if item.name == 'claim' and '--qa-refund' not in item.command:
        # A completed fixture may still be excluded by the already-running claimant.
        allowed.append((*item.command, '--qa-refund'))
    if item.name == 'mindpack' and home == DEFAULT and cwd == ROOT/'mindpack':
        allowed = [(item.command[0], 'dist/cli.js', 'serve', '--port', '4797')]
    elif cwd != item.cwd:
        return False
    for args in allowed:
        executables = [args[0], 'node'] if item.port in (4197, 4797) else [args[0], '.runtime/wallet-python/bin/python']
        if any(command == ' '.join([exe, *args[1:]]) for exe in executables):
            return True
    return False


def identify(home, item, pid, ready):
    args = subprocess.run(['/bin/ps', '-ww', '-p', str(pid), '-o', 'args='], text=True, capture_output=True)
    if args.returncode == 1 and not args.stdout and not args.stderr:
        return False
    require(args.returncode == 0, '无法检查进程命令，请核对系统权限')
    cwd = lsof('-p', str(pid), '-d', 'cwd')
    dirs = [Path(line[1:]) for line in cwd if line.startswith('n')]
    require('u'+str(os.getuid()) in cwd and len(dirs) == 1 and
            command_ok(home, item, args.stdout.strip(), dirs[0]),
            f'{item.name} PID {pid} 的路径、启动参数或退款保护不符，未变更进程')
    if ready and item.database:
        require('n'+str(home/item.database) in lsof('-p', str(pid)), f'{item.name} 数据库路径不符')
    return True


def inspect(home, item):
    pid = listener(home, item)
    if pid:
        require(identify(home, item, pid, True), f'{item.name} 监听者已变化，请重试')
        return pid, True
    path = home/'run'/(item.name+'.pid')
    if os.path.lexists(path):
        require(private(path).st_size <= 16, 'PID 文件异常')
        raw = path.read_text().strip()
        require(raw.isdecimal() and 1 < int(raw) < 2**31, 'PID 格式异常')
        if identify(home, item, int(raw), False):
            return int(raw), False
    return None, False


def secure_file(path):
    if os.path.lexists(path):
        private(path)
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600), 'ab')


def remember(home, item, pid):
    path = home/'run'/(item.name+'.pid')
    tmp = path.with_suffix('.tmp')
    with secure_file(tmp) as f:
        f.truncate(0)
        f.write(f'{pid}\n'.encode())
    tmp.replace(path)


def live(status, age):
    return (isinstance(status, dict) and status.get('ready') is True and status.get('network') == 'xctest2' and
            type(status.get('height')) == int and status['height'] >= 2073 and
            type(status.get(age)) == int and 0 <= status[age] <= 30000)


def health(item, home):
    if not item.port:
        try:
            private(home/'pulse.sock', stat.S_ISSOCK)
            with socket.socket(socket.AF_UNIX) as peer:
                peer.settimeout(8)
                peer.connect(str(home/'pulse.sock'))
                peer.sendall(b'{"op":"teamHealth"}\n')
                with peer.makefile('rb') as stream:
                    answer = stream.readline(1025)
            if len(answer) > 1024 or not answer.endswith(b'\n'):
                return False
            status = json.loads(answer)
            return live(status, 'ageMs') and isinstance(status.get('tip'), str) and len(status['tip']) == 64
        except (OSError, ValueError):
            return False
    path = {4197:'/api/team-health', 4797:'/', 24961:'/v1/status'}[item.port]
    conn = http.client.HTTPConnection(LOOP, item.port, timeout=12)
    try:
        headers = {'X-Web3AI-Probe':'r9'} if item.port == 4197 else {}
        conn.request('GET', path, headers=headers)
        res = conn.getresponse()
        if res.status != 200:
            return False
        body = res.read(1024*1024)
        if item.port == 4197:
            return live(json.loads(body), 'claimantAgeMs')
        if item.port == 4797:
            return b'data-market-port="4197"' in body
        status = json.loads(body)
        return (isinstance(status, dict) and status.get('network') == 'xctest2' and
                status.get('teamAnchor') == ANCHOR and type(status.get('height')) == int and status['height'] >= 2073)
    except (OSError, http.client.HTTPException, ValueError):
        return False
    finally:
        conn.close()


def recover(home, item):
    pid, ready = inspect(home, item)
    child = None
    if not pid:
        with secure_file(home/'run'/(item.name+'.log')) as log:
            child = subprocess.Popen(item.command, cwd=item.cwd, env=local_env(home, item),
                                     stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        pid = child.pid
    remember(home, item, pid)
    deadline = time.monotonic() + (300 if item.port == 24961 else 90)
    while time.monotonic() < deadline:
        require(child is None or child.poll() is None, f'{item.name} 未启动，请核对私有日志')
        owner = listener(home, item)
        require(owner in (None, pid), f'{item.name} 监听者变化，停止恢复')
        if owner and identify(home, item, pid, True) and health(item, home):
            print(item.name, pid, '已复用' if ready else '已就绪', flush=True)
            return
        time.sleep(2)
    raise RuntimeError(f'{item.name} 尚未就绪，请核对日志、团队连接和版本。进程保留，未重发交易')


def probe_and_recover(home, plan):
    # Do not kill or replace a listener when a network probe fails. The existing
    # SDK channel reconnects on its next operation. Only recover an absent PID.
    health_map = {}
    missing = []
    for item in plan:
        pid, ready = inspect(home, item)
        if not pid:
            missing.append(item)
        health_map[item.name] = bool(ready and health(item, home))
    if missing:
        with secure_file(home/'run'/'start.lock') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for item in missing:
                recover(home, item)
                health_map[item.name] = True
    return sorted(k for k, ok in health_map.items() if not ok)


def watch(home, node):
    with secure_file(home/'run'/'watch.lock') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        remember(home, Service('watch', 0, (), ROOT), os.getpid())
        prior = None
        while True:
            try:
                validate(home)
                pending = probe_and_recover(home, services(home, node))
                state = '等待恢复 ' + ', '.join(pending) if pending else '四项服务均已就绪'
            except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as exc:
                state = '检查暂停 ' + type(exc).__name__
            if state != prior:
                print(time.strftime('%Y-%m-%d %H:%M:%S'), state, flush=True)
                prior = state
            time.sleep(45)


def main():
    parser = argparse.ArgumentParser(description='恢复已部署的 macOS 团队测试链工作台')
    parser.add_argument('--team', action='store_true', required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--watch', action='store_true', help='持续检查并恢复退出的本机服务')
    mode.add_argument('--dry-run', action='store_true', help='仅检查本地文件元数据和进程，不连接、不启动')
    parser.add_argument('--home', type=Path, default=Path(os.environ.get('WEB3AI_HOME', DEFAULT)))
    args = parser.parse_args()
    os.umask(0o077)
    home = args.home
    require(sys.platform == 'darwin', '本工作台使用原 Mac 钥匙串')
    validate(home)
    node = shutil.which('node')
    require(node and Path(node).is_absolute(), '请先配置 Node 22.13 或以上版本')
    for path in (PYTHON, LIB, SITE, ROOT/'mindpack/dist/cli.js', ROOT/'market/community/rc2/server.mjs'):
        require(path.is_file(), f'缺少 {path.name}，请先编译完整包')
    plan = services(home, node)
    print('退款保护', '指定验收单' if '--qa-refund' in plan[0].command else '普通模式')
    if args.dry_run:
        for item in plan:
            pid, ready = inspect(home, item)
            print(item.name, pid or '-', '进程匹配，未探测服务' if ready else '等待就绪' if pid else '计划启动')
        print('仅离线预检，未连接团队服务器或登录账户')
        return
    run = home/'run'
    run.mkdir(mode=0o700, exist_ok=True)
    with secure_file(run/'start.lock') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for item in plan:
            inspect(home, item)
        env = local_env(home)
        subprocess.run([str(PYTHON), '-IB', 'scripts/check-wallet-sdk.py'], cwd=ROOT, env=env, check=True)
        subprocess.run([node, '-e', "require('node:sqlite')"], cwd=ROOT, env=env, check=True)
        subprocess.run([str(PYTHON), '-IB', 'scripts/team/deploy.py', 'start'], cwd=ROOT, env=env, check=True)
        (home/'mindpack').mkdir(mode=0o700, exist_ok=True)
        for item in plan:
            recover(home, item)
    print('团队工作台 http://127.0.0.1:4197/login.html', flush=True)
    if args.watch:
        watch(home, node)


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as exc:
        raise SystemExit(f'恢复已暂停。{exc}') from None
