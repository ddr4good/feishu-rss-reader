import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { parseFeishuCookies } from '../hosted/feishu-cookie.js';

function run(command, args, input = '') {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${command} 退出码 ${code}`));
    });
    child.stdin.end(input);
  });
}

const prompt = createInterface({ input: process.stdin, output: process.stdout });
let context;
let ownedContext = false;
let browser;
let ownedBrowser = false;
try {
  const repository = (process.env.GITHUB_REPOSITORY
    || await prompt.question('目标 GitHub 仓库（owner/repo）：')).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('仓库格式无效');
  const confirmation = await prompt.question(
    `此操作会把当前飞书会话 Cookie 加密上传到 ${repository} 的 FEISHU_COOKIES_JSON Secret。Cookie 权限较大且会过期。确认请输入 UPLOAD：`,
  );
  if (confirmation !== 'UPLOAD') throw new Error('用户取消上传');

  const { chromium } = await import('playwright');
  const cdpUrl = process.env.FEISHU_CDP_URL;
  if (cdpUrl) {
    browser = await chromium.connectOverCDP(cdpUrl);
    context = browser.contexts()[0] || await browser.newContext();
  } else {
    browser = await chromium.launch({
      headless: false,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    });
    ownedBrowser = true;
    context = await browser.newContext({ viewport: null });
    ownedContext = true;
  }
  const pages = context.pages();
  const page = pages[0] || await context.newPage();
  if (!/feishu\.cn|larksuite\.com/i.test(page.url())) await page.goto('https://www.feishu.cn/');
  console.log('请在打开的浏览器中登录飞书，并确认可以访问目标文档。不要在终端粘贴 Cookie。');
  await prompt.question('登录完成后按 Enter 继续：');
  const cookies = parseFeishuCookies(await context.cookies());
  if (!cookies.length) throw new Error('未检测到飞书或 Lark Cookie');
  const serialized = JSON.stringify(cookies);
  if (Buffer.byteLength(serialized) > 48 * 1024) throw new Error('Cookie JSON 超过 GitHub Secret 的 48 KiB 限制');

  await run('gh', ['auth', 'status']);
  await run('gh', ['secret', 'set', 'FEISHU_COOKIES_JSON', '--repo', repository], serialized);
  console.log(`已将 ${cookies.length} 条飞书/Lark Cookie 写入 GitHub Actions Secret；脚本未打印或另存原始值。`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  prompt.close();
  if (ownedContext && context) await context.close().catch(() => {});
  if (ownedBrowser && browser) await browser.close().catch(() => {});
}
