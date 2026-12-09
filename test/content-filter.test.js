import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanDocumentContent, parseCustomFilterRules } from '../src/content-filter.js';

test('默认规则清除明确的 UI、水印与营销推广行并统计删除数', () => {
  const noise = [
    '分享',
    '评论(0)',
    '评论（0）',
    '上传日志',
    '联系客服',
    '功能更新',
    '帮助中心',
    '快捷键',
    '添加快捷方式',
    '最近修改：2026-01-02 10:00',
    '内部资料，请勿外传',
    '仅供内部使用',
    '扫码关注公众号，获取更新',
    '公众号推广：示例账号',
    '商务合作：partner@example.test',
    '付费课程促销：限时优惠',
    '加入我的专属交流群',
    '课程价格：RMB 199',
    '课程价格：199 元',
    '总链接自取：https://example.test/all',
    '官网：https://example.test',
    '宝藏号找资源',
    '专属福利｜已购同学领取《示例资料》',
    '示例专属群的群友们，大家好，这是小编给大家准备的本周课程。',
    '示例专属群-学习计划介绍 是小编给群友们准备的付费课程以及电子书分享。',
    '课程仅供专属群群友。下载地址见小编私信给大家的群文档。',
    '得到 250RMB 的课程《示例课程》',
    '已整理添加到专属群《学习计划》，多份付费课程在群内总链接自取。',
    '整理学习计划的初衷是给群友带来一些成体系的课程。',
    '示例官网：https://example.test',
  ];
  const result = cleanDocumentContent([...noise, '正文保留'].join('\n'));

  assert.deepEqual(result, { content: '正文保留', removedCount: noise.length });
});

test('默认规则保留包含敏感词的正常技术正文与理论讨论', () => {
  const content = [
    '经验分享：用事件委托减少监听器数量。',
    '本文分享一种可测试的缓存实现。',
    '广告理论章节讨论注意力与传播模型。',
    '快捷键可以提升编辑效率。',
    '商务合作模式分析是课程案例的一部分。',
    '扫码关注功能的事件实现应防止重复绑定。',
    '关注公众号消息推送的接口设计。',
    '公众号推广策略分析仅用于理论研究。',
    '专属群推广方案的需求分析。',
    '官网推广方案比较不同渠道。',
    '付费课程促销策略的转化模型。',
    '最近修改时间由服务端维护。',
    '专属群的群友们，请注意本次权限变更。',
    '专属群介绍页的付费课程录入接口需要鉴权。',
    '下载地址见私信功能的设计文档。',
    '得到 250RMB 的课程定价模型是本文的分析对象。',
    '项目官网：https://example.test 的部署架构如下。',
  ].join('\n');

  assert.deepEqual(cleanDocumentContent(content), { content, removedCount: 0 });
});

test('清理高密度课程目录，但保留带正文的编号章节', () => {
  const outline = [
    '课程发刊词',
    '这门课怎样讲？',
    ...Array.from({ length: 5 }, (_, index) => [`00${index + 1}｜示例标题${index + 1}`, '思考题']).flat(),
    '正式正文标题',
    '这里是应当保留的完整正文。',
  ];
  const cleaned = cleanDocumentContent(outline.join('\n'));
  assert.deepEqual(cleaned, { content: '正式正文标题\n这里是应当保留的完整正文。', removedCount: 12 });

  const chapters = Array.from({ length: 5 }, (_, index) => [
    `00${index + 1}｜第${index + 1}章`,
    `第${index + 1}章的正文完整保留，不会被当作目录。`,
  ]).flat().join('\n');
  assert.deepEqual(cleanDocumentContent(chapters), { content: chapters, removedCount: 0 });
});

test('自定义字面规则不区分大小写，正则规则支持 flags 并忽略 g 状态', () => {
  const rules = parseCustomFilterRules([' Todo: ', '/^internal-\\d+$/gi']);
  assert.equal(rules.length, 2);
  assert.equal(rules[0].source, 'Todo:');
  assert.equal(rules[0].test('TODO: remove'), true);
  assert.equal(rules[0].test('保留正文'), false);
  assert.equal(rules[1].source, '/^internal-\\d+$/gi');
  assert.equal(rules[1].test('INTERNAL-42'), true);
  assert.equal(rules[1].test('INTERNAL-42'), true);

  const result = cleanDocumentContent('Alpha 保留\nTODO: 删除\ninternal-42 删除\n普通正文', {
    customRules: ['todo:', '/^internal-\\d+\\s+删除$/i'],
  });
  assert.deepEqual(result, { content: 'Alpha 保留\n普通正文', removedCount: 2 });
});

test('自定义规则接受换行字符串、忽略空行，并在默认规则之外生效', () => {
  const rules = parseCustomFilterRules('  Foo  \r\n\r\n/^bar\\d+$/i\r\n');
  assert.deepEqual(rules.map((rule) => rule.source), ['Foo', '/^bar\\d+$/i']);
  assert.equal(rules[0].test('prefix foo suffix'), true);
  assert.equal(rules[1].test('BAR123'), true);

  const result = cleanDocumentContent('分享\nfoo 临时行\nbar123\n正式正文', {
    customRules: 'foo\n/^bar\\d+$/i',
  });
  assert.deepEqual(result, { content: '正式正文', removedCount: 3 });
});

test('无效正则抛出包含规则序号的中文错误', () => {
  assert.throws(() => parseCustomFilterRules('有效规则\n/[/' ), /第 2 条/);
  assert.throws(() => parseCustomFilterRules('/foo/z'), /第 1 条/);
});

test('自定义规则限制最多 100 条且单条最多 500 字', () => {
  assert.doesNotThrow(() => parseCustomFilterRules(Array.from({ length: 100 }, (_, index) => `规则${index}`)));
  assert.throws(
    () => parseCustomFilterRules(Array.from({ length: 101 }, (_, index) => `规则${index}`)),
    /最多 100 条/,
  );
  assert.throws(() => parseCustomFilterRules('甲'.repeat(501)), /第 1 条.*500 字/);
});

test('禁用过滤时仅规范化，不解析或应用自定义规则', () => {
  const result = cleanDocumentContent('正文\u200b  \r\n\r\n\r\n分享  \r\n待删除行\r\n', {
    enabled: false,
    customRules: '/[/',
  });

  assert.deepEqual(result, { content: '正文\n\n分享\n待删除行', removedCount: 0 });
});

test('规范化统一 CRLF、去除零宽字符和行尾空白并合并多余空行', () => {
  const result = cleanDocumentContent('\ufeff甲\u200b乙\u200c丙\u200d丁\u2060戊\t \r\n\r\n\r\n第二段\u00a0\r\n', {
    enabled: false,
  });

  assert.deepEqual(result, { content: '甲乙丙丁戊\n\n第二段', removedCount: 0 });
});

test('删除行后重新合并空行，删除数不包含规范化空行', () => {
  const result = cleanDocumentContent('第一段\n\n\n分享\n\n第二段\n\n');
  assert.deepEqual(result, { content: '第一段\n\n第二段', removedCount: 1 });
});
