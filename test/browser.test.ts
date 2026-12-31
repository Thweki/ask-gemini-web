import { after, before, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { readFile, mkdtemp, writeFile, readdir, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { Gemini } from '../src/gemini.js';
import { Connection, endpointReady, GEMINI } from '../src/browser.js';
import { compileJob, execute, loadJob, resume, RunStore } from '../src/jobs.js';
import { settings } from '../src/config.js';
import { previewSelection, selectForTask } from '../src/selection.js';

import { prepareBatch, runBatch } from '../src/batch.js';

const browserOptions = process.env.TEST_CHROME_PATH
  ? { executablePath: process.env.TEST_CHROME_PATH, headless: true }
  : { channel: 'chrome', headless: true };
let browser: Browser;
const fixture = await readFile(new URL('./fixtures/gemini.html', import.meta.url), 'utf8');
before(async () => {
  // Headless temporary profile over a private pipe; all network requests are intercepted.
  browser = await chromium.launch({ ...browserOptions });
});
after(async () => { await browser?.close(); });

async function context(html = fixture) {
  const ctx = await browser.newContext();
  await ctx.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
  return ctx;
}
async function page(ctx: BrowserContext, url = GEMINI) {
  const page = await ctx.newPage(); await page.goto(url); return page;
}
function factory(ctx: BrowserContext) {
  return async () => ({ browser, context: ctx, newTaskPage: (url?: string) => page(ctx, url), disconnect: async () => {} }) as Connection;
}

test('auth requires account evidence, rejects anonymous composer, recognizes consent/challenge', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    assert.equal((await gemini.auth()).status, 'logged_in');
    await p.locator('[aria-label="Google Account"]').evaluate(element => element.remove());
    assert.equal((await gemini.auth()).status, 'unknown');
    await p.evaluate(() => { const a = document.createElement('a'); a.href = 'https://accounts.google.com'; a.textContent = 'Sign in'; document.body.append(a); });
    assert.equal((await gemini.auth()).status, 'logged_out');
    await p.evaluate(() => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = 'Privacy consent'; document.body.append(d); });
    assert.equal((await gemini.auth()).status, 'consent_required');
    await p.goto('https://accounts.google.com/signin/v2/challenge?login_hint=private@example.com#token');
    assert.equal((await gemini.auth()).status, 'challenge');
    assert.equal((await gemini.auth()).url, 'https://accounts.google.com/signin/v2/challenge');
  } finally { await ctx.close(); }
});

test('models are read dynamically; unavailable/missing choices never silently fall back', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    const list = await gemini.models();
    assert.equal(list.models.length, 3);
    assert.equal(list.models[2].availability, 'unavailable');
    assert.equal((await gemini.selectModel('test-reasoning')).name, 'Test Reasoning');
    assert.equal((await gemini.models()).models.find(m => m.name === 'Test Reasoning')?.selected, true);
    await assert.rejects(gemini.selectModel('Test Premium'), { code: 'MODEL_UNAVAILABLE' });
    await assert.rejects(gemini.selectModel('missing'), { code: 'MODEL_NOT_FOUND' });
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('thinking submenu is independently scoped, selected, and verified', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    assert.equal((await gemini.thinking()).current, 'medium');
    assert.deepEqual((await gemini.thinking()).levels.map(option => option.id), ['low', 'medium', 'high']);
    assert.equal((await gemini.selectThinking('low')).id, 'low');
    assert.equal((await gemini.selectThinking('mid')).id, 'medium');
    await assert.rejects(gemini.selectThinking('xhigh'), { code: 'THINKING_UNAVAILABLE' });
    assert.equal((await gemini.models()).models.length, 3);
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('thinking fails closed on missing, invalid, or parent-menu aria-controls', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    for (const id of [null, 'invalid id', 'model-menu']) {
      await p.locator('#model-menu [aria-haspopup]').evaluate((element, value) => {
        if (value === null) element.removeAttribute('aria-controls');
        else element.setAttribute('aria-controls', value);
      }, id);
      await assert.rejects(gemini.selectThinking('low'), { code: 'THINKING_MENU_UNKNOWN' });
      assert.equal((await gemini.models()).current, 'Test Fast');
      assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
    }
  } finally { await ctx.close(); }
});

test('localized model labels keep stable model IDs and a single current model name', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    for (const mode of ['日常帮助', 'Everyday help']) {
      await p.locator('#model-menu [role="menuitemradio"]').first().evaluate((element, label) => {
        element.innerHTML = `<span>${label}</span><br><span>4 Hydrogen</span>`;
      }, mode);
      await p.locator('[data-test-id="bard-mode-menu-button"]').evaluate((element, label) => {
        element.innerHTML = `Hydrogen<br>${label}`;
      }, mode);
      const list = await gemini.models();
      assert.equal(list.current, '4 Hydrogen');
      assert.equal(list.models[0].id, '4-hydrogen');
      assert.equal(list.models[0].name, '4 Hydrogen');
      assert.equal(list.models[0].mode, mode);
      assert.equal((await gemini.selectModel('4-hydrogen')).mode, mode);
    }
  } finally { await ctx.close(); }
});

test('thinking normalizes Standard/Extended and description labels, rejects unknown and duplicate levels', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    await p.locator('#thinking-menu button').nth(1).evaluate(element => { element.innerHTML = '<span>Standard</span><br>Balanced'; });
    await p.locator('#thinking-menu button').nth(2).evaluate(element => { element.innerHTML = '<span>深度模式</span><br>Extended thinking'; });
    assert.deepEqual((await gemini.thinking()).levels.map(level => level.id), ['low', 'medium', 'high']);
    assert.equal((await gemini.selectThinking('Extended')).id, 'high');
    await p.locator('#thinking-menu button').first().evaluate(element => { element.innerHTML = '<span>Mystery</span><br>Unknown effort'; });
    await assert.rejects(gemini.selectThinking('medium'), { code: 'THINKING_UNKNOWN' });
    await p.locator('#thinking-menu button').first().evaluate(element => { element.innerHTML = '<span>Medium</span>'; });
    await assert.rejects(gemini.thinking(), { code: 'AMBIGUOUS_THINKING' });
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('successful CLI generation keeps stderr empty for compact/json/quiet modes', async t => {
  let port: number | undefined;
  for (const candidate of [9444, 9555]) {
    const free = await new Promise<boolean>(resolve => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(candidate, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) { port = candidate; break; }
  }
  if (!port) { t.skip('Isolated CDP ports 9444 and 9555 are unavailable.'); return; }
  const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-cli-cdp-'));
  const ctx = await chromium.launchPersistentContext(path.join(home, 'test-profile'), {
    ...browserOptions, args: [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'],
  });
  try {
    await ctx.route('**/*', route => route.fulfill({ contentType: 'text/html', body: fixture }));
    if (!await endpointReady(`http://127.0.0.1:${port}`)) {
      assert.ok(!process.env.CI, 'CI must allow the local HTTP CDP integration test.');
      t.skip('This sandbox blocks local HTTP CDP; run outside it to verify CLI transport.');
      return;
    }
    const original = await page(ctx, 'https://gemini.google.com/app/original-agent-task');
    const existingPages = ctx.pages();
    const session = await ctx.newCDPSession(original);
    let targetId: string;
    try { targetId = (await session.send('Target.getTargetInfo')).targetInfo.targetId; }
    finally { await session.detach(); }
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { id: string }[];
    assert.ok(targets.some(target => target.id === targetId), 'CDP endpoint must belong to this throwaway Chrome.');
    const prompt = '请写一段青竹短文。';
    const job = path.join(home, 'job.json');
    await writeFile(job, JSON.stringify({ prompt }));
    for (const flag of ['--compact', '--json', '--quiet']) {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', flag, '--home', home,
        '--cdp', `http://127.0.0.1:${port}`, 'run', job], { windowsHide: true });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const closed = new Promise(resolve => child.once('close', resolve));
      const timer = setTimeout(() => child.kill(), 25000);
      try { assert.equal(await closed, 0, stdout + stderr); } finally { clearTimeout(timer); }
      assert.equal(stderr, '');
      const result = JSON.parse(stdout);
      assert.equal(result.state, 'complete');
      assert.equal(result.promptSha256, createHash('sha256').update(prompt).digest('hex'));
      if (flag === '--compact') assert.equal(stdout.trim().split('\n').length, 1);
      assert.deepEqual(ctx.pages(), existingPages);
      assert.equal(original.url(), 'https://gemini.google.com/app/original-agent-task');
      assert.equal(await original.evaluate(() => (window as any).sendCount), 0);
    }
    const signedOut = fixture.replace('<button aria-label="Google Account">Account</button>', '<a href="https://accounts.google.com">Sign in</a>');
    await ctx.route('**/*', route => route.fulfill({ contentType: 'text/html', body: signedOut }));
    for (const command of [['ready'], ['auth', 'status'], ['doctor']]) {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--json', '--home', home,
        '--cdp', `http://127.0.0.1:${port}`, ...command], { windowsHide: true });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const closed = new Promise(resolve => child.once('close', resolve));
      const timer = setTimeout(() => child.kill(), 25000);
      try { assert.equal(await closed, 3, stdout + stderr); } finally { clearTimeout(timer); }
      const result = JSON.parse(stdout);
      assert.equal(result.endpoint, `http://127.0.0.1:${port}`);
      assert.equal(result.next, 'ask-gemini-web login');
      assert.equal(stderr, '');
      assert.deepEqual(ctx.pages(), existingPages);
      await assert.rejects(access(path.join(home, 'chrome-profile')), { code: 'ENOENT' });
    }
    for (const args of [['--timeout', '1'], ['--no-wait']]) {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--json', '--home', home,
        '--cdp', `http://127.0.0.1:${port}`, 'login', ...args], { windowsHide: true });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const closed = new Promise(resolve => child.once('close', resolve));
      const timer = setTimeout(() => child.kill(), 25000);
      try { assert.equal(await closed, args[0] === '--timeout' ? 3 : 0, stdout + stderr); }
      finally { clearTimeout(timer); }
      if (args[0] === '--timeout') assert.equal(JSON.parse(stdout).error.code, 'LOGIN_TIMEOUT');
      assert.equal(stderr, '');
      const loginTabs = ctx.pages().filter(tab => !existingPages.includes(tab));
      assert.equal(loginTabs.length, 1, 'Unfinished login keeps its task tab open.');
      await loginTabs[0].close();
      assert.deepEqual(ctx.pages(), existingPages);
    }
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('real CDP disconnect preserves uncertain and incomplete tasks for resume without resending', async t => {
  let port: number | undefined;
  for (const candidate of [9444, 9555]) {
    const free = await new Promise<boolean>(resolve => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(candidate, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) { port = candidate; break; }
  }
  if (!port) { assert.ok(!process.env.CI, 'CI requires an isolated CDP port.'); t.skip('Isolated CDP ports unavailable.'); return; }
  const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-recovery-cdp-'));
  const ctx = await chromium.launchPersistentContext(path.join(home, 'test-profile'), {
    ...browserOptions, args: [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'],
  });
  try {
    await ctx.route('**/*', route => route.fulfill({ contentType: 'text/html', body: fixture }));
    const cfg = settings({ home, cdp: `http://127.0.0.1:${port}` });
    if (!await endpointReady(cfg.endpoint)) {
      assert.ok(!process.env.CI, 'CI must allow the local HTTP CDP recovery test.');
      t.skip('Sandbox blocks local HTTP CDP.'); return;
    }
    const userTab = await page(ctx, GEMINI + '/original-user-tab');
    const existing = ctx.pages();
    const originalSubmit = Gemini.prototype.submit;
    const store = new RunStore(cfg);
    for (const failure of ['unconfirmed', 'collection']) {
      const injected = failure === 'unconfirmed'
        ? mock.method(Gemini.prototype, 'submit', async function (this: Gemini, send: Parameters<Gemini['submit']>[0]) {
          await originalSubmit.call(this, send); throw new Error('Lost send confirmation');
        })
        : mock.method(Gemini.prototype, 'progress', async () => { throw new Error('Collection interrupted'); });
      const before = await readdir(cfg.runs).catch(() => [] as string[]);
      try {
        await assert.rejects(execute(cfg, await compileJob({ prompt: `Recover ${failure}` }), () => {}, Connection.open),
          failure === 'unconfirmed' ? /Lost send confirmation/ : /Collection interrupted/);
      } finally { injected.mock.restore(); }
      const id = (await readdir(cfg.runs)).find(id => !before.includes(id))!;
      const run = await store.read(id);
      if (failure === 'unconfirmed') {
        assert.equal(run.state, 'submit_intent');
        assert.equal(run.conversationUrl, undefined);
      } else assert.equal(run.state, 'submitted');
      const taskTabs = ctx.pages().filter(tab => !existing.includes(tab));
      assert.equal(taskTabs.length, 1, 'Real disconnect must retain the original task tab.');
      assert.equal(await taskTabs[0].evaluate(() => (window as any).sendCount), 1);
      const total = await userTab.evaluate(() => localStorage.getItem('totalSends'));
      assert.equal((await resume(cfg, id, () => {}, Connection.open)).state, 'complete');
      assert.deepEqual(ctx.pages(), existing);
      assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), total);
    }
    const sendFailure = mock.method(Gemini.prototype, 'sendButton', async () => { throw new Error('Before send'); });
    try {
      await assert.rejects(execute(cfg, await compileJob({ prompt: 'Never sent' }), () => {}, Connection.open), /Before send/);
      assert.deepEqual(ctx.pages(), existing, 'A certain pre-send failure closes its task tab.');
    } finally { sendFailure.mock.restore(); }
    const output = path.join(home, 'draft.md');
    const exportFailure = mock.method(Gemini.prototype, 'submit', async function (this: Gemini, send: Parameters<Gemini['submit']>[0]) {
      await originalSubmit.call(this, send);
      await writeFile(output, 'Concurrent user file');
    });
    const before = await readdir(cfg.runs);
    try {
      await assert.rejects(execute(cfg, await compileJob({ prompt: 'Save before export', output }), () => {}, Connection.open), { code: 'OUTPUT_EXISTS' });
    } finally { exportFailure.mock.restore(); }
    const id = (await readdir(cfg.runs)).find(id => !before.includes(id))!;
    const collected = await store.read(id);
    assert.equal(collected.state, 'collected');
    assert.match(await readFile(collected.result!, 'utf8'), /Fixture draft/);
    assert.deepEqual(ctx.pages(), existing, 'A saved result closes its task tab even when export fails.');
    const total = await userTab.evaluate(() => localStorage.getItem('totalSends'));
    await rm(output);
    const noBrowser = async (): Promise<never> => { throw new Error('Must not reconnect'); };
    assert.equal((await resume(cfg, id, () => {}, noBrowser)).state, 'complete');
    assert.match(await readFile(output, 'utf8'), /Fixture draft/);
    assert.deepEqual(ctx.pages(), existing);
    assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), total);
    assert.equal(userTab.url(), GEMINI + '/original-user-tab');
    assert.equal(await userTab.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('preview restores model and thinking after successful routing and failed overrides', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    const plan = await previewSelection(gemini, { taskText: 'Write an article', model: 'Test Reasoning', thinking: 'high' });
    assert.equal(plan.thinking.id, 'high');
    assert.equal((await gemini.models()).models.find(option => option.selected)?.name, 'Test Fast');
    assert.equal((await gemini.thinking()).current, 'medium');
    await assert.rejects(previewSelection(gemini, { taskText: 'Write', thinking: 'xhigh' }), { code: 'THINKING_UNAVAILABLE' });
    assert.equal((await gemini.thinking()).current, 'medium');
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('generation requires completion controls and detects quota independently of response text', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    await p.evaluate(() => {
      const response = document.createElement('model-response');
      response.innerHTML = '<div class="markdown">Still streaming.</div>';
      document.body.append(response);
    });
    assert.equal((await gemini.progress()).done, false);
    await p.evaluate(() => {
      const copy = document.createElement('button'); copy.setAttribute('aria-label', 'Copy');
      document.querySelector('model-response')!.append(copy);
      const stop = document.createElement('button'); stop.setAttribute('aria-label', 'Stop generating');
      document.body.append(stop);
    });
    assert.equal((await gemini.progress()).generating, true);
    await p.evaluate(() => {
      const error = document.createElement('div'); error.setAttribute('role', 'alert');
      error.textContent = 'Quota limit reached'; document.body.append(error);
    });
    await assert.rejects(gemini.progress(), { code: 'QUOTA_REACHED' });
  } finally { await ctx.close(); }
});

test('account restrictions come from service UI and completion requires response actions and idle content', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx);
    const gemini = new Gemini(p);
    await p.locator('body').evaluate(body => body.insertAdjacentHTML('beforeend',
      '<user-query><h3>无法访问</h3></user-query><model-response><div class="markdown" aria-busy="true">'
      + '<h2>暂不支持的文件格式</h2><code-block><button aria-label="Copy code">Copy</button></code-block>'
      + '<button data-test-id="copy-button">复制</button></div></model-response>'));
    assert.equal((await gemini.auth()).status, 'logged_in');
    assert.equal((await gemini.progress()).done, false);
    await p.locator('.markdown').evaluate(body => body.setAttribute('aria-busy', 'false'));
    assert.equal((await gemini.progress()).done, false);
    await p.locator('model-response').evaluate(response => response.insertAdjacentHTML('beforeend', '<button aria-label="Copy response">Copy</button>'));
    await p.locator('.markdown').evaluate(body => body.setAttribute('aria-busy', 'true'));
    const busy = await gemini.progress();
    assert.equal(busy.generating, true);
    assert.equal(busy.done, false);
    await p.locator('.markdown').evaluate(body => body.setAttribute('aria-busy', 'false'));
    assert.equal((await gemini.progress()).done, true);
    await p.locator('body').evaluate(body => body.insertAdjacentHTML('beforeend', '<h1>服务暂不支持此地区</h1>'));
    assert.equal((await gemini.auth()).status, 'restricted');
  } finally { await ctx.close(); }
});

test('pre-click failure resumes the same job, including older SEND_UNAVAILABLE records', async () => {
  const ctx = await context(fixture.replace('<button data-test-id="send-button"', '<button disabled data-test-id="send-button"'));
  const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-pre-click-'));
  try {
    const cfg = settings({ home });
    const store = new RunStore(cfg);
    const job = await compileJob({ prompt: '青竹' });
    const userTab = await page(ctx);
    await assert.rejects(execute(cfg, job, () => {}, factory(ctx)), { code: 'SEND_UNAVAILABLE' });
    const [id] = await readdir(cfg.runs);
    assert.equal((await store.read(id)).state, 'prepared');
    assert.equal(ctx.pages().length, 2);
    assert.equal(await ctx.pages()[1].evaluate(() => (window as any).sendCount), 0);
    await ctx.unroute('**/*');
    await ctx.route('**/*', route => route.fulfill({ contentType: 'text/html', body: fixture }));
    const legacy = await store.create(job);
    legacy.state = 'submit_intent';
    legacy.lastError = { code: 'SEND_UNAVAILABLE', message: '发送按钮未就绪，未尝试发送。' };
    await store.save(legacy);
    for (const runId of [id, legacy.id]) {
      const result = await resume(cfg, runId, () => {}, factory(ctx));
      assert.equal(result.state, 'complete');
      assert.equal(result.id, runId);
      assert.deepEqual(ctx.pages(), [userTab]);
      assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), runId === id ? '1' : '2');
    }
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('upgrade-only model entry is unavailable even if technically enabled', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    await p.locator('[aria-disabled]').evaluate(element => element.removeAttribute('aria-disabled'));
    assert.equal((await gemini.models()).models[2].availability, 'unavailable');
    await assert.rejects(gemini.selectModel('Test Premium'), { code: 'MODEL_UNAVAILABLE' });
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('model selection is rejected when the webpage ignores the click', async () => {
  const ctx = await context();
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    await p.locator('[role="menuitemradio"]').nth(1).evaluate(element => {
      (element as HTMLButtonElement).onclick = () => {
        (document.querySelector('#model-menu') as HTMLElement).hidden = true;
        document.querySelector('[data-test-id="bard-mode-menu-button"]')!.setAttribute('aria-expanded', 'false');
      };
    });
    await assert.rejects(gemini.selectModel('Test Reasoning'), { code: 'MODEL_SELECTION_UNVERIFIED' });
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('submission collects Markdown and completed resume never sends again', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'ask-gemini-web-e2e-'));
  try {
    const filename = path.join(home, 'job.yaml');
    await writeFile(filename, 'prompt: Write an article\nmodel: Test Reasoning');
    const config = settings({ home });
    const userTab = await page(ctx, GEMINI + '/offline-conversation');
    const run = await execute(config, await loadJob(filename), () => {}, factory(ctx));
    assert.equal(run.state, 'complete');
    assert.match(await readFile(run.result!, 'utf8'), /# Fixture draft/);
    assert.equal(run.chosenModel?.name, 'Test Reasoning');
    assert.equal((await resume(config, run.id, () => {}, factory(ctx))).state, 'complete');
    assert.deepEqual(ctx.pages(), [userTab]);
    assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), '1');
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a batch uses separate task tabs and skips already completed items on the next invocation', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-queue-'));
  try {
    const files = ['a.json', 'b.json'].map(name => path.join(home, name));
    for (const file of files) await writeFile(file, JSON.stringify({ prompt: 'Write about ' + path.basename(file) }));
    const config = settings({home});
    const userTab = await page(ctx, GEMINI + '/offline-conversation');
    const batch = await prepareBatch(config, files);
    assert.ok('id' in batch);
    const first = await runBatch(config, batch.id, () => {}, true, factory(ctx));
    assert.equal(first.completed, 1);
    assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), '1');
    const last = await runBatch(config, batch.id, () => {}, false, factory(ctx));
    assert.equal(last.completed, 2);
    assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), '2');
    for (const job of last.jobs) assert.match(await readFile(job.result!, 'utf8'), /# Fixture draft/);
    assert.deepEqual(ctx.pages(), [userTab]);
  } finally { await ctx.close(); await rm(home, {recursive: true, force: true, maxRetries: 5}); }
});

test('lost click acknowledgement resumes original response without duplicate submission', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'ask-gemini-web-resume-'));
  const original = Gemini.prototype.submit;
  try {
    const filename = path.join(home, 'job.yaml');
    await writeFile(filename, 'prompt: Recover this article\nmodel: Test Fast');
    const config = settings({ home });
    const userTab = await page(ctx, GEMINI + '/offline-conversation');
    Gemini.prototype.submit = async function (send) { await original.call(this, send); throw new Error('Simulated lost acknowledgement'); };
    await assert.rejects(execute(config, await loadJob(filename), () => {}, factory(ctx)), /Simulated lost acknowledgement/);
    Gemini.prototype.submit = original;
    const id = (await readdir(config.runs))[0];
    const store = new RunStore(config);
    assert.equal((await store.read(id)).state, 'submit_intent');
    assert.equal(ctx.pages().length, 2);
    const result = await resume(config, id, () => {}, factory(ctx));
    assert.equal(result.state, 'complete');
    assert.deepEqual(ctx.pages(), [userTab]);
    assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), '1');
  } finally { Gemini.prototype.submit = original; await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('resume opens and closes its own recovery tab when the original target is gone', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-reopen-'));
  try {
    const cfg = settings({ home });
    const store = new RunStore(cfg);
    const run = await store.create(await compileJob({ prompt: 'Recover saved conversation' }));
    run.state = 'collecting';
    run.targetId = 'closed';
    run.conversationUrl = GEMINI + '/offline-conversation';
    await store.save(run);
    const savedChat = fixture.replace('<rich-textarea>',
      '<user-query><div class="query-text">Recover saved conversation</div></user-query>'
      + '<model-response><div class="markdown">Saved answer</div><button aria-label="Copy">Copy</button></model-response><rich-textarea>');
    await ctx.route(run.conversationUrl, route => route.fulfill({ contentType: 'text/html', body: savedChat }));
    const userTab = await page(ctx, run.conversationUrl);
    const result = await resume(cfg, run.id, () => {}, factory(ctx));
    assert.match(await readFile(result.result!, 'utf8'), /Saved answer/);
    assert.deepEqual(ctx.pages(), [userTab]);
    assert.equal(await userTab.evaluate(() => localStorage.getItem('totalSends')), null);
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('ambiguous submission with no original page cannot resend', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'ask-gemini-web-uncertain-'));
  try {
    const filename = path.join(home, 'job.yaml');
    await writeFile(filename, 'prompt: Never duplicate');
    const config = settings({ home }); const store = new RunStore(config);
    const run = await store.create(await loadJob(filename));
    run.state = 'submit_intent'; run.targetId = 'gone'; await store.save(run);
    await assert.rejects(resume(config, run.id, () => {}, factory(ctx)), { code: 'SUBMISSION_UNCERTAIN' });
    assert.equal(ctx.pages().length, 0);
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('existing output is rejected before creating a task tab or submitting', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'ask-gemini-web-existing-'));
  try {
    const filename = path.join(home, 'job.yaml');
    await writeFile(filename, 'prompt: Preserve my file\noutput: draft.md');
    await writeFile(path.join(home, 'draft.md'), 'existing article');
    await assert.rejects(execute(settings({ home }), await loadJob(filename), () => {}, factory(ctx)), { code: 'OUTPUT_EXISTS' });
    assert.equal(await readFile(path.join(home, 'draft.md'), 'utf8'), 'existing article');
    assert.equal(ctx.pages().length, 0);
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('export failure after generation leaves a collected result for browser-free recovery', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-export-race-'));
  const original = Gemini.prototype.submit;
  let submitCount = 0;
  try {
    const cfg = settings({ home });
    const output = path.join(home, 'draft.md');
    Gemini.prototype.submit = async function (send) {
      submitCount++;
      await original.call(this, send);
      await writeFile(output, 'Concurrent user file');
    };
    await assert.rejects(execute(cfg, await compileJob({ prompt: 'Write an article', output }), () => {}, factory(ctx)), { code: 'OUTPUT_EXISTS' });
    const [id] = await readdir(cfg.runs);
    const saved = await new RunStore(cfg).read(id);
    assert.equal(saved.state, 'collected');
    assert.match(await readFile(saved.result!, 'utf8'), /Fixture draft/);
    assert.equal(await readFile(output, 'utf8'), 'Concurrent user file');
    assert.deepEqual(ctx.pages(), []);
    await rm(output);
    const noBrowser = async (): Promise<never> => { throw new Error('Must not reconnect'); };
    assert.equal((await resume(cfg, id, () => {}, noBrowser)).state, 'complete');
    assert.match(await readFile(output, 'utf8'), /Fixture draft/);
    assert.equal(submitCount, 1);
  } finally { Gemini.prototype.submit = original; await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('restored old conversation after model selection is rejected before submit', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'ask-gemini-web-drift-'));
  const original = Gemini.prototype.selectThinking;
  try {
    const filename = path.join(home, 'job.yaml');
    await writeFile(filename, 'prompt: Never send into an old conversation\nmodel: Test Fast');
    Gemini.prototype.selectThinking = async function (level) {
      const result = await original.call(this, level);
      await this.page.evaluate(() => history.pushState({}, '', '/app/unrelated'));
      return result;
    };
    await assert.rejects(execute(settings({ home }), await loadJob(filename), () => {}, factory(ctx)), { code: 'EXPECTED_NEW_CHAT' });
    assert.equal(await ctx.pages()[0].evaluate(() => (window as any).sendCount), 0);
  } finally { Gemini.prototype.selectThinking = original; await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});

test('Chinese combined mode picker is found by its label or parent marker without aria-controls', async () => {
  const html = await readFile(new URL('./fixtures/gemini-gem-menu.html', import.meta.url), 'utf8');
  for (const via of ['label', 'parent']) {
    const ctx = await context(html);
    try {
      const p = await page(ctx); const gemini = new Gemini(p);
      if (via === 'label') await p.locator('gem-button').evaluate(element => element.removeAttribute('data-test-id'));
      else await p.locator('gem-button button').evaluate(element => element.removeAttribute('aria-label'));
      const result = await gemini.models();
      assert.equal(result.current, '4 Hydrogen');
      assert.deepEqual(result.models.map(model => model.id), ['3-5-flash-lite', '4-hydrogen', '3-1-pro', '4-argon', '4-carbon']);
      assert.equal(result.models[1].mode, '日常帮助');
      assert.equal(result.models[4].availability, 'unavailable');
      assert.equal((await gemini.selectModel('4-argon')).name, '4 Argon');
      assert.equal((await gemini.models()).current, '4 Argon');
      await assert.rejects(gemini.selectModel('4-carbon'), { code: 'MODEL_UNAVAILABLE' });
      assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
    } finally { await ctx.close(); }
  }
});

test('Chinese picker tolerates ignored Escape, delayed dismissal and an already-open menu in Playwright', async () => {
  const html = await readFile(new URL('./fixtures/gemini-gem-menu.html', import.meta.url), 'utf8');
  for (const scenario of [
    { ignoreEscape: true, delay: 0, alreadyOpen: false },
    { ignoreEscape: false, delay: 75, alreadyOpen: false },
    { ignoreEscape: true, delay: 0, alreadyOpen: true },
    { ignoreEscape: false, delay: 75, alreadyOpen: true },
  ]) {
    const ctx = await context(html);
    try {
      const p = await page(ctx); const gemini = new Gemini(p);
      await p.evaluate(({ ignoreEscape, delay }) => {
        (window as any).ignoreMenuEscape = ignoreEscape;
        (window as any).menuEscapeDelay = delay;
      }, scenario);
      if (scenario.alreadyOpen) await p.locator('gem-button button').click();
      for (let i = 0; i < 2; i++) {
        assert.equal((await gemini.models()).current, '4 Hydrogen');
        assert.equal(await p.locator('gem-menu').isVisible(), scenario.ignoreEscape);
      }
      assert.equal(await p.evaluate(() => (window as any).modelTriggerClicks), scenario.ignoreEscape ? 1 : 2);
      assert.equal((await gemini.selectModel('4 Argon')).name, '4 Argon');
      assert.equal((await gemini.models()).current, '4 Argon');
      const selection = await selectForTask(gemini, { taskText: 'Write an article', model: '4 Hydrogen', thinking: 'high' });
      assert.equal(selection.model.name, '4 Hydrogen');
      assert.equal(selection.thinking.id, 'high');
      assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
    } finally { await ctx.close(); }
  }
});

test('Chinese inline thinking uses only its expanded section and never becomes a model option', async () => {
  const html = await readFile(new URL('./fixtures/gemini-gem-menu.html', import.meta.url), 'utf8');
  const ctx = await context(html);
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    assert.equal((await gemini.thinking()).current, 'medium');
    assert.deepEqual((await gemini.thinking()).levels.map(level => level.id), ['low', 'medium', 'high']);
    for (const [label, id] of [['低', 'low'], ['高', 'high'], ['中', 'medium']]) {
      assert.equal((await gemini.selectThinking(label)).id, id);
      assert.equal((await gemini.thinking()).current, id);
    }
    await p.locator('[value="thinking_level"]').evaluate(element => {
      element.setAttribute('aria-expanded', 'true');
      (element.querySelector('.thinking-levels') as HTMLElement).hidden = false;
    });
    assert.equal((await gemini.models()).models.length, 5);
    await assert.rejects(gemini.selectThinking('xhigh'), { code: 'THINKING_UNAVAILABLE' });
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('combined Hydrogen 中 trigger verifies current model and thinking using text or aria-label', async () => {
  const html = await readFile(new URL('./fixtures/gemini-gem-menu.html', import.meta.url), 'utf8');
  const ctx = await context(html);
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    await p.locator('[aria-checked]').evaluateAll(elements => elements.forEach(element => element.removeAttribute('aria-checked')));
    assert.equal((await gemini.models()).current, '4 Hydrogen');
    assert.equal((await gemini.thinking()).current, 'medium');
    await p.locator('gem-button button').evaluate(element => { element.textContent = ''; });
    assert.equal((await gemini.models()).current, '4 Hydrogen');
    assert.equal((await gemini.thinking()).current, 'medium');
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});

test('combined picker rejects ambiguous menus and never falls back from invalid aria-controls', async () => {
  const html = await readFile(new URL('./fixtures/gemini-gem-menu.html', import.meta.url), 'utf8');
  const ctx = await context(html);
  try {
    const p = await page(ctx); const gemini = new Gemini(p);
    await p.locator('gem-menu').evaluate(element => {
      (element as HTMLElement).hidden = false;
      const other = element.cloneNode(true) as HTMLElement;
      other.id = 'ambiguous-menu'; other.hidden = false; element.parentElement!.append(other);
    });
    await assert.rejects(gemini.models(), { code: 'AMBIGUOUS_UI' });
    await p.locator('#ambiguous-menu').evaluate(element => element.remove());
    await p.locator('gem-button button').evaluate(element => element.setAttribute('aria-controls', 'invalid id'));
    await assert.rejects(gemini.models(), { code: 'MODEL_MENU_UNKNOWN' });
    assert.equal(await p.evaluate(() => (window as any).sendCount), 0);
  } finally { await ctx.close(); }
});


test('resume closes the restored task tab after saving collection even if export fails', async () => {
  const ctx = await context();
  const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-restored-export-'));
  try {
    const cfg = settings({ home });
    const output = path.join(home, 'draft.md');
    const store = new RunStore(cfg);
    const run = await store.create(await compileJob({ prompt: 'Original task', output }));
    const restored = await page(ctx);
    await new Gemini(restored).fill('Original task');
    await new Gemini(restored).submit(await new Gemini(restored).sendButton());
    run.state = 'submitted'; run.conversationUrl = restored.url();
    const session = await ctx.newCDPSession(restored);
    try { run.targetId = (await session.send('Target.getTargetInfo')).targetInfo.targetId; }
    finally { await session.detach(); }
    await store.save(run);
    const userTab = await page(ctx, GEMINI + '/user-tab');
    await writeFile(output, 'User-owned output');
    await assert.rejects(resume(cfg, run.id, () => {}, factory(ctx)), { code: 'OUTPUT_EXISTS' });
    const saved = await store.read(run.id);
    assert.equal(saved.state, 'collected');
    assert.match(await readFile(saved.result!, 'utf8'), /Fixture draft/);
    assert.equal(await readFile(output, 'utf8'), 'User-owned output');
    assert.equal(restored.isClosed(), true);
    assert.deepEqual(ctx.pages(), [userTab]);
  } finally { await ctx.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
});
