import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch

scripts = Path(__file__).resolve().parents[1]/'plugins/pirten/scripts'
sys.path.insert(0, str(scripts))
import pirten
spec = importlib.util.spec_from_file_location('network_check', scripts/'network-check.py')
network = importlib.util.module_from_spec(spec)
spec.loader.exec_module(network)


class Network(unittest.TestCase):
    def test_fixed_endpoints_and_no_credentials(self):
        for provider, host in (('free', 'free.pirten.com'), ('ws', 'api.pirten.com')):
            row = dict(checked=True, host=host, dns=True, tcp=True, tls=True, ok=True, code='READY')
            result = subprocess.CompletedProcess([], 0, json.dumps(row).encode(), b'')
            with patch.object(os, 'environ', {**os.environ, 'PIRTEN_API_KEY': 'placeholder'}), patch.object(network.subprocess, 'run', return_value=result) as run:
                observed = network.diagnose(provider)
            self.assertTrue(observed['ok'])
            self.assertFalse(observed['modelRequest'])
            self.assertFalse(observed['authenticated'])
            self.assertNotIn('PIRTEN_API_KEY', run.call_args.kwargs['env'])
            self.assertNotIn('placeholder', str(run.call_args))
            self.assertEqual(run.call_args.args[0][-1], host)

    def test_docker_network_matches_workers_and_timeout_cleans_own_name(self):
        with patch.object(network.subprocess, 'run', side_effect=[subprocess.TimeoutExpired([], 18), subprocess.CompletedProcess([], 0)]) as run:
            row = network.diagnose('ws', 'sha256:'+'a'*64)
        self.assertEqual(row['code'], 'PROBE_TIMEOUT')
        args = run.call_args_list[0].args[0]
        self.assertIn('--network=bridge', args)
        self.assertIn('--cap-drop=ALL', args)
        self.assertIn('--security-opt=no-new-privileges', args)
        name = args[args.index('--name')+1]
        self.assertEqual(run.call_args_list[1].args[0], ['docker', 'rm', '--force', name])

    def test_rejects_arbitrary_targets_and_unpinned_images(self):
        for provider, image in (('other', None), ('free', 'latest'), ('ws', 'sha256:bad')):
            with self.assertRaisesRegex(ValueError, 'NETWORK_SCOPE'), patch.object(network.subprocess, 'run') as run:
                network.diagnose(provider, image)
            run.assert_not_called()

    def test_offline_doctor_does_not_claim_network_readiness(self):
        cfg = dict(mode='docker', image='sha256:'+'b'*64, limit=32)
        options = b'--no-subagents --effort --sandbox --dangerously-bypass-hook-trust'
        diagnose = Mock(return_value=dict(checked=True, ok=False, code='DNS_FAILED'))
        with patch.object(pirten, 'local_engine'), patch.object(pirten, 'command', side_effect=[cfg['image'].encode(), options]), patch('runpy.run_path', return_value={'diagnose': diagnose}):
            report = pirten.doctor(cfg)
        self.assertFalse(report['network']['checked'])
        self.assertEqual(report['network']['code'], 'NOT_CHECKED')
        diagnose.assert_not_called()
        with patch.object(pirten, 'local_engine'), patch.object(pirten, 'command', side_effect=[cfg['image'].encode(), options]), patch('runpy.run_path', return_value={'diagnose': diagnose}):
            report = pirten.doctor(dict(cfg, _checkNetwork=True, webProvider='ws'))
        self.assertFalse(report['network']['ok'])
        diagnose.assert_called_once_with('ws', cfg['image'])

    def test_empty_probe_output_and_timeout_stage_are_reported(self):
        with patch.object(network.subprocess,'run',return_value=subprocess.CompletedProcess([],1,b'',b'private fixture')):
            self.assertEqual(network.diagnose('free')['code'],'PROBE_FAILED')
        progress=json.dumps(dict(host='api.pirten.com',code='DNS_CHECK',dns=False,tcp=False,tls=False)).encode()+b'\n'
        with patch.object(network.subprocess,'run',side_effect=subprocess.TimeoutExpired([],18,output=progress)):
            row=network.diagnose('ws')
        self.assertEqual(row['code'],'DNS_TIMEOUT')
        self.assertFalse(row['ok'])
