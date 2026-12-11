// INVARIANT: sourceHash is stable for same content+filterRules, independent of image data
// INVARIANT: processingWarnings never contain base64 image data
// INVARIANT: summary is non-empty when content is non-empty
import { createHash } from 'node:crypto';
import { extractiveSummary, SummaryService, VisionService } from './ai.js';
import { cleanDocumentContent } from '../src/content-filter.js';

const PROCESSING_VERSION = 'document-processor-v2';

function stringValue(value) {
  return value === undefined || value === null ? '' : String(value);
}

function withoutBase64(image) {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return image;
  const { dataBase64, ...metadata } = image;
  return metadata;
}

export class DocumentProcessor {
  constructor({
    summarizer = new SummaryService({}),
    vision = new VisionService({}),
    filterEnabled = true,
    defaultCustomRules = '',
    maxImages = 6,
  } = {}) {
    this.summarizer = summarizer;
    this.vision = vision;
    this.filterEnabled = Boolean(filterEnabled);
    this.defaultCustomRules = stringValue(defaultCustomRules);
    const imageLimit = Number(maxImages);
    this.maxImages = Number.isFinite(imageLimit) ? Math.max(0, Math.floor(imageLimit)) : 6;
  }

  get includeImages() {
    return Boolean(this.vision?.enabled);
  }

  sourceHash(snapshot, customRules = '') {
    const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const images = Array.isArray(source.images) ? source.images : [];
    const hashInput = {
      version: PROCESSING_VERSION,
      title: stringValue(source.title),
      content: stringValue(source.content),
      customRules: stringValue(customRules),
      filterEnabled: this.filterEnabled,
      maxImages: this.maxImages,
      summarizer: {
        enabled: Boolean(this.summarizer?.enabled),
        model: stringValue(this.summarizer?.model),
        endpoint: stringValue(this.summarizer?.endpoint),
      },
      vision: {
        enabled: Boolean(this.vision?.enabled),
        model: stringValue(this.vision?.model),
        endpoint: stringValue(this.vision?.endpoint),
      },
      images: images.map((image) => ({
        token: stringValue(image?.token),
        caption: stringValue(image?.caption),
        mimeType: stringValue(image?.mimeType),
        error: Boolean(image?.error),
      })),
    };
    return createHash('sha256').update(JSON.stringify(hashInput)).digest('hex');
  }

  async process(snapshot, { customRules = this.defaultCustomRules } = {}) {
    const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const rules = stringValue(customRules);
    const originalContent = stringValue(source.content);
    const sourceHash = this.sourceHash(source, rules);
    const cleaned = cleanDocumentContent(originalContent, {
      enabled: this.filterEnabled,
      customRules: rules,
    });
    const cleanedContent = stringValue(cleaned?.content);
    const processingWarnings = [];
    const descriptions = [];
    const images = Array.isArray(source.images) ? source.images.slice(0, this.maxImages) : [];
    let imageUnderstoodCount = 0;

    for (const [index, image] of images.entries()) {
      const caption = stringValue(image?.caption).trim();
      let understood = false;

      if (image?.error) {
        processingWarnings.push(`第 ${index + 1} 张图片获取失败`);
      } else if (this.includeImages) {
        if (!image?.dataBase64) {
          processingWarnings.push(`第 ${index + 1} 张图片缺少可用数据`);
        } else {
          try {
            const description = stringValue(await this.vision.describeImage({
              dataBase64: image.dataBase64,
              mimeType: image.mimeType,
              caption,
            })).trim();
            if (!description) throw new Error('Empty image description');
            descriptions.push(description);
            imageUnderstoodCount += 1;
            understood = true;
          } catch {
            processingWarnings.push(`第 ${index + 1} 张图片理解失败`);
          }
        }
      }

      if (!understood && caption) descriptions.push(caption);
    }

    const imageSection = descriptions.map((description) => `【图片内容】${description}`).join('\n');
    const content = imageSection
      ? [cleanedContent.trim(), imageSection].filter(Boolean).join('\n\n')
      : cleanedContent;

    let summary;
    let summaryMode;
    try {
      const result = await this.summarizer.summarize(stringValue(source.title), content);
      if (!result || typeof result.text !== 'string' || (result.mode === 'ai' && !result.text.trim())) {
        throw new Error('Invalid summary response');
      }
      summary = result.text;
      summaryMode = result.mode === 'ai' ? 'ai' : 'local';
    } catch {
      summary = extractiveSummary(content);
      summaryMode = 'local';
      processingWarnings.push('AI 摘要失败，已降级为本地摘要');
    }

    const { dataBase64, ...sourceMetadata } = source;
    const result = { ...sourceMetadata };
    if (Array.isArray(source.images)) result.images = source.images.map(withoutBase64);
    return {
      ...result,
      content,
      sourceHash,
      summary,
      summaryMode,
      imageCount: images.length,
      imageUnderstoodCount,
      filteredLineCount: Number.isFinite(Number(cleaned?.removedCount)) ? Number(cleaned.removedCount) : 0,
      processingWarnings,
    };
  }
}
