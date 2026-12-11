import { createHash } from 'node:crypto';

// INVARIANT: chunkText never returns empty array for non-empty input
// INVARIANT: each chunk length <= maxLength
// INVARIANT: concatenation of chunks equals original text (minus whitespace)
// INVARIANT: chapters are ordered by segmentIndex, start times are monotonically non-decreasing
export function chunkText(text, maxLength = 220) {
  const value = String(text || '').trim();
  if (!value) return [];
  if (value.length <= maxLength) return [value];
  const sentences = value.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [value];
  const chunks = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > maxLength) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let index = 0; index < sentence.length; index += maxLength) chunks.push(sentence.slice(index, index + maxLength));
    } else if ((current + sentence).length > maxLength) {
      if (current) chunks.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function isHeading(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 60) return false;
  return /^(?:#{1,6}\s+|第[一二三四五六七八九十百千万0-9]+[章节篇部卷讲]\s*|\d{1,3}\s*[｜|]\s*\S+|(?:发刊词|引言|导言)\s*[｜|]\s*\S+|(?:[一二三四五六七八九十]+|\d{1,2})[、.．]\s*\S+)/.test(value)
    || (/^[^。！？!?；;]{2,40}$/.test(value) && /(?:概述|简介|背景|总结|结语|附录|目录|介绍|分析|实践|方法|原理|案例)$/.test(value));
}

export function buildAudioSegments(text, maxLength = 220) {
  const paragraphs = String(text || '').split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const segments = [];
  paragraphs.forEach((paragraph, paragraphIndex) => {
    const chunks = chunkText(paragraph.replace(/^[-•*]\s*/, '').trim(), maxLength);
    chunks.forEach((chunk, chunkIndex) => {
      segments.push({
        index: segments.length,
        paragraphIndex,
        chunkIndex,
        text: chunk,
        heading: chunkIndex === 0 && isHeading(paragraph),
      });
    });
  });
  return segments;
}

export function buildChapters(segments, mode) {
  const chapters = segments.filter((segment) => segment.heading).map((segment) => ({
    title: segment.text.replace(/^#{1,6}\s*/, ''),
    segmentIndex: segment.index,
  }));
  if (!chapters.length) return [{ title: mode === 'summary' ? '核心要点' : '全文', segmentIndex: 0 }];
  if (chapters[0].segmentIndex > 0) chapters.unshift({ title: '引言', segmentIndex: 0 });
  return chapters;
}

export class AudioService {
  constructor({ tts, maxSegmentLength = 220 } = {}) {
    this.tts = tts;
    this.maxSegmentLength = maxSegmentLength;
    this.jobs = new Map();
  }

  prepare(reading, { mode = 'content', voice = '0', rate = 1 } = {}) {
    const normalizedMode = mode === 'summary' ? 'summary' : 'content';
    const text = normalizedMode === 'summary' ? reading?.summary : reading?.content;
    const segments = buildAudioSegments(text, this.maxSegmentLength);
    const key = createHash('sha256').update(JSON.stringify({
      text: String(text || ''), mode: normalizedMode, voice: String(voice), rate: Number(rate) || 1,
    })).digest('hex');
    if (this.jobs.has(key)) return this.jobs.get(key);
    const job = this.generate(segments, { mode: normalizedMode, voice: String(voice), rate: Number(rate) || 1 })
      .finally(() => this.jobs.delete(key));
    this.jobs.set(key, job);
    return job;
  }

  async generate(segments, { mode, voice, rate }) {
    if (!segments.length) {
      const error = new Error(mode === 'summary' ? '当前版本没有可朗读的核心要点' : '当前版本没有可朗读的正文');
      error.status = 400;
      throw error;
    }
    const rendered = [];
    let offset = 0;
    for (const segment of segments) {
      const audio = await this.tts.synthesize({ text: segment.text, voice, rate });
      rendered.push({
        index: segment.index,
        paragraphIndex: segment.paragraphIndex,
        text: segment.text,
        url: `/api/audio/${audio.fileName}`,
        duration: audio.duration,
        start: offset,
        end: offset + audio.duration,
      });
      offset += audio.duration;
    }
    const chapters = buildChapters(segments, mode).map((chapter) => ({
      ...chapter,
      start: rendered[chapter.segmentIndex]?.start || 0,
    }));
    return { mode, voice, rate, segments: rendered, chapters, totalDuration: offset };
  }
}
