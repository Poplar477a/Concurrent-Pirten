"""Unregister Pirten through Codex. Never edit the user's TOML or cache directly."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tomllib


MARKET = 'pirten-local'
PLUGIN = 'pirten@' + MARKET


def configuration():
    home = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex')
    path = home / 'config.toml'
    if not path.exists():
        return {}
    return tomllib.loads(path.read_text(encoding='utf-8-sig'))


def dedicated_market(config, market):
    if market.get('source_type') != 'local' or not market.get('source'):
        return False
    if any(key.endswith('@' + MARKET) and key != PLUGIN for key in config.get('plugins', {})):
        return False
    # The installer may be run from a new ZIP after an upgrade.
    root = Path(market['source'])
    if not root.is_absolute():
        return False
    manifest = root / '.agents/plugins/marketplace.json'
    try:
        data = json.loads(manifest.read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict) or data.get('name') != MARKET:
        return False
    plugins = data.get('plugins')
    return (isinstance(plugins, list) and len(plugins) == 1 and isinstance(plugins[0], dict)
            and plugins[0].get('name') == 'pirten'
            and plugins[0].get('source') == {'source': 'local', 'path': './plugins/pirten'})


def uninstall():
    codex = shutil.which('codex')
    if not codex:
        sys.exit('Codex CLI is required to uninstall Pirten.')
    # remove is idempotent and cleans the cache even after a partial installation.
    subprocess.run([codex, 'plugin', 'remove', PLUGIN], check=True)
    config = configuration()
    market = config.get('marketplaces', {}).get(MARKET)
    if market is None:
        return
    if not dedicated_market(config, market):
        print('Keeping shared or unverified marketplace pirten-local.', file=sys.stderr)
        return
    subprocess.run([codex, 'plugin', 'marketplace', 'remove', MARKET], check=True)


if __name__ == '__main__':
    try:
        uninstall()
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    except (OSError, ValueError) as error:
        sys.exit(f'Cannot complete Pirten removal ({type(error).__name__}).')
