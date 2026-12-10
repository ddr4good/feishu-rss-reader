// Cloudflare Worker: receive Feishu doc URL from frontend, create GitHub Issue via API
// Deploy: https://dash.cloudflare.com → Workers & Pages → Create → Workers → paste this file
// Set secret: wrangler secret put GITHUB_TOKEN --path ./token.txt

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      return new Response('POST only', { status: 405 });
    }
    try {
      const { url } = await request.json();
      const cleanUrl = String(url || '').trim().replace(/[，,。！!？?]/g, '');
      if (!/^https?:\/\/(feishu\.cn|larksuite\.com)/.test(cleanUrl)) {
        return Response.json({ error: '请输入有效的飞书或 Lark 文档链接' }, { status: 400 });
      }
      const repo = 'ddr4good/feishu-rss-reader';
      const response = await fetch(`https://api.github.com/repos/${repo}/issues`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: `飞书听读：${cleanUrl.split('/').pop()?.slice(0, 20) || '新文档'}`,
          body: `请处理以下飞书文档：\n\n${cleanUrl}\n\n标签：feishu-document`,
          labels: ['feishu-document'],
        }),
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        return Response.json({ error: err.message || 'GitHub API error' }, { status: response.status });
      }
      const issue = await response.json();
      return Response.json({ ok: true, issue_url: issue.html_url, number: issue.number });
    } catch (error) {
      return Response.json({ error: error.message || '代理服务错误' }, { status: 500 });
    }
  },
};
