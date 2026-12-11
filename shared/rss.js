// INVARIANT: escapeXml must escape all XML special chars: < > & ' "
// INVARIANT: CDATA sections must escape embedded ]]> to prevent premature closing
// INVARIANT: buildRss output must be valid RSS 2.0 with content:encoded namespace
export function escapeXml(value) {
  return String(value ?? '').replace(/[<>&'"]/g, (character) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  })[character]);
}

function cdata(value) {
  return `<![CDATA[${String(value).replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}

export function textToHtml(text) {
  const blocks = String(text || '').split(/\n{2,}/).filter((block) => block.trim());
  return blocks.map((block) => `<p>${escapeXml(block.trim()).replaceAll('\n', '<br>')}</p>`).join('\n');
}

function readerUrl(baseUrl, item) {
  return `${baseUrl}/?doc=${encodeURIComponent(item.document_id)}&version=${item.version_id}`;
}

export function buildRss({ items, baseUrl, feedUrl, title = '飞书文档听读', description = '飞书文档更新订阅' }) {
  const latest = items[0]?.detected_at || new Date().toISOString();
  const entries = items.map((item) => {
    const link = readerUrl(baseUrl, item);
    const excerpt = String(item.summary || item.content).replace(/\s+/g, ' ').trim().slice(0, 280);
    const summaryHtml = item.summary ? `<h2>核心要点</h2>\n${textToHtml(item.summary)}\n<h2>正文</h2>` : '';
    const html = `<h1>${escapeXml(item.title)}</h1>\n${summaryHtml}\n${textToHtml(item.content)}\n<p><a href="${escapeXml(item.source_url)}">在飞书中查看原文</a></p>`;
    return `    <item>
      <title>${escapeXml(item.title)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="false">urn:feishu-rss:${escapeXml(item.document_id)}:version-${escapeXml(item.version_id)}</guid>
      <pubDate>${new Date(item.detected_at).toUTCString()}</pubDate>
      <description>${escapeXml(excerpt)}</description>
      <content:encoded>${cdata(html)}</content:encoded>
    </item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(title)}</title>
    <link>${escapeXml(baseUrl)}</link>
    <description>${escapeXml(description)}</description>
    <language>zh-CN</language>
    <lastBuildDate>${new Date(latest).toUTCString()}</lastBuildDate>
    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />
${entries}
  </channel>
</rss>
`;
}
