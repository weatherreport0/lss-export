import { access, mkdir, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';

const CONFIG_FILE = 'lss-character-jobs.json';
const EXPORT_SCRIPT = 'lss-export-characters.mjs';
const PROFILE_DIR = '.lss-browser-profile';
const LSS_HOME = 'https://longstoryshort.app/characters/digital/';
const COOKIE_URLS = [
  'https://longstoryshort.app',
  'https://api.longstoryshort.app',
];

const CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});

async function main() {
  await validateExportConfig();
  const browserPath = await findBrowser();
  const port = await getFreePort();
  const profileDir = path.resolve(process.cwd(), PROFILE_DIR);
  const startUrl = await getStartUrl();

  await mkdir(profileDir, { recursive: true });
  launchBrowser({ browserPath, port, profileDir, startUrl });
  await waitForCdp(port);

  console.log('Chrome opened in a separate LSS profile.');
  console.log('Log in to LongStoryShort in that browser window.');
  console.log('When login is complete, return here and press Enter.');
  await waitForEnter();

  const jwt = await readLssJwtFromBrowser(port);
  if (!jwt) {
    throw new Error('Could not find lss-jwt cookie. Make sure login finished in the opened browser window.');
  }

  console.log('lss-jwt cookie found. Starting export...');
  const exitCode = await runExport(jwt);
  if (exitCode !== 0) {
    throw new Error(`Export script exited with code ${exitCode}.`);
  }
}

async function validateExportConfig() {
  const configPath = path.resolve(process.cwd(), CONFIG_FILE);
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Config file not found: ${configPath}`);
    }
    throw error;
  }

  let jobs;
  try {
    jobs = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot parse ${CONFIG_FILE}: ${error.message}`);
  }

  if (!Array.isArray(jobs)) {
    throw new Error(`Cannot parse ${CONFIG_FILE}: config root must be an array.`);
  }

  const activeJobs = jobs.filter((job) => String(job.url || '').trim());
  if (!activeJobs.length) {
    throw new Error(`No LSS links found in ${CONFIG_FILE}. Fill the "url" fields first.`);
  }
}

async function findBrowser() {
  for (const filePath of CHROME_PATHS) {
    try {
      await access(filePath, constants.X_OK);
      return filePath;
    } catch {
      // Try the next browser path.
    }
  }

  throw new Error('Chrome or Edge was not found in the standard install paths.');
}

function launchBrowser({ browserPath, port, profileDir, startUrl }) {
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    startUrl,
  ];

  const child = spawn(browserPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });

  child.unref();
}

async function getStartUrl() {
  try {
    const raw = await readFile(path.resolve(process.cwd(), CONFIG_FILE), 'utf8');
    const jobs = JSON.parse(raw);
    if (Array.isArray(jobs)) {
      const first = jobs.find((job) => String(job.url || '').trim());
      if (first) {
        return first.url;
      }
    }
  } catch {
    // Fall back to the LSS character page if config is absent or invalid.
  }

  return LSS_HOME;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close(() => {
        if (port) {
          resolve(port);
        } else {
          reject(new Error('Could not allocate a local debugging port.'));
        }
      });
    });
  });
}

async function waitForCdp(port) {
  const deadline = Date.now() + 30000;
  let lastError;

  while (Date.now() < deadline) {
    try {
      const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
      if (version.webSocketDebuggerUrl) {
        return version;
      }
    } catch (error) {
      lastError = error;
    }

    await delay(250);
  }

  throw new Error(`Chrome debugging endpoint did not start: ${lastError?.message || 'timeout'}`);
}

async function readLssJwtFromBrowser(port) {
  const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
  const client = await CdpClient.connect(version.webSocketDebuggerUrl);

  try {
    const result = await client.send('Storage.getCookies');
    const cookie = findLssJwtCookie(result.cookies);
    if (cookie) {
      return cookie;
    }
  } catch {
    // Older Chromium CDP builds can expose cookies only through a page target.
  } finally {
    client.close();
  }

  return readLssJwtFromPageTarget(port);
}

async function readLssJwtFromPageTarget(port) {
  const targets = await fetchJson(`http://127.0.0.1:${port}/json`);
  const pageTarget = targets.find((target) => (
    target.type === 'page'
    && target.webSocketDebuggerUrl
    && String(target.url || '').includes('longstoryshort.app')
  )) || targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);

  if (!pageTarget) {
    return '';
  }

  const client = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
  try {
    await client.send('Network.enable');
    const result = await client.send('Network.getCookies', { urls: COOKIE_URLS });
    return findLssJwtCookie(result.cookies);
  } finally {
    client.close();
  }
}

function findLssJwtCookie(cookies = []) {
  const cookie = cookies.find((item) => (
    item.name === 'lss-jwt'
    && String(item.domain || '').includes('longstoryshort.app')
  ));
  return cookie?.value || '';
}

function runExport(jwt) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(process.cwd(), EXPORT_SCRIPT)], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LSS_JWT: jwt,
      },
      stdio: 'inherit',
    });

    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  return response.json();
}

function waitForEnter() {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdout.write('Press Enter after login...');
    process.stdin.once('data', () => {
      process.stdin.pause();
      resolve();
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class CdpClient {
  static connect(url) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const client = new CdpClient(socket);

      socket.addEventListener('open', () => resolve(client), { once: true });
      socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome DevTools Protocol.')), { once: true });
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();

    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !this.pending.has(message.id)) {
        return;
      }

      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);

      if (message.error) {
        reject(new Error(message.error.message || JSON.stringify(message.error)));
      } else {
        resolve(message.result || {});
      }
    });

    this.socket.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error('Chrome DevTools Protocol connection closed.'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(payload);
    });
  }

  close() {
    this.socket.close();
  }
}
