#!/usr/bin/env python3
"""Operator entry point for existing Omega benchmark harnesses, without new graders."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
HARNESS = ROOT / 'bench/harnesses/tui-real-simulation/pty-harness'
OMEGA_CLI = ROOT / 'packages/cli/dist/index.js'
SUITES = {row['id']: row for row in json.loads((HERE / 'suites.json').read_text())['suites']}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_text(json.dumps(value, indent=2) + '\n')
    path.chmod(0o600)


def suite_ids(value):
    if value == 'all':
        return list(SUITES)
    if value not in SUITES:
        raise ValueError('Unknown suite: ' + value + '. Use list to see the catalog.')
    return [value]


def positive(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError('must be a positive integer')
    return number


def suite_rows(rows, suite):
    return [row for row in rows if row.get('family') == suite['family']
            and (suite['variant'] is None or
                 row.get('codingBench', {}).get('variant') == suite['variant'])]


def load_corpus(path):
    original = path.read_bytes()
    rows = json.loads(original)
    if not isinstance(rows, list):
        raise ValueError('Corpus must be a JSON array from the existing corpus builders.')
    ids = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get('id'), str) or not row['id']:
            raise ValueError('Every corpus row must have a nonempty string id.')
        if not isinstance(row.get('family'), str) or not row['family']:
            raise ValueError('Every corpus row must name its benchmark family.')
        if row['id'] in ids:
            raise ValueError('Corpus has duplicate task IDs; refusing ambiguous selection.')
        ids.add(row['id'])
    return original, rows


def run_logged(argv, log, *, env=None, timeout=None):
    """Logs remain private: child output can contain benchmark gold or credentials."""
    with log.open('wb') as stream:
        log.chmod(0o600)
        completed = subprocess.run(argv, cwd=ROOT, env=env, stdout=stream,
                                   stderr=subprocess.STDOUT, timeout=timeout, check=False)
    return completed.returncode


def prepare_selection(rows, suite, directory, original_sha, corpus_path, count, seed):
    selected_rows = suite_rows(rows, suite)
    result = {'suite': suite['id'], 'family': suite['family'], 'graderClass': suite['graderClass'],
              'limitations': suite['limitations'], 'sourceRows': len(selected_rows),
              'selectedCount': 0, 'executedCount': 0, 'evaluatedCount': 0,
              'status': 'blocked', 'originalCorpus': str(corpus_path),
              'originalCorpusSha256': original_sha, 'seed': seed}
    if suite['adapterStatus'] == 'blocked':
        result['reason'] = suite['limitations']
        return result
    if not selected_rows:
        result['reason'] = 'No matching rows in the supplied corpus; no benchmark was run.'
        return result
    directory.mkdir(parents=True, mode=0o700)
    filtered = directory / 'corpus.json'
    write_json(filtered, selected_rows)
    requested = count if count is not None else len(selected_rows)
    spec = directory / 'selected-spec.json'
    error_log = directory / 'selection.stderr.log'
    argv = ['node', str(HARNESS / 'select-batch.mjs'), str(seed), str(requested),
            str(filtered), '--spec', '--runnable', '--family', suite['family']]
    env = {**os.environ, 'TUI_SIM_CORPUS': str(filtered),
           'TUI_SIM_FAMILIES': suite['family'], 'TUI_SIM_SKIP_ATTEMPTED': '0',
           'TUI_SIM_REQUIRE_RUNNABLE_BATCH': '1'}
    with spec.open('wb') as stdout, error_log.open('wb') as stderr:
        spec.chmod(0o600)
        error_log.chmod(0o600)
        process = subprocess.run(argv, cwd=ROOT, env=env, stdout=stdout, stderr=stderr,
                                 timeout=60, check=False)
    result.update({'selectionCommand': argv, 'selectionExitCode': process.returncode,
                   'filteredCorpus': str(filtered), 'filteredCorpusSha256': digest(filtered.read_bytes()),
                   'selectionLog': str(error_log), 'requestedCount': requested})
    if process.returncode != 0:
        result['reason'] = 'Existing selector refused this corpus; inspect the private selection log.'
        return result
    picks = json.loads(spec.read_text())
    candidates = {row['id'] for row in selected_rows}
    if not isinstance(picks, list) or any(not isinstance(row, dict) or row.get('id') not in candidates
                                          for row in picks):
        raise ValueError('Selector produced an invalid or foreign task selection.')
    if len({row['id'] for row in picks}) != len(picks) or len(picks) > requested:
        raise ValueError('Selector produced duplicate or excess tasks.')
    result.update({'selectedCount': len(picks), 'selectedIds': [row['id'] for row in picks],
                   'selectionPath': str(spec), 'selectionSha256': digest(spec.read_bytes()),
                   'notSelectedCount': len(selected_rows) - len(picks)})
    if not picks:
        result['reason'] = 'Existing runnable selector admitted no tasks; prerequisites or material are unavailable.'
    elif count is not None and len(picks) < count:
        result['reason'] = 'Fewer runnable tasks than the explicit count; no smaller run was silently substituted.'
    else:
        result['status'] = 'selected'
        result['reason'] = 'Selection only. No model, task, or grader has run.'
    write_json(directory / 'selection-receipt.json', result)
    return result


def execution_command(result, args, cycle_dir):
    return ['node', str(HARNESS / 'run-cycle.mjs'), '--spec', result['selectionPath'],
            '--corpus', result['filteredCorpus'], '--backend', args.backend,
            '--seed', str(args.seed), '--count', str(result['selectedCount']),
            '--label', result['suite'], '--runs-dir', str(cycle_dir.parent),
            '--', '--model', args.model]


def _read_cycle_abort_reason(cycle_dir):
    """Extract a concise blocker reason when run-cycle aborts at readiness or preflight."""
    cycle_path = cycle_dir / 'cycle.json'
    if not cycle_path.is_file():
        return None
    try:
        payload = json.loads(cycle_path.read_text())
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    status = payload.get('status')
    if status == 'aborted-readiness':
        readiness = payload.get('readiness') or {}
        blockers = readiness.get('blockers') or []
        blocker_detail = blockers[0].get('message') if blockers and isinstance(blockers[0], dict) else None
        sel = readiness.get('selectedBackendStatus') or {}
        ev = sel.get('evidence') or {}
        detail = (
            blocker_detail
            or readiness.get('nextAction')
            or payload.get('next')
            or ev.get('reason')
            or sel.get('category')
            or 'backend readiness preflight blocked'
        )
        return (
            f"Execution stopped at readiness preflight ({detail}). "
            "Run with --dry-run to inspect selection without live execution, or check bench/README.md for readiness preflight prerequisites."
        )
    if status == 'aborted-preflight':
        preflight = payload.get('preflight') or {}
        detail = preflight.get('reason') or payload.get('next') or preflight.get('status') or 'backend preflight failed'
        return f"Execution stopped at backend preflight ({detail}). Run with --dry-run to inspect selection without live execution, or check bench/README.md."
    return None


def execute_selection(result, args, directory):
    if result['status'] != 'selected':
        return
    spec = Path(result['selectionPath'])
    corpus = Path(result['filteredCorpus'])
    if digest(spec.read_bytes()) != result['selectionSha256'] or digest(corpus.read_bytes()) != result['filteredCorpusSha256']:
        raise ValueError('Prepared selection changed before execution.')
    # run-cycle forwards this exact directory to batch-drive. The existing
    # reporter accepts its parent and reads runs/.private/result.json there.
    cycle_dir = directory / 'runs'
    workspace_dir = directory / 'workspaces'
    output_dir = directory / 'artifacts'
    argv = execution_command(result, args, cycle_dir)
    dropped_controls = ['OMEGA_BIN', 'TUI_SIM_FIXTURE_PLAN_ONLY', 'TUI_SIM_RESULT_BASENAME']
    result.update({'executionCommand': argv, 'executionAttempted': False,
                   'cycleDirectory': str(cycle_dir), 'workspaceDirectory': str(workspace_dir),
                   'outputDirectory': str(output_dir),
                   'omegaEntrypoint': str(OMEGA_CLI),
                   'omegaEntrypointSha256': digest(OMEGA_CLI.read_bytes()) if OMEGA_CLI.is_file() else None,
                   'droppedInheritedControls': [key for key in dropped_controls if key in os.environ]})
    if args.dry_run:
        result['status'] = 'dry-run'
        result['reason'] = 'Execution command prepared; no model, task, or grader was launched.'
        return
    if not OMEGA_CLI.is_file():
        result['status'] = 'blocked'
        result['reason'] = 'Compiled repository CLI is missing. Run pnpm install and pnpm build before execution.'
        return
    if os.environ.get('TUI_SIM_TERMINAL_BENCH_RELEASE_GATE', '').strip() == '1':
        result['status'] = 'blocked'
        result['reason'] = 'Use terminal-bench-release-clean-env.sh for a release gate; this wrapper runs ordinary benchmark campaigns.'
        return
    workspace_dir.mkdir(mode=0o700)
    output_dir.mkdir(mode=0o700)
    preflight_runs_dir = (
        os.environ.get('TUI_SIM_PREFLIGHT_RUNS_DIR')
        or os.environ.get('TUI_SIM_RUNS_DIR')
        or (str(Path(os.environ['TUI_SIM_OUTPUT_ROOT']) / 'runs') if os.environ.get('TUI_SIM_OUTPUT_ROOT') else str(ROOT / '.omega/experiments/tui-real-simulation/runs'))
    )
    env = {**{key: value for key, value in os.environ.items() if key not in dropped_controls},
           'TUI_SIM_RUN_DIR': str(cycle_dir),
           'TUI_SIM_WORKSPACE_DIR': str(workspace_dir), 'TUI_SIM_OUTPUT_ROOT': str(output_dir),
           'OMEGA_BIN': str(OMEGA_CLI),
           'TUI_SIM_RUNS_DIR': str(cycle_dir.parent), 'TUI_SIM_PREFLIGHT_RUNS_DIR': preflight_runs_dir,
           'TUI_SIM_CORPUS': str(corpus),
           'TUI_SIM_BACKEND': args.backend, 'TUI_SIM_MODEL': args.model,
           'TUI_SIM_REQUIRED_MODEL': args.model, 'TUI_SIM_ORDINARY_BENCH': '1',
           'TUI_SIM_REQUIRE_RUNNABLE_BATCH': '1', 'TUI_SIM_ALLOW_CONCURRENT': '0'}
    result['executionAttempted'] = True
    result['status'] = 'running'
    write_json(directory / 'execution-receipt.json', result)
    result['executionExitCode'] = run_logged(argv, directory / 'execution.log', env=env)
    result['status'] = 'incomplete'
    result['reason'] = _read_cycle_abort_reason(cycle_dir) or 'Execution was requested; completion requires real task and evaluator receipts.'
    private = cycle_dir / '.private/result.json'
    public = cycle_dir / 'result.json'
    source = private if private.is_file() else public
    if source.is_file():
        payload = json.loads(source.read_text())
        expected = set(result['selectedIds'])
        observed = {row['id']: row for row in payload.get('results', [])
                    if isinstance(row, dict) and row.get('id') in expected}
        result['executedCount'] = sum(row.get('campaign', {}).get('executed') is True for row in observed.values())
        result['evaluatedCount'] = sum(row.get('campaign', {}).get('executed') is True
                                       and row.get('campaign', {}).get('evaluator_ran') is True
                                       and row.get('oracle', {}).get('required') is True
                                       and isinstance(row.get('oracle', {}).get('pass'), bool)
                                       and row.get('oracle', {}).get('evidence', {}).get('evaluated') is not False
                                       for row in observed.values())
        result['taskResultSha256'] = digest(source.read_bytes())
        result['taskResultPath'] = str(source)
        report = directory / 'campaign-report.json'
        result['reportExitCode'] = run_logged(['node', str(HARNESS / 'campaign-report.mjs'),
                                               str(directory), '--json'], report)
        if result['reportExitCode'] == 0:
            result['reportPath'] = str(report)
            result['reportSha256'] = digest(report.read_bytes())
        if result['executionExitCode'] == 0 and result['reportExitCode'] == 0 and result['evaluatedCount'] == result['selectedCount']:
            result['status'] = 'graded'
            result['reason'] = 'Selected tasks executed and evaluators recorded verdicts. Read per-family scores; graded does not mean passed.'
    write_json(directory / 'execution-receipt.json', result)


def selection_run(args):
    if args.command == 'run':
        for name in ['model', 'backend']:
            value = getattr(args, name)
            if not value or not value.strip() or value.startswith('-'):
                raise ValueError('run requires an explicit --' + name + ' value.')
        if args.count is None and not args.all_tasks:
            raise ValueError('run requires --count N (per suite) or --all-tasks.')
    source = args.corpus.expanduser().resolve()
    original, rows = load_corpus(source)
    base = args.output.expanduser().resolve()
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ-')
    directory = Path(tempfile.mkdtemp(prefix=stamp, dir=base))
    receipt = {'schemaVersion': 1, 'command': args.command, 'dryRun': getattr(args, 'dry_run', False),
               'corpusPath': str(source), 'corpusSha256': digest(original), 'corpusRows': len(rows),
               'selectionScope': 'Supplied corpus only; no claim of complete upstream benchmark coverage.',
               'model': getattr(args, 'model', None), 'backend': getattr(args, 'backend', None),
               'directory': str(directory), 'suites': [], 'status': 'preparing'}
    receipt_path = directory / 'receipt.json'
    write_json(receipt_path, receipt)
    try:
        for name in suite_ids(args.suite):
            result = prepare_selection(rows, SUITES[name], directory / name, digest(original), source,
                                       args.count, args.seed)
            receipt['suites'].append(result)
            write_json(receipt_path, receipt)
        if args.command == 'run':
            blocked = any(row['status'] != 'selected' for row in receipt['suites'])
            if args.suite == 'all' and blocked and not args.allow_partial and not args.dry_run:
                for row in receipt['suites']:
                    if row['status'] == 'selected':
                        row['status'] = 'not-run'
                        row['reason'] = 'Some suites are unavailable. Use --allow-partial to execute supported selections while retaining incomplete status.'
            else:
                for result in receipt['suites']:
                    execute_selection(result, args, directory / result['suite'])
                    write_json(receipt_path, receipt)
        acceptable = {'selected'} if args.command == 'check' else {'dry-run'} if args.dry_run else {'graded'}
        receipt['status'] = 'complete' if all(row['status'] in acceptable for row in receipt['suites']) else 'incomplete'
    except (Exception, KeyboardInterrupt):
        receipt['status'] = 'interrupted-or-failed'
        raise
    finally:
        receipt['finishedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        write_json(receipt_path, receipt)
        if getattr(args, 'json', False):
            print(json.dumps(receipt, indent=2))
        else:
            for row in receipt['suites']:
                print(f"{row['suite']:25} {row['status']:12} {row['graderClass']:7} "
                      f"selected={row['selectedCount']} executed={row['executedCount']} evaluated={row['evaluatedCount']}")
                print('  ' + row['reason'])
            print('Private receipt: ' + str(receipt_path))
    return 0 if receipt['status'] == 'complete' else 2


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    commands = p.add_subparsers(dest='command', required=True)
    listing = commands.add_parser('list', help='List twenty suites and current adapter limitations; no execution.')
    listing.add_argument('--json', action='store_true')
    plan = commands.add_parser('plan', help='Show adapter and command information; no data/model execution.')
    plan.add_argument('suite', nargs='?', default='all')
    for command in ['check', 'run']:
        sub = commands.add_parser(command, help='Select runnable rows offline.' if command == 'check' else 'Explicitly execute selected rows with the existing harness.')
        sub.add_argument('suite')
        sub.add_argument('--corpus', required=True, type=Path)
        amounts = sub.add_mutually_exclusive_group()
        amounts.add_argument('--count', type=positive, help='Tasks per suite; insufficient runnable rows refuse execution.')
        amounts.add_argument('--all-tasks', action='store_true', help='All admitted rows from the supplied corpus, not necessarily the upstream full dataset.')
        sub.add_argument('--seed', type=int, default=1)
        sub.add_argument('--output', type=Path, default=HERE / 'runs')
        sub.add_argument('--json', action='store_true')
        if command == 'run':
            sub.add_argument('--backend', required=True)
            sub.add_argument('--model', required=True)
            sub.add_argument('--dry-run', action='store_true')
            sub.add_argument('--allow-partial', action='store_true', help='For all, execute available suites while reporting unavailable suites and returning incomplete.')
    for command in ['fetch', 'verify']:
        sub = commands.add_parser(command, help='Fetch pinned sources (network).' if command == 'fetch' else 'Verify downloaded source receipts offline.')
        sub.add_argument('suite')
        sub.add_argument('--data-dir', type=Path, default=HERE / 'data')
    report = commands.add_parser('report', help='Read an existing wrapper receipt and harness reports; no new grading.')
    report.add_argument('path', type=Path)
    return p


def main(argv=None):
    os.umask(0o077)
    args = parser().parse_args(argv if argv is not None else sys.argv[1:] or ['list'])
    try:
        if args.command == 'list':
            if args.json:
                print(json.dumps(list(SUITES.values()), indent=2))
            else:
                for row in SUITES.values():
                    print(f"{row['id']:25} {row['adapterStatus']:10} {row['graderClass']:7} {row['limitations']}")
            return 0
        if args.command == 'plan':
            print(json.dumps({'execution': False, 'suites': [SUITES[name] for name in suite_ids(args.suite)],
                              'selection': 'check SUITE --corpus PATH [--count N | --all-tasks]',
                              'executionCommand': 'run SUITE --corpus PATH --backend BACKEND --model MODEL (--count N | --all-tasks)',
                              'scope': 'Current local harness protocols; OFFICIAL identifies the scorer, not full benchmark coverage.'}, indent=2))
            return 0
        if args.command in ['check', 'run']:
            suite_ids(args.suite)
            return selection_run(args)
        if args.command in ['fetch', 'verify']:
            failed = False
            for name in suite_ids(args.suite):
                code = subprocess.run([sys.executable, str(HERE / 'sources/download.py'), args.command, name,
                                       '--data-dir', str(args.data_dir.expanduser().resolve())], check=False).returncode
                failed = failed or code != 0
            return 2 if failed else 0
        path = args.path.expanduser().resolve()
        receipt = json.loads((path / 'receipt.json' if path.is_dir() else path).read_text())
        print(json.dumps(receipt, indent=2))
        for row in receipt.get('suites', []):
            if row.get('reportPath'):
                report_path = Path(row['reportPath'])
                content = report_path.read_bytes()
                if digest(content) != row['reportSha256']:
                    raise ValueError('Saved report differs from its receipt.')
                print(content.decode())
        return 0
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print('bench: ' + str(error), file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
