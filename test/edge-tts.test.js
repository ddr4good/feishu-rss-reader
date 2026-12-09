import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { EdgeTtsService, edgeTtsRate } from '../src/edge-tts.js';

test('Edge TTS 语速转换和内容哈希缓存', async (t) => {
  assert.equal(edgeTtsRate(1), '+0%');
  assert.equal(edgeTtsRate(0.75), '-25%');
  assert.equal(edgeTtsRate(1.5), '+50%');
  const temporary = await mkdtemp(resolve(tmpdir(), 'edge-tts-cache-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  let calls = 0;
  const service = new EdgeTtsService({
    cacheDir: resolve(temporary, 'cache'),
    retryDelayMs: 0,
    runner: async ({ mediaPath, subtitlesPath, rate }) => {
      calls += 1;
      assert.equal(rate, '+0%');
      await writeFile(mediaPath, 'synthetic mp3');
      await writeFile(subtitlesPath, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n合成测试\n');
      return { duration: 1.25, audioBytes: 13 };
    },
  });
  const first = await service.synthesize({ text: '合成测试', outputDir: resolve(temporary, 'site') });
  const second = await service.synthesize({ text: '合成测试', outputDir: resolve(temporary, 'site') });
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
  assert.equal(first.duration, 1.25);
  assert.match(first.url, /^audio\/[a-f0-9]{64}\.mp3$/);
  assert.equal(await readFile(resolve(temporary, 'site', first.url), 'utf8'), 'synthetic mp3');
});

test('Edge TTS 临时失败会重试且复用最终缓存', async (t) => {
  const temporary = await mkdtemp(resolve(tmpdir(), 'edge-tts-retry-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  let calls = 0;
  const service = new EdgeTtsService({
    cacheDir: temporary,
    retries: 2,
    retryDelayMs: 0,
    runner: async ({ mediaPath, subtitlesPath }) => {
      calls += 1;
      if (calls === 1) throw new Error('temporary');
      await writeFile(mediaPath, 'audio');
      await writeFile(subtitlesPath, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n合成测试\n');
      return { duration: 0.5 };
    },
  });
  const result = await service.synthesize({ text: '测试', outputDir: resolve(temporary, 'out') });
  assert.equal(calls, 2);
  assert.equal(result.duration, 0.5);
});
