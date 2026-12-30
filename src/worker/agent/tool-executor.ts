// Tool call execution engine — dispatches tool calls to their implementations

import {
  isBlockedCommand,
  isBlockedFilePath,
  needsConfirmation,
  needsFileReadConfirmation,
  needsFileWriteConfirmation,
} from './safety';
import { validateBaseUrlWithDNS } from './ssrf';
import type { TerminalContext } from './terminal-context';
import { dockerCommand, serviceCommand } from './tools';
import type { ExecResult } from './types';

// 工具结果进入 LLM 上下文的硬边界：head/tail 式截断（保留头尾、省略中间），
// 防止 docker logs 等大输出把后续每轮 LLM 请求体撑到数 MB（弱网下直接拖垮 Agent）。
const MAX_TOOL_RESULT_CHARS = 64_000;
const KEEP_HEAD_CHARS = 16_000;

const MAX_FILE_BYTES = 65_536;
// 同时满足本地执行桥的 65536 字符上限和远端 shell 的单参数长度限制。
const MAX_EXEC_BYTES = 65_536;

// /u 使合法代理对作为单个码点通过。孤立代理项会被 TextEncoder 静默替换成 U+FFFD。
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

function filePathError(path: string): string | undefined {
  // 空白只用于判空。Unix 文件名首尾的空格必须原样传给安全检查、审批和 shell。
  if (!path.trim()) return '路径不能为空';
  if (path.includes('\0') || LONE_SURROGATE.test(path) || new TextEncoder().encode(path).length > 4096) {
    return '文件路径无效或过长';
  }
}

// KMP 在匹配后保留可重用的前缀，统计重叠位置，重复长串也只需线性扫描。
function findPatchMatches(text: string, search: string): { index: number; occurrences: number } {
  if (!search.length || search.length > text.length) return { index: -1, occurrences: 0 };
  const prefix = new Uint32Array(search.length);
  function advance(matched: number, ch: string): number {
    while (matched && search[matched] !== ch) matched = prefix[matched - 1];
    return search[matched] === ch ? matched + 1 : matched;
  }
  for (let i = 1; i < search.length; i++) {
    prefix[i] = advance(prefix[i - 1], search[i]);
  }

  let index = -1;
  let occurrences = 0;
  for (let i = 0, matched = 0; i < text.length; i++) {
    matched = advance(matched, text[i]);
    if (matched === search.length) {
      index = i + 1 - matched;
      occurrences++;
      matched = prefix[matched - 1];
    }
  }
  return { index, occurrences };
}

function shellFilePath(path: string): string {
  const name = path.startsWith('/') ? path : `./${path}`;
  return `'${name.replace(/'/g, "'\\''")}'`;
}

function atomicWriteCommand(path: string, bytes: Uint8Array, originalHash?: string): string {
  // 普通新文件遵循远端 umask。凭据及 SSH 配置不扩大 mktemp 的私有权限。
  const privateFile = needsFileReadConfirmation(path).required ||
    /(?:^|\/)(?:\.ssh\/|\.env(?:\.|$))/i.test(path.trim());
  // GNU/BusyBox 与 BSD stat 格式不同。拒绝链接、多重硬链接及特殊权限位，
  // 防止原子替换拆散链接或将旧文件的特权授予新内容。
  return `mask=$(umask) || exit 1
umask 077
dest=${shellFilePath(path)}
metadata() {
  stat -c '%h %u %g %a %d %i' "$1" 2>/dev/null || stat -f '%l %u %g %Mp%03Lp %d %i' "$1"
}
[ ! -L "$dest" ] || exit 1
original=
if [ -e "$dest" ]; then
  [ -f "$dest" ] && [ -w "$dest" ] || exit 1
  original=$(metadata "$dest") || exit 1
  read -r links uid gid mode device inode <<EOF
$original
EOF
  [ "$links" = 1 ] && [ -n "$inode" ] && [ "$mode" -le 777 ] || exit 1
  owner=$uid:$gid
fi
${originalHash ? '[ -n "$original" ] || exit 1' : ''}
tmp=$(mktemp "\${dest%/*}/.cloudssh.XXXXXXXXXX") || exit 1
trap 'rm -f "$tmp"' 0
trap 'exit 1' HUP INT TERM
decode=-d
base64 -d </dev/null >/dev/null 2>&1 || decode=-D
printf '%s' '${encodeUtf8Base64(bytes)}' | base64 "$decode" > "$tmp" || exit 1
count=$(wc -c < "$tmp") || exit 1
[ "$count" -eq ${bytes.byteLength} ] || exit 1
if [ -n "$original" ]; then
  current=$(metadata "$tmp") || exit 1
  read -r links uid gid rest <<EOF
$current
EOF
  [ "$links" = 1 ] || exit 1
  [ "$uid:$gid" = "$owner" ] || chown "$owner" "$tmp" || exit 1
  [ ! -L "$dest" ] && [ "$(metadata "$dest")" = "$original" ] || exit 1
  ${originalHash ? `# 比对读取时的原始字节，不能只检查长度、时间或 inode。
  sum=$( (sha256sum || shasum -a 256 || sha256 -q) < "$dest" 2>/dev/null ) || exit 1
  [ "\${sum%% *}" = '${originalHash}' ] || { echo 'file changed before patch' >&2; exit 1; }` : ''}
else
  case "$mask" in ''|*[!0-7]*) exit 1;; esac
  # 逐位按八进制解析 umask，避免 zsh 默认关闭 OCTAL_ZEROES 时把 0666/0$mask 当十进制。
  m=0
  rest=$mask
  while [ -n "$rest" ]; do
    d=\${rest%"\${rest#?}"}
    m=\$((m * 8 + d))
    rest=\${rest#?}
  done
  mode=$(printf '%03o' "\$((${privateFile ? 384 : 438} & ~m))") || exit 1
  [ ! -e "$dest" ] && [ ! -L "$dest" ] || exit 1
fi
chmod "$mode" "$tmp" || exit 1
mv -f "$tmp" "$dest" || exit 1
trap - 0
printf '%s\\n' "$count"`;
}

function truncateForLLM(text: string): { text: string; omittedChars: number } {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return { text, omittedChars: 0 };
  const head = text.slice(0, KEEP_HEAD_CHARS);
  const tail = text.slice(-(MAX_TOOL_RESULT_CHARS - KEEP_HEAD_CHARS));
  const omittedChars = text.length - head.length - tail.length;
  const note = `\n[... 输出过长已截断：省略中间 ${omittedChars} 字符 ...]\n`;
  return { text: `${head}${note}${tail}`, omittedChars };
}

export type ExecCommandFn = (
  command: string,
  timeout: number,
  signal?: AbortSignal
) => Promise<ExecResult>;

export type ReadTerminalFn = (lastLines: number, signal?: AbortSignal) => Promise<string>;

export class ToolExecutor {
  constructor(
    private terminalContext: TerminalContext,
    private execCommand: ExecCommandFn,
    private askConfirmation: (command: string, reason: string, signal?: AbortSignal) => Promise<boolean>,
    private resetTimeout?: () => void,
    private readTerminal?: ReadTerminalFn
  ) {}

  async execute(toolName: string, args: any, signal?: AbortSignal): Promise<string> {
    switch (toolName) {
      case 'execute_command':
        return this.handleExec(args.command, args.timeout_ms ?? 10000, signal);
      case 'read_terminal_context':
        return this.readTerminal
          ? await this.readTerminal(args.last_lines ?? 200, signal)
          : this.terminalContext.snapshot(args.last_lines ?? 200);
      case 'list_processes':
        return this.handleListProcesses(signal);
      case 'service_manage':
        return this.handleServiceManage(args.action, args.service, signal);
      case 'docker_manage':
        return this.handleDockerManage(args.action, args.target, args.options, signal);
      case 'detect_environment':
        return this.handleDetectEnvironment(signal);
      case 'ask_user_confirmation':
        return this.handleConfirmation(args.command, args.reason, signal);
      case 'fetch_web_content':
        return this.handleFetchWebContent(args.url, signal);
      case 'read_file':
        return this.handleReadFile(args.path, args.offset, args.limit, signal);
      case 'write_file':
        return this.handleWriteFile(args.path, args.content, args.search, signal);
      default:
        return `Unknown tool: ${toolName}`;
    }
  }

  private async handleExec(
    command: string,
    timeout: number,
    signal?: AbortSignal,
    confirmationReason?: string
  ): Promise<string> {
    // Check if this command is blocked (never execute)
    const blocked = isBlockedCommand(command);
    if (blocked.blocked) {
      return JSON.stringify({
        stdout: '',
        stderr: `命令被安全策略拦截：${blocked.reason}`,
        exit_code: -1,
        blocked: true,
      });
    }

    // Check if this command needs user confirmation
    const confirm = needsConfirmation(command);
    if (confirm.required || confirmationReason) {
      const approved = await this.askConfirmationWithAbort(command, confirmationReason ?? confirm.reason!, signal);
      if (!approved) {
        if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });
        return JSON.stringify({
          stdout: '',
          stderr: '用户拒绝执行此命令',
          exit_code: -1,
          user_rejected: true,
        });
      }
    }

    if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });
    const clampedTimeout = Math.min(Math.max(timeout, 1000), 180000);

    // 对于长时间命令（>60秒），定期重置看门狗计时器
    let watchdogInterval: ReturnType<typeof setInterval> | null = null;
    if (clampedTimeout > 60000 && this.resetTimeout) {
      watchdogInterval = setInterval(() => {
        this.resetTimeout?.();
      }, 60000); // 每60秒重置一次看门狗
    }

    try {
      const result = await this.execCommand(command, clampedTimeout, signal);
      const stdout = truncateForLLM(result.stdout);
      const stderr = truncateForLLM(result.stderr);
      return JSON.stringify({
        stdout: stdout.text,
        stderr: stderr.text,
        exit_code: result.exitCode,
        ...(stdout.omittedChars > 0 || stderr.omittedChars > 0
          ? { truncated: true, omitted_chars: stdout.omittedChars + stderr.omittedChars }
          : {}),
      });
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      return JSON.stringify({
        stdout: '',
        stderr: errMsg,
        exit_code: -1,
        status: 'unknown',
        executed: true,
        instruction: 'Dispatch did not return a verified result; inspect remote state before retrying.',
      });
    } finally {
      if (watchdogInterval) {
        clearInterval(watchdogInterval);
      }
    }
  }

  private async handleListProcesses(signal?: AbortSignal): Promise<string> {
    try {
      const result = await this.execCommand('ps aux --sort=-%mem | head -30', 10000, signal);
      return JSON.stringify({
        stdout: result.stdout,
        stderr: result.stderr,
        exit_code: result.exitCode,
      });
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      return JSON.stringify({ stdout: '', stderr: errMsg, exit_code: -1, status: 'unknown', executed: true });
    }
  }

  private async handleServiceManage(
    action: string,
    service: string,
    signal?: AbortSignal
  ): Promise<string> {
    const command = serviceCommand(action, service);
    if (!command) {
      return JSON.stringify({
        stdout: '', stderr: '非法的服务操作或名称', exit_code: -1,
        status: 'invalid_arguments', executed: false,
      });
    }
    const reason = action === 'stop' ? `即将停止服务 ${service}，请确认`
      : action === 'disable' ? `即将禁用服务 ${service}，请确认` : undefined;
    return this.handleExec(command, 15000, signal, reason);
  }

  private async handleDockerManage(
    action: string,
    target?: string,
    options?: string,
    signal?: AbortSignal
  ): Promise<string> {
    const command = dockerCommand(action, target, options);
    if (!command) {
      return JSON.stringify({
        stdout: '', stderr: action === 'logs'
          ? 'docker logs 不允许 follow 或非法参数，请指定单个容器和 --tail 1~1000'
          : '非法的 Docker 操作、目标或参数',
        exit_code: -1, blocked: true, status: 'invalid_arguments', executed: false,
      });
    }
    const reasons: Record<string, string> = {
      stop: `即将停止容器 ${target}，请确认`,
      rm: `即将删除容器 ${target}，此操作不可逆，请确认`,
      rmi: `即将删除镜像 ${target}，此操作不可逆，请确认`,
      restart: `即将重启容器 ${target}，请确认`,
    };
    return this.handleExec(command, action === 'logs' ? 15000 : 10000, signal, reasons[action]);
  }

  private async handleConfirmation(
    command: string,
    reason: string,
    signal?: AbortSignal
  ): Promise<string> {
    const approved = await this.askConfirmationWithAbort(command, reason, signal);
    if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });
    return approved
      ? 'User approved'
      : 'User rejected the command. Do not retry without user approval.';
  }

  /**
   * 将 askConfirmation 与 abort signal 竞争，防止超时后 runLoop 永久挂起。
   * 当 signal 被 abort 时，视为用户拒绝。
   */
  private askConfirmationWithAbort(
    command: string,
    reason: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (approved: boolean) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        resolve(approved);
      };
      const abort = () => settle(false);
      signal?.addEventListener('abort', abort, { once: true });
      // Pass cancellation through to the owner of the pending confirmation slot.
      // Remove our listener on BOTH approval and cancellation, not just abort.
      Promise.resolve().then(() => {
        if (signal?.aborted) return false;
        return this.askConfirmation(command, reason, signal);
      }).then(settle, () => settle(false));
    });
  }

  private async handleDetectEnvironment(signal?: AbortSignal): Promise<string> {
    const cmd = [
      'echo "PWD:$(pwd)"',
      'echo "USER:$(whoami)"',
      'echo "HOME:$HOME"',
      'echo "SHELL:$SHELL"',
      'echo "LANG:${LANG:-not set}"',
      'echo "PATH:$PATH"',
      'echo "HOSTNAME:$(hostname 2>/dev/null || echo unknown)"',
      'echo "KERNEL:$(uname -sr 2>/dev/null || echo unknown)"',
    ].join('; ');

    try {
      const result = await this.execCommand(cmd, 10000, signal);
      return JSON.stringify({
        environment: result.stdout.trim(),
        exit_code: result.exitCode,
      });
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      return JSON.stringify({ environment: '', stderr: errMsg, exit_code: -1, status: 'unknown', executed: true });
    }
  }

  private async handleFetchWebContent(rawUrl: string, signal?: AbortSignal): Promise<string> {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return JSON.stringify({ status: 'invalid_arguments', error: 'URL 不能为空' });
    }
    const cleanUrl = rawUrl.trim();
    let currentUrl = cleanUrl;
    const maxRedirects = 3;
    const deadline = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (signal?.aborted) {
        return JSON.stringify({ status: 'cancelled', error: '操作已取消' });
      }

      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        return JSON.stringify({ status: 'invalid_arguments', error: '无效的 URL 格式' });
      }
      if (parsed.username || parsed.password) {
        return JSON.stringify({ status: 'blocked', blocked: true, error: 'URL 不允许包含凭据' });
      }

      try {
        const validation = await validateBaseUrlWithDNS(parsed.href);
        requestSignal.throwIfAborted();
        if (!validation.valid) {
          return JSON.stringify({ status: 'blocked', blocked: true,
            error: `URL 安全检查未通过：${validation.reason ?? '禁止访问的目标地址'}`, url: currentUrl });
        }
        const response = await fetch(parsed.href, {
          redirect: 'manual',
          signal: requestSignal,
          headers: {
            'User-Agent': 'CloudSSH-Agent/2.6 (compatible; Linux x86_64)',
            Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
          },
        });

        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get('Location');
          if (!location) {
            return JSON.stringify({ status: 'failed', error: `重定向缺少 Location 头 (HTTP ${response.status})`, url: currentUrl });
          }
          if (hop === maxRedirects) {
            return JSON.stringify({ status: 'failed', error: '重定向次数过多（已达上限 3 次）', url: currentUrl });
          }
          try {
            currentUrl = new URL(location, currentUrl).toString();
          } catch {
            return JSON.stringify({ status: 'failed', error: '无效的重定向目标地址', location });
          }
          continue;
        }

        if (!response.ok) {
          await response.body?.cancel();
          return JSON.stringify({ status: 'failed', error: `请求失败 (HTTP ${response.status} ${response.statusText})`, url: currentUrl });
        }

        const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
        if (
          contentType &&
          !contentType.includes('text/') &&
          !contentType.includes('application/json') &&
          !contentType.includes('application/xml') &&
          !contentType.includes('application/xhtml+xml') &&
          !contentType.includes('application/javascript')
        ) {
          await response.body?.cancel();
          return JSON.stringify({
            status: 'failed',
            error: `不支持读取二进制内容 (Content-Type: ${contentType})`,
            url: currentUrl,
          });
        }

        const reader = response.body?.getReader();
        if (!reader) {
          return JSON.stringify({ status: 'failed', error: '无法读取响应流', url: currentUrl });
        }

        let rawText = '';
        const decoder = new TextDecoder();
        let totalBytes = 0;
        const maxBytes = 512 * 1024;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const remaining = maxBytes - totalBytes;
            rawText += decoder.decode(value.subarray(0, remaining), { stream: true });
            totalBytes += value.byteLength;
            if (totalBytes >= maxBytes) {
              await reader.cancel();
              break;
            }
          }
          rawText += decoder.decode();
        } finally {
          reader.releaseLock();
        }

        const cleanedText = extractReadableText(rawText, contentType);
        const MAX_OUTPUT_CHARS = 16_000;
        let result = cleanedText;
        let truncated = false;
        if (result.length > MAX_OUTPUT_CHARS) {
          result = `${result.slice(0, MAX_OUTPUT_CHARS)}\n\n[... 内容过长已截断：仅显示前 16,000 字符 ...]`;
          truncated = true;
        }

        return JSON.stringify({
          status: 'succeeded',
          url: currentUrl,
          content_type: contentType || 'unknown',
          length: result.length,
          truncated,
          content: result,
        });
      } catch (err: unknown) {
        if (signal?.aborted) return JSON.stringify({ status: 'cancelled', error: '操作已取消' });
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ status: 'failed', error: `网络请求失败: ${message}`, url: currentUrl });
      }
    }

    return JSON.stringify({ status: 'failed', error: '未知请求错误', url: currentUrl });
  }

  private async handleReadFile(
    path: unknown,
    offset?: number | null,
    limit?: number | null,
    signal?: AbortSignal
  ): Promise<string> {
    const rawPath = typeof path === 'string' ? path : '';
    const error = filePathError(rawPath);
    if (error) return JSON.stringify({ error });

    const confirm = needsFileReadConfirmation(rawPath);
    if (confirm.required) {
      const approved = await this.askConfirmationWithAbort(rawPath, confirm.reason!, signal);
      if (!approved) {
        if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });
        return JSON.stringify({
          error: '用户拒绝读取此文件',
          user_rejected: true,
          path: rawPath,
        });
      }
    }

    if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });

    const safeOffset = Math.max(1, typeof offset === 'number' && Number.isSafeInteger(offset) ? offset : 1);
    const safeLimit = Math.min(
      Math.max(1, typeof limit === 'number' && Number.isSafeInteger(limit) ? limit : 200),
      1000
    );

    const script = `file=${shellFilePath(rawPath)}
if [ ! -e "$file" ]; then echo __NOT_FOUND__; exit 1; fi
if [ -d "$file" ]; then echo __IS_DIR__; exit 1; fi
if [ ! -f "$file" ]; then echo __NOT_REGULAR__; exit 1; fi
if [ ! -r "$file" ]; then echo __UNREADABLE__; exit 1; fi
wc -l < "$file" || exit 1
echo "---CLOUDSSH_FILE_DIV---"
# Separate the producer status from stdout and login diagnostics. A short reader may
# close the pipe normally once we have the entire bounded prefix.
exec 3>&1
failed=$(
  exec 4>&1
  { tail -n +${safeOffset} < "$file" || printf failed >&4; } | head -c ${MAX_FILE_BYTES + 1} >&3
) || exit 1
[ -z "$failed" ] || exit 2`;

    try {
      const res = await this.execCommand(script, 15000, signal);
      if (res.exitCode !== 0 && res.exitCode !== 2) {
        const label = res.stdout.trim();
        const error = label === '__IS_DIR__' ? '指定路径是目录而非普通文件'
          : label === '__NOT_REGULAR__' ? '指定路径不是普通文件'
          : label === '__UNREADABLE__' ? '没有读取文件的权限'
          : '文件不存在或无法访问，请检查读取权限';
        return JSON.stringify({ error, path: rawPath });
      }

      const header = /^\s*(\d+)\s*\n---CLOUDSSH_FILE_DIV---\n/.exec(res.stdout);
      if (!header || res.truncated) {
        return JSON.stringify({ error: '读取文件失败，请检查文件和读取权限', path: rawPath });
      }
      const totalLines = Number(header[1]);
      const prefix = res.stdout.slice(header[0].length);
      // 非正常退出仅在已取足探测字节时视为上游提前关管，不依赖 stderr 文案。
      if (res.exitCode === 2 && new TextEncoder().encode(prefix).length <= MAX_FILE_BYTES) {
        return JSON.stringify({ error: '读取文件失败，请检查文件和读取权限', path: rawPath });
      }
      let end = 0;
      for (let n = 0; n < safeLimit; n++) {
        const newline = prefix.indexOf('\n', end);
        if (newline < 0) { end = prefix.length; break; }
        end = newline + 1;
      }
      const rawContent = prefix.slice(0, end);
      if (rawContent.includes('\0')) {
        return JSON.stringify({ error: '文件包含二进制数据，无法作为纯文本读取', path: rawPath });
      }

      const bytes = new TextEncoder().encode(rawContent);
      const isTruncated = bytes.length > MAX_FILE_BYTES;
      // 多探测一个字节，恰好 64KiB 不误报；截断处不输出残缺的 UTF-8 字符。
      const content = isTruncated
        ? new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes.subarray(0, MAX_FILE_BYTES), { stream: true })
        : rawContent;
      const resultObj = {
        path: rawPath,
        offset: safeOffset,
        limit: safeLimit,
        total_lines: totalLines,
        truncated: isTruncated,
        content,
        note: isTruncated ? '内容达到 64KB 上限已截断，可通过指定更大 offset 继续读取' : undefined,
      };
      return JSON.stringify(resultObj);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return JSON.stringify({ error: `读取文件失败: ${msg}`, path: rawPath });
    }
  }

  private async handleWriteFile(
    path: unknown,
    content: unknown,
    search?: string | null,
    signal?: AbortSignal
  ): Promise<string> {
    const rawPath = typeof path === 'string' ? path : '';
    const error = filePathError(rawPath);
    if (error) return JSON.stringify({ error });
    if (typeof content !== 'string') {
      return JSON.stringify({ error: 'content 必须为字符串' });
    }
    if (content.length > MAX_EXEC_BYTES) {
      return JSON.stringify({ error: '写入命令超过 64KiB 上限' });
    }

    if (search != null && (typeof search !== 'string' || search.length === 0)) {
      return JSON.stringify({ error: '补丁匹配文本不能为空', path: rawPath });
    }
    if (LONE_SURROGATE.test(content) || (search != null && LONE_SURROGATE.test(search))) {
      return JSON.stringify({ error: '写入内容或匹配文本含无效的 Unicode 字符', path: rawPath });
    }

    const blocked = isBlockedFilePath(rawPath);
    if (blocked.blocked) {
      return JSON.stringify({
        error: `写入被安全策略拦截：${blocked.reason}`,
        path: rawPath,
        blocked: true,
      });
    }

    const confirm = needsFileWriteConfirmation(rawPath);
    if (confirm.required) {
      const approved = await this.askConfirmationWithAbort(rawPath, confirm.reason!, signal);
      if (!approved) {
        if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });
        return JSON.stringify({
          error: '用户拒绝写入或修改此文件',
          path: rawPath,
          user_rejected: true,
        });
      }
    }

    if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });

    if (search != null) {
      return this.handlePatchFile(rawPath, search, content, signal);
    }

    return this.writeContentToFile(rawPath, content, signal);
  }

  private async handlePatchFile(
    path: string,
    search: string,
    replace: string,
    signal?: AbortSignal
  ): Promise<string> {
    const readCmd = `file=${shellFilePath(path)}
[ ! -L "$file" ] && [ -f "$file" ] && [ -r "$file" ] || exit 1
# Preserve BOM and invalid bytes across the text-only exec bridge.
count=$(wc -c < "$file") || exit 1
[ "$count" -le ${MAX_FILE_BYTES} ] || exit 3
base64 < "$file"`;
    let readRes: ExecResult;
    try {
      readRes = await this.execCommand(readCmd, 15000, signal);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return JSON.stringify({ error: `读取待修改文件失败: ${msg}`, path });
    }

    if (readRes.truncated) {
      return JSON.stringify({ error: '读取结果已截断，为避免丢失原文件内容，已取消修改', path });
    }

    if (readRes.exitCode === 3) {
      return JSON.stringify({ error: '待修改文件超过 64KiB，已取消修改', path });
    }
    if (readRes.exitCode !== 0) {
      return JSON.stringify({ error: '待修改的文件不存在、非普通文件、链接或无读取权限', path });
    }
    let originalContent: string;
    let originalBytes: Uint8Array<ArrayBuffer>;
    try {
      originalBytes = Uint8Array.from(atob(readRes.stdout), ch => ch.charCodeAt(0));
      originalContent = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(originalBytes);
      if (originalContent.includes('\0') || originalBytes.length > MAX_FILE_BYTES) {
        throw new Error('Invalid text');
      }
    } catch {
      return JSON.stringify({ error: '无法完整读取 UTF-8 文本，已取消修改', path });
    }
    const { index, occurrences } = findPatchMatches(originalContent, search);
    if (occurrences === 0) {
      return JSON.stringify({
        error: '未在文件中找到匹配的原始文本',
        path,
        search,
      });
    }

    if (occurrences > 1) {
      return JSON.stringify({
        error: `原始文本在文件中出现多次(${occurrences}处)，请提供更多上下文以确保唯一匹配`,
        path,
        occurrences,
      });
    }

    const patchedContent = originalContent.slice(0, index) + replace + originalContent.slice(index + search.length);
    const digest = await crypto.subtle.digest('SHA-256', originalBytes);
    const originalHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    return this.writeContentToFile(path, patchedContent, signal, originalHash);
  }

  private async writeContentToFile(
    path: string,
    content: string,
    signal?: AbortSignal,
    originalHash?: string
  ): Promise<string> {
    if (signal?.aborted) return JSON.stringify({ status: 'cancelled', executed: false });
    const encoder = new TextEncoder();
    const bytes = encoder.encode(content);
    if (bytes.length > MAX_EXEC_BYTES) {
      return JSON.stringify({ error: '写入命令超过 64KiB 上限', path });
    }
    const writeCmd = atomicWriteCommand(path, bytes, originalHash);
    if (encoder.encode(writeCmd).length > MAX_EXEC_BYTES) {
      return JSON.stringify({ error: '编码后的写入命令超过 64KiB 上限', path });
    }

    try {
      const res = await this.execCommand(writeCmd, 20000, signal);
      if (res.exitCode !== 0) {
        return JSON.stringify({
          error: `写入文件失败 (exit code ${res.exitCode}): ${res.stderr.trim() || '请检查文件类型、链接、权限和远端工具支持'}`,
          path,
        });
      }
      if (res.truncated || res.stdout.trim() !== String(bytes.length)) {
        return JSON.stringify({ error: '未能确认远端写入字节数，请核对文件', path });
      }
      return JSON.stringify({
        success: true,
        path,
        bytes_written: bytes.length,
        ...(originalHash ? { patched: true } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return JSON.stringify({ error: `写入文件失败: ${msg}`, path });
    }
  }
}

// 线性单遍剥离 HTML 注释、不可见块与标签，避免未闭合标签/注释在 512KiB 网页上触发 O(N²) 正则回溯。
function stripHtmlLinear(raw: string): string {
  // 只对已匹配的 ASCII 标签名做大小写转换。全文转小写可能把 İ 展开为两个码点，破坏原文偏移。
  const out: string[] = [];
  let noCommentEnd = false;
  const noBlockEnd = new Set<string>();
  let i = 0;

  while (i < raw.length) {
    const lt = raw.indexOf('<', i);
    if (lt < 0) {
      out.push(raw.slice(i));
      break;
    }
    if (lt > i) out.push(raw.slice(i, lt));

    if (!noCommentEnd && raw.startsWith('<!--', lt)) {
      const end = raw.indexOf('-->', lt + 4);
      if (end >= 0) {
        i = end + 3;
        continue;
      }
      noCommentEnd = true;
    }

    const gt = raw.indexOf('>', lt + 1);
    if (gt < 0) {
      out.push(raw.slice(lt));
      break;
    }

    const tagInner = raw.slice(lt + 1, gt);
    const blockTag = /^(script|style|svg|noscript)(?=[\s/>]|$)/i.exec(tagInner)?.[1].toLowerCase();
    if (blockTag && !noBlockEnd.has(blockTag)) {
      const close = new RegExp(`</${blockTag}\\s*>`, 'gi');
      close.lastIndex = gt + 1;
      if (close.test(raw)) {
        i = close.lastIndex;
        continue;
      }
      noBlockEnd.add(blockTag);
    }

    if (/^\/(?:p|div|h[1-6]|li|tr|article|section|header|footer)$/i.test(tagInner) ||
        /^(?:br|hr)\s*\/?$/i.test(tagInner)) {
      out.push('\n');
    } else {
      out.push(' ');
    }
    i = gt + 1;
  }

  return out.join('');
}

export function extractReadableText(raw: string, contentType: string): string {
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return raw;
    }
  }

  let text = stripHtmlLinear(raw);
  text = decodeHtmlEntities(text);
  text = text.replace(/\r\n?/g, '\n');
  text = text.replace(/[ \t]+/g, ' ');
  // Scan each whitespace run once, including blank lines separated by spaces.
  return text.replace(/\s+/g, run => {
    const first = run.indexOf('\n');
    const last = run.lastIndexOf('\n');
    if (first < 0 || first === last) return run;
    return run.slice(0, first) + '\n\n' + run.slice(last + 1);
  }).trim();
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number.parseInt(code, 10);
      return !Number.isNaN(n) && n > 0 && n < 65536 ? String.fromCharCode(n) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const n = Number.parseInt(hex, 16);
      return !Number.isNaN(n) && n > 0 && n < 65536 ? String.fromCharCode(n) : '';
    });
}

function encodeUtf8Base64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
