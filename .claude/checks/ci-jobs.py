#!/usr/bin/env python3
"""Run the `run:` steps of named jobs in .github/workflows/ci.yaml, as CI writes them.

Synced by `dx chat sync` from dx/chat-templates/checks/; change the template, not this file.

Usage: python3 .claude/checks/ci-jobs.py [--all] [--base REF] [--skip-ci-only] JOB...

A step that names helm/<chart> runs only for the charts changed since the merge
base with REF (default origin/development), uncommitted and untracked files
included. --all, a changed ci.yaml, or no merge base checks every chart. Steps
with `uses:` and steps named "Install ..." are skipped, so their tools must
already be installed. A step using a GitHub expression can only run in CI: it
stops the run, unless --skip-ci-only skips it instead (for jobs whose
expression steps only report, like a Codecov upload). A job left with nothing
to run that way fails. A condition holds locally when it only says that code
changed, that nothing was reused, or that an earlier step succeeded: one that
ran here, or an "Install ..." step. What a step writes to
$GITHUB_ENV or $GITHUB_PATH reaches the job's later steps. $GITHUB_OUTPUT and
$GITHUB_STEP_SUMMARY are scratch files, so a step that records an output or a
summary runs as in CI, and $GITHUB_WORKSPACE is the checkout. As in Actions, a
failed step skips the rest of its job; every selected job runs, and the exit
status is 1 when any failed. A step marked `continue-on-error: true` never fails
the run, since CI ignores its failure; --skip-ci-only skips it.

A workflow that sets RUST_VERSION runs its cargo commands on that toolchain, as
CI does, whatever this machine's default is. `dx brew pinned` installs it. When
rustup doesn't have it, the run says so and uses the default toolchain.
"""

import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile

try:
    import yaml
except ImportError:
    yaml = None

# uv points the steps' own `uv run` at its throwaway environment.
if os.environ.get("CI_JOBS_UV") is not None:
    os.environ.pop("VIRTUAL_ENV", None)

# macOS blocks a headless process from ~/Documents without a prompt, so
# arduino-cli's default sketchbook there hangs it. Keep it in its data folder.
if sys.platform == "darwin":
    os.environ.setdefault(
        "ARDUINO_DIRECTORIES_USER", os.path.expanduser("~/Library/Arduino15/user")
    )

WORKFLOW = ".github/workflows/ci.yaml"
SELF = ".claude/checks/ci-jobs.py"
CHART = re.compile(r"\bhelm/([A-Za-z0-9._-]+)")
CHART_PATH = re.compile(r"^helm/([^/]+)/")


def load_workflow():
    """The parsed workflow. Stock macOS python3 has no PyYAML: Bun reads YAML without a download,
    and uv, which fetches PyYAML, is the last resort."""
    if yaml is not None:
        with open(WORKFLOW, encoding="utf-8") as file:
            return yaml.safe_load(file) or {}
    if shutil.which("bun") is not None:
        script = "process.stdout.write(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))"
        with open(WORKFLOW, encoding="utf-8") as file:
            parsed = subprocess.run(
                ["bun", "-e", script],
                stdin=file,
                capture_output=True,
                text=True,
                cwd=tempfile.gettempdir(),  # away from the repo's own bunfig.toml
            )
        if parsed.returncode == 0:
            return json.loads(parsed.stdout) or {}
    if os.environ.get("CI_JOBS_UV") is None and shutil.which("uv") is not None:
        os.environ["CI_JOBS_UV"] = "1"
        sys.exit(
            subprocess.run(
                ["uv", "run", "--no-project", "--with", "pyyaml==6.0.3", "python3", *sys.argv]
            ).returncode
        )
    sys.exit("ci-jobs: can't read YAML; install Bun (https://bun.sh) or PyYAML")


def sockets_blocked():
    """Whether this process may not open a Unix socket, as in Claude Code's command sandbox."""
    folder = tempfile.mkdtemp(prefix="ci-jobs-")
    try:
        with socket.socket(socket.AF_UNIX) as probe:
            probe.bind(os.path.join(folder, "s"))
        return False
    except PermissionError:
        return True
    except (AttributeError, OSError):
        return False
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def git(*args):
    result = subprocess.run(["git", *args], capture_output=True, text=True)
    return result.stdout if result.returncode == 0 else None


def changed_charts(base):
    """The charts changed since the merge base with base, or None for every chart."""
    merge_base = git("merge-base", "HEAD", base)
    if merge_base is None:
        print(f"ci-jobs: no merge base with {base}; checking every chart", file=sys.stderr)
        return None
    diff = git("diff", "--name-only", merge_base.strip())
    untracked = git("ls-files", "--others", "--exclude-standard")
    if diff is None or untracked is None:
        return None
    paths = set(diff.splitlines()) | set(untracked.splitlines())
    if WORKFLOW in paths or SELF in paths:
        return None
    return {match.group(1) for path in paths if (match := CHART_PATH.match(path))}


def scoped(run, charts):
    """The step's command limited to the changed charts, or None to skip it."""
    named = set(CHART.findall(run))
    if charts is None or not named:
        return run
    keep = named & charts
    if not keep:
        return None
    if keep == named:
        return run
    # A step naming several charts takes them as arguments: drop the unchanged ones.
    flat = run.replace("\\\n", " ")
    for chart in named - keep:
        flat = re.sub(rf"\s+helm/{re.escape(chart)}(?=\s|$)", "", flat)
    return flat


def read_lines(path):
    with open(path, encoding="utf-8") as file:
        return [line.strip() for line in file if line.strip()]


def read_env_file(path):
    """The variables a step wrote to $GITHUB_ENV: NAME=value, or NAME<<DELIMITER blocks."""
    values = {}
    with open(path, encoding="utf-8") as file:
        lines = file.read().splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        if "<<" in line and ("=" not in line or line.index("<<") < line.index("=")):
            key, delimiter = line.split("<<", 1)
            end = lines.index(delimiter, i + 1)
            values[key] = "\n".join(lines[i + 1 : end])
            i = end + 1
            continue
        if "=" in line:
            key, value = line.split("=", 1)
            values[key] = value
        i += 1
    return values


# A step condition built only from these holds locally, where the code is
# taken as changed and nothing as reused: the checks run in fewer jobs, each
# step gated on what changed. The opposite polarity does not hold.
CHANGE_GATE_ATOM = re.compile(
    r"!\s*cancelled\(\)"
    r"|env\.REUSE\s*!=\s*'true'"
    r"|needs\.changes\.outputs\.reuse\s*!=\s*'true'"
    r"|env\.CODE\s*==\s*'true'"
    r"|needs\.changes\.outputs\.(?!reuse\b)[\w-]+\s*==\s*'true'"
)
STEP_GATE_ATOM = re.compile(r"steps\.([\w-]+)\.outcome\s*==\s*'success'")


def change_gate(condition: object, succeeded: set[str]) -> bool:
    """Whether a step's `if` only says the step runs when code changed, nothing
    was reused and the steps in succeeded passed, so it runs locally."""
    text = str(condition).strip()
    if text.startswith("${{") and text.endswith("}}"):
        text = text[3:-2]
    rest = STEP_GATE_ATOM.sub(lambda m: "" if m.group(1) in succeeded else m.group(0), text)
    rest = CHANGE_GATE_ATOM.sub("", rest)
    return re.fullmatch(r"[\s()&|]*", rest) is not None


def rustup_has(version):
    """Whether rustup has this exact Rust, warning when it doesn't."""
    listed = None
    if shutil.which("rustup") is not None:
        listed = subprocess.run(["rustup", "toolchain", "list"], capture_output=True, text=True)
    names = listed.stdout.splitlines() if listed is not None else []
    if any(re.match(re.escape(version) + r"(-|\s|$)", name) for name in names):
        return True
    print(
        f"ci-jobs: warning: CI runs Rust {version}, which rustup doesn't have, so this uses the"
        " default toolchain and may not match CI. Install it with `dx brew pinned`, or"
        f" `rustup toolchain install {version}` when this repo is behind the templates.",
        file=sys.stderr,
    )
    return False


def main():
    parser = argparse.ArgumentParser(description="run ci.yaml jobs locally")
    parser.add_argument("jobs", nargs="+", metavar="JOB")
    parser.add_argument("--all", action="store_true", help="check every chart")
    parser.add_argument("--base", default="origin/development", help="ref to diff against")
    parser.add_argument(
        "--skip-ci-only",
        action="store_true",
        help="skip steps that use a GitHub expression instead of stopping",
    )
    args = parser.parse_args()

    workflow = load_workflow()
    jobs = workflow.get("jobs") or {}
    charts = None if args.all else changed_charts(args.base)
    if charts is not None and not charts:
        print(f"ci-jobs: no chart changed since {args.base}; skipping chart steps", file=sys.stderr)

    failed = []
    workspace = os.getcwd()
    has_rust = {}
    runner_temp = tempfile.mkdtemp(prefix="ci-jobs-")
    for name in args.jobs:
        if name not in jobs:
            sys.exit(f"ci-jobs: {WORKFLOW} has no job {name}")
        github_env = os.path.join(runner_temp, f"{name}.env")
        github_path = os.path.join(runner_temp, f"{name}.path")
        # Steps write these too, but nothing local reads them back.
        github_output = os.path.join(runner_temp, f"{name}.output")
        github_summary = os.path.join(runner_temp, f"{name}.summary")
        for file in (github_env, github_path, github_output, github_summary):
            open(file, "w", encoding="utf-8").close()
        succeeded: set[str] = set()
        # Steps this run took on, counting one with no changed chart to check.
        ran = skipped = 0
        for step in jobs[name].get("steps") or []:
            run = step.get("run")
            title = str(step.get("name") or "")
            step_id = str(step.get("id") or "")
            if run is None:
                continue
            if title.startswith("Install "):
                # Its tools are already installed, so the steps gated on it run.
                succeeded.add(step_id)
                continue
            label = f"{name}: {title or run.strip().splitlines()[0]}"
            # Workflow, then job, then step env, as Actions layers them. A
            # workflow or job value that needs an expression is left out; a
            # step's stops the step below.
            inherited = {
                key: str(value)
                for scope in (workflow, jobs[name])
                for key, value in (scope.get("env") or {}).items()
                if "${{" not in str(value)
            }
            env = {key: str(value) for key, value in (step.get("env") or {}).items()}
            if (
                ("if" in step and not change_gate(step["if"], succeeded))
                or "${{" in run
                or any("${{" in value for value in env.values())
            ):
                if args.skip_ci_only:
                    print(f"--- {label}: skipped (runs only in CI)", file=sys.stderr)
                    skipped += 1
                    continue
                sys.exit(f"ci-jobs: {label}: uses a GitHub expression, so it runs only in CI")
            optional = step.get("continue-on-error") in (True, "true")
            if optional and args.skip_ci_only:
                print(f"--- {label}: skipped (CI ignores its failure)", file=sys.stderr)
                skipped += 1
                continue
            ran += 1
            command = scoped(run, charts)
            if command is None:
                continue
            if re.search(r"(^|[\s;&|(])dotnet\s", command) and sockets_blocked():
                # .NET's build and test processes talk over Unix sockets, and
                # wait minutes for one that never opens.
                sys.exit(
                    f"ci-jobs: {label}: dotnet needs Unix sockets, which this sandbox blocks,"
                    " so nothing was checked; the change isn't at fault"
                )
            print(f"==> {label}", flush=True)
            exported = read_env_file(github_env)
            paths = read_lines(github_path)
            base = {
                **os.environ,
                "RUNNER_TEMP": runner_temp,
                "GITHUB_WORKSPACE": workspace,
                **inherited,
                **exported,
                **env,
            }
            rust = base.get("RUST_VERSION")
            if rust:
                if rust not in has_rust:
                    has_rust[rust] = rustup_has(rust)
                if has_rust[rust]:
                    # rustup's own override, ahead of the machine's default toolchain.
                    base["RUSTUP_TOOLCHAIN"] = rust
            if paths:
                base["PATH"] = os.pathsep.join([*reversed(paths), base.get("PATH", "")])
            result = subprocess.run(
                ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", command],
                cwd=step.get("working-directory", "."),
                env={
                    **base,
                    "GITHUB_ENV": github_env,
                    "GITHUB_PATH": github_path,
                    "GITHUB_OUTPUT": github_output,
                    "GITHUB_STEP_SUMMARY": github_summary,
                },
            )
            if result.returncode == 0:
                succeeded.add(step_id)
            elif optional:
                print(f"--- {label}: failed, which CI ignores", file=sys.stderr)
            else:
                failed.append(label)
                print(f"--- {name}: skipping its remaining steps", file=sys.stderr)
                break
        if skipped > 0 and ran == 0:
            failed.append(f"{name}: every step was skipped, so nothing was checked")

    if failed:
        print("ci-jobs: failed:\n  " + "\n  ".join(failed), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
