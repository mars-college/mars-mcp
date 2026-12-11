#!/usr/bin/env python3
"""Generate a Mars MCP agent key, enroll it, or mint an MCP bearer."""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import getpass
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import warnings

from mars import ClientError, NoRedirect, base_url


NAME = re.compile(r'[a-zA-Z0-9_-]{1,80}')
BEARER = re.compile(r'[A-Za-z0-9._~+/-]+=*')
# DER SubjectPublicKeyInfo for Ed25519, immediately followed by the raw 32-byte key.
ED25519_SPKI = bytes.fromhex('302a300506032b6570032100')
MAX_RESPONSE = 16 * 1024


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # Even an accidental paste as a positional argument must not be echoed.
        self.exit(2, f'{self.prog}: Invalid arguments. See --help.\n')


def origin(value):
    if not re.fullmatch(r'[!-~]+', value) or any(c in value for c in '\\|%?#'):
        raise ClientError('Use an ASCII origin without credentials, a path, query or fragment.')
    try:
        base = base_url(value)
        parts = urllib.parse.urlsplit(base)
        if ':' in parts.hostname:
            host = ipaddress.IPv6Address(parts.hostname).compressed
            port = f':{parts.port}' if parts.port is not None else ''
            base = f'{parts.scheme}://[{host}]{port}'
        elif not re.fullmatch(r'[a-z0-9.-]+', parts.hostname):
            raise ValueError()
        return base
    except (argparse.ArgumentTypeError, ValueError):
        raise ClientError('Use an HTTPS origin, or HTTP on localhost or a loopback address.') from None


def b64url(raw):
    return base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')


def is_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', value):
        return False
    return b64url(base64.urlsafe_b64decode(value + '=')) == value


def openssl(*args, fds=()):
    try:
        return subprocess.run(
            ['openssl', *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, pass_fds=fds, timeout=15, check=True,
        ).stdout
    except FileNotFoundError:
        raise ClientError('Install OpenSSL 3 and put openssl on PATH.') from None
    except subprocess.SubprocessError:
        raise ClientError('OpenSSL failed. Use OpenSSL 3 and a key created by keygen.') from None


def keygen(path):
    pem = openssl('genpkey', '-algorithm', 'ED25519')
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise ClientError('Key already exists. Choose another path.') from None
    with os.fdopen(fd, 'wb') as key:
        os.fchmod(key.fileno(), 0o600)
        key.write(pem)


def open_key(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid():
            raise ClientError('Use a regular key file you own with mode 0600.')
        return os.fdopen(fd, 'rb')
    except BaseException:
        os.close(fd)
        raise


def public_key(key_fd):
    der = openssl('pkey', '-in', f'/dev/fd/{key_fd}', '-passin', 'pass:',
                  '-pubout', '-outform', 'DER', fds=(key_fd,))
    if not der.startswith(ED25519_SPKI) or len(der) != len(ED25519_SPKI) + 32:
        raise ClientError('Use an Ed25519 key created by keygen.')
    return b64url(der[len(ED25519_SPKI):])


def sign(key, statement):
    # OpenSSL's one-shot Ed25519 operation needs a seekable message, not a pipe.
    with tempfile.TemporaryFile() as message:
        message.write(statement.encode('utf-8'))
        message.flush()
        message.seek(0)
        key.seek(0)
        key_fd, message_fd = key.fileno(), message.fileno()
        signature = openssl('pkeyutl', '-sign', '-rawin', '-inkey', f'/dev/fd/{key_fd}',
                            '-passin', 'pass:', '-in', f'/dev/fd/{message_fd}',
                            fds=(key_fd, message_fd))
    if len(signature) != 64:
        raise ClientError('Use an Ed25519 key created by keygen.')
    return b64url(signature)


def enrollment_code():
    try:
        if sys.stdin.isatty():
            with warnings.catch_warnings():
                warnings.simplefilter('error', getpass.GetPassWarning)
                code = getpass.getpass('Enrollment code: ')
        else:
            code = sys.stdin.readline(46).rstrip('\r\n')
    except getpass.GetPassWarning:
        raise ClientError('Cannot mask input. Supply the enrollment code on stdin.') from None
    except (EOFError, UnicodeError):
        raise ClientError('Missing or invalid enrollment code.') from None
    if not is_id(code):
        raise ClientError('Missing or invalid enrollment code.')
    return code


def post(base, action, body, status):
    request = urllib.request.Request(
        f'{base}/agents/{action}', data=json.dumps(body).encode('utf-8'), method='POST',
        headers={'Accept': 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'mars-agent-helper/1'},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=30) as response:
            if response.status != status:
                raise ClientError(f'Unexpected server response (HTTP {response.status}).')
            raw = response.read(MAX_RESPONSE + 1)
            if len(raw) > MAX_RESPONSE:
                raise ClientError('Server response is too large.')
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ClientError('Invalid server response.')
            return payload
    except urllib.error.HTTPError as exc:
        exc.close()
        if 300 <= exc.code < 400:
            raise ClientError('Redirect refused. Use the server’s final origin.') from None
        raise ClientError(f'Server refused {action} (HTTP {exc.code}).') from None
    except (OSError, http.client.HTTPException, ValueError):
        raise ClientError('Server request failed or returned invalid JSON. Check the origin and connection.') from None


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def enroll(base, key, name):
    pub = public_key(key.fileno())
    code = enrollment_code()
    now = timestamp()
    proof = sign(key, f'mars-agent-enroll|v1|{base}|{code}|{pub}|{name}|{now}')
    payload = post(base, 'enroll', {
        'code': code, 'publicKey': pub, 'name': name, 'timestamp': now, 'signature': proof,
    }, 201)
    agent_id, subject = payload.get('agentId'), payload.get('subject')
    if (not is_id(agent_id) or agent_id == code or not isinstance(subject, str)
            or not re.fullmatch(rf'agent:{re.escape(name)}@[0-9]+', subject)):
        raise ClientError('Invalid enrollment response.')
    print(json.dumps({'agentId': agent_id, 'subject': subject}))


def token(base, key, agent_id):
    now = timestamp()
    proof = sign(key, f'mars-agent-token|v1|{base}|{agent_id}|mcp|{now}')
    payload = post(base, 'token', {
        'agentId': agent_id, 'audience': 'mcp', 'timestamp': now, 'signature': proof,
    }, 200)
    bearer = payload.get('access_token')
    if payload.get('token_type') != 'Bearer' or not isinstance(bearer, str) or not BEARER.fullmatch(bearer):
        raise ClientError('Invalid token response.')
    print(bearer)


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--base-url', default=os.environ.get('MARS_MCP_URL', 'http://localhost:4400'))
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('keygen', help='Generate an Ed25519 private key').add_argument('--key', type=Path, required=True)
    enroll_parser = commands.add_parser('enroll', help='Enroll a key using a one-time code')
    enroll_parser.add_argument('--key', type=Path, required=True)
    enroll_parser.add_argument('--name', required=True)
    token_parser = commands.add_parser('token', help='Print a short-lived MCP bearer to stdout')
    token_parser.add_argument('--key', type=Path, required=True)
    token_parser.add_argument('--agent-id', required=True)
    args = parser.parse_args()

    try:
        base = origin(args.base_url)
        if args.command == 'keygen':
            keygen(args.key)
            return 0
        if args.command == 'enroll' and not NAME.fullmatch(args.name):
            raise ClientError('Use 1–80 letters, digits, underscores or hyphens for --name.')
        if args.command == 'token' and not is_id(args.agent_id):
            raise ClientError('Use the agent ID returned by enroll.')
        with open_key(args.key) as key:
            if args.command == 'enroll':
                enroll(base, key, args.name)
            else:
                token(base, key, args.agent_id)
        return 0
    except ClientError as exc:
        print(f'mars-agent: {exc}', file=sys.stderr)
        return 1
    except (OSError, ValueError):
        print('mars-agent: Local I/O failed. Check the key path and permissions.', file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print('\nmars-agent: Cancelled.', file=sys.stderr)
        return 130


if __name__ == '__main__':
    sys.exit(main())
