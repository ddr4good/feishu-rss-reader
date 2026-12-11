import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function clampRate(value) {
  const rate = Number(value || 1);
  if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) throw new Error('Edge TTS 语速必须在 0.5 到 2 之间');
  return rate;
}

export function edgeTtsRate(value) {
  const percent = Math.round((clampRate(value) - 1) * 100);
  return `${percent >= 0 ? '+' : ''}${percent}%`;
}

async function exists(path) {
  try {
    return Boolean((await readFile(path)).length);
  } catch {
    return false;
  }
}

function runPythonWorker(pythonPath, workerPath, payload, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(pythonPath, [workerPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(rejectPromise, new Error('Edge TTS 执行超时'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-65536); });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-65536); });
    child.on('error', (error) => {
      const message = error.code === 'ENOENT'
        ? `找不到 Python：${pythonPath}`
        : `无法启动 Edge TTS：${error.message}`;
      finish(rejectPromise, new Error(message));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 500);
        finish(rejectPromise, new Error(`Edge TTS 执行失败${detail ? `：${detail}` : `（退出码 ${code}）`}`));
        return;
      }
      try {
        finish(resolvePromise, JSON.parse(stdout));
      } catch {
        finish(rejectPromise, new Error('Edge TTS 返回了无效结果'));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export class EdgeTtsService {
  constructor(options = {}) {
    this.engine = 'edge-tts';
    this.defaultVoice = options.defaultVoice || 'zh-CN-XiaoxiaoNeural';
    this.rate = clampRate(options.rate || 1);
    this.cacheDir = resolve(options.cacheDir || resolve(rootDir, '.cache', 'hosted-audio'));
    this.workerPath = resolve(options.workerPath || resolve(rootDir, 'scripts', 'edge_tts_worker.py'));
    this.pythonPath = options.pythonPath || 'python';
    this.timeoutMs = Number(options.timeoutMs || 120000);
    this.retries = Math.max(1, Math.min(4, Number(options.retries || 3)));
    this.retryDelayMs = Number(options.retryDelayMs ?? 1000);
    this.runner = options.runner || ((payload) => runPythonWorker(
      this.pythonPath, this.workerPath, payload, this.timeoutMs,
    ));
  }

  cacheKey(text, voice, rate) {
    return createHash('sha256').update(JSON.stringify({
      engine: 'edge-tts-v2', text, voice, rate: edgeTtsRate(rate),
    })).digest('hex');
  }

  async cachedMetadata(key) {
    const metadataPath = resolve(this.cacheDir, `${key}.json`);
    try {
      const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
      if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) return null;
      if (!await exists(resolve(this.cacheDir, `${key}.mp3`))) return null;
      if (!await exists(resolve(this.cacheDir, `${key}.vtt`))) return null;
      return metadata;
    } catch {
      return null;
    }
  }

  async synthesize({ text, outputDir, voice = this.defaultVoice, rate = this.rate }) {
    const value = String(text || '').trim();
    if (!value) throw new Error('Edge TTS 文本不能为空');
    const safeVoice = String(voice || this.defaultVoice);
    if (!/^[A-Za-z0-9-]{2,100}$/.test(safeVoice)) throw new Error('Edge TTS 音色名称无效');
    const safeRate = clampRate(rate);
    const key = this.cacheKey(value, safeVoice, safeRate);
    await mkdir(this.cacheDir, { recursive: true });

    let metadata = await this.cachedMetadata(key);
    const cacheHit = Boolean(metadata);
    if (!metadata) {
      const suffix = `${key}.${randomUUID()}`;
      const temporaryMedia = resolve(this.cacheDir, `.${suffix}.mp3`);
      const temporarySubtitles = resolve(this.cacheDir, `.${suffix}.vtt`);
      let lastError;
      try {
        for (let attempt = 1; attempt <= this.retries; attempt += 1) {
          try {
            const result = await this.runner({
              text: value,
              voice: safeVoice,
              rate: edgeTtsRate(safeRate),
              mediaPath: temporaryMedia,
              subtitlesPath: temporarySubtitles,
            });
            if (!await exists(temporaryMedia) || !await exists(temporarySubtitles)) {
              throw new Error('Edge TTS 未生成完整文件');
            }
            const duration = Number(result?.duration);
            if (!Number.isFinite(duration) || duration <= 0) throw new Error('Edge TTS 音频时长无效');
            metadata = { duration, audioBytes: Number(result.audioBytes || 0) };
            await rename(temporaryMedia, resolve(this.cacheDir, `${key}.mp3`));
            await rename(temporarySubtitles, resolve(this.cacheDir, `${key}.vtt`));
            await writeFile(resolve(this.cacheDir, `${key}.json`), JSON.stringify(metadata));
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            await rm(temporaryMedia, { force: true });
            await rm(temporarySubtitles, { force: true });
            if (attempt < this.retries && this.retryDelayMs > 0) {
              await new Promise((resolveDelay) => setTimeout(resolveDelay, this.retryDelayMs * 2 ** (attempt - 1)));
            }
          }
        }
      } finally {
        await rm(temporaryMedia, { force: true });
        await rm(temporarySubtitles, { force: true });
      }
      if (!metadata) throw lastError || new Error('Edge TTS 合成失败');
    }

    const audioDir = resolve(outputDir, 'audio');
    await mkdir(audioDir, { recursive: true });
    await copyFile(resolve(this.cacheDir, `${key}.mp3`), resolve(audioDir, `${key}.mp3`));
    await copyFile(resolve(this.cacheDir, `${key}.vtt`), resolve(audioDir, `${key}.vtt`));
    return {
      fileName: `${key}.mp3`,
      url: `audio/${key}.mp3`,
      subtitlesUrl: `audio/${key}.vtt`,
      duration: metadata.duration,
      cached: cacheHit,
    };
  }
}
