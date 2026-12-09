import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioService, buildAudioSegments, chunkText } from '../src/audio.js';

test('长文本按句子和长度切分，不返回空片段', () => {
  assert.deepEqual(chunkText('短句。'), ['短句。']);
  const chunks = chunkText('第一句。第二句！第三句？', 5);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk && chunk.length <= 5));
  assert.equal(chunks.join(''), '第一句。第二句！第三句？');
});

test('音频清单保留段落映射，章节使用真实累计时长', async () => {
  const calls = [];
  const tts = {
    async synthesize({ text }) {
      calls.push(text);
      return { fileName: `${calls.length.toString().padStart(64, '0')}.wav`, duration: text.length / 2 };
    },
  };
  const service = new AudioService({ tts, maxSegmentLength: 220 });
  const reading = { content: '引言内容\n第一章 方法\n正文第一句。正文第二句。', summary: '重点一\n重点二' };
  const manifest = await service.prepare(reading);
  assert.equal(manifest.segments.length, 3);
  assert.deepEqual(manifest.segments.map((segment) => segment.paragraphIndex), [0, 1, 2]);
  assert.equal(manifest.chapters.length, 2);
  assert.equal(manifest.chapters[0].title, '引言');
  assert.equal(manifest.chapters[1].title, '第一章 方法');
  assert.equal(manifest.chapters[1].segmentIndex, 1);
  assert.equal(manifest.chapters[1].start, manifest.segments[1].start);
  assert.equal(manifest.totalDuration, manifest.segments.at(-1).end);
  assert.ok(manifest.segments.every((segment) => segment.end > segment.start));
});

test('发刊词和竖线编号标题成为可跳转章节', async () => {
  const service = new AudioService({
    tts: { synthesize: async ({ text }) => ({ fileName: `${String(text.length).padStart(64, '0')}.wav`, duration: 1 }) },
  });
  const manifest = await service.prepare({ content: '发刊词｜为什么开始\n正文一。\n001｜第一节\n正文二。' });
  assert.deepEqual(manifest.chapters.map((chapter) => chapter.title), ['发刊词｜为什么开始', '001｜第一节']);
  assert.deepEqual(manifest.chapters.map((chapter) => chapter.segmentIndex), [0, 2]);
});

test('相同音频清单的并发请求共享任务，摘要模式独立生成', async () => {
  let calls = 0;
  const service = new AudioService({
    tts: {
      async synthesize({ text }) {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { fileName: `${String(calls).padStart(64, '0')}.wav`, duration: text.length };
      },
    },
  });
  const reading = { content: '正文', summary: '要点' };
  const [first, second] = await Promise.all([service.prepare(reading), service.prepare(reading)]);
  assert.equal(first, second);
  assert.equal(calls, 1);
  const summary = await service.prepare(reading, { mode: 'summary' });
  assert.equal(summary.segments[0].text, '要点');
  assert.equal(summary.chapters[0].title, '核心要点');
  assert.equal(calls, 2);
});

test('空正文和空摘要返回可读错误', async () => {
  const service = new AudioService({ tts: { synthesize: async () => { throw new Error('不应调用'); } } });
  await assert.rejects(service.prepare({ content: '', summary: '' }), /没有可朗读的正文/);
  await assert.rejects(service.prepare({ content: '正文', summary: '' }, { mode: 'summary' }), /没有可朗读的核心要点/);
});
