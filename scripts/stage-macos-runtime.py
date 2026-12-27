"""Copy the compiled macOS runtime and its loader dependencies to a bundle."""
import argparse
import json
import re
import shutil
import subprocess
from pathlib import Path


def output(*args):
    return subprocess.check_output(args, text=True)


def linked_libraries(binary):
    identity = output("otool", "-D", binary).splitlines()[1:]
    for line in output("otool", "-L", binary).splitlines()[1:]:
        reference = line.strip().split(" (compatibility version", 1)[0]
        if reference not in identity:
            yield reference


def rpaths(binary):
    lines = output("otool", "-l", binary)
    return re.findall(r"cmd LC_RPATH\s+cmdsize \d+\s+path (.*?) \(offset \d+\)", lines)


def stage(build, deps, bundle, core_only):
    runtime = bundle / ".runtime"
    libraries = runtime / "lib"
    libraries.mkdir(parents=True, exist_ok=True)
    modules = []
    binaries = ["bitcoind", "bitcoin-cli", "bitcoin-tx"]
    if not core_only:
        binaries.extend(["test/test_bitcoin", "crypto/libxc_mldsa44.so"])
    for name in binaries:
        source = build / "src" / name
        target = runtime / "node/src" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        modules.append(target)

    licenses = runtime / "licenses"
    packages = [json.loads(path.read_text()) for path in (deps / "conda-meta").glob("*.json")]
    pending = list(modules)
    while pending:
        binary = pending.pop()
        for reference in linked_libraries(binary):
            if reference.startswith(("/usr/lib/", "/System/Library/")):
                continue
            name = Path(reference).name
            source = deps / "lib" / name
            if not source.is_file():
                source = build / "src" / name
            if not source.is_file():
                raise RuntimeError(f"Missing native dependency {reference} in {binary}")
            target = libraries / name
            if target not in modules:
                shutil.copy2(source, target)
                modules.append(target)
                pending.append(target)
                for package in packages:
                    if f"lib/{name}" in package.get("files", []):
                        license_dir = Path(package["extracted_package_dir"]) / "info/licenses"
                        if license_dir.is_dir():
                            shutil.copytree(license_dir, licenses / package["name"], dirs_exist_ok=True)
            if not reference.startswith("@rpath/"):
                subprocess.run(["install_name_tool", "-change", reference, "@rpath/" + name, binary], check=True)

    for binary in modules:
        depth = len(binary.parent.relative_to(runtime).parts)
        relocatable = "@loader_path/" + ("../" * depth + "lib" if binary.parent != libraries else "")
        current = rpaths(binary)
        old = [path for path in current if path.startswith((str(deps), str(build)))]
        if old and relocatable not in current:
            subprocess.run(["install_name_tool", "-rpath", old.pop(0), relocatable, binary], check=True)
        for path in old:
            subprocess.run(["install_name_tool", "-delete_rpath", path, binary], check=True)
        if binary.parent != libraries and not current and any(
            reference.startswith("@rpath/") for reference in linked_libraries(binary)
        ):
            subprocess.run(["install_name_tool", "-add_rpath", relocatable, binary], check=True)
        if binary.suffix == ".so":
            subprocess.run(["install_name_tool", "-id", "@rpath/" + binary.name, binary], check=True)
        commands = output("otool", "-l", binary)
        if str(deps) in commands or str(build) in commands:
            raise RuntimeError(f"Build dependency path remains in {binary}")
        subprocess.run(["codesign", "-f", "-s", "-", binary], check=True)

    output(runtime / "node/src/bitcoind", "-version")
    output(runtime / "node/src/bitcoin-cli", "-version")
    output(runtime / "node/src/bitcoin-tx", "-help")
    print(f"Staged {len(modules)} native files in {runtime}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("dependencies", type=Path)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--core-only", action="store_true")
    args = parser.parse_args()
    stage(args.build.resolve(), args.dependencies.resolve(), args.bundle.resolve(), args.core_only)
