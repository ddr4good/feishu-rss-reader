const byId = (id) => document.getElementById(id);
const preferencesKey = 'feishu-rss-reader.preferences.v1';

const state = {
  documents: [],
  status: null,
  currentId: null,
  currentData: null,
  segments: [],
  speech: { token: 0, active: false, paused: false, index: 0 },
  preferences: { rate: 1, voice: '', autoScroll: true, autoNext: false, autoReadUpdates: false },
};

try {
  Object.assign(state.preferences, JSON.parse(localStorage.getItem(preferencesKey) || '{}'));
} catch { /* Use defaults when local preferences are malformed. */ }

function savePreferences() {
  localStorage.setItem(preferencesKey, JSON.stringify(state.preferences));
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || payload.error_description || `请求失败（${response.status}）`);
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

function toast(message, type = 'info') {
  const element = document.createElement('div');
  element.className = `toast${type === 'error' ? ' error' : ''}`;
  element.textContent = message;
  byId('toastRegion').append(element);
  setTimeout(() => element.remove(), 4600);
}

function formatDate(value, full = false) {
  if (!value) return '尚未检查';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', full
    ? { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date);
}

function setBusy(button, busy, busyText) {
  if (busy) {
    button.dataset.originalText = button.textContent;
    button.textContent = busyText;
    button.disabled = true;
  } else {
    button.textContent = button.dataset.originalText || button.textContent;
    button.disabled = false;
  }
}

function rssUrl(documentId = null) {
  const base = state.status?.publicBaseUrl || location.origin;
  const url = new URL(documentId ? `/rss/${documentId}.xml` : '/rss.xml', base);
  if (state.status?.allRssUrl) {
    const key = new URL(state.status.allRssUrl).searchParams.get('key');
    if (key) url.searchParams.set('key', key);
  }
  return url.toString();
}

async function copyText(text, label = '地址') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.append(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }
  toast(`${label}已复制`);
}

async function loadStatus() {
  try {
    state.status = await api('/api/status');
    const configured = state.status.feishuConfigured;
    byId('serviceStatus').replaceChildren();
    const dot = document.createElement('span');
    dot.className = 'status-dot online';
    const text = document.createElement('span');
    text.textContent = configured ? '服务正常 · 飞书已连接' : '服务正常 · 等待配置飞书凭证';
    byId('serviceStatus').append(dot, text);
    byId('listStatus').textContent = `每 ${state.status.pollMinutes} 分钟自动检查 · 下次 ${formatDate(state.status.nextRunAt)}`;
    if (document.activeElement !== byId('pollMinutes')) byId('pollMinutes').value = state.status.pollMinutes;
    byId('nextRunText').textContent = state.status.nextRunAt ? `下次自动检查：${formatDate(state.status.nextRunAt, true)}` : '调度器将在服务启动后运行';
    byId('allRssUrl').value = state.status.allRssUrl;
    byId('feishuPushStatus').textContent = state.status.pushChannels.feishuBot ? '已配置，可接收更新' : '未配置 Webhook';
    byId('webhookPushStatus').textContent = state.status.pushChannels.genericWebhook ? '已配置，可接收更新' : '未配置 Webhook';
    document.querySelectorAll('.push-test').forEach((button) => {
      button.disabled = !state.status.pushChannels[button.dataset.channel];
    });
  } catch (error) {
    byId('serviceStatus').textContent = '服务连接失败，请检查终端';
  }
}

function renderDocuments() {
  const query = byId('documentSearch').value.trim().toLowerCase();
  const documents = state.documents.filter((document) =>
    `${document.title} ${document.excerpt || ''}`.toLowerCase().includes(query));
  const list = byId('documentList');
  list.replaceChildren();
  byId('documentCount').textContent = state.documents.length;
  byId('emptyLibrary').hidden = state.documents.length !== 0;
  if (!documents.length && state.documents.length) {
    const empty = document.createElement('p');
    empty.className = 'field-help';
    empty.textContent = '没有匹配的文档，请换个关键词。';
    list.append(empty);
    return;
  }
  for (const document of documents) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `document-card${document.id === state.currentId ? ' active' : ''}`;
    card.dataset.id = document.id;

    const top = document.createElement('div');
    top.className = 'document-card-top';
    const title = document.createElement('h3');
    title.textContent = document.title;
    const badge = document.createElement('span');
    badge.className = `badge${document.last_error ? ' error' : document.is_active ? '' : ' paused'}`;
    badge.textContent = document.last_error ? '异常' : document.is_active ? (document.source_kind === 'wiki' ? '知识库' : '文档') : '已暂停';
    top.append(title, badge);

    const excerpt = document.createElement('p');
    excerpt.textContent = document.last_error || document.excerpt || '正文尚未读取，点击检查本篇。';
    const meta = document.createElement('div');
    meta.className = 'document-card-meta';
    const versions = document.createElement('span');
    versions.textContent = `${document.version_count || 0} 个版本`;
    const checked = document.createElement('time');
    checked.textContent = formatDate(document.last_checked_at || document.created_at);
    meta.append(versions, checked);
    card.append(top, excerpt, meta);
    list.append(card);
  }
}

async function loadDocuments() {
  const payload = await api('/api/documents');
  state.documents = payload.documents;
  renderDocuments();
}

function showWelcome() {
  stopSpeech();
  state.currentId = null;
  state.currentData = null;
  byId('readerPanel').hidden = true;
  byId('welcomePanel').hidden = false;
  renderDocuments();
}

async function openDocument(id, version = null, { pushHistory = true, autoplay = false } = {}) {
  stopSpeech();
  state.currentId = id;
  byId('welcomePanel').hidden = true;
  byId('readerPanel').hidden = false;
  byId('readerTitle').textContent = '正在读取文档…';
  byId('readerBody').replaceChildren();
  renderDocuments();
  try {
    const query = version ? `?version=${encodeURIComponent(version)}` : '';
    state.currentData = await api(`/api/documents/${encodeURIComponent(id)}${query}`);
    renderReader();
    const url = new URL(location.href);
    url.searchParams.set('doc', id);
    if (state.currentData.reading.id) url.searchParams.set('version', state.currentData.reading.id);
    else url.searchParams.delete('version');
    history[pushHistory ? 'pushState' : 'replaceState']({}, '', url);
    if (autoplay) startSpeech();
  } catch (error) {
    toast(error.message, 'error');
    showWelcome();
  }
}

function renderReader() {
  const { document, reading, versions } = state.currentData;
  const selectedVersion = reading.id || versions[0]?.id || null;
  if (!reading.id && versions[0]) reading.id = versions[0].id;
  const isHistory = selectedVersion && versions[0] && Number(selectedVersion) !== Number(versions[0].id);
  byId('readerState').textContent = isHistory ? '历史版本' : '当前版本';
  byId('readerRevision').textContent = `REV ${reading.revision_id || '—'}`;
  byId('readerTitle').textContent = reading.title || document.title;
  byId('readerUpdated').textContent = `收录于 ${formatDate(reading.detected_at, true)}`;
  byId('sourceLink').href = document.source_url;
  byId('activeToggle').checked = document.is_active;
  byId('readerError').hidden = !document.last_error;
  byId('readerError').textContent = document.last_error ? `最近检查失败：${document.last_error}` : '';

  const versionSelect = byId('versionSelect');
  versionSelect.replaceChildren();
  if (!versions.length) {
    const option = new Option('尚未生成快照', '');
    versionSelect.add(option);
    versionSelect.disabled = true;
  } else {
    versionSelect.disabled = false;
    versions.forEach((version, index) => {
      const option = new Option(`${index === 0 ? '最新 · ' : ''}版本 ${version.id} · ${formatDate(version.detected_at)}`, version.id);
      versionSelect.add(option);
    });
    versionSelect.value = String(selectedVersion);
  }

  const body = byId('readerBody');
  body.replaceChildren();
  state.segments = [];
  const lines = String(reading.content || '').split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) {
    const empty = document.createElement('p');
    empty.className = 'reader-empty-content';
    empty.textContent = '这篇文档暂时没有可显示的纯文本内容。';
    body.append(empty);
  }
  for (const line of lines) {
    const paragraph = document.createElement('p');
    paragraph.textContent = line;
    body.append(paragraph);
    for (const text of chunkText(line)) state.segments.push({ element: paragraph, text });
  }
  byId('railProgress').textContent = `00 / ${String(state.segments.length).padStart(2, '0')}`;
  byId('playbackTitle').textContent = reading.title || document.title;
  byId('playbackProgress').textContent = state.segments.length ? `共 ${state.segments.length} 个朗读片段` : '暂无可朗读内容';
  updatePlayer();
}

function chunkText(text, maxLength = 220) {
  if (text.length <= maxLength) return [text];
  const sentences = text.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [text];
  const chunks = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > maxLength) {
      if (current) { chunks.push(current); current = ''; }
      for (let index = 0; index < sentence.length; index += maxLength) chunks.push(sentence.slice(index, index + maxLength));
    } else if ((current + sentence).length > maxLength) {
      chunks.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function updatePlayer() {
  const speech = state.speech;
  byId('playButton').classList.toggle('playing', speech.active);
  byId('playLabel').textContent = speech.active ? (speech.paused ? '继续朗读' : '暂停朗读') : '开始朗读';
  byId('stopButton').disabled = !speech.active;
  byId('voiceBars').classList.toggle('active', speech.active && !speech.paused);
  if (speech.active) {
    byId('playbackTitle').textContent = state.currentData?.reading.title || '正在朗读';
    byId('playbackProgress').textContent = `${speech.paused ? '已暂停 · ' : ''}${speech.index + 1} / ${state.segments.length} 个片段`;
    byId('railProgress').textContent = `${String(speech.index + 1).padStart(2, '0')} / ${String(state.segments.length).padStart(2, '0')}`;
  }
}

function clearSpeaking() {
  document.querySelectorAll('.reader-body p.speaking').forEach((paragraph) => paragraph.classList.remove('speaking'));
}

function stopSpeech() {
  state.speech.token += 1;
  state.speech.active = false;
  state.speech.paused = false;
  state.speech.index = 0;
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  clearSpeaking();
  updatePlayer();
  byId('railProgress').textContent = `00 / ${String(state.segments.length).padStart(2, '0')}`;
}

function startSpeech(startIndex = 0) {
  if (!('speechSynthesis' in window)) {
    toast('当前浏览器不支持语音朗读，请使用最新版 Edge 或 Chrome', 'error');
    return;
  }
  if (!state.segments.length) {
    toast('当前版本没有可朗读的正文');
    return;
  }
  stopSpeech();
  state.speech.active = true;
  state.speech.token += 1;
  speakSegment(startIndex, state.speech.token);
}

function speakSegment(index, token) {
  if (!state.speech.active || token !== state.speech.token) return;
  if (index >= state.segments.length) {
    if (state.preferences.autoNext) {
      playNextDocument();
    } else {
      stopSpeech();
      byId('playbackProgress').textContent = '本篇朗读完成';
      toast('本篇朗读完成');
    }
    return;
  }
  state.speech.index = index;
  clearSpeaking();
  const segment = state.segments[index];
  segment.element.classList.add('speaking');
  if (state.preferences.autoScroll) {
    segment.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  const utterance = new SpeechSynthesisUtterance(segment.text);
  utterance.rate = Number(state.preferences.rate) || 1;
  const voice = window.speechSynthesis.getVoices().find((item) => item.voiceURI === state.preferences.voice);
  if (voice) utterance.voice = voice;
  utterance.lang = voice?.lang || 'zh-CN';
  utterance.onend = () => {
    if (token === state.speech.token) speakSegment(index + 1, token);
  };
  utterance.onerror = (event) => {
    if (token !== state.speech.token || ['canceled', 'interrupted'].includes(event.error)) return;
    stopSpeech();
    toast(`朗读中断：${event.error || '浏览器语音服务不可用'}`, 'error');
  };
  updatePlayer();
  window.speechSynthesis.speak(utterance);
}

function toggleSpeech() {
  if (!state.speech.active) {
    startSpeech();
    return;
  }
  if (state.speech.paused) {
    window.speechSynthesis.resume();
    state.speech.paused = false;
  } else {
    window.speechSynthesis.pause();
    state.speech.paused = true;
  }
  updatePlayer();
}

async function playNextDocument() {
  const documents = state.documents.filter((document) => document.is_active && document.version_count > 0);
  if (documents.length < 2) {
    stopSpeech();
    byId('playbackProgress').textContent = '播放列表已完成';
    return;
  }
  const currentIndex = documents.findIndex((document) => document.id === state.currentId);
  const next = documents[(currentIndex + 1 + documents.length) % documents.length];
  toast(`继续播放：${next.title}`);
  await openDocument(next.id, null, { autoplay: true });
}

function populateVoices() {
  if (!('speechSynthesis' in window)) return;
  const voices = window.speechSynthesis.getVoices();
  const select = byId('voiceSelect');
  select.replaceChildren(new Option('系统默认', ''));
  [...voices].sort((a, b) => Number(b.lang.startsWith('zh')) - Number(a.lang.startsWith('zh')) || a.name.localeCompare(b.name))
    .forEach((voice) => select.add(new Option(`${voice.name} · ${voice.lang}`, voice.voiceURI)));
  select.value = state.preferences.voice;
  if (!select.value) select.value = '';
}

function notifyBrowser(document) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const notification = new Notification('飞书文档有更新', {
    body: `${document.title}\n${document.excerpt || ''}`,
    tag: `feishu-document-${document.id}-${document.content_hash}`,
  });
  notification.onclick = () => {
    window.focus();
    openDocument(document.id);
    notification.close();
  };
}

function connectEvents() {
  const source = new EventSource('/api/events');
  source.onmessage = async (message) => {
    const event = JSON.parse(message.data);
    if (event.type === 'document.deleted') {
      await loadDocuments();
      if (state.currentId === event.id) showWelcome();
      return;
    }
    if (event.type === 'document.added') {
      await loadDocuments();
      return;
    }
    if (event.type === 'document.updated') {
      await loadDocuments();
      notifyBrowser(event.document);
      toast(`检测到更新：${event.document.title}`);
      if (event.pushFailures?.length) toast(`有 ${event.pushFailures.length} 个外部推送通道发送失败，请检查设置`, 'error');
      if (state.preferences.autoReadUpdates) {
        await openDocument(event.document.id, null, { autoplay: true });
      } else if (state.currentId === event.document.id) {
        await openDocument(event.document.id, null, { pushHistory: false });
      }
    }
  };
  source.onerror = () => {
    byId('listStatus').textContent = '实时通道正在重连；定时检查仍会继续';
  };
  source.onopen = () => loadStatus();
}

byId('subscribeForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = byId('documentUrl');
  const button = byId('subscribeButton');
  setBusy(button, true, '读取中');
  try {
    const payload = await api('/api/documents', { method: 'POST', body: JSON.stringify({ url: input.value }) });
    input.value = '';
    await loadDocuments();
    await openDocument(payload.document.id);
    if (payload.result.status === 'error') toast(`已保存订阅，但读取失败：${payload.result.error}`, 'error');
    else toast(`已收录：${payload.document.title}`);
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setBusy(button, false);
  }
});

byId('documentList').addEventListener('click', (event) => {
  const card = event.target.closest('.document-card');
  if (card) openDocument(card.dataset.id);
});
byId('documentSearch').addEventListener('input', renderDocuments);

byId('syncAllButton').addEventListener('click', async () => {
  const button = byId('syncAllButton');
  setBusy(button, true, '正在检查');
  try {
    const result = await api('/api/sync', { method: 'POST' });
    const updated = result.results.filter((item) => item.status === 'updated').length;
    const failed = result.results.filter((item) => item.status === 'error').length;
    toast(result.status === 'busy' ? '上一轮检查仍在进行' : `检查完成：${updated} 篇有更新，${failed} 篇失败`);
    await loadDocuments();
    if (state.currentId) await openDocument(state.currentId, null, { pushHistory: false });
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setBusy(button, false);
  }
});

byId('refreshButton').addEventListener('click', async () => {
  const button = byId('refreshButton');
  setBusy(button, true, '检查中');
  try {
    const result = await api(`/api/documents/${state.currentId}/refresh`, { method: 'POST' });
    const messages = { updated: '发现新版本，已生成 RSS 并执行推送', unchanged: '正文没有变化', added: '正文收录完成', busy: '本篇正在检查中' };
    toast(messages[result.status] || '检查完成');
    const pushFailures = (result.notifications || []).filter((item) => !item.ok);
    if (pushFailures.length) toast(`文档已更新，但有 ${pushFailures.length} 个推送通道失败`, 'error');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    await loadDocuments();
    await openDocument(state.currentId, null, { pushHistory: false });
    setBusy(button, false);
  }
});

byId('versionSelect').addEventListener('change', (event) => {
  if (event.target.value) openDocument(state.currentId, event.target.value);
});

byId('activeToggle').addEventListener('change', async (event) => {
  try {
    await api(`/api/documents/${state.currentId}/active`, { method: 'PATCH', body: JSON.stringify({ active: event.target.checked }) });
    await loadDocuments();
    state.currentData.document.is_active = event.target.checked;
    toast(event.target.checked ? '已恢复自动检查' : '已暂停自动检查');
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(error.message, 'error');
  }
});

byId('deleteButton').addEventListener('click', async () => {
  const title = state.currentData?.document.title || '这篇文档';
  if (!window.confirm(`确定移除“${title}”吗？本地正文和历史版本也会删除，飞书原文不受影响。`)) return;
  try {
    await api(`/api/documents/${state.currentId}`, { method: 'DELETE' });
    await loadDocuments();
    if (state.documents[0]) await openDocument(state.documents[0].id);
    else {
      showWelcome();
      history.pushState({}, '', '/');
    }
    toast('订阅已移除');
  } catch (error) {
    toast(error.message, 'error');
  }
});

byId('playButton').addEventListener('click', toggleSpeech);
byId('stopButton').addEventListener('click', () => {
  stopSpeech();
  byId('playbackProgress').textContent = '已停止';
});
byId('voiceSelect').addEventListener('change', (event) => {
  state.preferences.voice = event.target.value;
  savePreferences();
  if (state.speech.active) toast('新声音将在下一个朗读片段生效');
});
byId('rateSelect').addEventListener('change', (event) => {
  state.preferences.rate = Number(event.target.value);
  savePreferences();
  if (state.speech.active) toast('新语速将在下一个朗读片段生效');
});
for (const [id, key] of [['autoScrollToggle', 'autoScroll'], ['autoNextToggle', 'autoNext'], ['autoReadUpdatesToggle', 'autoReadUpdates']]) {
  byId(id).checked = state.preferences[key];
  byId(id).addEventListener('change', (event) => {
    state.preferences[key] = event.target.checked;
    savePreferences();
    if (key === 'autoReadUpdates' && event.target.checked) toast('已开启更新自动朗读；浏览器可能要求先进行一次手动播放');
  });
}

function openSettings() {
  loadStatus();
  if ('Notification' in window) {
    byId('notificationButton').textContent = Notification.permission === 'granted' ? '浏览器通知已开启' : '允许浏览器通知';
    byId('notificationButton').disabled = Notification.permission === 'denied';
    if (Notification.permission === 'denied') byId('notificationButton').textContent = '请在浏览器网站设置中允许通知';
  } else {
    byId('notificationButton').textContent = '当前浏览器不支持通知';
    byId('notificationButton').disabled = true;
  }
  byId('settingsDialog').showModal();
}
byId('settingsButton').addEventListener('click', openSettings);
byId('welcomeSettingsButton').addEventListener('click', openSettings);
byId('saveSettingsButton').addEventListener('click', async () => {
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ pollMinutes: Number(byId('pollMinutes').value) }) });
    await loadStatus();
    toast('自动检查间隔已保存');
  } catch (error) {
    toast(error.message, 'error');
  }
});
byId('notificationButton').addEventListener('click', async () => {
  if (!('Notification' in window)) return;
  const permission = await Notification.requestPermission();
  byId('notificationButton').textContent = permission === 'granted' ? '浏览器通知已开启' : '未允许浏览器通知';
  byId('notificationButton').disabled = permission !== 'granted';
  if (permission === 'granted') toast('更新时会显示浏览器通知');
});
for (const button of document.querySelectorAll('.push-test')) {
  button.addEventListener('click', async () => {
    setBusy(button, true, '发送中');
    try {
      await api('/api/push/test', { method: 'POST', body: JSON.stringify({ channel: button.dataset.channel }) });
      toast('测试消息已发送');
    } catch (error) {
      toast(error.payload?.error || error.message, 'error');
    } finally {
      setBusy(button, false);
    }
  });
}
byId('copyAllRssButton').addEventListener('click', () => copyText(rssUrl(), '总 RSS 地址'));
byId('settingsCopyRssButton').addEventListener('click', () => copyText(rssUrl(), '总 RSS 地址'));
byId('copyDocumentRssButton').addEventListener('click', () => copyText(rssUrl(state.currentId), '本篇 RSS 地址'));

window.addEventListener('popstate', () => {
  const params = new URLSearchParams(location.search);
  if (params.get('doc')) openDocument(params.get('doc'), params.get('version'), { pushHistory: false });
  else showWelcome();
});
window.addEventListener('beforeunload', () => {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
});

async function init() {
  byId('rateSelect').value = String(state.preferences.rate);
  populateVoices();
  if ('speechSynthesis' in window) window.speechSynthesis.onvoiceschanged = populateVoices;
  await Promise.all([loadStatus(), loadDocuments()]);
  const params = new URLSearchParams(location.search);
  if (params.get('doc')) await openDocument(params.get('doc'), params.get('version'), { pushHistory: false });
  connectEvents();
  setInterval(loadStatus, 30000);
}

init().catch((error) => toast(error.message, 'error'));
