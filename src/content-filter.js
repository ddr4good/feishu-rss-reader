// INVARIANT: cleanDocumentContent is idempotent (filtering filtered content yields same result)
// INVARIANT: filtering never modifies original input string
// INVARIANT: removedCount equals number of non-empty lines removed
// INVARIANT: normalizeContent preserves line count minus removed lines
const ZERO_WIDTH_CHARACTERS = /[\u034f\u180e\u200b-\u200d\u2060\ufeff]/g;

const UI_NOISE_PATTERNS = [
  /^(?:分享|分享文档|上传日志|联系客服|功能更新|帮助中心|快捷键|添加快捷方式|外部)$/,
  /^(?:\d{1,2}月\d{1,2}日|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?)\s*修改$/,
  /^评论\s*[（(]\s*\d+\s*[）)]$/,
  /^最近修改\s*[:：]/,
];

const WATERMARK_PATTERNS = [
  /^(?:内部|保密|机密)资料(?:\s*[，,、·|｜:：—–（(\-]?\s*(?:仅供|仅限|请勿|禁止|不得).*)?$/,
  /^(?:仅供|仅限)内部(?:使用|传阅|查阅)(?:\s*[，,、·|｜:：—–（(\-]?\s*(?:请勿|禁止|不得).*)?$/,
  /^水印\s*[:：]\s*(?:内部资料|保密资料|机密资料|仅供内部使用|仅限内部使用)$/,
  /^(?:confidential|internal use only)$/i,
];

const MARKETING_PATTERNS = [
  /^(?:(?:欢迎|请|微信|使用微信|打开微信)[，,\s]*)?(?:(?:长按|扫描|识别)(?:下方|以上|以下)?二维码[，,、\s]*)?扫码(?:二维码)?关注(?=$|[\s:：，,。！!]|我们|我|公众号|微信|领取|获取|加入|更多|后(?:领取|获取|加入|查看))/,
  /^(?:长按|扫描|识别)(?:下方|以上|以下)?二维码.*(?:(?:进群|领取|加入)|关注(?=$|[\s:：，,。！!]|我们|我|公众号|微信|领取|获取|更多|后(?:领取|获取|加入|查看)))/,
  /^(?:欢迎|请|记得|点击)?\s*关注(?:我们|我|本|这个)?(?:的)?公众号(?=$|[\s:：，,。！!])/,
  /^(?:公众号|微信公众号)(?:推广|引流|营销)(?=$|[\s:：，,])/,
  /^商务合作(?=$|[\s:：，,]|请(?:联系|加|私信|咨询)|联系|微信|邮箱|电话)/,
  /^(?:付费课程|课程)(?:促销|推广|特惠|优惠|限时优惠|限时折扣)(?=$|[\s:：，,])/,
  /^付费课程[，,、\s]+(?:限时|特惠|优惠|促销|折扣|仅需|只要)/,
  /^(?:(?:欢迎|请)?加入|进入|扫码加入|扫码进入)(?:我们|我|本)?(?:的)?专属(?:学习|交流|社)?群(?=$|[\s:：，,。！!])/,
  /^(?:专属群|专属社群|专属交流群)(?:推广|招募|二维码|入口)(?=$|[\s:：，,])/,
  /^(?:付费)?课程(?:的)?(?:价格|售价|费用)\s*[:：]?\s*(?:(?:RMB|人民币)\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*元|[¥￥]\s*\d+(?:\.\d+)?)/i,
  /^(?:得到|得到\s*APP)\s*(?:\d+(?:\.\d+)?\s*(?:RMB|人民币|元)|(?:RMB|人民币)\s*\d+(?:\.\d+)?|[¥￥]\s*\d+(?:\.\d+)?)\s*的?课程[《「]/i,
  /^总链接自取(?=$|[\s:：，,。])/,
  /^\S{1,20}找资源$/,
  /^专属福利\s*[|｜]\s*已购(?:同学|用户|会员)?.*领取/,
  /专属群的?群友们[，,].*(?:给大家|为群友).*课程/,
  /专属群.*介绍\s*是.*(?:付费课程|电子书分享)/,
  /下载地址见.*(?:私信|群文档).*(?:给大家|发送|领取|自取)/,
  /^已整理添加到.*专属群.*(?:付费课程|总链接自取)/,
  /^整理.*(?:计划|课程).*初衷是给群友带来.*课程/,
  /^\S{0,30}官网\s*[:：]\s*(?:https?:\/\/|www\.)\S*\s*$/i,
  /^官网推广(?=$|[\s:：，,])/,
  /^(?:欢迎|请|点击|访问|前往|登录)(?:我们|我|本)?(?:的)?官网(?=$|[\s:：，,。！!]|获取|下载|查看|购买|了解|注册)/,
];

const DEFAULT_PATTERNS = [...UI_NOISE_PATTERNS, ...WATERMARK_PATTERNS, ...MARKETING_PATTERNS];
const OUTLINE_ENTRY_PATTERN = /^\d{1,3}\s*[｜|]\s*\S+/;
const OUTLINE_TRAILER_PATTERN = /^(?:思考题|课后思考|本节思考)$/;

function isOutlineBridge(line) {
  const text = String(line || '').trim();
  return !text || (text.length <= 80 && !/[。！；]/.test(text));
}

function denseOutlineIndexes(lines) {
  const entries = lines.map((line, index) => OUTLINE_ENTRY_PATTERN.test(line.trim()) ? index : -1)
    .filter((index) => index >= 0);
  const indexes = new Set();
  let cluster = [];

  function flushCluster() {
    if (cluster.length < 5) return;
    let start = cluster[0];
    let end = cluster.at(-1);

    // 目录前通常还有“发刊词、课程怎么讲”等短导航标题，最多向前吸收三行。
    for (let index = start - 1, count = 0; index >= 0 && count < 3; index -= 1, count += 1) {
      const text = lines[index].trim();
      if (!text || text.length > 60 || /[。！；]/.test(text)) break;
      if (lines.slice(0, index).some((line) => line.trim() === text)) break;
      start = index;
    }
    while (end + 1 < lines.length && OUTLINE_TRAILER_PATTERN.test(lines[end + 1].trim())) end += 1;
    for (let index = start; index <= end; index += 1) indexes.add(index);
  }

  for (const entry of entries) {
    if (cluster.length) {
      const previous = cluster.at(-1);
      const connected = entry - previous <= 3
        && lines.slice(previous + 1, entry).every(isOutlineBridge);
      if (!connected) {
        flushCluster();
        cluster = [];
      }
    }
    cluster.push(entry);
  }
  flushCluster();
  return indexes;
}

function collapseBlankLines(lines) {
  const result = [];

  for (const line of lines) {
    if (line === '') {
      if (result.length === 0 || result.at(-1) === '') continue;
    }
    result.push(line);
  }

  while (result.at(-1) === '') result.pop();
  return result.join('\n');
}

function normalizeContent(input) {
  const lines = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(ZERO_WIDTH_CHARACTERS, '')
    .split('\n')
    .map((line) => line.replace(/\s+$/u, ''));

  return { lines, content: collapseBlankLines(lines) };
}

export function parseCustomFilterRules(input) {
  const entries = Array.isArray(input)
    ? input
    : String(input ?? '').split(/\r\n?|\n/);
  const sources = entries.map((entry) => String(entry ?? '').trim()).filter(Boolean);

  if (sources.length > 100) {
    throw new Error('自定义过滤规则最多 100 条');
  }

  return sources.map((source, index) => {
    const ruleNumber = index + 1;
    if (source.length > 500) {
      throw new Error(`自定义过滤规则第 ${ruleNumber} 条超过 500 字上限`);
    }

    const closingSlash = source.startsWith('/') ? source.lastIndexOf('/') : -1;
    if (closingSlash > 0) {
      try {
        const expression = source.slice(1, closingSlash);
        const flags = source.slice(closingSlash + 1).replaceAll('g', '');
        const regex = new RegExp(expression, flags);

        return {
          source,
          test(line) {
            regex.lastIndex = 0;
            const matched = regex.test(String(line ?? ''));
            regex.lastIndex = 0;
            return matched;
          },
        };
      } catch (error) {
        throw new Error(`自定义过滤规则第 ${ruleNumber} 条无效：${error.message}`, { cause: error });
      }
    }

    const literal = source.toLowerCase();
    return {
      source,
      test(line) {
        return String(line ?? '').toLowerCase().includes(literal);
      },
    };
  });
}

export function cleanDocumentContent(input, { enabled = true, customRules = '' } = {}) {
  const normalized = normalizeContent(input);
  if (!enabled) return { content: normalized.content, removedCount: 0 };

  const parsedCustomRules = parseCustomFilterRules(customRules);
  const outlineIndexes = denseOutlineIndexes(normalized.lines);
  let removedCount = 0;
  const keptLines = normalized.lines.filter((line, index) => {
    const text = line.trim();
    const removed = outlineIndexes.has(index)
      || DEFAULT_PATTERNS.some((pattern) => pattern.test(text))
      || parsedCustomRules.some((rule) => rule.test(line));

    if (removed && text) removedCount += 1;
    return !removed;
  });

  return { content: collapseBlankLines(keptLines), removedCount };
}
