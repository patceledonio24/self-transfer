import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  workers: 2,
  reporter: 'line',
  projects: [
    { name: 'iphone', use: devices['iPhone 15 Pro Max'] },
    { name: 'desktop', use: devices['Desktop Chrome'] },
  ],
})
