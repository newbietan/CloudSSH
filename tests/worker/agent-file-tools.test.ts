import { spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentExecChannel } from '../../src/worker/agent/exec-channel';
import {
  isBlockedFilePath,
  needsFileReadConfirmation,
  needsFileWriteConfirmation,
  normalizeSecurityPath,
} from '../../src/worker/agent/safety';
import { TerminalContext } from '../../src/worker/agent/terminal-context';
import { extractReadableText, ToolExecutor } from '../../src/worker/agent/tool-executor';
import { parseToolArguments } from '../../src/worker/agent/tools';

function makeExecutor(execHandler?: (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>) {
  const defaultExec = async (_command: string) => ({
    stdout: '',
    stderr: '',
    exitCode: 0,
  });
  const execCommand = vi.fn(execHandler || defaultExec);
  const askConfirmation = vi.fn(async () => true);
  const executor = new ToolExecutor(
    new TerminalContext(),
    execCommand,
    askConfirmation,
    undefined
  );
  return { executor, execCommand, askConfirmation };
}

function makeShellExecutor(setup = '', shell = '/bin/sh') {
  const cwd = mkdtempSync(join(tmpdir(), 'cloudssh-file-tools-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const fixture = makeExecutor(async (command) => {
    const result = spawnSync(shell, ['-c', `${setup}\n${command}`], {
      cwd, encoding: 'utf8', timeout: 5000,
    });
    if (result.error) throw result.error;
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? -1 };
  });
  return { cwd, ...fixture };
}

it('合并网页空白行，保留单行缩进，不把普通空格当换行', () => {
  expect(extractReadableText('a\n  b\n \t\n\n\nc', 'text/plain')).toBe('a\n b\n\nc');
  expect(extractReadableText('a\n' + '\n '.repeat(80_000) + '\nb', 'text/plain')).toBe('a\n\nb');
});

describe('File Security Rules (safety.ts)', () => {
  describe('normalizeSecurityPath', () => {
    it('normalizes relative and absolute paths and resolves dot components', () => {
      expect(normalizeSecurityPath('/var/log/../../etc/nginx/nginx.conf')).toBe('/etc/nginx/nginx.conf');
      expect(normalizeSecurityPath('/etc/./passwd')).toBe('/etc/passwd');
      expect(normalizeSecurityPath('app/src/../../etc/shadow')).toBe('etc/shadow');
      expect(normalizeSecurityPath('/a/b/c/../../d')).toBe('/a/d');
      expect(normalizeSecurityPath(' project/./file ')).toBe(' project/file ');
    });
  });

  describe('isBlockedFilePath', () => {
    it('blocks raw block devices and special virtual files', () => {
      expect(isBlockedFilePath('/dev/sda').blocked).toBe(true);
      expect(isBlockedFilePath('/dev/nvme0n1p1').blocked).toBe(true);
      expect(isBlockedFilePath('/proc/sys/vm/drop_caches').blocked).toBe(true);
      expect(isBlockedFilePath('/sys/kernel/debug').blocked).toBe(true);
    });

    it('allows normal paths and /dev/null', () => {
      expect(isBlockedFilePath('/dev/null').blocked).toBe(false);
      expect(isBlockedFilePath('/home/user/test.txt').blocked).toBe(false);
      expect(isBlockedFilePath('/etc/nginx/nginx.conf').blocked).toBe(false);
    });
  });

  describe('needsFileReadConfirmation', () => {
    it('requires confirmation when reading shadow passwords or private keys', () => {
      expect(needsFileReadConfirmation('/etc/shadow').required).toBe(true);
      expect(needsFileReadConfirmation('/etc/gshadow').required).toBe(true);
      expect(needsFileReadConfirmation('/root/.ssh/id_rsa').required).toBe(true);
      expect(needsFileReadConfirmation('/home/user/.ssh/id_ed25519').required).toBe(true);
      expect(needsFileReadConfirmation('/etc/ssl/certs/server.key').required).toBe(true);
      expect(needsFileReadConfirmation('/path/to/key.pem').required).toBe(true);
    });

    it('allows reading normal configs and logs without confirmation', () => {
      expect(needsFileReadConfirmation('/var/log/nginx/access.log').required).toBe(false);
      expect(needsFileReadConfirmation('/etc/nginx/nginx.conf').required).toBe(false);
      expect(needsFileReadConfirmation('/home/user/app/index.js').required).toBe(false);
    });
  });

  describe('needsFileWriteConfirmation', () => {
    it('requires confirmation for writing system files, boot, binaries, cron, and ssh keys', () => {
      expect(needsFileWriteConfirmation('/etc/nginx/nginx.conf').required).toBe(true);
      expect(needsFileWriteConfirmation('/boot/grub/grub.cfg').required).toBe(true);
      expect(needsFileWriteConfirmation('/usr/bin/python3').required).toBe(true);
      expect(needsFileWriteConfirmation('/var/spool/cron/root').required).toBe(true);
      expect(needsFileWriteConfirmation('/home/user/.ssh/authorized_keys').required).toBe(true);
      expect(needsFileWriteConfirmation('/root/.bashrc').required).toBe(true);
    });

    it('does not require confirmation for ordinary project/app files', () => {
      expect(needsFileWriteConfirmation('/home/user/app/server.js').required).toBe(false);
      expect(needsFileWriteConfirmation('/tmp/test.log').required).toBe(false);
      expect(needsFileWriteConfirmation('/var/www/html/index.html').required).toBe(false);
    });
  });
});

describe('Tool Argument Parsing (tools.ts)', () => {
  it('preserves Markdown fences inside valid structured file content', () => {
    const content = '# Example\n\n```text\nhello\n```';
    expect(parseToolArguments('write_file', JSON.stringify({ path: 'README.md', content })).content).toBe(content);
  });

  it('parses read_file arguments correctly', () => {
    const parsed = parseToolArguments(
      'read_file',
      JSON.stringify({ path: '/etc/nginx/nginx.conf', offset: 10, limit: 50 })
    );
    expect(parsed.path).toBe('/etc/nginx/nginx.conf');
    expect(parsed.offset).toBe(10);
    expect(parsed.limit).toBe(50);
  });

  it('allows null offset and limit for read_file', () => {
    const parsed = parseToolArguments(
      'read_file',
      JSON.stringify({ path: '/var/log/syslog' })
    );
    expect(parsed.path).toBe('/var/log/syslog');
    expect(parsed.offset).toBeNull();
    expect(parsed.limit).toBeNull();
  });

  it.each(['\n\n', '    '])('空白补丁 %j 不能变成全量覆盖', async search => {
    const { executor, cwd } = makeShellExecutor();
    const file = join(cwd, 'sample');
    writeFileSync(file, 'first' + search + 'last');
    const args = { path: 'sample', content: 'middle', search };
    const parsed = parseToolArguments('write_file', JSON.stringify(args));
    expect(parsed.search).toBe(search);
    expect(JSON.parse(await executor.execute('write_file', parsed))).toMatchObject({ patched: true });
    expect(readFileSync(file, 'utf8')).toBe('firstmiddlelast');
  });

  it('空字符串补丁必须拒绝，不能回退全量覆盖', async () => {
    const args = { path: 'sample', content: 'abc', search: '' };
    expect(() => parseToolArguments('write_file', JSON.stringify(args))).toThrow();
    const { executor, execCommand } = makeExecutor();
    expect(JSON.parse(await executor.execute('write_file', args)).error).toBeTruthy();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('parses write_file arguments correctly with optional search', () => {
    const parsed = parseToolArguments(
      'write_file',
      JSON.stringify({
        path: '/tmp/test.txt',
        content: 'hello',
        search: 'old',
      })
    );
    expect(parsed.path).toBe('/tmp/test.txt');
    expect(parsed.content).toBe('hello');
    expect(parsed.search).toBe('old');
  });
});

describe('Agent file path identity', () => {
  it.each(['notes.txt ', ' notes.txt', ' notes.txt '])(
    'reads, patches and truncates only the exact path %j',
    async path => {
      const { executor, cwd } = makeShellExecutor();
      const other = join(cwd, 'notes.txt');
      const target = join(cwd, path);
      writeFileSync(other, 'original neighbor');
      writeFileSync(target, 'original target');
      const run = async (tool: string, args: object) => JSON.parse(
        await executor.execute(tool, parseToolArguments(tool, JSON.stringify({ path, ...args })))
      );

      expect(await run('read_file', {})).toMatchObject({ path, content: 'original target' });
      expect(await run('write_file', { search: 'original', content: 'edited' }))
        .toMatchObject({ path, success: true, patched: true });
      expect(readFileSync(target, 'utf8')).toBe('edited target');
      expect(await run('write_file', { search: null, content: '' }))
        .toMatchObject({ path, success: true, bytes_written: 0 });
      expect(readFileSync(target, 'utf8')).toBe('');
      expect(readFileSync(other, 'utf8')).toBe('original neighbor');
    }
  );

  it.each([
    ['read_file', { path: 'notes\ud800.txt' }],
    ['write_file', { path: 'notes\ud800.txt', content: 'new' }],
    ['write_file', { path: 'notes.txt', search: '\ud83d', content: 'new' }],
    ['write_file', { path: 'notes.txt', content: 'new\udc00' }],
  ] as const)('rejects lossy UTF-8 conversion in %s before file access (%#)', async (tool, args) => {
    const { executor, execCommand } = makeExecutor();
    expect(JSON.parse(await executor.execute(tool, args)).error).toBeTruthy();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['read_file', 'key🔑.pem '],
    ['write_file', '/etc/app.conf '],
  ])('keeps the exact path in %s approval and respects rejection', async (tool, path) => {
    const { executor, askConfirmation, execCommand } = makeExecutor();
    askConfirmation.mockResolvedValueOnce(false);
    const result = JSON.parse(await executor.execute(tool, { path, content: 'new' }));
    expect(result.user_rejected).toBe(true);
    expect(askConfirmation).toHaveBeenCalledWith(path, expect.stringContaining(path), undefined);
    expect(execCommand).not.toHaveBeenCalled();
  });
});

describe('ToolExecutor: read_file', () => {
  it('preserves ordinary file content matching an internal diagnostic label', async () => {
    const content = 'The sample output is __NOT_FOUND__.';
    const { executor } = makeExecutor(async () => ({
      stdout: `1\n---CLOUDSSH_FILE_DIV---\n${content}`, stderr: '', exitCode: 0,
    }));
    expect(JSON.parse(await executor.execute('read_file', { path: 'example.txt' })).content).toBe(content);
  });

  it('rejects empty path', async () => {
    const { executor } = makeExecutor();
    const res = JSON.parse(await executor.execute('read_file', { path: '' }));
    expect(res.error).toBe('路径不能为空');
  });

  it('requires confirmation on sensitive file and respects user rejection', async () => {
    const { executor, askConfirmation, execCommand } = makeExecutor();
    askConfirmation.mockResolvedValueOnce(false);

    const res = JSON.parse(await executor.execute('read_file', { path: '/etc/shadow' }));
    expect(askConfirmation).toHaveBeenCalledWith('/etc/shadow', expect.stringContaining('密码哈希'), undefined);
    expect(res.user_rejected).toBe(true);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('reads normal file successfully and returns parsed lines', async () => {
    const { executor, execCommand } = makeExecutor(async (cmd) => {
      expect(cmd).toContain('---CLOUDSSH_FILE_DIV---');
      return {
        stdout: '100\n---CLOUDSSH_FILE_DIV---\nline 1\nline 2\nline 3',
        stderr: '',
        exitCode: 0,
      };
    });

    const res = JSON.parse(
      await executor.execute('read_file', { path: '/var/log/test.log', offset: 1, limit: 10 })
    );
    expect(res.path).toBe('/var/log/test.log');
    expect(res.total_lines).toBe(100);
    expect(res.content).toBe('line 1\nline 2\nline 3');
    expect(res.truncated).toBe(false);
    expect(execCommand).toHaveBeenCalled();
  });

  it('handles file not found error', async () => {
    const { executor } = makeExecutor(async () => ({
      stdout: '__NOT_FOUND__\n',
      stderr: '',
      exitCode: 1,
    }));

    const res = JSON.parse(await executor.execute('read_file', { path: '/nonexistent.txt' }));
    expect(res.error).toContain('文件不存在');
  });

  it('handles directory error', async () => {
    const { executor } = makeExecutor(async () => ({
      stdout: '__IS_DIR__\n',
      stderr: '',
      exitCode: 1,
    }));

    const res = JSON.parse(await executor.execute('read_file', { path: '/var/log' }));
    expect(res.error).toContain('目录而非普通文件');
  });

  it.each([
    ['__UNREADABLE__', '权限'], ['__NOT_REGULAR__', '普通文件'],
  ])('报告 %s，而非空内容', async (stdout, message) => {
    const { executor } = makeExecutor(async () => ({ stdout, stderr: '', exitCode: 1 }));
    expect(JSON.parse(await executor.execute('read_file', { path: 'test' })).error).toContain(message);
  });

  it('拒绝设备，且不将管道上游读取失败误报为成功', async () => {
    const { executor, cwd } = makeShellExecutor('tail() { echo "read failed" >&2; return 1; }');
    expect(JSON.parse(await executor.execute('read_file', { path: '/dev/null' })).error).toContain('普通文件');
    writeFileSync(join(cwd, 'example'), 'data');
    expect(JSON.parse(await executor.execute('read_file', { path: 'example' })).error).toBeTruthy();
  });

  it('读取大文件时忽略登录告警和正常的提前关管，保留 offset 和行数', async () => {
    const { executor, cwd } = makeShellExecutor("trap '' PIPE; echo 'profile warning' >&2");
    writeFileSync(join(cwd, 'big'), 'skip\nline\n' + 'x'.repeat(350_000));
    const read = (limit: number) => executor.execute('read_file', { path: 'big', offset: 2, limit });
    expect(JSON.parse(await read(1))).toMatchObject({ content: 'line\n', truncated: false });
    expect(JSON.parse(await read(2))).toMatchObject({ truncated: true });
  });

  it.each(['a', 'ab', '漢'])('按 UTF-8 字节探测 64KiB 边界，末尾为 %s', async (suffix) => {
    const { executor, cwd } = makeShellExecutor();
    const prefix = '测'.repeat(21845);
    writeFileSync(join(cwd, '-n'), prefix + suffix);
    const result = JSON.parse(await executor.execute('read_file', { path: '-n' }));
    expect(result.truncated).toBe(suffix !== 'a');
    expect(result.content).toBe(prefix + (suffix === '漢' ? '' : 'a'));
  });

  it('detects binary file and refuses plain text read', async () => {
    const { executor } = makeExecutor(async () => ({
      stdout: '10\n---CLOUDSSH_FILE_DIV---\nELF\x00\x01\x02',
      stderr: '',
      exitCode: 0,
    }));

    const res = JSON.parse(await executor.execute('read_file', { path: '/bin/ls' }));
    expect(res.error).toContain('包含二进制数据');
  });
});

describe('ToolExecutor: write_file', () => {
  it('blocks dangerous block device writes outright', async () => {
    const { executor, askConfirmation, execCommand } = makeExecutor();
    const res = JSON.parse(
      await executor.execute('write_file', { path: '/dev/sda', content: 'zero' })
    );
    expect(res.blocked).toBe(true);
    expect(askConfirmation).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('asks user confirmation when writing to /etc/ and aborts if rejected', async () => {
    const { executor, askConfirmation, execCommand } = makeExecutor();
    askConfirmation.mockResolvedValueOnce(false);

    const res = JSON.parse(
      await executor.execute('write_file', { path: '/etc/nginx/nginx.conf', content: 'new config' })
    );
    expect(askConfirmation).toHaveBeenCalledWith(
      '/etc/nginx/nginx.conf',
      expect.stringContaining('修改系统核心配置文件'),
      undefined
    );
    expect(res.user_rejected).toBe(true);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('独占创建同目录临时文件，保留原权限和所有者，按 UTF-8 字节回报', async () => {
    const { executor, cwd } = makeShellExecutor('umask 077');
    const path = "-name with ' spaces";
    const file = join(cwd, path);
    const content = '你好\n';
    const write = async () => JSON.parse(await executor.execute('write_file', { path, content }));
    expect(await write()).toMatchObject({ success: true, bytes_written: 7 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    rmSync(file);
    writeFileSync(file, 'old', { mode: 0o750 });
    const before = statSync(file);
    expect(await write()).toMatchObject({ success: true, bytes_written: 7 });
    const after = statSync(file);
    expect(after.ino).not.toBe(before.ino);
    expect(after).toMatchObject({ mode: before.mode, uid: before.uid, gid: before.gid });
    expect(readFileSync(file, 'utf8')).toBe(content);
    expect(readdirSync(cwd)).toEqual([path]);
  });

  it.each([['022', 0o644], ['0027', 0o640], ['077', 0o600]] as const)(
    '新文件遵循远端 umask %s，凭据仍保持私有', async (mask, mode) => {
      const shells = ['/bin/sh', ...(existsSync('/bin/zsh') ? ['/bin/zsh'] : [])];
      for (const shell of shells) {
        const { executor, cwd } = makeShellExecutor('umask ' + mask, shell);
        for (const path of ['index.html', '.env', 'id_ed25519']) {
          expect(JSON.parse(await executor.execute('write_file', { path, content: 'abc' })).success).toBe(true);
          expect(statSync(join(cwd, path)).mode & 0o777).toBe(path === 'index.html' ? mode : 0o600);
        }
      }
    }
  );

  it.each([
    'base64() { printf x; return 0; }',
    'base64() { printf x; return 1; }',
    'chmod() { return 1; }',
    `stat() {
      if [ "$3" = ./config ]; then echo '1 1000 1001 644 1 1'; else echo '1 1001 1001 600 1 2'; fi
    }
    chown() { return 1; }`,
    'mv() { return 1; }',
  ])('失败时保留原件并清理临时文件：%s', async (setup) => {
    const { executor, cwd } = makeShellExecutor(setup);
    writeFileSync(join(cwd, 'config'), 'old');
    const result = JSON.parse(await executor.execute('write_file', { path: 'config', content: 'new' }));
    expect(result.error).toBeTruthy();
    expect(readFileSync(join(cwd, 'config'), 'utf8')).toBe('old');
    expect(readdirSync(cwd)).toEqual(['config']);
  });

  it.each(['symlink', 'hardlink', 'dangling'])('拒绝覆盖链接：%s', async (kind) => {
    const { executor, cwd } = makeShellExecutor();
    const file = join(cwd, 'original');
    const link = join(cwd, 'link');
    writeFileSync(file, 'old');
    if (kind === 'hardlink') linkSync(file, link);
    else symlinkSync(kind === 'dangling' ? 'missing' : file, link);
    for (const search of [null, 'old']) {
      const result = JSON.parse(await executor.execute('write_file', { path: 'link', content: 'new', search }));
      expect(result.error).toBeTruthy();
    }
    expect(readFileSync(file, 'utf8')).toBe('old');
    expect(readdirSync(cwd).sort()).toEqual(['link', 'original']);
  });

  it('命令上限按 Base64 编码后的字节计算，不派发过长命令', async () => {
    const { executor, execCommand } = makeExecutor();
    const result = JSON.parse(await executor.execute('write_file', {
      path: 'example', content: '字'.repeat(17000),
    }));
    expect(result.error).toContain('命令');
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('拒绝长度超限的补丁，不派发过长命令', async () => {
    const { executor, execCommand } = makeExecutor(async () => ({
      stdout: Buffer.from('old' + '字'.repeat(20000)).toString('base64'), stderr: '', exitCode: 0,
    }));
    const result = JSON.parse(await executor.execute('write_file', { path: 'config', search: 'old', content: 'new' }));
    expect(result.error).toContain('命令');
    expect(execCommand).toHaveBeenCalledOnce();
  });

  it('没有可信的远端字节数时不报告成功', async () => {
    const { executor } = makeExecutor(async () => ({ stdout: '42\n', stderr: '', exitCode: 0 }));
    expect(JSON.parse(await executor.execute('write_file', { path: 'example', content: 'hello' })).error).toBeTruthy();
  });

  describe('patch mode (search provided)', () => {
    it('refuses to overwrite a file when the real exec capture has discarded its middle', async () => {
      const channel = new AgentExecChannel();
      const original = new TextEncoder().encode('UNIQUE\n' + 'x'.repeat(600_000));
      for (let offset = 0; offset < original.length; offset += 32_768) {
        channel.onData(original.subarray(offset, offset + 32_768));
      }
      channel.onExitStatus(0);
      channel.onClose();
      const captured = await channel.getClosedPromise();
      expect(captured.stdout).toContain('输出过长已截断');
      const { executor, execCommand } = makeExecutor(async () => captured);

      const result = JSON.parse(await executor.execute('write_file', {
        path: '/home/user/large.conf', search: 'UNIQUE', content: 'CHANGED',
      }));

      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(result.success).not.toBe(true);
      expect(result.error).toContain('截断');
    });

    it('保留 BOM，且不因无关的 shell 告警拒绝补丁', async () => {
      const { executor, cwd } = makeShellExecutor('echo warning >&2');
      writeFileSync(join(cwd, 'file'), '\uFEFFold\n');
      const result = JSON.parse(await executor.execute('write_file', { path: 'file', search: 'old', content: 'new' }));
      expect(result.patched).toBe(true);
      expect(readFileSync(join(cwd, 'file'), 'utf8')).toBe('\uFEFFnew\n');
    });

    it.each([0, 255])('非文本字节 %i 不应被替换后写回', async invalid => {
      const { executor, cwd, execCommand } = makeShellExecutor();
      const bytes = Buffer.from([97, 98, 99, invalid]);
      writeFileSync(join(cwd, 'file'), bytes);
      const result = JSON.parse(await executor.execute('write_file', { path: 'file', search: 'abc', content: 'xyz' }));
      expect(result.error).toBeTruthy();
      expect(execCommand).toHaveBeenCalledOnce();
      expect(readFileSync(join(cwd, 'file'))).toEqual(bytes);
    });

    it('提交前检测同一 inode、同尺寸的并发写入', async () => {
      const { executor, cwd } = makeShellExecutor(
        'if [ -f marker ]; then printf other > file; else touch marker; fi'
      );
      writeFileSync(join(cwd, 'file'), 'first');
      const result = JSON.parse(await executor.execute('write_file', { path: 'file', search: 'first', content: 'last' }));
      expect(result.error).toBeTruthy();
      expect(readFileSync(join(cwd, 'file'), 'utf8')).toBe('other');
      expect(readdirSync(cwd).sort()).toEqual(['file', 'marker']);
    });

    it.each(['price=$&', "prefix=$`; suffix=$'", 'literal=$$ and $1\n下一行'])
      ('preserves replacement text literally: %s', async (replacement) => {
        const { executor, execCommand, cwd } = makeShellExecutor();
        const path = 'config';
        writeFileSync(join(cwd, path), 'before OLD after\n');
        const result = JSON.parse(await executor.execute('write_file', {
          path, search: 'OLD', content: replacement,
        }));
        expect(result.success).toBe(true);
        expect(execCommand).toHaveBeenCalledTimes(2);
        expect(readFileSync(join(cwd, path), 'utf8')).toBe(`before ${replacement} after\n`);
      });

    it('returns error if search text is not in file', async () => {
      const { executor } = makeExecutor(async () => ({
        stdout: Buffer.from('server { listen 80; }').toString('base64'),
        stderr: '', exitCode: 0,
      }));

      const res = JSON.parse(
        await executor.execute('write_file', {
          path: '/home/user/nginx.conf',
          content: 'listen 443;',
          search: 'listen 8080;',
        })
      );
      expect(res.error).toContain('未在文件中找到匹配的原始文本');
    });

    it.each([
      ['listen 80;\nother;\nlisten 80;', 'listen 80;', 2],
      ['aaa', 'aa', 2],
      ['left\n\n\nright', '\n\n', 2],
      ['ababa aba', 'aba', 3],
    ] as const)('rejects ambiguous matches in %j, including overlaps', async (original, search, count) => {
      const { executor, execCommand } = makeExecutor(async () => ({
        stdout: Buffer.from(original).toString('base64'), stderr: '', exitCode: 0,
      }));
      const res = JSON.parse(await executor.execute('write_file', {
        path: '/home/user/nginx.conf', content: 'listen 443;', search,
      }));
      expect(res.error).toContain('出现多次');
      expect(res.occurrences).toBe(count);
      expect(execCommand).toHaveBeenCalledOnce();
    });

    it('patches a unique match when the decoder only accepts -D', async () => {
      const { executor, execCommand, cwd } = makeShellExecutor(`base64() {
        if [ "$#" -eq 0 ]; then command base64; return; fi
      [ "$1" = -D ] || return 1
        command base64 -d
      }`);
      writeFileSync(join(cwd, 'nginx.conf'), 'server {\n    listen 80;\n}\n');
      const res = JSON.parse(
        await executor.execute('write_file', {
          path: 'nginx.conf',
          content: '    listen 443;',
          search: '    listen 80;',
        })
      );
      expect(res.success).toBe(true);
      expect(res.patched).toBe(true);
      expect(execCommand).toHaveBeenCalledTimes(2); // 1 read + 1 write
      expect(readFileSync(join(cwd, 'nginx.conf'), 'utf8')).toBe('server {\n    listen 443;\n}\n');
    });

    it('允许空字符串与纯空白 content（补丁删行与创建空文件），仍拒绝空 search', async () => {
      const { executor, cwd } = makeShellExecutor();
      writeFileSync(join(cwd, 'app.conf'), 'keep=1\ndebug=on\n');

      const delArgs = parseToolArguments(
        'write_file',
        JSON.stringify({ path: 'app.conf', search: 'debug=on\n', content: '' })
      );
      expect(delArgs).toEqual({ path: 'app.conf', search: 'debug=on\n', content: '' });
      const delRes = JSON.parse(await executor.execute('write_file', delArgs));
      expect(delRes.success).toBe(true);
      expect(delRes.patched).toBe(true);
      expect(readFileSync(join(cwd, 'app.conf'), 'utf8')).toBe('keep=1\n');

      const wsArgs = parseToolArguments(
        'write_file',
        JSON.stringify({ path: 'app.conf', search: 'keep=1', content: '  ' })
      );
      const wsRes = JSON.parse(await executor.execute('write_file', wsArgs));
      expect(wsRes.success).toBe(true);
      expect(readFileSync(join(cwd, 'app.conf'), 'utf8')).toBe('  \n');

      const emptyArgs = parseToolArguments(
        'write_file',
        JSON.stringify({ path: '.gitkeep', content: '', search: null })
      );
      const emptyRes = JSON.parse(await executor.execute('write_file', emptyArgs));
      expect(emptyRes.success).toBe(true);
      expect(emptyRes.bytes_written).toBe(0);
      expect(readFileSync(join(cwd, '.gitkeep'), 'utf8')).toBe('');

      expect(() =>
        parseToolArguments('write_file', JSON.stringify({ path: 'app.conf', search: '', content: '' }))
      ).toThrow('Empty string argument');
    });
  });
});
