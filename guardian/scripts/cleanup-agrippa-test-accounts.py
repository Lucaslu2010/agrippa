#!/usr/bin/env python3
"""Remove only exact disposable accounts recorded by Agrippa acceptance tests.

Defaults to a dry run. This is an operator-only SSH utility, not a public API.
Registry files contain public account identifiers, never passwords or tokens.
"""
import argparse
import json
from pathlib import Path
import re
import shlex
import subprocess
import uuid


REMOTE = r'''
import json, sqlite3, sys
accounts = json.load(sys.stdin)
connection = sqlite3.connect('/var/lib/agrippa/agrippa.sqlite3', timeout=15)
connection.execute('PRAGMA foreign_keys=ON')
matched = 0
deleted = 0
with connection:
    for account in accounts:
        params = (account['account_id'], account['username'])
        row = connection.execute(
            'SELECT id FROM accounts WHERE id=? AND username=?', params).fetchone()
        if row:
            matched += 1
            if sys.argv[1] == 'apply':
                deleted += connection.execute(
                    'DELETE FROM accounts WHERE id=? AND username=?', params).rowcount
connection.close()
print(json.dumps({'recorded_accounts': len(accounts), 'matched': matched,
                  'deleted': deleted, 'dry_run': sys.argv[1] != 'apply'}))
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--registry', required=True)
    parser.add_argument('--ssh-host', required=True)
    parser.add_argument('--ssh-port', type=int, default=22)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    registry = json.loads(Path(args.registry).read_text())
    accounts = registry.get('created_accounts', [])
    if not accounts or len(accounts) > 10:
        raise ValueError('Registry must contain 1–10 successfully created test accounts')
    for account in accounts:
        if not re.fullmatch(r'agrippa_(test|other|web)_[0-9a-f]{10}', account['username']):
            raise ValueError('Refusing non-test account username')
        if str(uuid.UUID(account['account_id'])) != account['account_id']:
            raise ValueError('Refusing noncanonical account ID')
    command = 'runuser -u agrippa -- python3 -I -c ' + shlex.quote(REMOTE)
    command += ' ' + ('apply' if args.apply else 'dry-run')
    result = subprocess.run(
        ['ssh', '-p', str(args.ssh_port), '-o', 'BatchMode=yes',
         '-o', 'ConnectTimeout=10', args.ssh_host, command],
        input=json.dumps(accounts), text=True, capture_output=True, timeout=30,
        check=True)
    report = json.loads(result.stdout)
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
