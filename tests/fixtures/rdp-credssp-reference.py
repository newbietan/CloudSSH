"""Opt-in CredSSP v6 reference for the public WASM fixture. Pipes only, never a TCP service."""
import logging
import os
from pathlib import Path
import socket
import ssl
import struct
import sys
import tempfile
from importlib.metadata import version

logging.disable(logging.CRITICAL)  # The library's debug output can contain tokens.
import spnego
from spnego.tls import default_tls_context, get_certificate_public_key


def run():
    if version('pyspnego') != '0.12.4' or sys.argv[1:] not in (['1.2'], ['1.3']):
        return 1
    versions = {'1.2': ssl.TLSVersion.TLSv1_2, '1.3': ssl.TLSVersion.TLSv1_3}
    def no_network(event, _args):
        if event.startswith('socket.'):
            raise RuntimeError('network is not used by this fixture')
    sys.addaudithook(no_network)
    socket.gethostname = lambda: 'FIXTURE'
    socket.getfqdn = lambda *args: 'fixture.invalid'

    fixtures = Path(__file__).resolve().parent
    cert = fixtures / 'rdp-nla-test-cert.pem'
    tls = default_tls_context('accept')
    tls.context.minimum_version = tls.context.maximum_version = versions[sys.argv[1]]
    tls.context.load_cert_chain(cert, fixtures.parent / 'ssh/fixtures/id_rsa_2048_pkcs1.pem')
    tls.public_key = get_certificate_public_key(ssl.PEM_cert_to_DER_cert(cert.read_text()))
    with tempfile.TemporaryDirectory() as tmp:
        # pyspnego's fixed test-account backend, never populated from a client or real account.
        users = Path(tmp) / 'fixture-user'
        users.write_text(':tester:synthetic\n', encoding='ascii')
        os.environ['NTLM_USER_FILE'] = str(users)
        acceptor = spnego.server(hostname='fixture.invalid', service='TERMSRV', protocol='credssp',
                                 options=spnego.NegotiateOptions.use_negotiate, credssp_min_protocol=6,
                                 credssp_tls_context=tls)
        for _ in range(32):
            header = sys.stdin.buffer.read(4)
            if not header:
                return 1
            size, = struct.unpack('>I', header)
            if not 0 < size <= 16384:
                return 1
            data = sys.stdin.buffer.read(size)
            if len(data) != size:
                return 1
            output = acceptor.step(data) or b''
            stage = acceptor.get_extra_info('auth_stage')
            # The unmodified acceptor verifies both NTLM and the public key before this yield.
            result = 1 if stage == 'Public key exchange' else 2 if stage == 'Authentication failure' else 0
            if result == 1 and not (output and not acceptor.complete and acceptor.negotiated_protocol == 'ntlm'
                                    and acceptor.get_extra_info('protocol_version') == 6
                                    and acceptor.get_extra_info('ssl_object').version() == 'TLSv' + sys.argv[1]):
                return 1
            if len(output) > 65536:
                return 1
            sys.stdout.buffer.write(struct.pack('>BI', result, len(output)) + output)
            sys.stdout.buffer.flush()
            if result:
                return 0  # stop before reading/decrypting delegated credentials
    return 1


try:
    sys.exit(run())
except Exception:
    sys.exit(1)  # Never emit input, credential information or exception text.
