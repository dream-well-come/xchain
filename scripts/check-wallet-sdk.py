"""Check the wallet source snapshot and pin its SDK independently of the market."""
from hashlib import sha256
from pathlib import Path
import sys
from zipfile import ZipFile

source = Path(__file__).resolve().parents[1] / "wallet/upstream/sdk"
filename = "packages/xchain_sdk_python-1.0.0rc2-py3-none-any.whl"
path = source / filename
pin = "9a914cea11ce60469f3587c975258839d93d78cf2118d6abd96aba68d61113c7"
snapshot = "adfaec2d9b364a376cd090d277e6da853a578ff145cf8f6708f1ed27f4b2aee9"


def verify_snapshot():
    root = source.parents[2]
    raw = (root / "wallet/upstream.sha256").read_bytes()
    if sha256(raw).hexdigest() != snapshot:
        raise SystemExit("xChain 钱包 2.1.0 源码清单已变更，请核对上游版本。")
    for line in raw.decode().splitlines():
        expected, name = line.split("  ", 1)
        f = root / name
        if f.is_symlink() or not f.is_file() or sha256(f.read_bytes()).hexdigest() != expected:
            raise SystemExit(f"钱包源码校验失败 {name}")


def verify(installed=True):
    verify_snapshot()
    if (source / "SHA256SUMS").read_text().split() != [pin, filename] or sha256(path.read_bytes()).hexdigest() != pin:
        raise SystemExit("团队 SDK 安装包校验失败，已停止。")
    roots = [source]
    if installed:
        from xchain.team import TeamReader, GENESIS, CHECKPOINT
        from xchain import team
        if TeamReader.__module__ != "xchain.team" or len(GENESIS) != 64 or len(CHECKPOINT) != 64:
            raise SystemExit("请检查团队 SDK 导入。")
        roots.append(Path(team.__file__).resolve().parents[1])
    with ZipFile(path) as wheel:
        modules = {n for n in wheel.namelist() if n.startswith("xchain/") and n.endswith(".py")}
        for root in roots:
            found = {f.relative_to(root).as_posix() for f in (root / "xchain").rglob("*.py")}
            if found != modules or any((root / f).read_bytes() != wheel.read(f) for f in modules):
                raise SystemExit("团队 SDK 文件不匹配，请核对钱包专用环境。")
    return len(modules)


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--before-install"]):
        raise SystemExit("Usage: check-wallet-sdk.py [--before-install]")
    installed = len(sys.argv) == 1
    print("Team SDK SHA-256", pin, "modules", verify(installed),
          "TeamReader imported" if installed else "source and wheel checked")
