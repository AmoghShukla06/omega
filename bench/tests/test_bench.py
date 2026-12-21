import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ENTRY = Path(__file__).resolve().parents[1] / 'bench.py'
SPEC = importlib.util.spec_from_file_location('bench_entry', ENTRY)
bench = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bench)


def task(identifier, variant='humanevalplus', test='assert True'):
    return {'id': identifier, 'family': 'evalplus', 'category': 'coding',
            'prompt': 'Implement the synthetic test function.',
            'codingBench': {'subbench': 'evalplus', 'variant': variant, 'test': test}}


class BenchEntry(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.corpus = self.root / 'input.json'
        self.rows = [task('human-a'), task('mbpp-a', 'mbppplus'), task('human-b')]
        self.corpus.write_text(json.dumps(self.rows))
        self.cli = self.root / 'compiled-cli.js'
        self.cli.write_text('// Synthetic CLI path: the benchmark child is mocked in these tests.\n')
        cli_patch = patch.object(bench, 'OMEGA_CLI', self.cli)
        cli_patch.start()
        self.addCleanup(cli_patch.stop)

    def invoke(self, args):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return bench.main(args)

    def selection(self, count=1):
        return bench.prepare_selection(self.rows, bench.SUITES['evalplus-humanevalplus'],
                                       self.root / 'selected', bench.digest(self.corpus.read_bytes()),
                                       self.corpus, count, 5)

    def run_args(self, *extra):
        return ['run', 'evalplus-humanevalplus', '--corpus', str(self.corpus),
                '--output', str(self.root / 'runs'), '--model', 'test-model',
                '--backend', 'test-backend', '--count', '1', *extra]

    def test_catalog_matches_twenty_download_entries_and_every_lock_resolves(self):
        sources = ENTRY.parent / 'sources'
        self.assertEqual(set(bench.SUITES), set(json.loads((sources / 'catalog.json').read_text())))
        self.assertEqual(len(bench.SUITES), 20)
        for relative in json.loads((sources / 'source-lock-locations.json').read_text())['paths'].values():
            self.assertTrue((sources / relative).resolve().is_file())

    def test_default_and_plan_do_not_spawn_anything(self):
        with patch.object(bench.subprocess, 'run', side_effect=AssertionError('unexpected child')):
            self.assertEqual(self.invoke(['list']), 0)
            self.assertEqual(self.invoke(['plan', 'all']), 0)

    def test_real_selector_preserves_evalplus_variant_and_material_evidence(self):
        before = self.corpus.read_bytes()
        selected = self.selection()
        self.assertEqual(selected['status'], 'selected')
        self.assertEqual(selected['selectedCount'], 1)
        self.assertEqual(selected['executedCount'], 0)
        rows = json.loads(Path(selected['selectionPath']).read_text())
        self.assertEqual(rows[0]['codingBench']['variant'], 'humanevalplus')
        self.assertIn(rows[0]['id'], {'human-a', 'human-b'})
        self.assertIn('fingerprints', rows[0])
        self.assertEqual(self.corpus.read_bytes(), before)
        self.assertEqual(Path(selected['selectionPath']).stat().st_mode & 0o777, 0o600)

    def test_insufficient_count_refuses_smaller_run(self):
        selected = self.selection(3)
        self.assertEqual(selected['selectedCount'], 2)
        self.assertEqual(selected['status'], 'blocked')

    def test_empty_official_test_material_is_not_selected(self):
        rows = [task('invalid-material', test='')]
        selected = bench.prepare_selection(rows, bench.SUITES['evalplus-humanevalplus'],
                                           self.root / 'invalid', '0' * 64, self.corpus, 1, 1)
        self.assertEqual(selected['status'], 'blocked')
        self.assertEqual(selected['selectedCount'], 0)

    def test_real_selector_ignores_inherited_corpus_override(self):
        hostile = self.root / 'foreign.json'
        hostile.write_text(json.dumps([task('foreign-task')]))
        with patch.dict(bench.os.environ, {'TUI_SIM_CORPUS': str(hostile)}):
            selected = self.selection()
        self.assertNotIn('foreign-task', selected['selectedIds'])

    def test_duplicate_task_ids_refuse_before_selection(self):
        self.corpus.write_text(json.dumps([task('same'), task('same')]))
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            bench.load_corpus(self.corpus)

    def test_run_requires_explicit_count_before_spawning(self):
        args = self.run_args()
        del args[-2:]
        with patch.object(bench.subprocess, 'run', side_effect=AssertionError('unexpected child')):
            self.assertEqual(self.invoke(args), 2)

    def test_dry_run_uses_real_selection_but_never_execution(self):
        with patch.object(bench, 'run_logged', side_effect=AssertionError('execution not allowed')):
            self.assertEqual(self.invoke(self.run_args('--dry-run')), 0)
        receipt = json.loads(next((self.root / 'runs').glob('*/receipt.json')).read_text())
        row = receipt['suites'][0]
        self.assertEqual(row['status'], 'dry-run')
        self.assertFalse(row['executionAttempted'])
        self.assertEqual(row['executionCommand'][-3:], ['--', '--model', 'test-model'])
        self.assertIn('test-backend', row['executionCommand'])

    def test_all_refuses_execution_without_explicit_partial_but_keeps_every_suite(self):
        args = self.run_args()
        args[1] = 'all'
        with patch.object(bench, 'run_logged', side_effect=AssertionError('execution not allowed')):
            self.assertEqual(self.invoke(args), 2)
        receipt = json.loads(next((self.root / 'runs').glob('*/receipt.json')).read_text())
        self.assertEqual(len(receipt['suites']), 20)
        self.assertEqual(next(r for r in receipt['suites'] if r['suite'] == 'appworld')['status'], 'blocked')
        self.assertEqual(next(r for r in receipt['suites'] if r['suite'] == 'evalplus-humanevalplus')['status'], 'not-run')

    def test_explicit_partial_launches_existing_cycle_and_cannot_turn_empty_results_into_pass(self):
        args = self.run_args('--allow-partial')
        args[1] = 'all'
        with patch.object(bench, 'run_logged', return_value=0) as launch:
            self.assertEqual(self.invoke(args), 2)
        self.assertEqual(launch.call_count, 2)
        for call in launch.call_args_list:
            self.assertTrue(call.args[0][1].endswith('run-cycle.mjs'))
        receipt = json.loads(next((self.root / 'runs').glob('*/receipt.json')).read_text())
        self.assertEqual(len(receipt['suites']), 20)
        self.assertFalse(any(r['status'] == 'graded' for r in receipt['suites']))

    def test_altered_selection_refuses_before_execution(self):
        selected = self.selection()
        Path(selected['selectionPath']).write_text('[]')
        args = bench.parser().parse_args(self.run_args())
        with patch.object(bench, 'run_logged', side_effect=AssertionError('execution not allowed')):
            with self.assertRaisesRegex(ValueError, 'changed'):
                bench.execute_selection(selected, args, self.root / 'selected')

    def test_execution_requires_actual_evaluator_not_only_successful_process_exit(self):
        selected = self.selection()
        args = bench.parser().parse_args(self.run_args())
        def fake_launch(argv, log, **kwargs):
            if argv[1].endswith('run-cycle.mjs'):
                destination = Path(kwargs['env']['TUI_SIM_RUN_DIR']) / '.private/result.json'
                bench.write_json(destination, {'results': [{'id': selected['selectedIds'][0],
                    'campaign': {'executed': True, 'evaluator_ran': False},
                    'oracle': {'required': True, 'pass': True}}]})
            else:
                log.write_text('[]\n')
            return 0
        with patch.object(bench, 'run_logged', side_effect=fake_launch):
            bench.execute_selection(selected, args, self.root / 'selected')
        self.assertEqual(selected['executedCount'], 1)
        self.assertEqual(selected['evaluatedCount'], 0)
        self.assertEqual(selected['status'], 'incomplete')

    def test_report_does_not_regrade_or_launch_a_process(self):
        path = self.root / 'receipt.json'
        bench.write_json(path, {'suites': [], 'status': 'incomplete'})
        with patch.object(bench.subprocess, 'run', side_effect=AssertionError('unexpected process')):
            self.assertEqual(self.invoke(['report', str(path)]), 0)

    def test_execution_pins_private_workspace_and_drops_inherited_fixture_controls(self):
        selected = self.selection()
        args = bench.parser().parse_args(self.run_args())
        inherited = {'TUI_SIM_WORKSPACE_DIR': '/foreign-workspace',
                     'TUI_SIM_OUTPUT_ROOT': '/foreign-output', 'OMEGA_BIN': '/foreign-omega',
                     'TUI_SIM_FIXTURE_PLAN_ONLY': '1', 'TUI_SIM_RESULT_BASENAME': 'foreign.json'}
        with patch.dict(bench.os.environ, inherited), patch.object(bench, 'run_logged', return_value=0) as launch:
            bench.execute_selection(selected, args, self.root / 'selected')
        env = launch.call_args.kwargs['env']
        workspace = self.root / 'selected/workspaces'
        output = self.root / 'selected/artifacts'
        self.assertEqual(env['TUI_SIM_WORKSPACE_DIR'], str(workspace))
        self.assertEqual(env['TUI_SIM_OUTPUT_ROOT'], str(output))
        self.assertEqual(selected['workspaceDirectory'], str(workspace))
        self.assertEqual(workspace.stat().st_mode & 0o777, 0o700)
        self.assertEqual(output.stat().st_mode & 0o777, 0o700)
        self.assertEqual(env['OMEGA_BIN'], str(self.cli))
        self.assertEqual(selected['omegaEntrypointSha256'], bench.digest(self.cli.read_bytes()))
        self.assertIn('OMEGA_BIN', selected['droppedInheritedControls'])
        for key in ['TUI_SIM_FIXTURE_PLAN_ONLY', 'TUI_SIM_RESULT_BASENAME']:
            self.assertNotIn(key, env)
            self.assertIn(key, selected['droppedInheritedControls'])

    def test_missing_compiled_cli_blocks_run_but_not_dry_run(self):
        self.cli.unlink()
        with patch.object(bench, 'run_logged', side_effect=AssertionError('execution not allowed')):
            self.assertEqual(self.invoke(self.run_args()), 2)
            self.assertEqual(self.invoke(self.run_args('--dry-run')), 0)

    def test_release_gate_environment_cannot_turn_wrapper_into_promotion_run(self):
        with patch.dict(bench.os.environ, {'TUI_SIM_TERMINAL_BENCH_RELEASE_GATE': '1'}), \
             patch.object(bench, 'run_logged', side_effect=AssertionError('execution not allowed')):
            self.assertEqual(self.invoke(self.run_args()), 2)

    def test_production_result_layout_and_real_reporter_keep_a_failed_score(self):
        selected = self.selection()
        args = bench.parser().parse_args(self.run_args())
        real_logged = bench.run_logged
        def fake_cycle_only(argv, log, **kwargs):
            if not argv[1].endswith('run-cycle.mjs'):
                return real_logged(argv, log, **kwargs)
            run_directory = Path(kwargs['env']['TUI_SIM_RUN_DIR'])
            self.assertEqual(run_directory.name, 'runs')
            bench.write_json(run_directory / '.private/result.json', {'results': [{
                'id': selected['selectedIds'][0], 'family': 'evalplus',
                'campaign': {'executed': True, 'evaluator_ran': True},
                'summary': {'settled': True, 'taskOk': False},
                'oracle': {'required': True, 'pass': False, 'evidence': {'evaluated': True}}}]})
            return 0
        with patch.object(bench, 'run_logged', side_effect=fake_cycle_only):
            bench.execute_selection(selected, args, self.root / 'selected')
        self.assertEqual(selected['status'], 'graded')
        self.assertEqual(selected['evaluatedCount'], 1)
        report = json.loads(Path(selected['reportPath']).read_text())
        self.assertEqual(report[0]['graded'], 1)
        self.assertEqual(report[0]['oraclePass'], 0)
        self.assertEqual(report[0]['provenance']['class'], 'OFFICIAL')

    def test_aborted_readiness_surfaces_cycle_reason(self):
        selected = self.selection()
        args = bench.parser().parse_args(self.run_args())
        def fake_aborted_cycle(argv, log, **kwargs):
            cycle_dir = Path(kwargs['env']['TUI_SIM_RUN_DIR'])
            bench.write_json(cycle_dir / 'cycle.json', {
                'status': 'aborted-readiness',
                'readiness': {
                    'canRunLiveBatch': False,
                    'nextAction': 'Run provider-doctor before live batch',
                },
            })
            return 1
        with patch.object(bench, 'run_logged', side_effect=fake_aborted_cycle):
            bench.execute_selection(selected, args, self.root / 'selected')
        self.assertEqual(selected['status'], 'incomplete')
        self.assertEqual(selected['executionExitCode'], 1)
        self.assertIn('readiness preflight', selected['reason'])
        self.assertIn('Run provider-doctor before live batch', selected['reason'])



    def test_ordinary_bench_passes_preflight_runs_dir_and_model(self):
        selected = self.selection()
        args = bench.parser().parse_args(self.run_args())
        captured_env = {}

        def capture_env(argv, log, **kwargs):
            captured_env.update(kwargs['env'])
            return 1

        clean_env = {k: v for k, v in bench.os.environ.items()
                     if k not in {'TUI_SIM_PREFLIGHT_RUNS_DIR', 'TUI_SIM_RUNS_DIR', 'TUI_SIM_OUTPUT_ROOT'}}
        with patch.dict(bench.os.environ, clean_env, clear=True),              patch.object(bench, 'run_logged', side_effect=capture_env):
            bench.execute_selection(selected, args, self.root / 'selected')
        self.assertEqual(
            captured_env.get('TUI_SIM_PREFLIGHT_RUNS_DIR'),
            str(bench.ROOT / '.omega/experiments/tui-real-simulation/runs'),
        )
        self.assertEqual(captured_env.get('TUI_SIM_RUNS_DIR'), str(self.root / 'selected'))
        self.assertEqual(captured_env.get('TUI_SIM_MODEL'), args.model)
        self.assertEqual(captured_env.get('TUI_SIM_REQUIRED_MODEL'), args.model)
        self.assertEqual(captured_env.get('TUI_SIM_ORDINARY_BENCH'), '1')


if __name__ == '__main__':
    unittest.main()
