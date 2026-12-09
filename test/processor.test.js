import test from 'node:test';
import assert from 'node:assert/strict';
import { SummaryService, VisionService } from '../src/ai.js';
import { DocumentProcessor } from '../src/processor.js';

function localProcessor(options = {}) {
  return new DocumentProcessor({
    summarizer: new SummaryService({}),
    vision: new VisionService({}),
    filterEnabled: false,
    ...options,
  });
}

test('无 AI 配置时生成本地摘要并保留原始 snapshot', async () => {
  const snapshot = {
    documentId: 'doc-1',
    title: '项目周报',
    content: '第一周完成需求。第二周准备开发。',
    revisionId: 1,
  };
  const original = structuredClone(snapshot);
  const processor = localProcessor();
  assert.equal(processor.includeImages, false);
  const result = await processor.process(snapshot);
  assert.notEqual(result, snapshot);
  assert.deepEqual(snapshot, original);
  assert.equal(result.content, snapshot.content);
  assert.equal(result.summaryMode, 'local');
  assert.ok(result.summary.includes('第一周完成需求'));
  assert.equal(result.imageCount, 0);
  assert.equal(result.imageUnderstoodCount, 0);
  assert.equal(result.filteredLineCount, 0);
  assert.deepEqual(result.processingWarnings, []);
  assert.match(result.sourceHash, /^[a-f0-9]{64}$/);
});

test('AI 摘要失败时安全降级到本地摘要', async () => {
  const secret = 'secret-key-and-body';
  const processor = localProcessor({
    summarizer: {
      enabled: true,
      summarize: async () => { throw new Error(`AI 失败：${secret}`); },
    },
  });
  const result = await processor.process({ title: '标题', content: '真实正文。' });
  assert.equal(result.summaryMode, 'local');
  assert.ok(result.summary.includes('真实正文'));
  assert.ok(result.processingWarnings.some((warning) => /本地摘要/.test(warning)));
  assert.ok(!result.processingWarnings.join('\n').includes(secret));
});

test('视觉理解结果附加到正文并用于 AI 摘要，输出移除 base64', async () => {
  const snapshot = {
    title: '架构文档',
    content: '正文。',
    images: [{
      token: 'image-token',
      caption: '原始图注',
      dataBase64: 'aGVsbG8=',
      mimeType: 'image/png',
    }],
  };
  const original = structuredClone(snapshot);
  let summaryContent;
  let visionInput;
  const processor = localProcessor({
    vision: {
      enabled: true,
      describeImage: async (input) => {
        visionInput = input;
        return '识别出的架构图内容';
      },
    },
    summarizer: {
      enabled: true,
      summarize: async (title, content) => {
        summaryContent = content;
        return { text: '- AI 摘要', mode: 'ai' };
      },
    },
  });
  assert.equal(processor.includeImages, true);
  const result = await processor.process(snapshot);
  assert.deepEqual(snapshot, original);
  assert.deepEqual(visionInput, {
    dataBase64: 'aGVsbG8=',
    mimeType: 'image/png',
    caption: '原始图注',
  });
  assert.ok(result.content.includes('【图片内容】识别出的架构图内容'));
  assert.equal(summaryContent, result.content);
  assert.equal(result.summary, '- AI 摘要');
  assert.equal(result.summaryMode, 'ai');
  assert.equal(result.imageCount, 1);
  assert.equal(result.imageUnderstoodCount, 1);
  assert.equal(result.images[0].dataBase64, undefined);
  assert.ok(!JSON.stringify(result).includes('aGVsbG8='));
});

test('单张图片理解失败仅记录 warning，并回退到 caption', async () => {
  const processor = localProcessor({
    vision: {
      enabled: true,
      describeImage: async ({ caption }) => {
        if (caption === '失败图注') throw new Error('视觉响应包含敏感正文');
        return '第二张图的识别内容';
      },
    },
  });
  const result = await processor.process({
    title: '图文文档',
    content: '正文。',
    images: [
      { token: 'one', caption: '失败图注', dataBase64: 'Zmlyc3Q=', mimeType: 'image/png' },
      { token: 'two', caption: '成功图注', dataBase64: 'c2Vjb25k', mimeType: 'image/png' },
    ],
  });
  assert.equal(result.imageCount, 2);
  assert.equal(result.imageUnderstoodCount, 1);
  assert.ok(result.content.includes('【图片内容】失败图注'));
  assert.ok(result.content.includes('【图片内容】第二张图的识别内容'));
  assert.equal(result.processingWarnings.length, 1);
  assert.match(result.processingWarnings[0], /第 1 张图片理解失败/);
  assert.ok(!result.processingWarnings[0].includes('敏感正文'));
  assert.ok(!JSON.stringify(result).includes('Zmlyc3Q='));
});

test('无视觉服务时使用 caption，且最多处理 maxImages 张图片', async () => {
  const processor = localProcessor({ maxImages: 1 });
  const result = await processor.process({
    title: '无视觉文档',
    content: '正文。',
    images: [
      { token: 'one', caption: '第一张图注', dataBase64: 'b25l', mimeType: 'image/png' },
      { token: 'two', caption: '第二张图注', dataBase64: 'dHdv', mimeType: 'image/png' },
    ],
  });
  assert.equal(result.imageCount, 1);
  assert.equal(result.imageUnderstoodCount, 0);
  assert.ok(result.content.includes('【图片内容】第一张图注'));
  assert.ok(!result.content.includes('第二张图注'));
  assert.deepEqual(result.processingWarnings, []);
  assert.ok(!JSON.stringify(result).includes('b25l'));
  assert.ok(!JSON.stringify(result).includes('dHdv'));
});

test('sourceHash 稳定且不受 base64 影响，但覆盖处理输入和自定义规则', () => {
  const processor = localProcessor();
  const snapshot = {
    title: '标题',
    content: '原始正文',
    images: [{ token: 'token-a', caption: '图注', dataBase64: 'Zm9v', mimeType: 'image/png' }],
  };
  const first = processor.sourceHash(snapshot, '规则A');
  const second = processor.sourceHash({
    ...snapshot,
    images: [{ ...snapshot.images[0], dataBase64: 'YmFyLWNoYW5nZWQ=' }],
  }, '规则A');
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.notEqual(first, processor.sourceHash({ ...snapshot, title: '新标题' }, '规则A'));
  assert.notEqual(first, processor.sourceHash({ ...snapshot, content: '新正文' }, '规则A'));
  assert.notEqual(first, processor.sourceHash(snapshot, '规则B'));
  assert.notEqual(first, localProcessor({ filterEnabled: true }).sourceHash(snapshot, '规则A'));
  assert.notEqual(first, localProcessor({ maxImages: 5 }).sourceHash(snapshot, '规则A'));
  assert.notEqual(first, localProcessor({
    summarizer: { enabled: true, model: 'summary-model', endpoint: 'http://localhost/summary' },
  }).sourceHash(snapshot, '规则A'));
  assert.notEqual(first, localProcessor({
    vision: { enabled: true, model: 'vision-model', endpoint: 'http://localhost/vision' },
  }).sourceHash(snapshot, '规则A'));
  assert.notEqual(first, processor.sourceHash({
    ...snapshot,
    images: [{ ...snapshot.images[0], caption: '新图注' }],
  }, '规则A'));
  assert.notEqual(first, processor.sourceHash({
    ...snapshot,
    images: [{ ...snapshot.images[0], token: 'token-b' }],
  }, '规则A'));
  assert.ok(!first.includes('Zm9v'));
});
