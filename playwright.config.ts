import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

function findLocalChromiumExecutable(): string | undefined {
  if (process.platform !== 'win32') {
    return undefined;
  }
  const cacheDir = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  if (!fs.existsSync(cacheDir)) {
    return undefined;
  }
  const candidates = fs
    .readdirSync(cacheDir)
    .filter((entry) => entry.startsWith('chromium-'))
    .sort()
    .reverse();

  for (const dir of candidates) {
    const exe = path.join(cacheDir, dir, 'chrome-win64', 'chrome.exe');
    if (fs.existsSync(exe)) {
      return exe;
    }
  }
  return undefined;
}

const chromiumExecutablePath = findLocalChromiumExecutable();
const externalBaseUrl = process.env.PLAYWRIGHT_BASE_URL;

export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './scripts/generate-fixtures.mjs',
  timeout: 60_000,
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: externalBaseUrl || 'http://127.0.0.1:4173',
    headless: true,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: chromiumExecutablePath
          ? { executablePath: chromiumExecutablePath }
          : undefined,
      },
    },
    {
      name: 'firefox',
      use: {
        ...devices['Desktop Firefox'],
      },
    },
    {
      name: 'webkit',
      use: {
        ...devices['Desktop Safari'],
      },
    },
  ],
  webServer: externalBaseUrl
    ? undefined
    : {
        command: 'npm run preview -- --host 127.0.0.1 --port 4173 --strictPort',
        url: 'http://127.0.0.1:4173',
        reuseExistingServer: false,
        timeout: 30_000,
      },
});
