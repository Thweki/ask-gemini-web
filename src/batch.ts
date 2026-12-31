import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Settings } from './config.js';
import { DraftError } from './errors.js';
import { shutdown } from './browser.js';
import { loadJob, resume, RunStore, runSummary, type Run } from './jobs.js';

const maxJobs = 20;
const manifestSchema = z.object({
  version: z.literal(1), id: z.uuidv4(), createdAt: z.iso.datetime(),
  jobs: z.array(z.object({
    id: z.uuidv4(), hash: z.string().regex(/^[0-9a-f]{64}$/),
    source: z.string(), output: z.string().optional(),
  }).strict()).min(1).max(maxJobs),
}).strict();
type Manifest = z.infer<typeof manifestSchema>;

function manifestPath(config: Settings, id: string) {
  if (!z.uuidv4().safeParse(id).success) throw new DraftError('INVALID_BATCH_ID', '批次 ID 必须是本工具生成的 UUID。');
  return path.join(config.home, 'batches', id + '.json');
}

function key(filename: string) {
  return process.platform === 'win32' ? filename.toLowerCase() : filename;
}

// Compare through existing directory aliases without creating output folders.
// A dangling symlink still owns its pathname.
async function availableOutput(filename: string) {
  let current = filename;
  while (true) {
    try { await lstat(current); }
    catch (error) {
      const parent = path.dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error;
      current = parent;
      continue;
    }
    if (current === filename) throw new DraftError('OUTPUT_EXISTS', '输出文件已存在，停止整个批次。');
    if (!(await stat(current)).isDirectory()) throw new DraftError('INVALID_OUTPUT', '输出文件的父路径不是目录。');
    return key(path.join(await realpath(current), path.relative(current, filename)));
  }
}

async function checkDestinations(outputs: (string | undefined)[]) {
  const used: string[] = [];
  for (const filename of outputs) {
    if (!filename) continue;
    const target = await availableOutput(filename);
    if (used.some(other => other === target || other.startsWith(target + path.sep) || target.startsWith(other + path.sep))) {
      throw new DraftError('BATCH_OUTPUT_CONFLICT', '多个任务的输出路径重叠，停止整个批次。');
    }
    used.push(target);
  }
}

export async function prepareBatch(config: Settings, files: string[], dryRun = false) {
  if (!files.length || files.length > maxJobs) throw new DraftError('INVALID_BATCH_SIZE', '每批需包含 1 至 20 个任务。');
  const sources = new Set<string>();
  const jobs = [];
  for (const file of files) {
    const name = key(await realpath(file));
    if (sources.has(name)) throw new DraftError('DUPLICATE_JOB', '同一任务文件不能重复加入批次。');
    sources.add(name);
    jobs.push(await loadJob(file));
  }
  await checkDestinations(jobs.map(job => job.output));
  if (dryRun) return {
    dryRun: true, total: jobs.length,
    jobs: jobs.map(job => ({
      source: job.source, promptSha256: job.sha256, promptBytes: Buffer.byteLength(job.prompt),
      task: job.task, model: job.model, thinking: job.thinking, output: job.output,
    })),
  };

  // Persist every prepared run before revealing a runnable batch ID. No
  // browser access occurs until the separate, explicit batch run command.
  const store = new RunStore(config);
  const manifest: Manifest = { version: 1, id: randomUUID(), createdAt: new Date().toISOString(), jobs: [] };
  const file = manifestPath(config, manifest.id);
  await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  for (const job of jobs) {
    const run = await store.create(job);
    manifest.jobs.push({ id: run.id, source: run.source, output: run.output, hash: run.promptHash });
  }
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  return batchStatus(config, manifest.id);
}

async function loadBatch(config: Settings, id: string) {
  const file = manifestPath(config, id);
  const store = new RunStore(config);
  try {
    const manifest = manifestSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    if (manifest.id !== id || new Set(manifest.jobs.map(job => job.id)).size !== manifest.jobs.length) {
      throw new Error('Invalid batch');
    }
    const runs = await Promise.all(manifest.jobs.map(async job => {
      const run = await store.read(job.id);
      if (run.promptHash !== job.hash || run.output !== job.output || run.source !== job.source ||
          !['prepared', 'submit_intent', 'submitted', 'collecting', 'collected', 'complete'].includes(run.state)) {
        throw new Error('Run no longer matches manifest');
      }
      return run;
    }));
    return {manifest, runs};
  } catch {
    throw new DraftError('INVALID_BATCH', '批次不存在，或批次和任务记录不一致。请检查本地任务目录。');
  }
}

function done(run: Run) {
  return run.state === 'complete' && !run.lastError;
}

/** Find a lost batch ID without exposing prompts, paths, results or browser details. */
export async function listBatches(config: Settings, limit = 20) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DraftError('INVALID_BATCH_LIMIT', '批次列表长度必须为 1–100 的整数。');
  }
  const folder = path.join(config.home, 'batches');
  let entries;
  try { entries = await readdir(folder, {withFileTypes: true}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {total: 0, batches: []};
    throw error;
  }
  // A published manifest never needs rewriting as the runs advance. Order by
  // its local timestamp, and only open runs from the requested page.
  const files: {id: string; mtime: number}[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (!z.uuidv4().safeParse(id).success) continue;
    try {
      const file = await lstat(manifestPath(config, id));
      if (file.isFile()) files.push({id, mtime: file.mtimeMs});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  files.sort((a,b) => b.mtime - a.mtime || a.id.localeCompare(b.id));
  const batches = [];
  for (const {id} of files.slice(0, limit)) {
    try {
      const {manifest, runs} = await loadBatch(config, id);
      const completed = runs.filter(done).length;
      const state = completed === runs.length ? 'complete' : runs.some(run => run.lastError) ? 'stopped' : 'pending';
      batches.push({id, createdAt: manifest.createdAt, total: runs.length, completed, state});
    } catch (error) {
      if (!(error instanceof DraftError && error.code === 'INVALID_BATCH')) throw error;
      // A damaged entry should not hide other recoverable batches.
      batches.push({id, state: 'unreadable'});
    }
  }
  return {total: files.length, batches};
}

export async function batchStatus(config: Settings, id: string) {
  const {manifest, runs} = await loadBatch(config, id);
  return {
    id, createdAt: manifest.createdAt, total: runs.length, completed: runs.filter(done).length,
    nextRunId: runs.find(run => !done(run))?.id,
    jobs: runs.map(run => ({
      ...runSummary(run), source: run.source, output: run.output, errorCode: run.lastError?.code,
    })),
  };
}

export async function runBatch(config: Settings, id: string, notify: (message: string) => void,
                               nextOnly = false, connect?: Parameters<typeof resume>[3]) {
  const {runs} = await loadBatch(config, id);
  const store = new RunStore(config);
  const pending = runs.filter(run => !done(run));
  const selected = nextOnly ? pending.slice(0, 1) : pending;
  // Fail before the first send if a later local prompt changed or a new
  // destination appeared. Collected runs use the existing export recovery.
  const prepared = selected.filter(run => run.state === 'prepared');
  await checkDestinations(prepared.map(run => run.output));
  for (const run of prepared) await store.prompt(run);
  for (const run of selected) {
    shutdown.signal.throwIfAborted();
    notify('批次 ' + id + ' · ' + (runs.indexOf(run) + 1) + '/' + runs.length);
    // Resume reads under the normal browser lock. Never retry a failed send
    // by creating a fresh run, including after a crash between items.
    try { await resume(config, run.id, notify, connect); }
    catch (error) {
      const detail = error instanceof DraftError ? error : new DraftError('BATCH_STOPPED', '任务中断。');
      throw new DraftError(detail.code, detail.message + '\n批次 ID：' + id +
        '\n停止位置：' + run.id + '。排查后用 batch run 和原批次 ID 继续。', detail.exitCode);
    }
  }
  return batchStatus(config, id);
}
