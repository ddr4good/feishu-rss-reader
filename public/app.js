const byId = (id) => document.getElementById(id);
const preferencesKey = 'feishu-rss-reader.preferences.v1';
const runtime = { hosted: false, baseUrl: './', repositoryUrl: '', ...window.FEISHU_RSS_RUNTIME };
const hosted = runtime.hosted === true;

const state = {
  documents: [],
  status: null,
  currentId: null,
  currentData: null,
  documentRequest: 0,
  segments: [],
  contentSegments: [],
  summarySegments: [],
  audio: { token: 0, active: false, paused: false, index: 0, manifest: null, preparing: false },
  preferences: { rate: 1, voice: '0', readingMode: 'content', autoScroll: true, autoNext: false, autoReadUpdates: false },
};

const audioElement = new Audio();
audioElement.preload = 'auto';

try {
  Object.assign(state.preferences, JSON.parse(localStorage.getItem(preferencesKey) || '{}'));
} catch { /* Use defaults when local preferences are malformed. */ }

function savePreferences() {
  localStorage.setItem(preferencesKey, JSON.stringify(state.preferences));
}

function staticUrl(path) {
  const base = new URL(runtime.baseUrl || './', location.href);
  return new URL(String(path).replace(/^\/+/, ''), base).toString();
}

function hostedRequest(path, options) {
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET') throw new Error('GitHub Pages 为只读模式，请通过文档 Issue 或工作流提交更改');
  const url = new URL(path, 'https://hosted.local');
  if (url.pathname === '/api/status') return staticUrl('data/status.json');
  if (url.pathname === '/api/documents') return staticUrl('data/documents.json');
  const audioMatch = url.pathname.match(/^\/api\/documents\/([A-Za-z0-9-]+)\/audio$/);
  if (audioMatch) {
    const version = Number(url.searchParams.get('version') || 0);
    const mode = url.searchParams.get('mode') === 'summary' ? 'summary' : 'content';
    if (!Number.isInteger(version) || version < 1) throw new Error('该版本没有预生成音频');
    return staticUrl(`data/audio/${audioMatch[1]}/${version}/${mode}.json`);
  }
  const documentMatch = url.pathname.match(/^\/api\/documents\/([A-Za-z0-9-]+)$/);
  if (documentMatch) {
    const version = Number(url.searchParams.get('version') || 0);
    if (version) {
      if (!Number.isInteger(version) || version < 1) throw new Error('历史版本编号无效');
      return staticUrl(`data/documents/${documentMatch[1]}/versions/${version}.json`);
    }
    return staticUrl(`data/documents/${documentMatch[1]}.json`);
  }
  throw new Error('当前静态模式不支持此请求');
}

async function api(path, options = {}) {
  let requestPath = hosted ? hostedRequest(path, options) : path;
  if (hosted) requestPath += `${requestPath.includes('?') ? '&' : '?'}_=${Date.now()}`;
  const response = await fetch(requestPath, {
    ...options,
    cache: hosted ? 'no-store' : 'default',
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
  const element = window.document.createElement('div');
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
  const baseValue = state.status?.publicBaseUrl || location.href;
  const base = `${String(baseValue).replace(/\/+$/, '')}/`;
  const url = new URL(documentId ? `rss/${documentId}.xml` : 'rss.xml', base);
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
    const textarea = window.document.createElement('textarea');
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

function applyRuntimeMode() {
  window.document.querySelectorAll('[data-local-only]').forEach((element) => { element.hidden = hosted; });
  window.document.querySelectorAll('[data-hosted-only]').forEach((element) => { element.hidden = !hosted; });
  window.document.body.classList.toggle('hosted', hosted);
  byId('subscribeButton').textContent = hosted ? '去提交' : '添加';
  byId('welcomeSettingsButton').textContent = hosted ? '查看托管与 RSS 设置' : '查看连接与推送设置';
  if (hosted && runtime.repositoryUrl) byId('workflowLink').href = `${runtime.repositoryUrl}/actions/workflows/hosted.yml`;
}

async function loadStatus() {
  try {
    state.status = await api('/api/status');
    const configured = state.status.feishuConfigured;
    byId('serviceStatus').replaceChildren();
    const dot = window.document.createElement('span');
    dot.className = 'status-dot online';
    const text = window.document.createElement('span');
    text.textContent = hosted
      ? `GitHub Pages · ${configured ? 'Actions 凭证已配置' : '等待配置 Actions Secrets'}`
      : configured ? '服务正常 · 飞书已连接' : '服务正常 · 等待配置飞书凭证';
    byId('serviceStatus').append(dot, text);
    byId('listStatus').textContent = hosted
      ? `Actions 每 ${state.status.pollMinutes} 分钟检查 · 页面生成于 ${formatDate(state.status.generatedAt)}`
      : `每 ${state.status.pollMinutes} 分钟自动检查 · 下次 ${formatDate(state.status.nextRunAt)}`;
    if (window.document.activeElement !== byId('pollMinutes')) byId('pollMinutes').value = state.status.pollMinutes;
    byId('nextRunText').textContent = hosted
      ? '定时任务由 GitHub Actions 执行，实际开始时间可能略有延迟。'
      : state.status.nextRunAt ? `下次自动检查：${formatDate(state.status.nextRunAt, true)}` : '调度器将在服务启动后运行';
    byId('allRssUrl').value = state.status.allRssUrl;
    byId('feishuPushStatus').textContent = state.status.pushChannels.feishuBot ? '已配置，可接收更新' : '未配置 Webhook';
    byId('webhookPushStatus').textContent = state.status.pushChannels.genericWebhook ? '已配置，可接收更新' : '未配置 Webhook';
    byId('aiFeatureStatus').textContent = `AI 摘要：${state.status.aiSummaryConfigured ? '已配置模型' : '未配置，使用本地提炼'}；图片理解：${state.status.visionConfigured ? '已配置模型' : '未配置，仅使用已有图注'}；正文清洗：${state.status.contentFilterEnabled ? '已开启' : '已关闭'}；${hosted ? 'Edge TTS 在线语音' : '服务端语音'}：${state.status.ttsConfigured ? '已启用' : '未启用'}。`;
    if (state.status.aiSummaryConfigured && state.status.repositoryUrl) {
      const aiConfigLink = byId('aiConfigLink');
      if (aiConfigLink) {
        aiConfigLink.href = `${state.status.repositoryUrl}/settings/secrets/actions`;
        aiConfigLink.hidden = false;
      }
    }
    if (state.status.workflowUrl) byId('workflowLink').href = state.status.workflowUrl;
    populateVoices();
    window.document.querySelectorAll('.push-test').forEach((button) => {
      button.disabled = !state.status.pushChannels[button.dataset.channel];
    });
  } catch (error) {
    byId('serviceStatus').textContent = hosted ? '静态数据读取失败，请稍后重试' : '服务连接失败，请检查终端';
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
    const empty = window.document.createElement('p');
    empty.className = 'field-help';
    empty.textContent = '没有匹配的文档，请换个关键词。';
    list.append(empty);
    return;
  }
  for (const document of documents) {
    const card = window.document.createElement('button');
    card.type = 'button';
    card.className = `document-card${document.id === state.currentId ? ' active' : ''}`;
    card.dataset.id = document.id;

    const top = window.document.createElement('div');
    top.className = 'document-card-top';
    const title = window.document.createElement('h3');
    title.textContent = document.title;
    const badge = window.document.createElement('span');
    badge.className = `badge${document.last_error ? ' error' : document.is_active ? '' : ' paused'}`;
    badge.textContent = document.last_error ? '异常' : document.is_active ? (document.source_kind === 'wiki' ? '知识库' : '文档') : '已暂停';
    top.append(title, badge);

    const excerpt = window.document.createElement('p');
    excerpt.textContent = document.last_error || document.excerpt || '正文尚未读取，点击检查本篇。';
    const meta = window.document.createElement('div');
    meta.className = 'document-card-meta';
    const versions = window.document.createElement('span');
    versions.textContent = `${document.version_count || 0} 个版本`;
    const checked = window.document.createElement('time');
    checked.textContent = formatDate(document.last_checked_at || document.created_at);
    meta.append(versions, checked);
    card.append(top, excerpt, meta);
    list.append(card);
  }
}

async function loadSettings() {
  if (hosted) {
    if (window.document.activeElement !== byId('pollMinutes')) byId('pollMinutes').value = state.status?.pollMinutes || 15;
    return;
  }
  const settings = await api('/api/settings');
  if (window.document.activeElement !== byId('contentFilterRules')) byId('contentFilterRules').value = settings.contentFilterRules || '';
  if (window.document.activeElement !== byId('pollMinutes')) byId('pollMinutes').value = settings.pollMinutes;
}

async function loadDocuments() {
  const payload = await api('/api/documents');
  state.documents = payload.documents;
  renderDocuments();
}

function showWelcome() {
  state.documentRequest += 1;
  stopAudio();
  state.currentId = null;
  state.currentData = null;
  byId('readerPanel').hidden = true;
  byId('welcomePanel').hidden = false;
  renderDocuments();
}

async function openDocument(id, version = null, { pushHistory = true, autoplay = false } = {}) {
  stopAudio();
  const requestId = ++state.documentRequest;
  state.currentId = id;
  byId('welcomePanel').hidden = true;
  byId('readerPanel').hidden = false;
  byId('readerTitle').textContent = '正在读取文档…';
  byId('readerBody').replaceChildren();
  renderDocuments();
  try {
    const query = version ? `?version=${encodeURIComponent(version)}` : '';
    const data = await api(`/api/documents/${encodeURIComponent(id)}${query}`);
    if (requestId !== state.documentRequest) return;
    state.currentData = data;
    renderReader();
    const url = new URL(location.href);
    url.searchParams.set('doc', id);
    if (state.currentData.reading.id) url.searchParams.set('version', state.currentData.reading.id);
    else url.searchParams.delete('version');
    history[pushHistory ? 'pushState' : 'replaceState']({}, '', url);
    if (autoplay) startAudio();
  } catch (error) {
    if (requestId !== state.documentRequest) return;
    toast(error.message, 'error');
    showWelcome();
  }
}

function renderReader() {
  const { document, reading, versions } = state.currentData;
  const selectedVersion = reading.id || versions[0]?.id || null;
  if (!reading.id && versions[0]) reading.id = versions[0].id;
  const isHistory = selectedVersion && versions[0] && Number(selectedVersion) !== Number(versions[0].id);
  const hostedHistory = hosted && (!reading.id || isHistory);
  byId('readerState').textContent = isHistory ? '历史版本' : '当前版本';
  byId('readerRevision').textContent = `REV ${reading.revision_id || '—'}`;
  byId('readerTitle').textContent = reading.title || document.title;
  byId('readerUpdated').textContent = `收录于 ${formatDate(reading.detected_at, true)}`;
  byId('sourceLink').href = document.source_url;
  byId('activeToggle').checked = document.is_active;
  const readerErrors = [
    document.last_error ? `最近检查失败：${document.last_error}` : '',
    document.audio_error ? `语音状态：${document.audio_error}` : '',
  ].filter(Boolean);
  byId('readerError').hidden = readerErrors.length === 0;
  byId('readerError').textContent = readerErrors.join('；');
  byId('playButton').disabled = hostedHistory;
  byId('playButton').title = hostedHistory ? 'Pages 仅为最新版本预生成语音' : '';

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
  state.contentSegments = [];
  state.summarySegments = [];

  const summaryLines = String(reading.summary || '').split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const summaryPanel = byId('summaryPanel');
  summaryPanel.hidden = summaryLines.length === 0;
  byId('summaryMode').textContent = reading.summary_mode === 'ai' ? 'AI 总结' : '本地提炼';
  byId('playSummaryButton').disabled = summaryLines.length === 0 || hostedHistory;
  const summaryBody = byId('summaryBody');
  summaryBody.replaceChildren();
  for (const [paragraphIndex, line] of summaryLines.entries()) {
    const paragraph = window.document.createElement('p');
    paragraph.textContent = line;
    summaryBody.append(paragraph);
    const spokenText = line.replace(/^[-•*]\s*/, '').trim();
    for (const text of chunkText(spokenText)) state.summarySegments.push({ element: paragraph, text, paragraphIndex });
  }

  const notes = [];
  if (reading.filtered_line_count) notes.push(`已过滤 ${reading.filtered_line_count} 行非正文内容`);
  if (reading.image_count) notes.push(`图片理解 ${reading.image_understood_count || 0} / ${reading.image_count} 张`);
  const warnings = Array.isArray(reading.processing_warnings) ? reading.processing_warnings : [];
  notes.push(...warnings);
  byId('processingWarnings').hidden = notes.length === 0;
  byId('processingWarnings').textContent = notes.join('；');

  const lines = String(reading.content || '').split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) {
    const empty = window.document.createElement('p');
    empty.className = 'reader-empty-content';
    empty.textContent = '这篇文档暂时没有可显示的纯文本内容。';
    body.append(empty);
  }
  for (const [paragraphIndex, line] of lines.entries()) {
    const paragraph = window.document.createElement('p');
    paragraph.textContent = line;
    body.append(paragraph);
    for (const text of chunkText(line)) state.contentSegments.push({ element: paragraph, text, paragraphIndex });
  }
  applyReadingMode();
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

function applyReadingMode() {
  const reading = state.currentData?.reading;
  const wantsSummary = state.preferences.readingMode === 'summary' && state.summarySegments.length > 0;
  state.segments = wantsSummary ? state.summarySegments : state.contentSegments;
  state.audio.manifest = null;
  byId('readingModeSelect').value = wantsSummary ? 'summary' : 'content';
  byId('railProgress').textContent = `00 / ${String(state.segments.length).padStart(2, '0')}`;
  byId('playbackTitle').textContent = `${reading?.title || '准备就绪'}${wantsSummary ? ' · 核心要点' : ''}`;
  byId('playbackProgress').textContent = state.segments.length
    ? `共 ${state.segments.length} 个音频片段${wantsSummary ? ' · 要点模式' : ''}`
    : (state.preferences.readingMode === 'summary' ? '当前版本没有可朗读的核心要点' : '暂无可朗读内容');
  byId('audioProgress').disabled = true;
  byId('audioProgress').max = '0';
  byId('audioProgress').value = '0';
  byId('audioTime').textContent = '00:00 / 00:00';
  renderChapters();
  updatePlayer();
}

function formatTime(value) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return hours
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

function updatePlayer() {
  const audio = state.audio;
  byId('playButton').classList.toggle('playing', audio.active && !audio.paused);
  byId('playLabel').textContent = audio.preparing ? (hosted ? '正在读取音频' : '正在生成音频') : audio.active ? (audio.paused ? '继续播放' : '暂停') : '开始播放';
  byId('stopButton').disabled = !audio.active && !audio.preparing;
  byId('voiceBars').classList.toggle('active', audio.active && !audio.paused && !audio.preparing);
  if (audio.preparing) {
    byId('playbackProgress').textContent = hosted ? '正在读取 Actions 预生成的音频清单…' : '服务端正在合成并缓存音频，请稍候…';
  } else if (audio.manifest) {
    byId('playbackTitle').textContent = `${state.currentData?.reading.title || '正在播放'}${audio.manifest.mode === 'summary' ? ' · 核心要点' : ''}`;
    updateAudioProgress();
  }
}

function clearSpeaking() {
  window.document.querySelectorAll('.reader-body p.speaking, .summary-body p.speaking').forEach((paragraph) => paragraph.classList.remove('speaking'));
}

function stopAudio() {
  state.audio.token += 1;
  state.audio.active = false;
  state.audio.paused = false;
  state.audio.preparing = false;
  state.audio.index = 0;
  audioElement.pause();
  try { audioElement.currentTime = 0; } catch { /* Metadata may not be loaded yet. */ }
  clearSpeaking();
  updatePlayer();
  byId('railProgress').textContent = `00 / ${String(state.segments.length).padStart(2, '0')}`;
  if (state.audio.manifest) {
    byId('audioProgress').value = '0';
    byId('audioTime').textContent = `00:00 / ${formatTime(state.audio.manifest.totalDuration / (state.audio.manifest.playbackRate || 1))}`;
    byId('playbackProgress').textContent = `已停止 · 共 ${state.segments.length} 个音频片段`;
    renderChapters();
  }
}

function audioManifestKey() {
  const reading = state.currentData?.reading;
  return JSON.stringify({
    version: reading?.id || state.currentData?.document.content_hash,
    mode: state.preferences.readingMode === 'summary' && state.summarySegments.length ? 'summary' : 'content',
    voice: hosted ? state.status?.tts?.defaultVoice || 'zh-CN-XiaoxiaoNeural' : state.preferences.voice || '0',
    rate: Number(state.preferences.rate) || 1,
  });
}

async function prepareAudio(token) {
  const key = audioManifestKey();
  if (state.audio.manifest?.key === key) return state.audio.manifest;
  if (!state.status?.ttsConfigured) throw new Error(hosted ? '本次 Pages 构建未启用语音' : '服务端语音尚未配置，请先在 .env 中设置 MeloTTS 模型路径');
  state.audio.preparing = true;
  updatePlayer();
  try {
    const options = JSON.parse(key);
    const version = state.currentData?.reading.id;
    const manifest = hosted
      ? await api(`/api/documents/${encodeURIComponent(state.currentId)}/audio?version=${encodeURIComponent(version || '')}&mode=${encodeURIComponent(options.mode)}`)
      : await api(`/api/documents/${encodeURIComponent(state.currentId)}/audio`, {
        method: 'POST',
        body: JSON.stringify({
          version: version || undefined,
          mode: options.mode,
          voice: options.voice,
          rate: options.rate,
        }),
      });
    if (token !== state.audio.token) return null;
    manifest.key = key;
    if (hosted) {
      manifest.playbackRate = options.rate;
      manifest.segments = manifest.segments.map((segment) => ({
        ...segment,
        url: staticUrl(segment.url),
        subtitlesUrl: segment.subtitlesUrl ? staticUrl(segment.subtitlesUrl) : null,
      }));
    }
    manifest.segments = manifest.segments.map((segment) => {
      const local = state.segments[segment.index];
      return { ...segment, element: local?.text === segment.text ? local.element : null };
    });
    state.audio.manifest = manifest;
    renderChapters();
    return manifest;
  } finally {
    if (token === state.audio.token) {
      state.audio.preparing = false;
      updatePlayer();
    }
  }
}

async function startAudio(startIndex = 0) {
  if (!state.segments.length) {
    toast('当前版本没有可朗读的内容');
    return;
  }
  if (!state.status?.ttsConfigured) {
    toast(hosted ? '本次 Pages 构建未启用语音' : '服务端语音尚未配置，请先设置 MeloTTS 模型路径', 'error');
    return;
  }
  if (hosted && (!state.currentData?.reading.id
    || Number(state.currentData.reading.id) !== Number(state.currentData.versions[0]?.id))) {
    toast('Pages 仅为最新版本预生成语音，请切换到最新版本', 'error');
    return;
  }
  stopAudio();
  const token = state.audio.token;
  state.audio.active = true;
  updatePlayer();
  try {
    const manifest = await prepareAudio(token);
    if (!manifest || token !== state.audio.token) return;
    await playSegment(startIndex, token);
  } catch (error) {
    if (token !== state.audio.token) return;
    stopAudio();
    toast(`音频准备失败：${error.message}`, 'error');
  }
}

async function playSegment(index, token, offset = 0, shouldPlay = true) {
  if (token !== state.audio.token) return;
  const manifest = state.audio.manifest;
  if (!manifest || index >= manifest.segments.length) {
    if (state.preferences.autoNext) {
      await playNextDocument();
    } else {
      stopAudio();
      byId('playbackProgress').textContent = '本篇播放完成';
      toast('本篇播放完成');
    }
    return;
  }
  state.audio.active = true;
  state.audio.paused = !shouldPlay;
  state.audio.index = index;
  clearSpeaking();
  const segment = manifest.segments[index];
  audioElement.playbackRate = Number(manifest.playbackRate || 1);
  audioElement.defaultPlaybackRate = audioElement.playbackRate;
  if (segment.element) {
    segment.element.classList.add('speaking');
    if (state.preferences.autoScroll) segment.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  if (audioElement.getAttribute('src') !== segment.url) {
    audioElement.src = segment.url;
    audioElement.load();
  }
  const setOffset = () => {
    if (token !== state.audio.token) return;
    const target = Math.max(0, Math.min(offset, Math.max(0, segment.duration - 0.05)));
    if (target > 0 || audioElement.currentTime > 0) audioElement.currentTime = target;
  };
  if (audioElement.readyState >= 1) setOffset();
  else audioElement.addEventListener('loadedmetadata', setOffset, { once: true });
  if (shouldPlay) await audioElement.play();
  renderChapters();
  updatePlayer();
}

function handleAudioError(error) {
  if (!state.audio.active && !state.audio.preparing) return;
  stopAudio();
  toast(`音频播放失败：${error.message || '无法读取音频'}`, 'error');
}

async function toggleAudio() {
  if (state.audio.preparing) {
    stopAudio();
    toast('已停止等待；已完成的音频会保留在缓存中');
    return;
  }
  if (!state.audio.active) {
    await startAudio();
    return;
  }
  if (state.audio.paused) {
    state.audio.paused = false;
    try { await audioElement.play(); } catch (error) { handleAudioError(error); return; }
  } else {
    audioElement.pause();
    state.audio.paused = true;
  }
  updatePlayer();
}

function updateAudioProgress() {
  const manifest = state.audio.manifest;
  if (!manifest) return;
  const segment = manifest.segments[state.audio.index] || manifest.segments[0];
  const playbackRate = Number(manifest.playbackRate || 1);
  const rawCurrent = Math.min(manifest.totalDuration, segment.start + (audioElement.currentTime || 0));
  const current = rawCurrent / playbackRate;
  const total = manifest.totalDuration / playbackRate;
  byId('audioProgress').disabled = false;
  byId('audioProgress').max = String(total);
  byId('audioProgress').value = String(current);
  byId('audioTime').textContent = `${formatTime(current)} / ${formatTime(total)}`;
  byId('playbackProgress').textContent = `${state.audio.paused ? '已暂停 · ' : ''}${formatTime(current)} / ${formatTime(total)} · 片段 ${state.audio.index + 1} / ${manifest.segments.length}`;
  byId('railProgress').textContent = `${String(state.audio.index + 1).padStart(2, '0')} / ${String(manifest.segments.length).padStart(2, '0')}`;
}

function renderChapters() {
  const panel = byId('chapterPanel');
  const list = byId('chapterList');
  list.replaceChildren();
  const chapters = state.audio.manifest?.chapters || [];
  panel.hidden = chapters.length === 0;
  for (const [index, chapter] of chapters.entries()) {
    const button = window.document.createElement('button');
    button.type = 'button';
    button.className = 'chapter-item';
    button.dataset.segment = String(chapter.segmentIndex);
    const next = chapters[index + 1];
    const active = state.audio.active && state.audio.index >= chapter.segmentIndex && (!next || state.audio.index < next.segmentIndex);
    button.classList.toggle('active', active);
    const title = window.document.createElement('span');
    title.textContent = chapter.title;
    const time = window.document.createElement('small');
    time.textContent = formatTime(chapter.start / (state.audio.manifest?.playbackRate || 1));
    button.append(title, time);
    list.append(button);
  }
}

async function seekAudio() {
  const manifest = state.audio.manifest;
  if (!manifest) return;
  const playbackRate = Number(manifest.playbackRate || 1);
  const total = manifest.totalDuration / playbackRate;
  const target = Math.max(0, Math.min(Number(byId('audioProgress').value), total));
  const rawTarget = target * playbackRate;
  let index = manifest.segments.findIndex((segment) => rawTarget < segment.end);
  if (index < 0) index = manifest.segments.length - 1;
  const shouldPlay = state.audio.active && !state.audio.paused;
  await playSegment(index, state.audio.token, rawTarget - manifest.segments[index].start, shouldPlay);
}

async function playNextDocument() {
  const documents = state.documents.filter((document) => document.is_active && document.version_count > 0);
  if (documents.length < 2) {
    stopAudio();
    byId('playbackProgress').textContent = '播放列表已完成';
    return;
  }
  const currentIndex = documents.findIndex((document) => document.id === state.currentId);
  const next = documents[(currentIndex + 1 + documents.length) % documents.length];
  toast(`继续播放：${next.title}`);
  await openDocument(next.id, null, { autoplay: true });
}

function populateVoices() {
  const select = byId('voiceSelect');
  const voices = state.status?.tts?.voices || [{ id: '0', name: 'MeloTTS 中文女声' }];
  select.replaceChildren();
  for (const voice of voices) select.add(new Option(voice.name, voice.id));
  const preferred = state.preferences.voice || state.status?.tts?.defaultVoice || '0';
  select.value = preferred;
  if (!select.value && voices[0]) {
    select.value = voices[0].id;
    state.preferences.voice = voices[0].id;
  }
  select.disabled = false;
}

audioElement.addEventListener('timeupdate', updateAudioProgress);
audioElement.addEventListener('ended', () => {
  if (state.audio.active && audioElement.ended) playSegment(state.audio.index + 1, state.audio.token).catch(handleAudioError);
});
audioElement.addEventListener('error', () => {
  if (state.audio.active && audioElement.error) handleAudioError(new Error('音频文件读取失败'));
});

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

let hostedPollBusy = false;
async function pollHosted() {
  if (hostedPollBusy) return;
  hostedPollBusy = true;
  const previous = new Map(state.documents.map((document) => [document.id, document]));
  try {
    await Promise.all([loadStatus(), loadDocuments()]);
    if (!previous.size) return;
    const changed = state.documents.filter((document) => {
      const before = previous.get(document.id);
      return before && before.content_hash && document.content_hash && before.content_hash !== document.content_hash;
    });
    const added = state.documents.filter((document) => !previous.has(document.id));
    if (added.length) toast(`新收录 ${added.length} 篇文档`);
    for (const document of changed) {
      notifyBrowser(document);
      toast(`检测到更新：${document.title}`);
    }
    const currentChanged = changed.find((document) => document.id === state.currentId);
    if (state.preferences.autoReadUpdates && changed[0]) {
      await openDocument(changed[0].id, null, { autoplay: true, pushHistory: false });
    } else if (currentChanged) {
      await openDocument(currentChanged.id, null, { pushHistory: false });
    }
  } catch (error) {
    byId('listStatus').textContent = `静态轮询失败：${error.message}`;
  } finally {
    hostedPollBusy = false;
  }
}

function connectEvents() {
  if (hosted) {
    setInterval(pollHosted, 30000);
    return;
  }
  const source = new EventSource('/api/events');
  source.onmessage = async (message) => {
    const event = JSON.parse(message.data);
    if (event.type === 'audio.ready') {
      if (state.currentId === event.documentId) byId('listStatus').textContent = `新版语音已生成 · ${formatTime(event.totalDuration)}`;
      return;
    }
    if (event.type === 'audio.error') {
      if (state.currentId === event.documentId) toast('文档已更新，但后台语音生成失败；点击播放可重试', 'error');
      return;
    }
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

function normalizeDocumentUrl(input) {
  const url = new URL(String(input || '').trim());
  const host = url.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol)
    || !(host === 'feishu.cn' || host.endsWith('.feishu.cn') || host === 'larksuite.com' || host.endsWith('.larksuite.com'))) {
    throw new Error('仅支持飞书或 Lark 文档链接');
  }
  const match = url.pathname.match(/\/(docx|wiki)\/([^/]+)/i);
  if (!match || !/^[A-Za-z0-9_-]{8,128}$/.test(match[2])) throw new Error('请提供有效的 /docx/ 或 /wiki/ 链接');
  return `${url.origin}${url.pathname}`;
}

byId('subscribeForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = byId('documentUrl');
  const button = byId('subscribeButton');
  setBusy(button, true, hosted ? '提交中' : '读取中');
  try {
    const normalizedUrl = normalizeDocumentUrl(input.value);
    if (hosted) {
      if (runtime.submitToken) {
        const proxyUrl = 'https://corsproxy.io/?';
        const apiUrl = `https://api.github.com/repos/ddr4good/feishu-rss-reader/issues`;
        const response = await fetch(proxyUrl + encodeURIComponent(apiUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtime.submitToken}` },
          body: JSON.stringify({
            title: `飞书听读：${normalizedUrl.split('/').pop()?.slice(0, 20) || '新文档'}`,
            body: `请处理以下飞书文档：\n\n${normalizedUrl}\n\n标签：feishu-document`,
            labels: ['feishu-document'],
          }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || '提交失败');
        input.value = '';
        toast(`已提交（Issue #${result.number}），等待 Actions 处理…`);
        setTimeout(() => window.location.reload(), 3000);
        return;
      }
      if (runtime.submitProxyUrl) {
        const response = await fetch(runtime.submitProxyUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: normalizedUrl }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '提交失败');
        input.value = '';
        toast(`已提交（Issue #${result.number}），等待 Actions 处理…`);
        setTimeout(() => window.location.reload(), 3000);
        return;
      }
      if (!runtime.repositoryUrl) throw new Error('托管仓库地址尚未配置，请重新运行 Pages 构建');
      const issueUrl = runtime.newIssueUrl
        ? new URL(runtime.newIssueUrl)
        : new URL(`${runtime.repositoryUrl}/issues/new?template=document.md&labels=feishu-document`);
      issueUrl.searchParams.set('title', `[文档] ${new URL(normalizedUrl).hostname}`);
      issueUrl.searchParams.set('body', `请确认该文档允许公开。\n\n文档链接：\n\n${normalizedUrl}\n`);
      window.open(issueUrl.toString(), '_blank', 'noopener,noreferrer');
      input.value = '';
      toast('已打开 GitHub 提交页。受信任成员创建 Issue 后，Actions 才会开始处理。');
      return;
    }
    const payload = await api('/api/documents', { method: 'POST', body: JSON.stringify({ url: normalizedUrl }) });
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
      history.pushState({}, '', location.pathname);
    }
    toast('订阅已移除');
  } catch (error) {
    toast(error.message, 'error');
  }
});

byId('playButton').addEventListener('click', () => toggleAudio().catch(handleAudioError));
byId('stopButton').addEventListener('click', () => {
  stopAudio();
  byId('playbackProgress').textContent = '已停止';
});
byId('audioProgress').addEventListener('change', () => seekAudio().catch(handleAudioError));
byId('chapterList').addEventListener('click', async (event) => {
  const button = event.target.closest('.chapter-item');
  if (!button) return;
  const index = Number(button.dataset.segment);
  try {
    if (state.audio.manifest) await playSegment(index, state.audio.token);
    else await startAudio(index);
  } catch (error) {
    handleAudioError(error);
  }
});
byId('voiceSelect').addEventListener('change', (event) => {
  stopAudio();
  state.preferences.voice = event.target.value;
  savePreferences();
  applyReadingMode();
});
byId('rateSelect').addEventListener('change', (event) => {
  stopAudio();
  state.preferences.rate = Number(event.target.value);
  savePreferences();
  applyReadingMode();
});
byId('readingModeSelect').addEventListener('change', (event) => {
  stopAudio();
  state.preferences.readingMode = event.target.value;
  savePreferences();
  applyReadingMode();
});
byId('playSummaryButton').addEventListener('click', () => {
  if (!state.summarySegments.length) {
    toast('当前版本没有可朗读的核心要点');
    return;
  }
  stopAudio();
  state.preferences.readingMode = 'summary';
  savePreferences();
  applyReadingMode();
  startAudio();
});
for (const [id, key] of [['autoScrollToggle', 'autoScroll'], ['autoNextToggle', 'autoNext'], ['autoReadUpdatesToggle', 'autoReadUpdates']]) {
  byId(id).checked = state.preferences[key];
  byId(id).addEventListener('change', (event) => {
    state.preferences[key] = event.target.checked;
    savePreferences();
    if (key === 'autoReadUpdates' && event.target.checked) toast('已开启更新自动播放；浏览器可能要求先进行一次手动播放');
  });
}

async function openSettings() {
  await Promise.all([loadStatus(), loadSettings()]);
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
async function saveSettings(button) {
  setBusy(button, true, '保存中');
  try {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        pollMinutes: Number(byId('pollMinutes').value),
        contentFilterRules: byId('contentFilterRules').value,
      }),
    });
    await loadStatus();
    toast('设置已保存；清洗规则将在下次检查时生效');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setBusy(button, false);
  }
}
byId('saveSettingsButton').addEventListener('click', () => saveSettings(byId('saveSettingsButton')));
byId('saveFilterSettingsButton').addEventListener('click', () => saveSettings(byId('saveFilterSettingsButton')));
byId('notificationButton').addEventListener('click', async () => {
  if (!('Notification' in window)) return;
  const permission = await Notification.requestPermission();
  byId('notificationButton').textContent = permission === 'granted' ? '浏览器通知已开启' : '未允许浏览器通知';
  byId('notificationButton').disabled = permission !== 'granted';
  if (permission === 'granted') toast('更新时会显示浏览器通知');
});
for (const button of window.document.querySelectorAll('.push-test')) {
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
  audioElement.pause();
});

async function init() {
  applyRuntimeMode();
  byId('rateSelect').value = String(state.preferences.rate);
  byId('readingModeSelect').value = state.preferences.readingMode;
  populateVoices();
  await Promise.all([loadStatus(), loadDocuments()]);
  const params = new URLSearchParams(location.search);
  if (params.get('doc')) await openDocument(params.get('doc'), params.get('version'), { pushHistory: false });
  connectEvents();
  if (!hosted) setInterval(loadStatus, 30000);
}

init().catch((error) => toast(error.message, 'error'));
