import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareBatch, runBatch, batchStatus, listBatches } from '../src/batch.js';
import { settings } from '../src/config.js';
import { RunStore } from '../src/jobs.js';
import { DraftError } from '../src/errors.js';
import type { Connection } from '../src/browser.js';

async function fixture(t: TestContext) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'batch tests '));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const config = settings({home: path.join(folder, 'data')});
  const files = ['first.json', 'second.yaml'].map(file => path.join(folder, file));
  await writeFile(files[0], JSON.stringify({prompt: 'write {{n}}', variables: {n: '中文'}, output: 'articles/one.md'}));
  await writeFile(files[1], 'prompt: Explain\nmaterials: [notes.txt]\n');
  await writeFile(path.join(folder, 'notes.txt'), 'private attachment');
  const store = new RunStore(config);
  async function prepare() {
    const result = await prepareBatch(config, files);
    assert.ok('id' in result);
    return result;
  }
  return {folder, config, files, prepare, store};
}

const ignore = () => {};
const offline = async () => assert.fail('must not connect');

test('dry run and malformed later input do not create files or expose prompt text', async t => {
  const {files, config} = await fixture(t);
  const output = execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts',
    '--home', config.home, '--compact', 'batch', 'prepare', ...files, '--dry-run'], {encoding: 'utf8'});
  assert.equal(JSON.parse(output).total, 2);
  assert.equal(JSON.parse(output).jobs[0].promptBytes, Buffer.byteLength('write 中文'));
  assert.doesNotMatch(output, /private attachment|write 中文/);
  await writeFile(files[1], 'prompt: ""');
  await assert.rejects(prepareBatch(config, files), {code: 'INVALID_JOB'});
  await assert.rejects(readdir(config.home), {code: 'ENOENT'});
});

test('preflight rejects overlapping paths, repeated input, existing outputs and large batches', async t => {
  const {files, folder, config} = await fixture(t);
  await assert.rejects(prepareBatch(config, []), {code: 'INVALID_BATCH_SIZE'});
  await assert.rejects(prepareBatch(config, Array(21).fill(files[0])), {code: 'INVALID_BATCH_SIZE'});
  await assert.rejects(prepareBatch(config, [files[0], files[0]]), {code: 'DUPLICATE_JOB'});
  for (const output of ['articles/one.md', 'articles', 'articles/one.md/sub']) {
    await writeFile(files[1], 'prompt: second\noutput: ' + output);
    await assert.rejects(prepareBatch(config, files), {code: 'BATCH_OUTPUT_CONFLICT'});
  }
  await writeFile(files[1], 'prompt: second\noutput: ./notes.txt');
  await assert.rejects(prepareBatch(config, files), {code: 'OUTPUT_EXISTS'});
  assert.equal(await readFile(path.join(folder, 'notes.txt'), 'utf8'), 'private attachment');
  await assert.rejects(readdir(config.home), {code: 'ENOENT'});
});

test('dangling output links and directory aliases are protected', async t => {
  const {files, folder, config} = await fixture(t);
  await symlink(folder, path.join(folder, 'alias'), 'junction');
  await writeFile(files[1], 'prompt: second\noutput: alias/articles/one.md');
  await assert.rejects(prepareBatch(config, files), {code: 'BATCH_OUTPUT_CONFLICT'});
  if (process.platform === 'win32') return;
  await symlink('missing', path.join(folder, 'owned'));
  await writeFile(files[1], 'prompt: second\noutput: owned');
  await assert.rejects(prepareBatch(config, files), {code: 'OUTPUT_EXISTS'});
});

test('prepared jobs are frozen and a later corrupted prompt prevents every connection', async t => {
  const {files, config, store, prepare} = await fixture(t);
  const batch = await prepare();
  await rm(files[0]);
  const original = await store.read(batch.jobs[0].id);
  assert.equal(await store.prompt(original), 'write 中文');
  assert.doesNotMatch(JSON.stringify(await batchStatus(config, batch.id)), /private attachment|write 中文/);
  await writeFile(path.join(store.directory(batch.jobs[1].id), 'prompt.txt'), 'changed');
  await assert.rejects(runBatch(config, batch.id, ignore, false, offline), {code: 'PROMPT_CHANGED'});
  assert.equal((await store.read(original.id)).lastError, undefined);
});

test('next-only exports one collected result, resumes in order and skips completed runs', async t => {
  const {config, store, prepare} = await fixture(t);
  const batch = await prepare();
  for (const job of batch.jobs) {
    const run = await store.read(job.id);
    run.state = 'collected';
    run.result = path.join(store.directory(run.id), 'draft.md');
    await writeFile(run.result, job.id);
    await store.save(run);
  }
  const first = await runBatch(config, batch.id, ignore, true, offline);
  assert.equal(first.completed, 1);
  assert.equal(first.nextRunId, batch.jobs[1].id);
  assert.equal(await readFile(first.jobs[0].output!, 'utf8'), batch.jobs[0].id);
  const last = await runBatch(config, batch.id, ignore, false, offline);
  assert.equal(last.completed, 2);
  assert.deepEqual(await runBatch(config, batch.id, ignore, false, offline), last);
});

test('failed auth stops before the next run, retains exit code and exposes resume IDs', async t => {
  const {config, prepare} = await fixture(t);
  const batch = await prepare();
  let calls = 0;
  const fail = async () => { calls++; throw new DraftError('AUTH_LOGGED_OUT', 'sign in', 3); };
  await assert.rejects(runBatch(config, batch.id, ignore, false, fail), (error: DraftError) =>
    error.exitCode === 3 && error.message.includes(batch.id) && error.message.includes(batch.jobs[0].id));
  const status = await batchStatus(config, batch.id);
  assert.equal(calls, 1);
  assert.equal(status.jobs[0].errorCode, 'AUTH_LOGGED_OUT');
  assert.equal(status.jobs[1].errorCode, undefined);
});

test('uncertain submission without an original tab cannot create another conversation', async t => {
  const {config, prepare, store} = await fixture(t);
  const batch = await prepare();
  const run = await store.read(batch.jobs[0].id);
  run.state = 'submit_intent';
  await store.save(run);
  const connection = {context: {pages: () => []}, newTaskPage: offline, disconnect: ignore} as unknown as Connection;
  await assert.rejects(runBatch(config, batch.id, ignore, false, async () => connection), {code: 'SUBMISSION_UNCERTAIN'});
  assert.equal((await store.read(run.id)).state, 'submit_intent');
  assert.equal((await store.read(batch.jobs[1].id)).state, 'prepared');
});

test('invalid batch IDs and altered manifests fail closed', async t => {
  const {config, prepare, store} = await fixture(t);
  const batch = await prepare();
  await assert.rejects(batchStatus(config, '../bad'), {code: 'INVALID_BATCH_ID'});
  const run = await store.read(batch.jobs[1].id);
  run.output = 'changed';
  await store.save(run);
  await assert.rejects(runBatch(config, batch.id, ignore, false, offline), {code: 'INVALID_BATCH'});
});

test('a file created after preparation blocks the full batch before browser use', async t => {
  const {files, folder, config, prepare} = await fixture(t);
  await writeFile(files[1], 'prompt: second\noutput: late.md');
  const batch = await prepare();
  await writeFile(path.join(folder, 'late.md'), 'my file');
  await assert.rejects(runBatch(config, batch.id, ignore, false, offline), {code: 'OUTPUT_EXISTS'});
  assert.equal(await readFile(path.join(folder, 'late.md'), 'utf8'), 'my file');
  assert.equal((await batchStatus(config, batch.id)).jobs[0].errorCode, undefined);
});

test('batch list finds local IDs, reports progress without prompt or path data, and never needs Chrome', async t => {
  const {config, prepare, store} = await fixture(t);
  assert.deepEqual(await listBatches(config), {total: 0, batches: []});
  await assert.rejects(readdir(config.home), {code: 'ENOENT'});
  const batch = await prepare();
  const run = await store.read(batch.jobs[0].id);
  run.state = 'collected';
  await writeFile(path.join(store.directory(run.id), 'draft.md'), 'private output');
  await store.save(run);
  await runBatch(config, batch.id, ignore, true, offline);
  const read = () => execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts',
    '--home', config.home, '--compact', 'batch', 'list', '--limit', '1'], {encoding: 'utf8'});
  const listing = read();
  assert.deepEqual(JSON.parse(listing), {total: 1, batches: [{
    id: batch.id, createdAt: batch.createdAt, total: 2, completed: 1, state: 'pending',
  }]});
  assert.doesNotMatch(listing, /write 中文|private|first\.json|articles|draft\.md|prompt|source|output/);
  const second = await store.read(batch.jobs[1].id);
  second.lastError = {code: 'AUTH_REQUIRED', message: 'private diagnostic'};
  await store.save(second);
  const stopped = await listBatches(config);
  assert.equal(stopped.batches[0].state, 'stopped');
  assert.doesNotMatch(JSON.stringify(stopped), /private|AUTH_REQUIRED/);
  second.state = 'collected';
  await store.save(second);
  await runBatch(config, batch.id, ignore, false, offline);
  assert.equal((await listBatches(config)).batches[0].state, 'complete');
});

test('most recent manifests appear first and a broken record does not hide the rest', async t => {
  const {config, prepare} = await fixture(t);
  for (const bad of [0, -1, 1.1, NaN, 101, Infinity]) {
    await assert.rejects(listBatches(config, bad), {code: 'INVALID_BATCH_LIMIT'});
  }
  const old = await prepare();
  const newer = await prepare();
  const folder = path.join(config.home, 'batches');
  await writeFile(path.join(folder, 'unrelated.json'), 'not a batch');
  await writeFile(path.join(folder, old.id + '.json'), 'broken');
  await utimes(path.join(folder, old.id + '.json'), 1, 1);
  const listing = await listBatches(config, 1);
  assert.equal(listing.total, 2);
  assert.deepEqual(listing.batches.map(row => row.id), [newer.id]);
  assert.deepEqual((await listBatches(config)).batches[1], {id: old.id, state: 'unreadable'});
});

test('list does not echo private data from a malformed timestamp', async t => {
  const {config, prepare} = await fixture(t);
  const batch = await prepare();
  const file = path.join(config.home, 'batches', batch.id + '.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.createdAt = 'private data accidentally placed in this field';
  await writeFile(file, JSON.stringify(manifest));
  assert.deepEqual(await listBatches(config), {total: 1, batches: [{id: batch.id, state: 'unreadable'}]});
});
