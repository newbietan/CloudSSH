import { defineConfig, devices } from '@playwright/test';

const port = process.env.CLOUDSSH_E2E_PORT ?? '4173';
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid CLOUDSSH_E2E_PORT');
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI
    ? [
        ['github'],
        ['html', { open: 'never' }],
        ['json', { outputFile: 'test-results/results.json' }],
      ]
    : 'list',
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    serviceWorkers: 'block',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'webkit-mobile',
      testMatch: [
        /(?:agent-responses|agent-recovery|api-isolation|auth-challenge|none-auth|connection-recovery|ios-ime|sftp-panel-actions|version-notice)\.spec\.ts/,
        /terminal-(?:touch-scroll|focus-report|drawer)\.spec\.ts/,
        /mobile-(?:selection|sftp|terminal-actions|terminal|user-space|glass)\.spec\.ts/,
        /pwa\.spec\.ts/,
        /terminal-(?:clipboard|remote-copy)\.spec\.ts/,
        /(?:theme-background|local-fonts|sftp-(?:list-selection|folder-upload)|server-modal-layout|modal-themes|app-bootstrap|admin-github-binding|mcp(?:-access)?|rdp-devices)\.spec\.ts/,
      ],
      use: { ...devices['iPhone 13'] },
    },
  ],
  webServer: {
    command: `pnpm --dir frontend exec vite --mode e2e --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    env: {
      E2E_TEST: 'true',
    },
    // Never reuse a normal dev server without E2E isolation or silently switch ports.
    reuseExistingServer: false,
    timeout: 120_000,
  },
  outputDir: 'test-results',
});
