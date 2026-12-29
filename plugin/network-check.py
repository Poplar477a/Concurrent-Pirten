"""DNS, TCP and verified TLS diagnostics without credentials or model requests."""
import json
import os
import re
import subprocess
import sys
import uuid

PROBE = r"""
import json, socket, ssl, sys
host = sys.argv[1]
row = dict(checked=True, host=host, dns=False, tcp=False, tls=False, ok=False, code='DNS_CHECK')
print(json.dumps(row), flush=True)
try:
    addresses = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    if not addresses: raise OSError()
    row.update(dns=True, code='TCP_CHECK')
    print(json.dumps(row), flush=True)
    connection = None
    for family, kind, protocol, _, address in addresses[:4]:
        candidate = socket.socket(family, kind, protocol)
        candidate.settimeout(3)
        try:
            candidate.connect(address)
            connection = candidate
            break
        except OSError:
            candidate.close()
    if connection is None: raise OSError()
    row.update(tcp=True, code='TLS_CHECK')
    print(json.dumps(row), flush=True)
    with connection:
        with ssl.create_default_context().wrap_socket(connection, server_hostname=host):
            row.update(tls=True, ok=True)
except (OSError, ValueError):
    pass
row['code'] = 'READY' if row['ok'] else 'TLS_FAILED' if row['tcp'] else 'TCP_FAILED' if row['dns'] else 'DNS_FAILED'
print(json.dumps(row))
"""


def diagnose(provider, image=None):
    hosts = {'free': 'free.pirten.com', 'ws': 'api.pirten.com'}
    if provider not in hosts or image is not None and not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
        raise ValueError('NETWORK_SCOPE')
    host = hosts[provider]
    name = 'pirten-network-' + uuid.uuid4().hex if image else None
    env = {key: value for key, value in os.environ.items() if key in
           ('PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'DOCKER_HOST',
            'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH')}
    if image:
        args = ['docker', 'run', '--rm', '--pull=never', '--name', name, '--network=bridge',
                '--cap-drop=ALL', '--security-opt=no-new-privileges', '--entrypoint=python3', image]
    else:
        args = [sys.executable]
    row = dict(checked=True, host=host, dns=False, tcp=False, tls=False, ok=False, code='PROBE_FAILED')
    try:
        result = subprocess.run([*args, '-I', '-B', '-c', PROBE, host], env=env,
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=18)
        value = json.loads(result.stdout.splitlines()[-1])
        if (result.returncode == 0 and isinstance(value, dict) and set(value) == set(row)
                and value['host'] == host and value['checked'] is True
                and all(type(value[k]) is bool for k in ('dns', 'tcp', 'tls', 'ok'))
                and value['code'] in ('READY', 'DNS_FAILED', 'TCP_FAILED', 'TLS_FAILED')
                and value['ok'] == (value['dns'] and value['tcp'] and value['tls'])):
            row = value
    except subprocess.TimeoutExpired as error:
        row['code'] = 'PROBE_TIMEOUT'
        try:
            progress=json.loads((error.stdout or b'').splitlines()[-1])
            if (progress.get('host')==host and progress.get('code') in ('DNS_CHECK','TCP_CHECK','TLS_CHECK')
                    and all(type(progress.get(k)) is bool for k in ('dns','tcp','tls'))):
                row.update({k:progress[k] for k in ('dns','tcp','tls')})
                row['code']=progress['code'].replace('_CHECK','_TIMEOUT')
        except (ValueError,IndexError,AttributeError):pass
    except (OSError, ValueError, TypeError, IndexError):
        pass
    finally:
        if name:
            try:
                subprocess.run(['docker', 'rm', '--force', name], env=env,
                               stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                pass
    return {**row, 'scope': 'docker-bridge' if image else 'host',
            'modelRequest': False, 'authenticated': False}


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--provider', choices=('free', 'ws'), default='free')
    parser.add_argument('--image', help='Pinned Docker image ID, otherwise check the host')
    options = parser.parse_args()
    result = diagnose(options.provider, options.image)
    print(json.dumps(result))
    sys.exit(0 if result['ok'] else 2)
