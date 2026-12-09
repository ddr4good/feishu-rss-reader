import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TtsService, nativeEnginePath, wavDuration } from '../src/tts.js';

function fixtureWave() {
  const buffer = Buffer.alloc(44 + 2000);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(2000, 24);
  buffer.writeUInt32LE(4000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(2000, 40);
  return buffer;
}

test('WAV 时长从 fmt 与 data 块计算，并拒绝无效文件', () => {
  assert.equal(wavDuration(fixtureWave()), 0.5);
  assert.throws(() => wavDuration(Buffer.from('not wave')), /无效的 WAV/);
});

test('未配置模型时明确返回 503，不启动原生引擎', async () => {
  const service = new TtsService({ enabled: true, audioDir: '.temp/unused-audio' });
  assert.equal(service.configured, false);
  await assert.rejects(service.synthesize({ text: '测试' }), (error) => error.status === 503 && /服务端语音尚未配置/.test(error.message));
});

test('服务端合成写入有效 WAV，并复用内容缓存', async (t) => {
  const audioDir = await mkdtemp(resolve('.temp', 'tts-test-'));
  t.after(() => rm(audioDir, { recursive: true, force: true }));
  const service = new TtsService({
    enabled: true,
    modelPath: 'package.json',
    tokensPath: 'package.json',
    lexiconPath: 'package.json',
    audioDir,
  });
  let generated = 0;
  service.enginePromise = Promise.resolve({
    async generateAsync() {
      generated += 1;
      return { samples: new Float32Array([0, 0.25, -0.25, 0.5, -0.5, 0]), sampleRate: 8000 };
    },
  });
  const first = await service.synthesize({ text: '合成测试', voice: '0', rate: 1 });
  const second = await service.synthesize({ text: '合成测试', voice: '0', rate: 1 });
  assert.equal(generated, 1);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(first.fileName, second.fileName);
  assert.match(first.fileName, /^[a-f0-9]{64}\.wav$/);
  assert.ok(first.duration > 0);
});

test('中文安装目录中的 ASCII 模型路径转换为原生引擎相对路径', () => {
  const baseDir = resolve('.temp', '中文安装目录');
  const modelPath = resolve(baseDir, 'models/vits/model.onnx');
  assert.equal(nativeEnginePath(modelPath, baseDir), 'models/vits/model.onnx');
  const outsidePath = resolve(baseDir, '..', '外部模型/model.onnx');
  assert.equal(nativeEnginePath(outsidePath, baseDir), outsidePath);
  const nonAsciiRelativePath = resolve(baseDir, 'models/中文/model.onnx');
  assert.equal(nativeEnginePath(nonAsciiRelativePath, baseDir), nonAsciiRelativePath);
});

test('原生引擎使用相对路径初始化，并恢复原工作目录', async (t) => {
  const baseDir = await mkdtemp(resolve('.temp', '中文路径-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  for (const name of ['model.onnx', 'tokens.txt', 'lexicon.txt', 'date.fst']) {
    await writeFile(resolve(baseDir, name), 'test');
  }
  const previousCwd = process.cwd();
  const expectedEngine = { name: 'fake-engine' };
  let receivedConfig;
  let engineCwd;
  const sherpa = {
    OfflineTts: {
      async createAsync(engineConfig) {
        receivedConfig = engineConfig;
        engineCwd = process.cwd();
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
        return expectedEngine;
      },
    },
  };
  const service = new TtsService({
    enabled: true,
    modelPath: resolve(baseDir, 'model.onnx'),
    tokensPath: resolve(baseDir, 'tokens.txt'),
    lexiconPath: resolve(baseDir, 'lexicon.txt'),
    ruleFsts: [resolve(baseDir, 'date.fst')],
    nativeCwd: baseDir,
    sherpa,
  });
  const result = await service.createEngine();
  assert.equal(result.tts, expectedEngine);
  assert.equal(result.sherpa, sherpa);
  assert.equal(engineCwd, baseDir);
  assert.equal(process.cwd(), previousCwd);
  assert.deepEqual(receivedConfig.model.vits, {
    model: 'model.onnx',
    tokens: 'tokens.txt',
    lexicon: 'lexicon.txt',
  });
  assert.equal(receivedConfig.ruleFsts, 'date.fst');
});
