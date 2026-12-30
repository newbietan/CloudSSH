import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalContext } from '../../src/worker/agent/terminal-context';
import { extractReadableText, ToolExecutor } from '../../src/worker/agent/tool-executor';
import { parseToolArguments } from '../../src/worker/agent/tools';

// =====================================================================
// tool-executor.test.ts
// ---------------------------------------------------------------
// Agent 工具层的输出有界化回归：
//   1. docker_manage(logs) 必须是有界查看 —— 拒绝无限流式 -f/--follow，
//      未显式指定 --tail 时强制追加 --tail 200。
//   2. 所有 exec 类工具结果在进入 LLM 上下文前做 head/tail 截断，
//      防止大输出把后续每轮 LLM 请求体撑爆（弱网环境下的核心诱因）。
// =====================================================================

function makeExecutor(execResult: {
  stdout: string;
  stderr: string;
  exitCode: number;
}) {
  const execCommand = vi.fn(
    async (command: string): Promise<typeof execResult> => execResult
  );
  const askConfirmation = vi.fn(async () => true);
  const executor = new ToolExecutor(
    new TerminalContext(),
    execCommand,
    askConfirmation,
    undefined
  );
  return { executor, execCommand, askConfirmation };
}

describe('确认取消与监听器清理', () => {
  it('确认成功后移除 abort 监听器，并向确认拥有者传递 signal', async () => {
    const { executor, askConfirmation } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await executor.execute('execute_command', { command: 'rm file' }, controller.signal);
    expect(askConfirmation).toHaveBeenCalledWith('rm file', expect.any(String), controller.signal);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('等待期间取消不执行任何 SSH 命令，且不保留监听器', async () => {
    const { executor, askConfirmation, execCommand } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    askConfirmation.mockImplementation(() => new Promise<boolean>(() => {}));
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const run = executor.execute('execute_command', { command: 'rm file' }, controller.signal);
    await Promise.resolve();
    controller.abort();
    expect(JSON.parse(await run).status).toBe('cancelled');
    expect(execCommand).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

describe('动态命令确认 — 实测绕过不再直接执行', () => {
  it.each(['eval "rm -rf /"', 'base64 -d|sh', 'rm${IFS}-rf${IFS}/'])(
    '拒绝确认后不派发命令：%s', async (command) => {
      const { executor, execCommand, askConfirmation } = makeExecutor({
        stdout: '', stderr: '', exitCode: 0,
      });
      askConfirmation.mockResolvedValue(false);
      const result = JSON.parse(await executor.execute('execute_command', { command }));
      expect(askConfirmation).toHaveBeenCalledOnce();
      expect(execCommand).not.toHaveBeenCalled();
      expect(result.user_rejected).toBe(true);
    }
  );

  it('直接 rm -rf / 仍阻断，不降级为可确认执行', async () => {
    const { executor, execCommand, askConfirmation } = makeExecutor({
      stdout: '', stderr: '', exitCode: 0,
    });
    const result = JSON.parse(await executor.execute('execute_command', { command: 'rm -rf /' }));
    expect(result.blocked).toBe(true);
    expect(execCommand).not.toHaveBeenCalled();
    expect(askConfirmation).not.toHaveBeenCalled();
  });
});

describe('docker_manage(logs) — 日志查看必须是有界的', () => {
  it('未指定 --tail 时强制追加 --tail 200', async () => {
    const { executor, execCommand } = makeExecutor({ stdout: 'ok', stderr: '', exitCode: 0 });
    const result = await executor.execute(
      'docker_manage',
      { action: 'logs', target: 'blog-backend' },
      undefined
    );
    expect(execCommand).toHaveBeenCalledOnce();
    expect(execCommand.mock.calls[0][0]).toBe('docker logs --tail 200 blog-backend');
    expect(JSON.parse(result).exit_code).toBe(0);
  });

  it('带其它选项（如 --since）时同样补齐 --tail', async () => {
    const { executor, execCommand } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    await executor.execute(
      'docker_manage',
      { action: 'logs', target: 'blog-backend', options: '--since 24h' },
      undefined
    );
    expect(execCommand.mock.calls[0][0]).toBe('docker logs --since 24h --tail 200 blog-backend');
  });

  it('已显式携带 --tail 时不重复追加', async () => {
    const { executor, execCommand } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    await executor.execute(
      'docker_manage',
      { action: 'logs', target: 'blog-backend', options: '--tail 500' },
      undefined
    );
    expect(execCommand.mock.calls[0][0]).toBe('docker logs --tail 500 blog-backend');
  });

  it('拒绝无限流式 -f / --follow：不执行任何命令并返回明确错误', async () => {
    for (const options of ['-f', '--follow', '-f --tail 10', '--tail 10 --follow']) {
      const { executor, execCommand } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
      const result = await executor.execute(
        'docker_manage',
        { action: 'logs', target: 'blog-backend', options },
        undefined
      );
      expect(execCommand).not.toHaveBeenCalled();
      const parsed = JSON.parse(result);
      expect(parsed.blocked).toBe(true);
      expect(parsed.stderr).toContain('不允许');
    }
  });

  it.each([
    '-fn 50', '-ftn100', '--follow=1', '--follow=TRUE', '--follow=t', '--follow=false',
    '--tail 5; rm -rf /', '--tail all', '--tail 0', '--tail -1', '--tail 1001', '--tail 1.5',
    '--tail 10 -n 10', '--tail', '--tail=5=6', '--since --tail 2', '--since 2h\n',
    '-t\r--tail 2', '--until -f', '--host=tcp://other', 'other', '--',
  ])('拒绝非法 options，不执行净化后的替代命令：%j', async (options) => {
    const args = { action: 'logs', target: 'web', options };
    expect(() => parseToolArguments('docker_manage', JSON.stringify(args))).toThrow();
    const { executor, execCommand, askConfirmation } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    expect(JSON.parse(await executor.execute('docker_manage', args)).blocked).toBe(true);
    expect(execCommand).not.toHaveBeenCalled();
    expect(askConfirmation).not.toHaveBeenCalled();
  });
});

describe('service_manage / docker_manage 严格校验与授权', () => {
  it.each([
    ['service_manage', { action: 'reload', service: 'nginx' }],
    ['service_manage', { action: 'start', service: '--help' }],
    ['service_manage', { action: 'stop', service: 'app\n' }],
    ['service_manage', { action: 'status', service: '' }],
    ['docker_manage', { action: 'exec', target: 'web' }],
    ['docker_manage', { action: 'ps', target: 'web' }],
    ['docker_manage', { action: 'images', options: '--tail 1' }],
    ['docker_manage', { action: 'ps', options: '\n' }],
    ['docker_manage', { action: 'inspect', target: '--help' }],
    ['docker_manage', { action: 'stop', target: 'web app' }],
    ['docker_manage', { action: 'rm', target: 'web', options: '--force' }],
    ['docker_manage', { action: 'rmi', target: '-f' }],
    ['docker_manage', { action: 'restart', target: 'web\nid' }],
    ['docker_manage', { action: 'logs', target: '-f' }],
    ['docker_manage', { action: 'logs', target: 'web --follow' }],
    ['docker_manage', { action: 'logs', target: null }],
    ['docker_manage', { action: 'logs', target: ['web'] }],
  ] as const)('拒绝 %s %j，不提交审批', async (tool, args) => {
    const { executor, execCommand, askConfirmation } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    expect(() => parseToolArguments(tool, JSON.stringify(args))).toThrow();
    expect(JSON.parse(await executor.execute(tool, args))).toMatchObject({ executed: false, exit_code: -1 });
    expect(execCommand).not.toHaveBeenCalled();
    expect(askConfirmation).not.toHaveBeenCalled();
  });

  it.each([
    [{ action: 'ps' }, 'docker ps -a'],
    [{ action: 'ps', options: '-aq --filter status=running' }, 'docker ps -aq --filter status=running'],
    [{ action: 'images', options: '--digests --no-trunc' }, 'docker images --digests --no-trunc'],
    [{ action: 'inspect', target: 'app:1' }, 'docker inspect app:1'],
    [{ action: 'logs', target: 'web', options: '--tail=1000 -t' }, 'docker logs --tail=1000 -t web'],
    [{ action: 'logs', target: 'web', options: '-n 1 --since=1h' }, 'docker logs -n 1 --since=1h web'],
    [{ action: 'status', service: 'worker@2.service' }, 'systemctl status worker@2.service'],
  ] as const)('支持常用安全参数：%j', async (args, expected) => {
    const { executor, execCommand, askConfirmation } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    const tool = 'service' in args ? 'service_manage' : 'docker_manage';
    await executor.execute(tool, parseToolArguments(tool, JSON.stringify(args)));
    expect(execCommand.mock.calls[0][0]).toBe(expected);
    expect(askConfirmation).not.toHaveBeenCalled();
  });

  it.each([
    ['docker_manage', { action: 'rm', target: 'web' }, 'docker rm web'],
    ['docker_manage', { action: 'stop', target: 'web' }, 'docker stop web'],
    ['docker_manage', { action: 'restart', target: 'web' }, 'docker restart web'],
    ['docker_manage', { action: 'rmi', target: 'reg:5000/org/app:v1' }, 'docker rmi reg:5000/org/app:v1'],
    ['service_manage', { action: 'stop', service: 'app' }, 'systemctl stop app'],
    ['service_manage', { action: 'disable', service: 'app' }, 'systemctl disable app'],
  ] as const)('危险操作按实际命令确认一次：%s %j', async (tool, args, command) => {
    const { executor, execCommand, askConfirmation } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    askConfirmation.mockResolvedValueOnce(false);
    expect(JSON.parse(await executor.execute(tool, args)).user_rejected).toBe(true);
    expect(execCommand).not.toHaveBeenCalled();
    await executor.execute(tool, args);
    expect(askConfirmation).toHaveBeenCalledTimes(2);
    expect(askConfirmation).toHaveBeenCalledWith(command, expect.any(String), undefined);
    expect(execCommand).toHaveBeenCalledOnce();
    expect(execCommand.mock.calls[0][0]).toBe(command);
  });
});

describe('工具结果进 LLM 前截断 — token budgeting', () => {
  it('小输出原样返回，不带截断标记', async () => {
    const { executor } = makeExecutor({ stdout: 'short output', stderr: '', exitCode: 0 });
    const result = await executor.execute(
      'execute_command',
      { command: 'echo short', timeout_ms: 5000 },
      undefined
    );
    const parsed = JSON.parse(result);
    expect(parsed.stdout).toBe('short output');
    expect(parsed.truncated).toBeUndefined();
    expect(parsed.exit_code).toBe(0);
  });

  it('大输出（200KB）截断到 64K 字符预算内，保留头尾并附省略计数', async () => {
    const big = 'x'.repeat(200 * 1024);
    const { executor } = makeExecutor({ stdout: big, stderr: '', exitCode: 0 });
    const result = await executor.execute(
      'execute_command',
      { command: 'cat big.log', timeout_ms: 5000 },
      undefined
    );
    const parsed = JSON.parse(result);
    expect(parsed.truncated).toBe(true);
    expect(parsed.omitted_chars).toBeGreaterThan(0);
    // 头部与尾部内容都保留
    expect(parsed.stdout.startsWith('xxx')).toBe(true);
    expect(parsed.stdout.endsWith('xxx')).toBe(true);
    expect(parsed.stdout).toContain('输出过长已截断');
    // 总长度受控（64K 预算 + 截断说明）
    expect(parsed.stdout.length).toBeLessThan(70_000);
  });
});

describe('fetch_web_content — 安全只读网页读取与清洗', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockWebFetch(handler: (url: string) => Response) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.includes('1.1.1.1') || urlStr.includes('dns-query')) {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ type: 1, data: '93.184.216.34' }],
          }),
          { headers: { 'Content-Type': 'application/dns-json' } }
        );
      }
      return handler(urlStr);
    });
  }

  it('SSRF 防御：拦截 localhost、内网与元数据地址', async () => {
    const { executor } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    const blockedUrls = [
      'http://localhost/admin',
      'http://127.0.0.1:8080',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data',
      'ftp://example.com/file',
    ];

    for (const url of blockedUrls) {
      const raw = await executor.execute('fetch_web_content', { url });
      const parsed = JSON.parse(raw);
      expect(parsed.blocked).toBe(true);
      expect(parsed.status).toBe('blocked');
    }
  });

  it('成功读取 HTML 并剥离 script/style/标签，解码实体字符', async () => {
    const { executor } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Model Hub</title>
          <style>body { color: red; }</style>
          <script>console.log("secret");</script>
        </head>
        <body>
          <h1>Minimax-H3 模型</h1>
          <p>量化版本：&quot;GPTQ-Int4&quot; &amp; &lt;AWQ&gt;</p>
          <div>显存需求：16GB</div>
        </body>
      </html>
    `;
    mockWebFetch(() =>
      new Response(html, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    );

    const raw = await executor.execute('fetch_web_content', {
      url: 'https://example.com/models/minimax-h3',
    });
    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe('succeeded');
    expect(parsed.content).toContain('Minimax-H3 模型');
    expect(parsed.content).toContain('量化版本："GPTQ-Int4" & <AWQ>');
    expect(parsed.content).toContain('显存需求：16GB');
    expect(parsed.content).not.toContain('console.log');
    expect(parsed.content).not.toContain('color: red');
  });

  it('JSON 响应格式化返回', async () => {
    const { executor } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    const data = { model: 'MiniMax-H3', quantization: ['int4', 'int8'], context_length: 32768 };
    mockWebFetch(() =>
      new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const raw = await executor.execute('fetch_web_content', {
      url: 'https://example.com/api/model-info',
    });
    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe('succeeded');
    expect(parsed.content).toContain('"MiniMax-H3"');
    expect(parsed.content).toContain('32768');
  });

  it('重定向防护：安全重定向正常跟随，重定向至内网被拦截', async () => {
    const { executor } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });

    mockWebFetch(url => {
      if (url.includes('redirect-to-internal')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1:8080/internal' },
        });
      }
      return new Response('internal page');
    });

    const raw = await executor.execute('fetch_web_content', {
      url: 'https://example.com/redirect-to-internal',
    });
    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe('blocked');
    expect(parsed.blocked).toBe(true);
  });

  it('拒绝二进制内容', async () => {
    const { executor } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    mockWebFetch(() =>
      new Response('binary data', {
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    );

    const raw = await executor.execute('fetch_web_content', {
      url: 'https://example.com/model.tar.gz',
    });
    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe('failed');
    expect(parsed.error).toContain('不支持读取二进制内容');
  });

  it('超长网页内容安全截断至 16,000 字符内', async () => {
    const { executor } = makeExecutor({ stdout: '', stderr: '', exitCode: 0 });
    const hugeHtml = `<p>${'A'.repeat(30_000)}</p>`;
    mockWebFetch(() =>
      new Response(hugeHtml, {
        headers: { 'Content-Type': 'text/html' },
      })
    );

    const raw = await executor.execute('fetch_web_content', {
      url: 'https://example.com/huge-doc',
    });
    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe('succeeded');
    expect(parsed.truncated).toBe(true);
    expect(parsed.content).toContain('内容过长已截断');
    expect(parsed.content.length).toBeLessThan(17_000);
  });

  it('合并网页空白行，保留单行缩进，不把普通空格当换行', () => {
    expect(extractReadableText('a\n  b\n \t\n\n\nc', 'text/plain')).toBe('a\n b\n\nc');
    expect(extractReadableText('a\n' + '\n '.repeat(80_000) + '\nb', 'text/plain')).toBe('a\n\nb');
  });

  it.each(['ScRiPt', 'STYLE', 'sVg', 'noScript'])(
    'extractReadableText 不让 Unicode 大小写转换改变 %s 边界',
    tag => {
      const block = `<${tag} title="İ">İ hidden</${tag.toLowerCase()} >`;
      for (const prefix of ['İstanbul ', '中文 ']) {
        const html = `${prefix}${block}尾部🙂<BR/>下一行`;
        expect(extractReadableText(html, 'text/html')).toBe(`${prefix}尾部🙂\n下一行`);
      }
    }
  );

  it('extractReadableText 线性剥离未闭合注释/脚本/标签并规范化 CRLF', () => {
    expect(
      extractReadableText(
        '<div><!-- > -->Hello<script>if (a < b) alert(1)</script><p>World</p><br/>a\r\n\r\nb</div>',
        'text/html'
      )
    ).toBe('Hello World\n\na\n\nb');

    const start = performance.now();
    for (const input of ['<!--'.repeat(30_000), '<script>'.repeat(30_000), '<'.repeat(30_000)]) {
      extractReadableText(input, 'text/html');
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});
