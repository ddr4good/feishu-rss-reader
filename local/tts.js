import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const require = createRequire(import.meta.url);
let nativeWorkingDirectoryQueue = Promise.resolve();

export function nativeEnginePath(filePath, baseDir) {
  const absolutePath = resolve(filePath);
  if (/^[\x00-\x7F]*$/.test(absolutePath)) return absolutePath;
  const relativePath = relative(resolve(baseDir), absolutePath);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`)
    || isAbsolute(relativePath) || !/^[\x00-\x7F]*$/.test(relativePath)) return absolutePath;
  return relativePath.split(sep).join('/');
}

function withNativeWorkingDirectory(workingDirectory, task) {
  const result = nativeWorkingDirectoryQueue.then(async () => {
    const previous = process.cwd();
    if (previous === resolve(workingDirectory)) return task();
    process.chdir(workingDirectory);
    try {
      return await task();
    } finally {
      process.chdir(previous);
    }
  });
  nativeWorkingDirectoryQueue = result.then(() => undefined, () => undefined);
  return result;
}

export function wavDuration(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('无效的 WAV 音频');
  }
  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const chunk = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > buffer.length) break;
    if (chunk === 'fmt ' && size >= 16) byteRate = buffer.readUInt32LE(start + 8);
    if (chunk === 'data') {
      dataSize = size;
      break;
    }
    offset = start + size + (size % 2);
  }
  if (!byteRate || !dataSize) throw new Error('WAV 音频缺少有效数据');
  return dataSize / byteRate;
}

function positiveNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export class TtsService {
  constructor(options = {}) {
    this.engine = 'sherpa-onnx-node';
    this.enabled = options.enabled ?? Boolean(options.modelPath);
    this.modelPath = options.modelPath ? resolve(options.modelPath) : '';
    this.tokensPath = options.tokensPath ? resolve(options.tokensPath) : '';
    this.lexiconPath = options.lexiconPath ? resolve(options.lexiconPath) : '';
    this.ruleFsts = Array.isArray(options.ruleFsts)
      ? options.ruleFsts.map((path) => resolve(path))
      : String(options.ruleFsts || '').split(',').map((path) => path.trim()).filter(Boolean).map((path) => resolve(path));
    this.audioDir = resolve(options.audioDir || 'data/audio');
    this.nativeCwd = resolve(options.nativeCwd || process.cwd());
    this.sherpa = options.sherpa || null;
    this.provider = options.provider || 'cpu';
    this.numThreads = Math.round(positiveNumber(options.numThreads, 2, 1, 16));
    this.maxTextLength = Math.round(positiveNumber(options.maxTextLength, 500, 1, 5000));
    this.defaultVoice = String(options.defaultVoice || '0');
    this.voices = [{ id: '0', name: 'MeloTTS 中文女声' }];
    this.enginePromise = null;
    this.queue = Promise.resolve();
  }

  get configured() {
    return Boolean(this.enabled && this.modelPath && this.tokensPath && this.lexiconPath
      && existsSync(this.modelPath) && existsSync(this.tokensPath) && existsSync(this.lexiconPath));
  }

  status() {
    return {
      enabled: this.enabled,
      configured: this.configured,
      engine: this.engine,
      voices: this.voices,
      defaultVoice: this.defaultVoice,
      autoGenerate: Boolean(this.autoGenerate),
    };
  }

  getAudioPath(fileName) {
    if (!/^[a-f0-9]{64}\.wav$/.test(fileName)) {
      const error = new Error('音频文件不存在');
      error.status = 404;
      throw error;
    }
    return resolve(this.audioDir, fileName);
  }

  synthesize({ text, voice = this.defaultVoice, rate = 1 }) {
    return this.enqueue(() => this.synthesizeCached({ text, voice, rate }));
  }

  enqueue(task) {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => {});
    return result;
  }

  async synthesizeCached({ text, voice = this.defaultVoice, rate = 1 }) {
    const value = String(text || '').trim();
    if (!value) {
      const error = new Error('没有可合成的文本');
      error.status = 400;
      throw error;
    }
    if (value.length > this.maxTextLength) {
      const error = new Error(`单个语音片段不能超过 ${this.maxTextLength} 字`);
      error.status = 400;
      throw error;
    }
    const speed = positiveNumber(rate, 1, 0.5, 2);
    const sid = Number.parseInt(voice, 10);
    if (!Number.isInteger(sid) || sid < 0 || sid > 9999) {
      const error = new Error('音色编号不正确');
      error.status = 400;
      throw error;
    }
    const key = createHash('sha256').update(JSON.stringify({
      engine: this.engine,
      model: this.modelPath,
      text: value,
      sid,
      speed,
    })).digest('hex');
    const fileName = `${key}.wav`;
    const filePath = this.getAudioPath(fileName);
    if (existsSync(filePath)) {
      return { key, fileName, duration: wavDuration(await readFile(filePath)), cached: true };
    }

    await mkdir(this.audioDir, { recursive: true });
    const { tts, sherpa } = await this.createEngine();
    const generationConfig = new sherpa.GenerationConfig({ sid, speed, silenceScale: 0.2 });
    const audio = await tts.generateAsync({
      text: value,
      enableExternalBuffer: true,
      generationConfig,
    });
    if (!audio?.samples?.length || !audio?.sampleRate) throw new Error('语音引擎没有生成有效音频');
    const temporaryPath = resolve(this.audioDir, `.${key}.${process.pid}.${randomUUID()}.tmp.wav`);
    try {
      sherpa.writeWave(temporaryPath, { samples: audio.samples, sampleRate: audio.sampleRate });
      const duration = wavDuration(await readFile(temporaryPath));
      await rename(temporaryPath, filePath);
      return { key, fileName, duration, sampleRate: audio.sampleRate, cached: false };
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
  }

  async createEngine() {
    if (!this.configured) {
      const error = new Error('服务端语音尚未配置，请设置 TTS_MODEL_PATH、TTS_TOKENS_PATH 和 TTS_LEXICON_PATH');
      error.status = 503;
      throw error;
    }
    const sherpa = this.sherpa || require('sherpa-onnx-node');
    if (!this.enginePromise) {
      const paths = [this.modelPath, this.tokensPath, this.lexiconPath, ...this.ruleFsts];
      const nativePaths = paths.map((path) => nativeEnginePath(path, this.nativeCwd));
      const [modelPath, tokensPath, lexiconPath, ...ruleFsts] = nativePaths;
      const create = () => sherpa.OfflineTts.createAsync({
        model: {
          vits: { model: modelPath, tokens: tokensPath, lexicon: lexiconPath },
          debug: false,
          numThreads: this.numThreads,
          provider: this.provider,
        },
        maxNumSentences: 1,
        ruleFsts: ruleFsts.join(','),
      });
      const needsWorkingDirectory = nativePaths.some((path, index) => path !== paths[index]);
      this.enginePromise = (needsWorkingDirectory
        ? withNativeWorkingDirectory(this.nativeCwd, create)
        : create()).catch((error) => {
        this.enginePromise = null;
        throw error;
      });
    }
    try {
      return { tts: await this.enginePromise, sherpa };
    } catch (error) {
      const wrapped = new Error(`语音引擎加载失败：${error.message}`);
      wrapped.status = 503;
      throw wrapped;
    }
  }
}
