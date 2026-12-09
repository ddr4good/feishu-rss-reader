function allowedDomain(value) {
  const domain = String(value || '').toLowerCase().replace(/^\./, '');
  return domain === 'feishu.cn' || domain.endsWith('.feishu.cn')
    || domain === 'larksuite.com' || domain.endsWith('.larksuite.com');
}

export function parseFeishuCookies(input) {
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch {
      throw new Error('FEISHU_COOKIES_JSON 必须是有效 JSON');
    }
  }
  const cookies = Array.isArray(parsed) ? parsed : parsed?.cookies;
  if (!Array.isArray(cookies)) throw new Error('FEISHU_COOKIES_JSON 必须是 Cookie 数组或包含 cookies 数组');
  return cookies.flatMap((cookie) => {
    if (!cookie?.name || cookie.value === undefined) return [];
    let domain = String(cookie.domain || '').toLowerCase();
    if (!domain && cookie.url) {
      try {
        domain = new URL(cookie.url).hostname;
      } catch {
        return [];
      }
    }
    if (!allowedDomain(domain)) return [];
    const sameSite = ['Strict', 'Lax', 'None'].includes(cookie.sameSite) ? cookie.sameSite : undefined;
    const expires = Number(cookie.expires);
    return [{
      name: String(cookie.name),
      value: String(cookie.value),
      domain,
      path: String(cookie.path || '/'),
      ...(Number.isFinite(expires) && expires > 0 ? { expires } : {}),
      httpOnly: Boolean(cookie.httpOnly),
      secure: cookie.secure !== false,
      ...(sameSite ? { sameSite } : {}),
    }];
  });
}

async function extractPageText(page) {
  return page.evaluate(() => {
    const selectors = [
      '.docx-page-block-children',
      '.docx-page',
      '.docx-container',
      '.bear-web-x-container',
      'main',
    ];
    for (const selector of selectors) {
      const elements = Array.from(document.querySelectorAll(selector));
      const text = elements.map((element) => element.innerText || '').join('\n').trim();
      if (text.length >= 20) return { text, title: document.title };
    }
    return { text: document.body?.innerText?.trim() || '', title: document.title };
  });
}

export class FeishuCookieClient {
  constructor(options = {}) {
    this.cookies = parseFeishuCookies(options.cookies || []);
    if (!this.cookies.length) throw new Error('没有可用于飞书或 Lark 的 Cookie');
    this.timeoutMs = Number(options.timeoutMs || 60000);
    this.executablePath = options.executablePath || undefined;
    this.headless = options.headless !== false;
    this.browser = options.browser || null;
  }

  async fetchDocument(source) {
    let browser = this.browser;
    let ownedBrowser = false;
    let context;
    try {
      if (!browser) {
        const { chromium } = await import('playwright');
        browser = await chromium.launch({
          headless: this.headless,
          executablePath: this.executablePath,
        });
        ownedBrowser = true;
      }
      context = await browser.newContext();
      await context.addCookies(this.cookies);
      const page = await context.newPage();
      await page.goto(source.sourceUrl, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs });
      await page.waitForFunction(() => (document.body?.innerText || '').trim().length >= 20, {
        timeout: Math.min(this.timeoutMs, 20000),
      }).catch(() => {});
      const result = await extractPageText(page);
      const currentUrl = page.url();
      if (/\/login|\/accounts\/login/i.test(currentUrl) || !result.text) {
        throw new Error('Cookie 会话无效或已过期，请重新获取');
      }
      if (/扫码登录|验证码登录|密码登录/.test(result.text) && result.text.length < 500) {
        throw new Error('浏览器打开了登录页，请重新获取 Cookie');
      }
      return {
        documentId: source.sourceToken,
        title: result.title.replace(/\s*[-_－]\s*飞书(?:云文档)?\s*$/i, '').trim() || '未命名文档',
        revisionId: 0,
        content: result.text,
        sourceEditedAt: null,
        images: [],
      };
    } catch (error) {
      if (/Cookie|登录页/.test(error.message)) throw error;
      throw new Error(`浏览器读取飞书文档失败：${error.message}`);
    } finally {
      if (context) await context.close().catch(() => {});
      if (ownedBrowser && browser) await browser.close().catch(() => {});
    }
  }
}
