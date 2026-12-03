#!/usr/bin/env python3
"""Read-only Windows PE import inventory, usable from Linux or Windows.

Install pefile in an isolated tooling environment, not in the app runtime:
    python3 -m venv /tmp/pendant-pe-tools
    /tmp/pendant-pe-tools/bin/pip install pefile
    /tmp/pendant-pe-tools/bin/python scripts/inspect_win_dlls.py --json

A bundled basename is not proof that Windows can find/load it. This tool does
not emulate the Windows loader, execute packages, inspect export compatibility,
verify signatures, or detect arbitrary LoadLibrary/dlopen dependencies.
"""
import argparse
import collections
import json
from pathlib import Path, PurePosixPath
import sys
import zipfile

try:
    import pefile
except ImportError:
    raise SystemExit("Missing tooling dependency: install pefile in a separate venv.")

# Names observed here that are provided by supported Windows 10/11 systems.
# Keep unknown DLLs visible; do not mistake Visual C++ redistributables for OS DLLs.
OS_DLLS = set("""
advapi32.dll avicap32.dll bcrypt.dll bcryptprimitives.dll combase.dll
crypt32.dll dbghelp.dll dxgi.dll gdi32.dll imagehlp.dll iphlpapi.dll
kernel32.dll msvcrt.dll ncrypt.dll ntdll.dll ole32.dll oleaut32.dll
pdh.dll powrprof.dll propsys.dll psapi.dll rpcrt4.dll secur32.dll
setupapi.dll shell32.dll shlwapi.dll user32.dll version.dll winmm.dll
wintrust.dll ws2_32.dll ucrtbase.dll
""".split())


def is_os_dll(name):
    return name in OS_DLLS or name.startswith(("api-ms-win-", "ext-ms-win-"))


def inspect(root):
    binaries = sorted(p for p in root.rglob("*")
                      if p.is_file() and p.suffix.lower() in {".exe", ".dll", ".pyd"})
    inventory = collections.defaultdict(list)
    for path in binaries:
        inventory[path.name.lower()].append(path.relative_to(root).as_posix())
    imports = collections.defaultdict(list)
    machines = collections.Counter()
    parse_errors = []
    for path in binaries:
        try:
            pe = pefile.PE(str(path), fast_load=True)
            try:
                machines[f"0x{pe.FILE_HEADER.Machine:04x}"] += 1
                pe.parse_data_directories(directories=[1, 13])
                for attr, kind in (("DIRECTORY_ENTRY_IMPORT", "normal"),
                                   ("DIRECTORY_ENTRY_DELAY_IMPORT", "delay")):
                    for entry in getattr(pe, attr, []):
                        name = entry.dll.decode("ascii", errors="replace").lower()
                        imports[name].append({"module": path.relative_to(root).as_posix(),
                                              "kind": kind})
            finally:
                pe.close()
        except Exception as error:
            parse_errors.append({"module": path.relative_to(root).as_posix(),
                                 "error": str(error)})
    missing = {name: refs for name, refs in sorted(imports.items())
               if name not in inventory and not is_os_dll(name)}
    return {
        "root": str(root), "binary_count": len(binaries),
        "machine_counts": dict(sorted(machines.items())),
        "missing_non_os_imports": missing,
        "os_imports_not_bundled": sorted(name for name in imports
                                        if name not in inventory and is_os_dll(name)),
        "bundled_dlls": {name: paths for name, paths in sorted(inventory.items())
                         if name.endswith(".dll")},
        "requested_runtime_names": {
            name: {"bundled_paths": inventory.get(name, []),
                   "importers": imports.get(name, [])}
            for name in ("msvcp140.dll", "msvcp140_1.dll", "vcomp140.dll",
                         "concrt140.dll", "vcruntime140.dll", "vcruntime140_1.dll")},
        "parse_errors": parse_errors,
        "caveat": "Basename closure only; no Windows execution, loader search, symbols, signatures, or dynamic LoadLibrary checks.",
    }


def check_wheels(root, wheel_dir):
    site = root / "Lib" / "site-packages"
    missing, changed, unsafe = [], [], []
    wheel_count = 0
    member_count = 0
    for wheel in sorted(wheel_dir.glob("*.whl")):
        wheel_count += 1
        with zipfile.ZipFile(wheel) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                name = info.filename
                parts = PurePosixPath(name).parts
                if ".." in parts or PurePosixPath(name).is_absolute() or "\\" in name:
                    unsafe.append({"wheel": wheel.name, "member": name})
                    continue
                if parts and parts[0].endswith(".data"):
                    if len(parts) < 3 or parts[1] not in {"purelib", "platlib"}:
                        continue
                    name = "/".join(parts[2:])
                member_count += 1
                target = site / name
                record = {"wheel": wheel.name, "member": name}
                if not target.is_file():
                    missing.append(record)
                elif target.read_bytes() != archive.read(info):
                    changed.append(record)
    # Modern WinRT v4 projects namespaces from data tables, not one PYD per namespace.
    projections = []
    for init in sorted((site / "winrt").rglob("__init__.py")):
        if "load_projection(__spec__)" in init.read_text(encoding="utf-8"):
            table = init.parent / "_table.pywinrt"
            projections.append({"module": init.parent.relative_to(site).as_posix(),
                                "table_present": table.is_file(),
                                "table_size": table.stat().st_size if table.is_file() else None})
    return {"wheel_count": wheel_count, "installed_member_count": member_count,
            "missing": missing, "changed": changed, "unsafe_paths": unsafe,
            "winrt_projections": projections}


def main():
    project = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", nargs="?", type=Path, default=project / "runtime/windows")
    parser.add_argument("--wheels", type=Path, default=project / "runtime/wheels")
    parser.add_argument("--json", action="store_true", help="Emit complete JSON to stdout")
    parser.add_argument("--strict", action="store_true", help="Exit 1 on unbundled non-OS imports or integrity errors")
    args = parser.parse_args()
    root = args.root.resolve()
    if not root.is_dir():
        parser.error(f"Runtime directory does not exist: {root}")
    result = inspect(root)
    result["wheel_integrity"] = check_wheels(root, args.wheels.resolve())
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(f"Inspected {result['binary_count']} PE binaries: {result['machine_counts']}")
        for name, refs in result["missing_non_os_imports"].items():
            print(f"NOT BUNDLED: {name}")
            for ref in refs:
                print(f"  {ref['kind']}: {ref['module']}")
        integrity = result["wheel_integrity"]
        print(f"Wheels: {integrity['wheel_count']}; missing={len(integrity['missing'])}; "
              f"changed={len(integrity['changed'])}; unsafe={len(integrity['unsafe_paths'])}")
        print(result["caveat"])
    integrity = result["wheel_integrity"]
    problems = (result["missing_non_os_imports"] or result["parse_errors"] or
                integrity["missing"] or integrity["changed"] or integrity["unsafe_paths"] or
                any(not p["table_present"] for p in integrity["winrt_projections"]))
    return 1 if args.strict and problems else 0


if __name__ == "__main__":
    sys.exit(main())
