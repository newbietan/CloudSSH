import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const [script, wasm, licenses, output] = process.argv.slice(2);
if (!script || !wasm || !licenses || !output) throw new Error('Pass compiled JS, WASM, licenses and output directory');
function bounded(path, bytes) {
  if (statSync(path).size > bytes) throw new Error('FreeRDP artifact exceeds its size budget');
  return readFileSync(path);
}
let glue = bounded(script, 2 * 1024 * 1024).toString('utf8');
const module = bounded(wasm, 24 * 1024 * 1024);
const notice = bounded(licenses, 2 * 1024 * 1024).toString('utf8').replace(/[ \t]+(?=\r?$)/gm, '');
if (!WebAssembly.validate(module)) throw new Error('Invalid WASM');
if (['takeWindowsPassword', 'onWindowsFirstFrame', 'onWindowsCertificate', 'onWindowsDisplayControl', 'onWindowsActivationTimeout', 'onWindowsBindingStep', '_cloudssh_read_rdp_state', '_cloudssh_take_rdp_rtt'].some((hook) => !glue.includes(hook))) {
  throw new Error('Missing browser bridge');
}
function patch(needle, replacement) {
  if (glue.split(needle).length !== 2) throw new Error(`Recheck pinned Emscripten ABI: ${needle}`);
  glue = glue.replace(needle, replacement);
}
patch('initMainThread(){var pthreadPoolSize=32;', 'initMainThread(){var pthreadPoolSize=12;');
patch('ws=new WebSocketConstructor(url,opts);', 'ws=Module["createRdpSocket"](url);');
patch('peer.socket.onopen=handleOpen;', 'peer.socket.onopen=handleOpen;peer.socket.onwritable=()=>FS.getStream(sock.stream.fd)?.node.notifyListeners(4);');
patch('try{dest.socket.send(data);return length}catch(e){throw new FS.ErrnoError(28)}', 'if(dest.socket.canSend&&!dest.socket.canSend(data.byteLength))throw new FS.ErrnoError(6);try{dest.socket.send(data);return length}catch(e){throw new FS.ErrnoError(28)}');
patch('if(!dest||dest&&dest.socket.readyState===dest.socket.OPEN){mask|=4}', 'if(!dest||dest&&dest.socket.readyState===dest.socket.OPEN&&(!dest.socket.writable||dest.socket.writable())){mask|=4}');
patch('sock.recv_queue.unshift(queued)}return res}}};', 'sock.recv_queue.unshift(queued)}SOCKFS.websocket_sock_ops.getPeer(sock,queued.addr,queued.port)?.socket.consumed(bytesRead);return res}}};');
patch('var _rdpsnd_web_play=function rdpsnd_web_play(data,size,channels,rate,volume,queued_ms){', 'var _rdpsnd_web_play=function rdpsnd_web_play(data,size,channels,rate,volume,queued_ms){if(Module.freerdpAudioMuted){(growMemViews(),HEAP32)[queued_ms>>>2]=0;return}');
patch('Module["onRuntimeInitialized"]?.();', 'Module["offerClipboard"]=(utf8,dib)=>{if(typeof _freerdp_web_clipboard_offer!=="function")return 0;let tp=0,dp=0,dl=0;try{if(typeof utf8==="string"&&utf8){const b=new TextEncoder().encode(utf8);tp=_malloc(b.length+1);if(!tp)return 0;(growMemViews(),HEAPU8).set(b,tp);HEAPU8[tp+b.length]=0}if(dib&&dib.byteLength){dl=dib.byteLength;dp=_malloc(dl);if(!dp)return 0;(growMemViews(),HEAPU8).set(dib,dp)}return _freerdp_web_clipboard_offer(tp,dp,dl)}finally{if(tp)_free(tp);if(dp)_free(dp)}};Module["onRuntimeInitialized"]?.();');
const sha = (value) => createHash('sha256').update(value).digest('hex');
const gzip = gzipSync(module, { level: 9 });
if (gzip.length > 5 * 1024 * 1024) throw new Error('Compressed FreeRDP module exceeds 5 MiB');
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'sdl-freerdp.rdp-text'), glue);
writeFileSync(join(output, 'sdl-freerdp-gzip.rdp-bin'), gzip);
writeFileSync(join(output, 'licenses.rdp-text'), notice);
writeFileSync(join(output, 'client-tags.rdp-text'), JSON.stringify([sha(glue), sha(module)]));
writeFileSync(join(output, 'sha256.json'), JSON.stringify({ glue: sha(glue), wasm: sha(gzip), licenses: sha(notice) }) + '\n');
