#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
out="$here/../src/worker/rdp-client/vendor"
commit=65bcca1913a28cbdd7eb913599f692bd2b707991
image=emscripten/emsdk@sha256:77638e6c215a65f25a704c0c831d5c2463a8c0468a58c6cb82489dbe621dfa05

# Only the disposable FreeRDP checkout is mounted into the container. No CloudSSH
# checkout, Cloudflare credentials, or Windows credentials are available there.
if [[ $# -eq 0 ]]; then
  temp_dir=$(mktemp -d "${TMPDIR:-/tmp}/cloudssh-rdp-build.XXXXXXXX")
  cleanup() {
    trap - EXIT
    rm -rf -- "$temp_dir"
  }
  trap cleanup EXIT
  source_dir="$temp_dir/FreeRDP"
  git clone --depth 1 --branch 3.33.1 --single-branch --no-tags \
    https://github.com/FreeRDP/FreeRDP.git "$source_dir"
  fresh=1
elif [[ $# -eq 2 && $1 == --reuse-source ]]; then
  source_dir=$(cd -- "$2" && pwd)
  fresh=0
else
  printf '%s\n' 'Usage: bash scripts/build-freerdp.sh [--reuse-source /path/to/disposable/FreeRDP]' >&2
  exit 2
fi
[[ $(git -C "$source_dir" rev-parse HEAD) == "$commit" ]]

# Linux bind mounts preserve Unix ownership: use the host builder for both
# fetch and compile so the host can read artifacts and remove the checkout.
mkdir -p -- "$source_dir/.cloudssh-build-home" "$source_dir/.cloudssh-build-tools"
run_sdk() {
  docker run --rm --user "$(id -u):$(id -g)" \
    -e HOME=/src/.cloudssh-build-home -e EM_CACHE=/src/.cloudssh-build-home/emscripten-cache \
    -e "CMAKE_BUILD_PARALLEL_LEVEL=${CMAKE_BUILD_PARALLEL_LEVEL:-4}" \
    --mount "type=bind,source=$source_dir,target=/src" -w /src "$image" "$@"
}

# Independently verify the actual leaf certificate after TLS and before CredSSP.
# The browser checks the saved pin or waits for explicit first-use / replacement trust.
python3 - "$source_dir/libfreerdp/crypto/tls.c" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
old = '''\tif (is_accepted_fingerprint(cert, settings->CertificateAcceptedFingerprints))
\t{
\t\tverification_status = 1;
\t\tgoto end;
\t}'''
new = '''\tif (settings->CertificateAcceptedFingerprints)
\t{
\t\tverification_status =
\t\t    is_accepted_fingerprint(cert, settings->CertificateAcceptedFingerprints) ? 1 : -1;
\t\tgoto end;
\t}'''
# Also move the previous accepted-key check after the pin decision.
accepted = '''\t/* Check, if we already accepted this key. */
\tif (is_accepted(tls, cert))
\t{
\t\tverification_status = 1;
\t\tgoto end;
\t}

'''
browser = '''#ifdef __EMSCRIPTEN__
	// TLS runs on the RDP pthread. Never wait for UI on the browser thread.
	verification_status = -1;
	if (!emscripten_is_main_browser_thread())
	{
		char* fingerprint = freerdp_certificate_get_fingerprint_by_hash_ex(cert, "sha256", FALSE);
		if (fingerprint)
		{
			int decision = MAIN_THREAD_EM_ASM_INT({
				return Module["onWindowsCertificate"]?.(UTF8ToString($0)) ?? -1;
			}, fingerprint);
			free(fingerprint);
			for (unsigned int i = 0; decision == 0 && i < 900; ++i)
			{
				if (freerdp_shall_disconnect_context(context))
					break;
				Sleep(100);
				decision = MAIN_THREAD_EM_ASM_INT({
					return Module["onWindowsCertificate"]?.(null) ?? -1;
				});
			}
			if (decision == 1)
				verification_status = 1;
		}
	}
	goto end;
#endif
'''
includes = '''#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/threading.h>
#include <winpr/synch.h>
#endif
'''
if browser in text and includes in text:
    sys.exit(0)
needle = accepted + old
strict = new + '\n\n' + accepted.rstrip('\n')
if text.count(needle) == 1:
    text = text.replace(needle, strict)
if text.count(strict) != 1 or text.count('#include <freerdp/config.h>\n') != 1:
    sys.exit('FreeRDP certificate patch did not match the pinned source')
p.write_text(text.replace('#include <freerdp/config.h>\n', '#include <freerdp/config.h>\n' + includes).replace(strict, browser + '\n' + strict))
PY

# Keep Windows credentials out of process arguments and SDL's modal event loop.
# Only the browser-specific client reads the one-shot JS value; NLA and TLS
# continue to run in FreeRDP as usual.
python3 - "$source_dir/client/SDL/SDL3/sdl_freerdp.cpp" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
bridge = '''#ifdef __EMSCRIPTEN__
#include <emscripten.h>
EM_JS(int, cloudssh_take_password, (char* buffer, int capacity), {
    const password = Module["takeWindowsPassword"]?.();
    if (typeof password !== "string" || lengthBytesUTF8(password) >= capacity)
        return 0;
    stringToUTF8(password, buffer, capacity);
    return 1;
});
#endif

'''
load = '''#ifdef __EMSCRIPTEN__
	char browserPassword[1025] = {};
	const bool copied = cloudssh_take_password(browserPassword, sizeof(browserPassword)) &&
	                    browserPassword[0] &&
	                    freerdp_settings_set_string(settings, FreeRDP_Password, browserPassword);
	auto* volatile secret = browserPassword;
	for (size_t i = 0; i < sizeof(browserPassword); ++i)
		static_cast<volatile char*>(secret)[i] = 0;
	if (!copied)
		return -1;
#endif

'''
if bridge in text and load in text:
    sys.exit(0)
main = 'int main(int argc, char* argv[])\n'
hint = '\tif (!SDL_SetHint(SDL_HINT_ALLOW_ALT_TAB_WHILE_GRABBED, "0"))'
if text.count(main) != 1 or text.count(hint) != 1:
    sys.exit('FreeRDP browser credentials patch did not match the pinned source')
p.write_text(text.replace(main, bridge + main).replace(hint, load + hint))
PY
python3 - "$source_dir/client/SDL/SDL3/dialogs/sdl_dialogs.cpp" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
needle = '''rdp_auth_reason reason)
{
	SDL_Event event = {};'''
patched = '''rdp_auth_reason reason)
{
#ifdef __EMSCRIPTEN__
	// The website supplies this once before starting. Never enter the native
	// dialog or loop and prompt again on the browser main thread.
	return reason == AUTH_NLA && username && *username && password && *password;
#endif
	SDL_Event event = {};'''
if patched not in text:
    if text.count(needle) != 1:
        sys.exit('FreeRDP browser auth-dialog patch did not match the pinned source')
    p.write_text(text.replace(needle, patched))
PY
python3 - "$source_dir/client/SDL/SDL3/sdl_freerdp.cpp" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
run = '[[nodiscard]] static int sdl_run(SdlContext* sdl)\n{'
callback = '''#ifdef __EMSCRIPTEN__
#include <emscripten.h>
EM_JS(void, cloudssh_first_frame, (), { Module["onWindowsFirstFrame"]?.(); });
#endif

'''
state = '''
#ifdef __EMSCRIPTEN__
	bool reportedBrowserFrame = false;
#endif'''
draw = '\t\t\t\t\t\t\t\tthrow ErrorMsg{ -1, windowEvent.type, "sdl->drawToWindows" };'
notify = '''
#ifdef __EMSCRIPTEN__
							if (!reportedBrowserFrame && !rectangles.empty())
							{
								reportedBrowserFrame = true;
								cloudssh_first_frame();
							}
#endif'''
if callback not in text:
    if text.count(run) != 1 or text.count(draw) != 1:
        sys.exit('FreeRDP first-frame patch did not match the pinned source')
    p.write_text(text.replace(run, callback + run + state).replace(draw, draw + notify))
PY

# Report negotiated MS-RDPEDISP capability, not just a local canvas resize. SDL's
# Emscripten backend samples the external canvas CSS size on window resize; use CSS
# pixels for the remote monitor rather than multiplying full-screen by Retina DPR.
python3 - "$source_dir/client/SDL/SDL3" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
def patch(file, before, after):
    path = root / file
    text = path.read_text()
    if after in text: return
    if text.count(before) != 1: sys.exit('FreeRDP display patch mismatch: ' + file)
    path.write_text(text.replace(before, after))
patch('sdl_window.cpp', '\tflags |= SDL_WINDOW_HIGH_PIXEL_DENSITY;', '#ifndef __EMSCRIPTEN__\n\tflags |= SDL_WINDOW_HIGH_PIXEL_DENSITY;\n#endif')
patch('sdl_disp.cpp', '#include "sdl_disp.hpp"', '#include "sdl_disp.hpp"\n#ifdef __EMSCRIPTEN__\n#include <emscripten.h>\n#endif')
patch('sdl_disp.cpp', '\t_activated = true;', '\t_activated = true;\n#ifdef __EMSCRIPTEN__\n\tMAIN_THREAD_EM_ASM({ Module["onWindowsDisplayControl"]?.(); });\n#endif')
PY

# Snapshot the local state machine only on its actual activation timeout, before the
# existing error/teardown. No per-PDU logging, protocol change or timeout extension.
python3 - "$source_dir/libfreerdp/core/connection.c" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
include = '#include <freerdp/config.h>\n'
headers = '#ifdef __EMSCRIPTEN__\n#include <emscripten.h>\n#endif\n'
anchor = '\tWLog_ERR(TAG, "Timeout waiting for activation");\n\tfreerdp_set_last_error_if_not(rdp->context, FREERDP_ERROR_CONNECT_ACTIVATION_TIMEOUT);'
snapshot = '''#ifdef __EMSCRIPTEN__
	const char* nlaState = nullptr;
	if ((rdp_get_state(rdp) == CONNECTION_STATE_NLA) && rdp->nla)
		nlaState = nla_get_state_str(nla_get_state(rdp->nla));
	MAIN_THREAD_EM_ASM({
		Module["onWindowsActivationTimeout"]?.(UTF8ToString($0), $1 ? UTF8ToString($1) : null);
	}, rdp_get_state_string(rdp), nlaState);
#endif
'''
if include + headers not in text or snapshot + anchor not in text:
    if text.count(include) != 1 or text.count(anchor) != 1 or headers in text or snapshot in text:
        sys.exit('FreeRDP activation timeout hook mismatch')
    p.write_text(text.replace(include, include + headers).replace(anchor, snapshot + anchor))
PY

# One atomic word per WASM instance, updated only on local state transitions. The UI
# can read it at a browser deadline or close, even after native disconnect freed rdp/nla.
python3 - "$source_dir/libfreerdp/core" "$here/../src/worker/rdp-client/desktop.rdp-text" <<'PY'
from pathlib import Path
import re, sys
root = Path(sys.argv[1]); ui = Path(sys.argv[2]).read_text()
# Fail the manual build on reordered or explicitly renumbered native enums. A shifted
# ordinal must never turn an authentication wait into a misleading graphics diagnosis.
for header, enum, table in ((root.parents[1] / 'include/freerdp/types.h', 'CONNECTION_STATE', 'connectionById'),
                            (root / 'nla.h', 'NLA_STATE', 'nlaById')):
    fields = re.search(r'typedef enum\s*\{([^{}]*)\}\s*' + enum + r'\s*;', header.read_text())
    labels = re.search(r'const ' + table + r' = `([^`]+)`\.split', ui)
    if not fields or not labels or [s.strip() for s in fields[1].split(',') if s.strip()] != [
            enum + '_' + name for name in labels[1].split()]:
        sys.exit('FreeRDP diagnostic state table mismatch: ' + enum)
def patch(file, before, after):
    p = root / file; text = p.read_text()
    if after in text: return
    if text.count(before) != 1: sys.exit('FreeRDP startup state patch mismatch: ' + file)
    p.write_text(text.replace(before, after))
patch('connection.h', 'enum CLIENT_CONNECTION_STATE', '''#ifdef __EMSCRIPTEN__
FREERDP_LOCAL void cloudssh_remember_rdp_state(const rdpRdp* rdp);
#endif

enum CLIENT_CONNECTION_STATE''')
entry = 'BOOL rdp_client_transition_to_state(rdpRdp* rdp, CONNECTION_STATE state)\n{'
patch('connection.c', entry, '''#ifdef __EMSCRIPTEN__
#include <winpr/interlocked.h>
static volatile LONG cloudssh_last_state = 0;
EMSCRIPTEN_KEEPALIVE int cloudssh_read_rdp_state(void)
{
    return InterlockedCompareExchange(&cloudssh_last_state, 0, 0);
}
void cloudssh_remember_rdp_state(const rdpRdp* rdp)
{
    const CONNECTION_STATE state = rdp_get_state(rdp);
    // INITIAL is also the disconnect/reset transition; it must not erase the diagnosis.
    if ((state <= CONNECTION_STATE_INITIAL) || (state > CONNECTION_STATE_ACTIVE))
        return;
    LONG progress = (LONG)state << 8;
    if ((state == CONNECTION_STATE_NLA) && rdp->nla)
    {
        const NLA_STATE sub = nla_get_state(rdp->nla);
        if ((sub >= NLA_STATE_INITIAL) && (sub <= NLA_STATE_FINAL))
            progress |= (LONG)sub + 1;
    }
    (void)InterlockedExchange(&cloudssh_last_state, progress);
}
#endif

''' + entry)
transition = '\tif (!rdp_set_state(rdp, state))\n\t\treturn FALSE;\n\n\tswitch (state)'
patch('connection.c', transition, transition.replace('\n\n\tswitch', '\n#ifdef __EMSCRIPTEN__\n\tcloudssh_remember_rdp_state(rdp);\n#endif\n\n\tswitch'))
patch('nla.c', '#include "credssp_auth.h"', '#include "credssp_auth.h"\n#ifdef __EMSCRIPTEN__\n#include "connection.h"\n#endif')
patch('nla.c', '\tnla->state = state;\n\treturn TRUE;', '''\tnla->state = state;
#ifdef __EMSCRIPTEN__
    rdpRdp* rdp = nla->rdpcontext ? nla->rdpcontext->rdp : nullptr;
    if (rdp && (rdp->nla == nla) && (rdp_get_state(rdp) == CONNECTION_STATE_NLA))
        cloudssh_remember_rdp_state(rdp);
#endif
\treturn TRUE;''')
PY

# MS-NLMP §3.3.2: the last two fields of temp are ServerName (the AV list, including
# MsvAvEOL) and Z(4). WinPR reserves extra working space for that list; never use
# its allocation capacity as the signed/transmitted length. Do not alter the verifier.
python3 - "$source_dir/winpr/libwinpr/sspi/NTLM/ntlm_av_pairs.c" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
anchor = '\t\tZeroMemory(AvEOL, sizeof(struct NTLM_AV_PAIR_IMPL));'
replacement = anchor + '''
#ifdef __EMSCRIPTEN__
        if (!context->server)
        {
            const ULONG used = ntlm_av_pair_list_length(AuthenticateTargetInfo, cbAuthenticateTargetInfo);
            if (!used || used > cbAuthenticateTargetInfo || cbAuthenticateTargetInfo - used < 4)
                goto fail;
            ZeroMemory((BYTE*)AuthenticateTargetInfo + used, cbAuthenticateTargetInfo - used);
            context->AuthenticateTargetInfo.cbBuffer = used + 4;
        }
#endif'''
if replacement not in text:
    if text.count(anchor) != 1: sys.exit('FreeRDP NTLMv2 client AV list patch mismatch')
    p.write_text(text.replace(anchor, replacement))
PY

# Bracket just the client's pubKeyAuth write and decoded reply. Cross the pthread boundary
# with fixed integers only; observe the existing write result, never flush/retry it ourselves.
python3 - "$source_dir/libfreerdp/core/nla.c" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
def patch(before, after):
    global text
    if after in text: return
    if text.count(before) != 1: sys.exit('FreeRDP binding observation hook mismatch')
    text = text.replace(before, after)
patch('#include <freerdp/config.h>', '#include <freerdp/config.h>\n#ifdef __EMSCRIPTEN__\n#include <emscripten.h>\n#endif')
patch('struct rdp_nla\n{', '''struct rdp_nla
{
#ifdef __EMSCRIPTEN__
    BOOL cloudsshObserveBinding;
#endif''')
entry = 'BOOL nla_send(rdpNla* nla)\n{'
patch(entry, entry + '''
#ifdef __EMSCRIPTEN__
    /* pubKeyAuth is freed by the encoder. Identify the request before encoding. */
    const BOOL binding = nla && !nla->server && nla_get_state(nla) == NLA_STATE_NEGO_TOKEN &&
                         nla->pubKeyAuth.cbBuffer > 0;
#endif''')
write = '\tWLog_DBG(TAG, "[%" PRIuz " bytes]", length);\n'
patch(write + '\tif (transport_write(nla->transport, s) < 0)', write + '''#ifdef __EMSCRIPTEN__
    if (binding)
        nla->cloudsshObserveBinding = MAIN_THREAD_EM_ASM_INT({
            return Module["onWindowsBindingStep"]?.(0) === true ? 1 : 0;
        });
#endif
    const int written = transport_write(nla->transport, s);
#ifdef __EMSCRIPTEN__
    if (binding && nla->cloudsshObserveBinding)
    {
        const BOOL complete = written > 0 && Stream_GetPosition(s) == length &&
                              !transport_is_write_blocked(nla->transport);
        MAIN_THREAD_EM_ASM({ Module["onWindowsBindingStep"]?.($0); }, complete ? 1 : 2);
    }
#endif
    if (written < 0)''')
decoded = '\t\tif (nla_decode_ts_request(nla, s) < 1)\n\t\t\treturn -1;'
patch(decoded, decoded + '''
#ifdef __EMSCRIPTEN__
        if (nla->cloudsshObserveBinding && nla_get_state(nla) == NLA_STATE_PUB_KEY_AUTH)
        {
            /* A complete TSRequest, including a server error, not proof of acceptance. */
            nla->cloudsshObserveBinding = FALSE;
            MAIN_THREAD_EM_ASM({ Module["onWindowsBindingStep"]?.(3); });
        }
#endif''')
p.write_text(text)
PY

# Optional, server-measured end-to-end RTT (MS-RDPBCGR Network Characteristics Result).
# Keep just one sample across pthreads; receiving these PDUs never schedules UI work.
python3 - "$source_dir/libfreerdp/core/autodetect.c" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
anchor = '#include "autodetect.h"'
sample = '\tautodetect->netCharAverageRTT = result.averageRTT;'
bridge = '''
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <winpr/interlocked.h>
static volatile LONG cloudssh_latest_rtt = -1;
EMSCRIPTEN_KEEPALIVE int cloudssh_take_rdp_rtt(void)
{
    return InterlockedExchange(&cloudssh_latest_rtt, -1);
}
#endif'''
record = '''
#ifdef __EMSCRIPTEN__
    if (result.averageRTT <= 60000)
        (void)InterlockedExchange(&cloudssh_latest_rtt, (LONG)result.averageRTT);
#endif'''
if bridge not in text or record not in text:
    if text.count(anchor) != 1 or text.count(sample) != 1: sys.exit('FreeRDP RTT hook mismatch')
    p.write_text(text.replace(anchor, anchor + bridge).replace(sample, sample + record))
PY

# Fetch with the official script, then confirm all the git dependency commits
# before any dependency build. The official script verifies the LibreSSL tarball.
if [[ $fresh == 1 ]]; then
  run_sdk bash -euc 'git config --global --add safe.directory /src; bash -e scripts/emscripten.sh --no-build'
fi
while read -r path sha; do
  [[ $(git -C "$source_dir/build-emscripten/src/$path" rev-parse HEAD) == "$sha" ]]
done <<'COMMITS'
zlib da607da739fa6047df13e66a2af6b8bec7c2a498
uriparser 9b2bed92f5deecf740819f9bf27724bee2fe9c12
json-c aa716cd8d663c976b99b0f30f102ee1d8ef63146
SDL 829a65d769d935c4852f8159e964312c0957260a
SDL_ttf a1ce3670aec736ecbf0936c43f2f0cc53aa61e5b
opus 22244de5a79bd1d6d623c32e72bf1954b56235be
SDL_ttf/external/freetype 9973564cfa63763a3e4ac67c09147899539b1e07
SDL_ttf/external/harfbuzz 564bf9818a18709776856533829c0c04950773d6
SDL_ttf/external/plutosvg 2983eb6919feea272d793bc386384e3f5b97b03c
SDL_ttf/external/plutovg 3e6f922f453da1c9e7d1d7f66cac1d9724a18b47
COMMITS

# LibreSSL 4.3.3 omits psk_key_exchange_modes in TLS 1.3 ClientHello because
# tlsext_psk_kex_modes_client_needs() checks use_psk_dhe_ke, which is only set
# on the server side. Windows Server 2025 Schannel stalls/aborts TLS 1.3 CredSSP
# without it. Advertise psk_dhe_ke for TLS 1.3 clients; tlsext_psk_client_needs
# remains 0 (LibreSSL parses NewSessionTicket without attempting PSK resumption).
python3 - "$source_dir/build-emscripten/src/libressl/ssl/ssl_tlsext.c" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); text = p.read_text()
old = '''static int
tlsext_psk_kex_modes_client_needs(SSL *s, uint16_t msg_type)
{
\treturn (s->s3->hs.tls13.use_psk_dhe_ke &&
\t    s->s3->hs.our_max_tls_version >= TLS1_3_VERSION);
}'''
new = '''static int
tlsext_psk_kex_modes_client_needs(SSL *s, uint16_t msg_type)
{
\treturn (!SSL_is_dtls(s) &&
\t    s->s3->hs.our_max_tls_version >= TLS1_3_VERSION);
}'''
if new not in text:
    if text.count(old) != 1: sys.exit('LibreSSL psk_key_exchange_modes patch mismatch')
    p.write_text(text.replace(old, new))
PY

# Avoid managing an unpinned Linux package repository inside the build container.
case $(docker info --format '{{.Architecture}}') in
  aarch64|arm64)
    ninja_wheel=8e/de/6e1cd6b84b412ac1ef327b76f0641aeb5dcc01e9d3f9eee0286d0c34fd93/ninja-1.13.0-py3-none-manylinux2014_aarch64.manylinux_2_17_aarch64.whl
    ninja_sha=3d00c692fb717fd511abeb44b8c5d00340c36938c12d6538ba989fe764e79630 ;;
  x86_64|amd64)
    ninja_wheel=ed/de/0e6edf44d6a04dabd0318a519125ed0415ce437ad5a1ec9b9be03d9048cf/ninja-1.13.0-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl
    ninja_sha=fb46acf6b93b8dd0322adc3a4945452a4e774b75b91293bafcc7b7f8e6517dfa ;;
  *) printf '%s\n' 'Unsupported Docker architecture' >&2; exit 1 ;;
esac
curl --fail --silent --show-error --location --retry 2 --retry-all-errors --connect-timeout 15 --max-time 120 \
  "https://files.pythonhosted.org/packages/$ninja_wheel" \
  --output "$source_dir/.cloudssh-build-tools/ninja.zip"
python3 - "$source_dir/.cloudssh-build-tools" "$ninja_sha" <<'PY'
from pathlib import Path
import hashlib, sys, zipfile
folder = Path(sys.argv[1]); archive = folder / 'ninja.zip'
if hashlib.sha256(archive.read_bytes()).hexdigest() != sys.argv[2]:
    sys.exit('Ninja release checksum did not match')
bin = folder / 'ninja'
with zipfile.ZipFile(archive) as zip:
    bin.write_bytes(zip.read('ninja-1.13.0.data/scripts/ninja'))
bin.chmod(0o700)
PY

# Include the bash -c $0 below so even a fresh build has a nonempty array on macOS Bash 3.2 (-u).
sdk_args=(build)
if [[ $fresh == 0 ]]; then
  sdk_args+=(--no-deps)
  rm -f -- "$source_dir/build-emscripten/build/freerdp/CMakeCache.txt"
fi
run_sdk bash -euc '
  export PATH="/src/.cloudssh-build-tools:$PATH"
  bash -e scripts/emscripten.sh --no-clone "$@"
' "${sdk_args[@]}"

package_dir=$(mktemp -d "${TMPDIR:-/tmp}/cloudssh-freerdp-package.XXXXXXXX")
trap 'rm -rf -- "$package_dir"; if [[ $fresh == 1 ]]; then cleanup; fi' EXIT
artifacts="$source_dir/build-emscripten/build/freerdp/client/SDL/SDL3"
python3 - "$source_dir" "$package_dir/licenses.rdp-text" <<'PY'
from pathlib import Path
import sys
source, out = map(Path, sys.argv[1:]); dependencies = source / 'build-emscripten' / 'src'
names = ('LICENSE*', 'COPYING*', 'NOTICE*', 'FTL.TXT', 'GPLv2.TXT')
roots = [source, *(p for p in dependencies.iterdir() if p.is_dir())]
roots += list((dependencies / 'SDL_ttf/external').iterdir())
files = {source / 'client/SDL/SDL3/dialogs/font/OFL.txt'}
for root in roots:
    for folder in (root, root / 'docs'):
        for glob in names:
            files.update(p for p in folder.glob(glob) if p.is_file() and p.stat().st_size <= 65536)
with out.open('w') as f:
    f.write('CloudSSH browser RDP: FreeRDP 3.33.1 with strict configured certificate pinning.\n')
    f.write('https://github.com/FreeRDP/FreeRDP/tree/65bcca1913a28cbdd7eb913599f692bd2b707991\n')
    for license in sorted(files):
        f.write(f'\n--- {license.relative_to(source)} ---\n')
        f.write(license.read_text(errors='replace'))
PY
node "$here/package-freerdp.mjs" "$artifacts/sdl-freerdp.js" "$artifacts/sdl-freerdp.wasm" "$package_dir/licenses.rdp-text" "$out"
rm -rf -- "$package_dir"
if [[ $fresh == 1 ]]; then cleanup; fi
printf '%s\n' 'CloudSSH FreeRDP browser assets prepared.'
