#!/usr/bin/env python3
"""Measure a Vue application's time to a correct reference graph after one source edit."""

import argparse
from importlib import import_module
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

cli_bench = import_module("benchmark-analysis-profile")


REPO = Path(__file__).resolve().parents[1]
PACKAGE = REPO / "packages/limina"
COUNTS = {"core": 80, "shared": 80, "app": 60}
APP = Path("packages/app/src/index.ts")
EDIT = 'export { value as directCore } from "@bench/core";\n'


def fixture(work, pnpm):
    modules = PACKAGE / "node_modules"
    tools = {
        name: (modules / name).resolve(strict=True) for name in ("typescript", "vue", "vue-tsc")
    }
    versions = {
        name: json.loads((p / "package.json").read_bytes())["version"] for name, p in tools.items()
    }
    links = {name: "link:" + p.as_posix() for name, p in tools.items()}
    cli_bench.json_file(
        work / "package.json",
        {
            "name": "vue-incremental-benchmark",
            "private": True,
            "type": "module",
            "packageManager": json.loads((REPO / "package.json").read_bytes())["packageManager"],
            "devDependencies": links,
        },
    )
    (work / "pnpm-workspace.yaml").write_text(
        "packages:\n  - packages/*\nautoInstallPeers: false\n"
    )
    cli_bench.json_file(
        work / "tsconfig.json",
        {
            "files": [],
            "references": [{"path": "./packages/" + name} for name in COUNTS],
        },
    )
    (work / "limina.config.mjs").write_text(
        'export default { scope: { checkers: { "vue-tsc": { include: ["packages/app/tsconfig.json"] } },'
        ' source: { include: ["...", "packages/app/src/**/*.vue"] } } };\n'
    )
    for name, count in COUNTS.items():
        package = work / "packages" / name
        src = package / "src"
        src.mkdir(parents=True)
        packages = {"core": [], "shared": ["core"], "app": ["core", "shared"]}[name]
        deps = {"@bench/" + dep: "workspace:*" for dep in packages}
        if name == "app":
            deps["vue"] = links["vue"]
        cli_bench.json_file(
            package / "package.json",
            {
                "name": "@bench/" + name,
                "version": "1.0.0",
                "private": True,
                "type": "module",
                "exports": {".": "./src/index.ts"},
                "dependencies": deps,
            },
        )
        cli_bench.json_file(
            package / "tsconfig.json",
            {
                "compilerOptions": {
                    "composite": True,
                    "declaration": True,
                    "strict": True,
                    "module": "NodeNext",
                    "target": "ES2022",
                    "rootDir": "src",
                    "outDir": "dist",
                    "types": [],
                    "paths": {"@bench/" + dep: [f"../{dep}/src/index.ts"] for dep in packages},
                },
                "include": ["src/**/*.ts", "src/**/*.vue"] if name == "app" else ["src/**/*.ts"],
            },
        )
        for i in range(count):
            lines, terms = [], [str(i + 1)]
            if i:
                lines.append(f'import {{ value as prev }} from "./module-{i - 1}.js";')
                terms.append("prev")
            if packages:
                lines.append(f'import {{ value as dep }} from "@bench/{packages[-1]}";')
                terms.append("dep")
            lines.append("export const value: number = " + " + ".join(terms) + ";")
            (src / f"module-{i}.ts").write_text("\n".join(lines) + "\n")
        index = f'export {{ value }} from "./module-{count - 1}.js";\n'
        if name == "app":
            for i in range(16):
                (src / f"Widget{i}.vue").write_text(
                    f'<script setup lang="ts">\nimport {{ value }} from "./module-{i}.js";\n'
                    "</script>\n<template><div>{{ value }}</div></template>\n"
                )
                index += f'export {{ default as Widget{i} }} from "./Widget{i}.vue";\n'
        (src / "index.ts").write_text(index)
    subprocess.run([pnpm, "install", "--offline", "--ignore-scripts"], cwd=work, check=True)
    return versions


def check_files(work, edited):
    root = work / ".limina"
    configs = list((root / "tsconfig").rglob("tsconfig.dts.json"))
    owners = {p.resolve(): p.parent.name for p in configs}
    actual = {
        p.parent.name: sorted(
            owners[(p.parent / ref["path"]).resolve()]
            for ref in json.loads(p.read_bytes()).get("references", [])
        )
        for p in configs
    }
    app_targets = ["core", "shared"] if edited else ["shared"]
    if len(configs) != 3 or actual != {"app": app_targets, "shared": ["core"], "core": []}:
        raise ValueError(f"unexpected generated references: {actual}")
    app_dts = root / "dts/checkers/vue-tsc/packages/app/tsconfig.json/index.d.ts"
    declaration = app_dts.read_text()
    if ("directCore" in declaration) != edited or (edited and EDIT.strip() not in declaration):
        raise ValueError("generated app declaration disagrees with the edit")
    return actual


def metrics(data, case):
    graph = cli_bench.complete_graph_receipt(data)
    receipt = graph["receipt"]["atUs"]
    receipts = [g for g in data["graphs"] if g.get("purpose") == "complete" and g.get("receipt")]
    if len(receipts) != 1 or not 0 <= graph["applied"]["atUs"] <= receipt:
        raise ValueError("cannot associate generated outputs with the first complete receipt")
    modes = {g["graph"]: g["mode"] for g in data["summary"]["graphModes"]}
    if modes[graph["id"]] != {"cold": "cold", "warm": "warm", "edited": "incremental"}[case]:
        raise ValueError(f"unexpected graph mode for {case}: {modes}")
    projects = {p["id"]: p["path"] for p in data["projects"] if p.get("role") == "source"}
    states = {
        projects[r["project"]]: r["state"]
        for r in data["summary"]["projectRows"]
        if r["project"] in projects
    }
    restored = "covered-by-graph" if graph["source"] == "restored" else "restored"
    expected = {
        f"packages/{name}/tsconfig.json": (
            "rebuilt" if case == "cold" or (case == "edited" and name == "app") else restored
        )
        for name in COUNTS
    }
    if states != expected:
        raise ValueError(f"unexpected project reuse for {case}: {states}")
    (app_id,) = [key for key, path in projects.items() if path == "packages/app/tsconfig.json"]
    spans = [
        w
        for w in data["work"]
        if w["op"] == "locked-project-dependencies"
        and w["scope"] == ["project", app_id]
        and "time" in w
        and w["time"][0] < receipt
    ]
    if not spans and case == "warm" and graph["source"] == "restored":
        app_us = 0
    else:
        (span,) = spans
        start, end = span["time"]
        if span["end"] != "performed" or not 0 <= start <= end <= receipt:
            raise ValueError("incomplete app dependency collection before the receipt")
        app_us = end - start
    return {"firstReceiptUs": receipt, "appDependencyUs": app_us, "projectStates": states}


def sample(folder, work, node, cli, case):
    folder.mkdir()
    profiles = folder / "profiles"
    child = cli_bench.run_cli(
        node,
        cli,
        work,
        ["check", "--profile", "--profile-output", str(profiles)],
        folder / "child.log",
    )
    if child["exit"]:
        raise RuntimeError(f"CLI exited {child['exit']}; see {folder / 'child.log'}")
    (report,) = profiles.glob("*.json")
    report.rename(folder / "profile.json")
    profiles.rmdir()
    data = json.loads((folder / "profile.json").read_bytes())
    if data["runtime"]["entry"] != "distribution":
        raise ValueError("expected a built CLI")
    row = {
        **metrics(data, case),
        "references": check_files(work, case == "edited"),
        "elapsedMs": child["elapsedMs"],
    }
    cli_bench.json_file(folder / "sample.json", row)
    return row


def run_pairs(run, work, node, cli, count):
    cache = work / ".limina"
    seed = work.parent / "seed"
    index = work / APP
    original, stat = index.read_bytes(), index.stat()
    pairs = []
    for i in range(count):
        pair = {"cold": sample(run / f"{i:03d}-cold", work, node, cli, "cold")}
        cache.rename(seed)
        for case in ("warm", "edited") if i % 2 == 0 else ("edited", "warm"):
            shutil.copytree(seed, cache, symlinks=True)
            if case == "edited":
                index.write_bytes(original + EDIT.encode())
            pair[case] = sample(run / f"{i:03d}-{case}", work, node, cli, case)
            shutil.rmtree(cache)
            if case == "edited":
                index.write_bytes(original)
                os.utime(index, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        shutil.rmtree(seed)
        pairs.append(pair)
        print(f"Vue incremental pair {i+1}/{count}", flush=True)
    return pairs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=5)
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(tempfile.gettempdir()),
        help="parent directory for profiles, logs and summary (outside the checkout)",
    )
    opts = parser.parse_args()
    if opts.pairs < 1 or opts.output.resolve().is_relative_to(REPO):
        parser.error("use a positive pair count and an output directory outside the checkout")
    node, pnpm = shutil.which("node"), shutil.which("pnpm")
    if not node or not pnpm:
        parser.error("node and pnpm must be on PATH")
    version = subprocess.check_output([node, "--version"], text=True).strip().removeprefix("v")
    configured = subprocess.check_output(
        [pnpm, "config", "get", "nodeVersion"], cwd=REPO, text=True
    ).strip()
    if version != configured:
        parser.error(f"this benchmark uses repository Node {configured}; found {version}")
    cli = (PACKAGE / "dist/bin/limina.js").resolve(strict=True)
    identity = cli_bench.code_identity(REPO, "dist")
    opts.output.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix="vue-incremental-", dir=opts.output)).resolve()
    print(run, flush=True)
    with tempfile.TemporaryDirectory(dir=run) as temporary:
        work = Path(temporary) / "workspace"
        work.mkdir()
        versions = fixture(work, pnpm)
        cli_bench.json_file(
            run / "environment.json",
            {
                "node": version,
                "platform": platform.platform(),
                "tools": versions,
                "codeHash": identity,
                "pairs": opts.pairs,
            },
        )
        pairs = run_pairs(run, work, node, cli, opts.pairs)
    if cli_bench.code_identity(REPO, "dist") != identity:
        raise ValueError("built CLI changed during measurement")
    summary = {
        case: {
            key: cli_bench.describe([p[case][key] for p in pairs])
            for key in ("firstReceiptUs", "appDependencyUs", "elapsedMs")
        }
        for case in ("cold", "warm", "edited")
    }
    summary["editedMinusWarmUs"] = {
        key: cli_bench.describe([p["edited"][key] - p["warm"][key] for p in pairs])
        for key in ("firstReceiptUs", "appDependencyUs")
    }
    cli_bench.json_file(run / "summary.json", summary)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
