/**
 * One-off: log in to Untappd in a real browser window and save the session
 * cookies so untappd-sync.mjs can page back through full check-in history.
 *
 * Usage:
 *   cd scripts && node untappd-login.mjs
 *   gh secret set UNTAPPD_SESSION < untappd-session.json
 *
 * Re-run both steps whenever the sync reports the session has expired.
 * untappd-session.json is a credential — it is gitignored, never commit it.
 *
 * Chrome is started as a normal process (no Playwright automation flags) so
 * Google / Apple sign-in doesn't reject it as an "insecure browser". We only
 * attach over CDP after the login has finished, to read the cookies.
 */

import { chromium } from 'playwright'
import { spawn } from 'child_process'
import { existsSync, writeFileSync, mkdtempSync, rmSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { tmpdir } from 'os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const outPath = join(__dirname, 'untappd-session.json')
const PORT = 9223

const candidates = [
  process.env.CHROME_PATH,
  process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'),
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
].filter(Boolean)
const chromePath = candidates.find(p => existsSync(p))
if (!chromePath) {
  console.error('Could not find Chrome. Set CHROME_PATH to chrome.exe and re-run.')
  process.exit(1)
}

// Fresh throwaway profile — Chrome refuses remote debugging on the default one
const profileDir = mkdtempSync(join(tmpdir(), 'untappd-login-'))
const chrome = spawn(chromePath, [
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profileDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  'https://untappd.com/login',
], { stdio: 'ignore' })

const cleanup = () => {
  try { chrome.kill() } catch {}
  setTimeout(() => { try { rmSync(profileDir, { recursive: true, force: true }) } catch {} }, 1000)
}

console.log('Log in to Untappd in the Chrome window (waiting up to 5 minutes)...')

// Watch tab URLs via the plain HTTP endpoint — this doesn't attach a debugger
// to the page, so the sign-in flow sees an ordinary browser.
const sleep = ms => new Promise(r => setTimeout(r, ms))
const deadline = Date.now() + 5 * 60_000
let done = false
while (Date.now() < deadline) {
  await sleep(2000)
  const tabs = await fetch(`http://127.0.0.1:${PORT}/json`).then(r => r.json()).catch(() => null)
  if (!tabs) continue
  const onUntappd = tabs.some(t => t.type === 'page' && /^https:\/\/untappd\.com\/(?!login)/.test(t.url))
  const signingIn = tabs.some(t => t.type === 'page' && /\/login|accounts\.google|appleid\.apple|facebook\.com/.test(t.url))
  if (onUntappd && !signingIn) { done = true; break }
}

if (!done) {
  console.error('Timed out waiting for login.')
  cleanup()
  process.exit(1)
}

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
const context = browser.contexts()[0]
const page = context.pages().find(p => p.url().startsWith('https://untappd.com')) ?? context.pages()[0]
await page.waitForLoadState('domcontentloaded').catch(() => {})
if (!(await page.content()).includes('/logout')) {
  console.error("Untappd page doesn't look logged in — try again.")
  await browser.close()
  cleanup()
  process.exit(1)
}

// Cloudflare clearance cookies are bound to this machine's IP — drop them,
// CI gets its own when it loads the homepage.
const cookies = (await context.cookies())
  .filter(c => c.domain.includes('untappd.com'))
  .filter(c => !c.name.startsWith('cf_') && !c.name.startsWith('__cf'))

writeFileSync(outPath, JSON.stringify({ cookies, origins: [] }))
await browser.close()
cleanup()

console.log(`Saved ${cookies.length} cookies to ${outPath}`)
console.log('Now run:  gh secret set UNTAPPD_SESSION < untappd-session.json')
