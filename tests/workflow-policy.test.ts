import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflowDir = new URL('../.github/workflows/', import.meta.url);
const workflows = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file));
const readWorkflow = (file: string) =>
  readFileSync(new URL(file, workflowDir), 'utf8').replace(/\r\n/g, '\n');
const readDeployJob = (name: string) =>
  readWorkflow('deploy.yml').split(`\n  ${name}:\n`)[1]?.split(/^  [\w-]+:\n/m)[0] ?? '';

describe('Fork 工作流执行策略', () => {
  // This source-level contract checks every job, including future workflows.
  // A step-level guard is too late: it would still allocate a runner/matrix.
  it.each(workflows.filter((file) => file !== 'sync-upstream.yml'))(
    '%s 的所有 job 仅在维护者仓库中执行',
    (file) => {
      const jobs = readWorkflow(file).split('\njobs:\n')[1] ?? '';
      const jobHeaders = jobs.match(/^  [\w-]+:$/gm) ?? [];
      const ownerGuards = jobs.match(/^    if: (?:>-\n      )?github\.repository_owner == 'newbietan'(?: &&[^\n]*)?$/gm) ?? [];
      expect(jobHeaders.length).toBeGreaterThan(0);
      expect(ownerGuards).toHaveLength(jobHeaders.length);
    }
  );

  it('builds exactly once in each deploying job, without injecting secrets into the build', () => {
    const deploy = readWorkflow('deploy.yml');
    for (const job of [readDeployJob('validate-test'), readDeployJob('deploy-production')]) {
      expect(job.match(/run: pnpm run build:frontend/g)).toHaveLength(1);
      expect(job.match(/run: pnpm exec wrangler deploy(?: --env test src\/worker\/rdp-preview-entry\.ts)?$/gm)).toHaveLength(1);
      const build = job.indexOf('run: pnpm run build:frontend');
      const deployStep = job.indexOf('      - name: Deploy verified artifact');
      expect(build).toBeLessThan(deployStep);
      expect(job.slice(0, deployStep)).not.toContain('secrets.');
      expect(job.slice(deployStep)).toContain('secrets.CLOUDFLARE_API_TOKEN');
      expect(job.slice(deployStep)).toContain('secrets.CLOUDFLARE_ACCOUNT_ID');
    }
    expect(deploy).not.toContain('run: pnpm run deploy');
    expect(deploy).not.toMatch(/^\s*continue-on-error:\s*true/m);
    expect(deploy).not.toMatch(/run: pnpm run test:e2e[^\n]*\|\|/);
  });

  it('Fork 可直接手动同步，定时同步需要显式开启', () => {
    const sync = readWorkflow('sync-upstream.yml');
    expect(sync).toMatch(/^  workflow_dispatch:$/m);
    expect(sync).toMatch(/^  schedule:$/m);
    expect(sync).toContain(
      `    if: >-
      github.event.repository.fork == true &&
      (github.event_name == 'workflow_dispatch' || vars.AUTO_SYNC_UPSTREAM == 'true')
`
    );
    expect(sync).toContain('"repos/${REPOSITORY}/merge-upstream"');
    expect(sync).toContain('-f branch=main');
    expect(sync).not.toContain('secrets.');
  });
});

describe('CI 验证和部署边界', () => {
  it('test 分支保留全量验证，main PR 和手动触发只做内容核验，不部署', () => {
    const deploy = readWorkflow('deploy.yml');
    expect(deploy).toContain('  pull_request:\n    branches: [test, main]');
    expect(deploy).toMatch(/^  workflow_dispatch:$/m);
    expect(deploy).not.toContain('pull_request_target');
    const validate = readDeployJob('validate-test');
    expect(validate).toContain("(github.event_name == 'pull_request' && github.base_ref == 'test')");
    expect(validate).toContain("((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/test')");
    for (const command of ['typecheck', 'test:e2e', 'build:frontend']) {
      expect(validate).toContain(`run: pnpm run ${command}`);
    }
    expect(validate).toContain('run: pnpm test');
    expect(validate).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/test'");
    const verify = readDeployJob('verify-production');
    expect(verify).toContain("(github.event_name == 'pull_request' && github.base_ref == 'main')");
    expect(verify).toContain("((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main')");
    expect(verify).toContain('actions: read');
    expect(verify).toContain('GH_TOKEN: ${{ github.token }}');
    expect(verify).toContain("WAIT_TEST_HEAD: ${{ github.event_name == 'pull_request' && github.head_ref == 'test' && github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.head.sha || '' }}");
    expect(verify).toContain('run: node scripts/ci-verify-tested-release.mjs');
    expect(verify).not.toMatch(/secrets\.|wrangler deploy|pnpm|always\(\)|continue-on-error/);
    // Checkout must use the current workflow event SHA (PR merge result), not PR head.
    expect(verify).not.toContain('\n          ref:');
    const production = readDeployJob('deploy-production');
    expect(production).toContain('needs: [verify-production, release-components]');
    expect(production).toContain('CLOUDSSH_LOCAL_PUBLISHED_BUILD: ${{ needs.release-components.outputs.local_id }}');
    expect(production).toMatch(/^    if: github\.repository_owner == 'newbietan' && github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'$/m);
    expect(production).toContain('pnpm install --frozen-lockfile');
    expect(production).not.toMatch(/playwright|pnpm test|typecheck|test:e2e|always\(\)/i);
  });

  it('promotes exact Local artifacts and tested Windows installers only on a verified main push', () => {
    const connector = readDeployJob('verify-connector');
    const release = readDeployJob('release-components');
    for (const job of [connector, release]) {
      expect(job).toContain("github.repository == 'newbietan/CloudSSH'");
      expect(job).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
      expect(job).not.toMatch(/always\(\)|secrets\.|pnpm|wrangler|continue-on-error/);
    }
    expect(connector).toContain('needs: verify-production');
    expect(connector).toContain('uses: ./.github/workflows/rdp-connector.yml');
    const workflow = readWorkflow('rdp-connector.yml');
    expect(workflow).toContain('  workflow_call:');
    expect(workflow).toContain('  windows-service:');
    expect(workflow).toContain('CLOUDSSH_WINDOWS_SCM_TEST: \'1\'');
    expect(workflow).not.toContain('contents: write');
    expect(readDeployJob('verify-production')).toContain('tested_run_id: ${{ steps.proof.outputs.tested_run_id }}');
    expect(release).toContain('needs: [verify-production, verify-connector]');
    expect(release).toContain('actions: read\n      contents: write');
    expect(release).toContain('ref: ${{ github.sha }}\n          persist-credentials: false');
    expect(release).toContain('TESTED_RUN_ID: ${{ needs.verify-production.outputs.tested_run_id }}');
    expect(release).toContain('TESTED_SHA: ${{ needs.verify-production.outputs.tested_sha }}');
    expect(release).toContain('run: node scripts/ci-release-components.mjs');
  });

  it('aligns test only after a proven main push deploy with an isolated repository token', () => {
    const deploy = readWorkflow('deploy.yml');
    const sync = readDeployJob('sync-released-test');
    const verify = readDeployJob('verify-production');
    expect(verify).toContain('tested_sha: ${{ steps.proof.outputs.tested_sha }}');
    expect(verify).toContain('id: proof');
    expect(readFileSync(new URL('../scripts/ci-verify-tested-release.mjs', import.meta.url), 'utf8'))
      .toContain('`tested_sha=${result.testCommit}\\n`');
    expect(sync).toContain('needs: [verify-production, deploy-production]');
    expect(sync).toContain("github.repository == 'newbietan/CloudSSH' &&");
    expect(sync).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(sync).toContain('contents: write\n      pull-requests: read');
    expect(deploy.match(/contents: write/g)).toHaveLength(2);
    expect(sync).toContain('ref: ${{ github.sha }}\n          persist-credentials: false');
    expect(sync).toContain('GH_TOKEN: ${{ github.token }}');
    expect(sync).toContain('TESTED_SHA: ${{ needs.verify-production.outputs.tested_sha }}');
    expect(sync).toContain('run: node scripts/ci-sync-released-test.mjs');
    expect(sync).not.toMatch(/secrets\.|pull_request_target|always\(\)|continue-on-error|wrangler|pnpm/);
  });

  it('只取消过期 PR 校验，不中途取消 Worker 或 Pages 部署，且 Pages 仅发布静态目录', () => {
    const deploy = readWorkflow('deploy.yml');
    expect(deploy).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(deploy).not.toContain('build-freerdp.sh');
    const pages = readWorkflow('github-pages.yml');
    expect(pages).toContain('cancel-in-progress: false');
    expect(pages).toContain('persist-credentials: false');
    expect(pages).not.toContain('"docs/**"');
    expect(pages).not.toContain('path: "docs"');
    expect(pages).toMatch(/^    if: github\.repository_owner == 'newbietan' && github\.ref == 'refs\/heads\/main'$/m);
    expect(pages).toContain('run: bash scripts/ci-wait-pages-artifact.sh');
    expect(pages.match(/uses: actions\/deploy-pages@/g)).toHaveLength(1);
    expect(pages).not.toMatch(/always\(\)|continue-on-error/);
  });

  it('互操作工作流不注入部署密钥', () => {
    const interop = readWorkflow('ssh-interop.yml');
    expect(interop).toContain('cancel-in-progress: true');
    expect(interop).not.toContain('secrets.');
  });

  it('E2E 报告在部署密钥注入前上传，失败或取消均不放行部署', () => {
    const deploy = readWorkflow('deploy.yml');
    const uploadHeader = '      - name: Upload browser test reports\n';
    const upload = deploy.split(uploadHeader)[1]?.split('\n      - name:')[0] ?? '';
    expect(upload).toContain('!cancelled()');
    expect(deploy.indexOf(uploadHeader)).toBeGreaterThan(deploy.indexOf('run: pnpm run test:e2e'));
    expect(deploy.indexOf(uploadHeader)).toBeLessThan(deploy.indexOf('env:\n          CLOUDFLARE'));
  });
});
