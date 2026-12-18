/* 知乎答主时间线 - content script
 * 在知乎答主主页（www.zhihu.com/people/xxx）注入一个「时间线」面板：
 * 通过知乎网页自身的 v4 接口收集该答主的回答 / 想法 / 文章，按时间排序，
 * 支持按时间区间、关键词、类型筛选，并导出 Markdown / CSV / JSON。
 * 所有数据只在本地浏览器内处理，不会发送到除 zhihu.com 以外的任何地方。
 */
(() => {
  'use strict';

  if (window.__zhtlLoaded) return;
  window.__zhtlLoaded = true;

  const API_BASE = 'https://www.zhihu.com/api/v4';
  const PAGE_SIZE = 20;
  const MAX_PER_TYPE = 3000;      // 单类型抓取上限，防止无休止翻页
  const PAGE_DELAY_MS = 220;      // 翻页间隔，降低触发风控的概率
  const RENDER_STEP = 60;

  const TYPE_LABELS = { answer: '回答', pin: '想法', article: '文章' };
  const TYPE_ORDER = ['answer', 'pin', 'article'];

  const state = {
    token: null,
    name: '',
    headline: '',
    byType: { answer: [], pin: [], article: [] },
    items: [],
    totals: { answer: null, pin: null, article: null },
    fetching: false,
    stopFlag: false,
    gen: 0,
    status: '',
    error: '',
    panelOpen: false,
    filter: { type: 'all', q: '', from: '', to: '', asc: false },
    renderLimit: RENDER_STEP,
    authorLoadedFor: null,
  };

  let els = null;
  let qTimer = null;

  /* ------------------------------ 工具函数 ------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function pad2(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  function fmtDateTime(ts) {
    const d = new Date(ts * 1000);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtDate(ts) {
    const d = new Date(ts * 1000);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function monthKey(ts) {
    const d = new Date(ts * 1000);
    return `${d.getFullYear()}年${d.getMonth() + 1}月`;
  }

  function fmtNum(n) {
    if (n == null) return '0';
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万';
    return String(n);
  }

  function fmtFileStamp(d) {
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  }

  function toTs(v) {
    if (v == null) return 0;
    if (typeof v === 'number') {
      return v > 1e12 ? Math.round(v / 1000) : Math.round(v);
    }
    if (typeof v === 'string') {
      if (/^\d+$/.test(v)) {
        const n = parseInt(v, 10);
        return n > 1e12 ? Math.round(n / 1000) : n;
      }
      const t = Date.parse(v);
      if (!isNaN(t)) return Math.round(t / 1000);
    }
    return 0;
  }

  function htmlToText(html) {
    if (!html) return '';
    if (typeof html !== 'string') return '';
    const withBreaks = String(html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|blockquote|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, '');
    const ta = document.createElement('textarea');
    ta.innerHTML = withBreaks;
    let text = ta.value;
    // 部分内容会二次转义，再解一次实体
    if (/&[a-z#0-9]+;/i.test(text)) {
      ta.innerHTML = text;
      text = ta.value;
    }
    return text
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function getTokenFromLocation() {
    const m = location.pathname.match(/^\/people\/([^/?#]+)/);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch (e) {
      return m[1];
    }
  }

  /* ------------------------------ 接口请求 ------------------------------ */

  async function apiGet(url) {
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*' },
      });
    } catch (e) {
      throw new Error('网络请求失败，请检查网络或刷新页面后重试');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`知乎接口返回 ${res.status}，可能未登录或请求过于频繁，请先登录知乎、稍后重试`);
    }
    if (!res.ok) {
      throw new Error('知乎接口返回 ' + res.status);
    }
    let data;
    try {
      data = await res.json();
    } catch (e) {
      throw new Error('接口返回内容无法解析，可能触发了人机验证，请稍后重试');
    }
    if (data && data.error && !data.data) {
      const msg = data.error.message || data.error.code || '未知错误';
      throw new Error('知乎接口错误：' + msg);
    }
    return data;
  }

  function parseAnswer(a) {
    const q = a.question || {};
    return {
      id: 'answer-' + a.id,
      type: 'answer',
      title: q.title || '（回答）',
      text: htmlToText(a.content || a.excerpt || ''),
      url: q.id
        ? `https://www.zhihu.com/question/${q.id}/answer/${a.id}`
        : `https://www.zhihu.com/answer/${a.id}`,
      created: toTs(a.created_time != null ? a.created_time : a.created),
      votes: a.voteup_count != null ? a.voteup_count : 0,
      comments: a.comment_count != null ? a.comment_count : 0,
    };
  }

  function parsePin(p) {
    let text = '';
    if (Array.isArray(p.content)) {
      const parts = [];
      for (const f of p.content) {
        if (!f) continue;
        if (f.type === 'text') {
          const t = htmlToText(f.content || '');
          if (t) parts.push(t);
        } else if (f.type === 'image') {
          parts.push('[图片]');
        } else if (f.type === 'link') {
          if (f.title || f.url) parts.push(f.title || f.url);
        } else if (f.type === 'video') {
          parts.push('[视频]');
        }
      }
      text = parts.join(' ');
    } else if (typeof p.content === 'string') {
      text = htmlToText(p.content);
    }
    if (!text) text = htmlToText(p.excerpt || '');
    return {
      id: 'pin-' + p.id,
      type: 'pin',
      title: '想法',
      text,
      url: `https://www.zhihu.com/pin/${p.id}`,
      created: toTs(p.created_time != null ? p.created_time : p.created),
      votes: p.like_count != null ? p.like_count : (p.voteup_count != null ? p.voteup_count : 0),
      comments: p.comment_count != null ? p.comment_count : 0,
    };
  }

  function parseArticle(a) {
    return {
      id: 'article-' + a.id,
      type: 'article',
      title: a.title || '（文章）',
      text: htmlToText(a.content || a.excerpt || ''),
      url: `https://zhuanlan.zhihu.com/p/${a.id}`,
      created: toTs(a.created_time != null ? a.created_time : (a.created != null ? a.created : a.updated_time)),
      votes: a.voteup_count != null ? a.voteup_count : 0,
      comments: a.comment_count != null ? a.comment_count : 0,
    };
  }

  function endpointFor(type, token) {
    const t = encodeURIComponent(token);
    if (type === 'answer') {
      return {
        makeUrl: (offset) =>
          `${API_BASE}/members/${t}/answers?include=data[*].is_normal,comment_count,voteup_count,created_time,updated_time,excerpt,content,question.title,question.id&offset=${offset}&limit=${PAGE_SIZE}&order_by=created`,
        parse: parseAnswer,
      };
    }
    if (type === 'pin') {
      return {
        makeUrl: (offset) =>
          `${API_BASE}/members/${t}/pins?include=data[*].created_time,created,excerpt,content,like_count,comment_count&offset=${offset}&limit=${PAGE_SIZE}&order_by=created`,
        parse: parsePin,
      };
    }
    return {
      makeUrl: (offset) =>
        `${API_BASE}/members/${t}/articles?include=data[*].created_time,updated_time,title,excerpt,content,voteup_count,comment_count&offset=${offset}&limit=${PAGE_SIZE}&order_by=created`,
      parse: parseArticle,
    };
  }

  async function fetchType(type, token, depth, gen, onPage) {
    const ep = endpointFor(type, token);
    const items = [];
    let offset = 0;
    let got = 0;

    while (true) {
      if (state.gen !== gen || state.stopFlag) break;
      const data = await apiGet(ep.makeUrl(offset));
      if (state.gen !== gen || state.stopFlag) break;

      const list = Array.isArray(data.data) ? data.data : [];
      for (const raw of list) {
        try {
          const it = ep.parse(raw);
          if (it && it.id && it.created > 0) items.push(it);
        } catch (e) {
          /* 跳过无法解析的单条数据 */
        }
      }
      got += list.length;
      const paging = data.paging || {};
      if (typeof paging.totals === 'number') state.totals[type] = paging.totals;
      onPage(type, items, got);

      if (!list.length || paging.is_end === true) break;
      if (depth > 0 && got >= depth) break;
      if (got >= MAX_PER_TYPE) break;

      offset += PAGE_SIZE;
      await sleep(PAGE_DELAY_MS);
    }
    return items;
  }

  function rebuildItems() {
    const seen = new Set();
    const all = [];
    for (const type of TYPE_ORDER) {
      const arr = state.byType[type] || [];
      for (const it of arr) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        all.push(it);
      }
    }
    state.items = all;
  }

  async function loadAuthorInfo(force) {
    const token = state.token;
    if (!token) return;
    if (!force && state.authorLoadedFor === token && state.name) return;
    state.authorLoadedFor = token;
    try {
      const d = await apiGet(`${API_BASE}/members/${encodeURIComponent(token)}?include=name,headline`);
      if (state.token === token && d && d.name) {
        state.name = d.name;
        state.headline = d.headline || '';
        updateAuthorLabel();
        return;
      }
    } catch (e) {
      /* 走 DOM 兜底 */
    }
    if (state.token === token) {
      const dom = document.querySelector('.ProfileHeader-name');
      if (dom && dom.textContent.trim()) {
        state.name = dom.textContent.trim();
        updateAuthorLabel();
      }
    }
  }

  /* ------------------------------ 抓取流程 ------------------------------ */

  async function startFetch() {
    if (state.fetching || !state.token) return;

    const gen = ++state.gen;
    state.fetching = true;
    state.stopFlag = false;
    state.error = '';
    state.byType = { answer: [], pin: [], article: [] };
    state.items = [];
    state.totals = { answer: null, pin: null, article: null };
    state.renderLimit = RENDER_STEP;
    state.status = '准备抓取…';
    updateControls();
    renderStatus();
    renderChips();
    renderList();

    loadAuthorInfo(true);

    const depth = parseInt(els.depth.value, 10) || 0;
    const errors = [];

    for (const type of TYPE_ORDER) {
      if (state.gen !== gen || state.stopFlag) break;
      try {
        state.status = `正在抓取${TYPE_LABELS[type]}…`;
        renderStatus();
        await fetchType(type, state.token, depth, gen, (tp, items, got) => {
          if (state.gen !== gen) return;
          state.byType[tp] = items;
          rebuildItems();
          const total = state.totals[tp];
          state.status = `正在抓取${TYPE_LABELS[tp]}… 已获取 ${got}${total != null ? ' / ' + total : ''} 条`;
          renderStatus();
          renderChips();
          renderList();
        });
      } catch (e) {
        errors.push(`${TYPE_LABELS[type]}：${(e && e.message) || e}`);
      }
    }

    if (state.gen !== gen) return;

    state.fetching = false;
    state.error = errors.join('；');
    if (state.stopFlag) {
      state.status = `已停止抓取，当前共 ${state.items.length} 条`;
    } else if (errors.length && !state.items.length) {
      state.status = '抓取失败';
    } else {
      state.status = `抓取完成，共 ${state.items.length} 条`;
    }
    updateControls();
    renderStatus();
    renderChips();
    renderList();
  }

  function stopFetch() {
    if (!state.fetching) return;
    state.stopFlag = true;
    state.status = '正在停止…';
    renderStatus();
    updateControls();
  }

  /* ------------------------------ 筛选逻辑 ------------------------------ */

  function dayStartSec(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3]).getTime() / 1000;
  }

  function getTerms() {
    const q = (state.filter.q || '').trim().toLowerCase();
    if (!q) return [];
    return q.split(/\s+/).filter(Boolean);
  }

  function getFiltered() {
    const f = state.filter;
    const terms = getTerms();
    const fromTs = dayStartSec(f.from);
    const toTs = dayStartSec(f.to);
    const toEnd = toTs != null ? toTs + 86399.999 : null;

    const out = state.items.filter((it) => {
      if (f.type !== 'all' && it.type !== f.type) return false;
      if (fromTs != null && it.created < fromTs) return false;
      if (toEnd != null && it.created > toEnd) return false;
      if (terms.length) {
        const hay = ((it.title || '') + '\n' + (it.text || '')).toLowerCase();
        for (const t of terms) {
          if (!hay.includes(t)) return false;
        }
      }
      return true;
    });

    out.sort((a, b) => (f.asc ? a.created - b.created : b.created - a.created));
    return { out, terms };
  }

  function snippetFor(it, terms) {
    let text = (it.text || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    if (terms.length) {
      const lower = text.toLowerCase();
      let idx = -1;
      for (const t of terms) {
        const i = lower.indexOf(t);
        if (i !== -1 && (idx === -1 || i < idx)) idx = i;
      }
      if (idx > 70) {
        text = '…' + text.slice(Math.max(0, idx - 50));
      }
    }
    if (text.length > 280) text = text.slice(0, 280) + '…';
    return text;
  }

  /* ------------------------------ DOM 渲染 ------------------------------ */

  function appendHighlighted(parent, text, terms) {
    text = text || '';
    if (!terms || !terms.length) {
      parent.textContent = text;
      return;
    }
    const lower = text.toLowerCase();
    const ranges = [];
    for (const t of terms) {
      if (!t) continue;
      let i = 0;
      while ((i = lower.indexOf(t, i)) !== -1) {
        ranges.push([i, i + t.length]);
        i += t.length;
      }
    }
    if (!ranges.length) {
      parent.textContent = text;
      return;
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) {
        last[1] = Math.max(last[1], r[1]);
      } else {
        merged.push([r[0], r[1]]);
      }
    }
    let pos = 0;
    for (const [s, e] of merged) {
      if (s > pos) parent.appendChild(document.createTextNode(text.slice(pos, s)));
      const mk = document.createElement('mark');
      mk.textContent = text.slice(s, e);
      parent.appendChild(mk);
      pos = e;
    }
    if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
  }

  function makeEl(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function renderItem(it, terms) {
    const wrap = makeEl('div', 'item');

    const top = makeEl('div', 'it-top');
    top.appendChild(makeEl('span', 'badge badge-' + it.type, TYPE_LABELS[it.type] || it.type));
    const date = makeEl('span', 'it-date', fmtDateTime(it.created));
    date.title = fmtDateTime(it.created);
    top.appendChild(date);
    if (it.votes > 0) {
      const label = it.type === 'pin' ? '赞 ' : '赞同 ';
      top.appendChild(makeEl('span', 'it-votes', label + fmtNum(it.votes)));
    }
    wrap.appendChild(top);

    const title = makeEl('a', 'it-title');
    title.href = it.url;
    title.target = '_blank';
    title.rel = 'noopener noreferrer';
    title.title = '在新标签页打开原文';
    appendHighlighted(title, it.title, terms);
    wrap.appendChild(title);

    const text = snippetFor(it, terms);
    if (text) {
      const p = makeEl('div', 'it-text');
      appendHighlighted(p, text, terms);
      wrap.appendChild(p);
    }
    return wrap;
  }

  function renderList() {
    if (!els) return;
    const listEl = els.list;
    const { out, terms } = getFiltered();

    els.stat.textContent = state.items.length
      ? `筛选出 ${out.length} 条 / 共 ${state.items.length} 条`
      : '';
    els.sortBtn.textContent = state.filter.asc ? '最早在前 ↑' : '最新在前 ↓';

    listEl.textContent = '';

    if (!state.items.length) {
      listEl.appendChild(makeEl('div', 'empty', state.fetching
        ? '正在抓取中，请稍候…'
        : '还没有数据，点击上方「开始抓取」按钮'));
      return;
    }
    if (!out.length) {
      listEl.appendChild(makeEl('div', 'empty', '没有符合当前筛选条件的条目，试试放宽时间范围或关键词'));
      return;
    }

    const frag = document.createDocumentFragment();
    let lastMonth = '';
    const slice = out.slice(0, state.renderLimit);
    for (const it of slice) {
      const mk = monthKey(it.created);
      if (mk !== lastMonth) {
        lastMonth = mk;
        const h = makeEl('div', 'group', mk);
        frag.appendChild(h);
      }
      frag.appendChild(renderItem(it, terms));
    }
    listEl.appendChild(frag);

    if (out.length > state.renderLimit) {
      const more = makeEl('button', 'more',
        `加载更多（还有 ${out.length - state.renderLimit} 条）`);
      more.addEventListener('click', () => {
        state.renderLimit += RENDER_STEP;
        renderList();
      });
      listEl.appendChild(more);
    }
  }

  function renderStatus() {
    if (!els) return;
    const parts = [];
    if (state.status) parts.push(state.status);
    els.progress.textContent = parts.join('');
    els.progress.classList.toggle('error', !state.fetching && !!state.error);
    if (state.error) {
      els.progress.textContent = (parts.length ? parts.join(' · ') + ' · ' : '') + state.error;
    }
  }

  function renderChips() {
    if (!els) return;
    const counts = {
      all: state.items.length,
      answer: (state.byType.answer || []).length,
      pin: (state.byType.pin || []).length,
      article: (state.byType.article || []).length,
    };
    els.chips.textContent = '';
    const defs = [
      ['all', '全部'],
      ['answer', '回答'],
      ['pin', '想法'],
      ['article', '文章'],
    ];
    for (const [key, label] of defs) {
      const b = makeEl('button', 'chip' + (state.filter.type === key ? ' active' : ''),
        `${label} ${counts[key]}`);
      b.dataset.type = key;
      b.addEventListener('click', () => {
        state.filter.type = key;
        state.renderLimit = RENDER_STEP;
        renderChips();
        renderList();
      });
      els.chips.appendChild(b);
    }
  }

  function updateAuthorLabel() {
    if (!els) return;
    const name = state.name || state.token || '';
    els.author.textContent = state.name
      ? state.name + (state.headline ? ' · ' + state.headline : '')
      : '@' + name;
  }

  function updateControls() {
    if (!els) return;
    if (state.fetching) {
      els.fetchBtn.textContent = '停止抓取';
      els.fetchBtn.classList.add('stop');
    } else {
      els.fetchBtn.textContent = state.items.length ? '重新抓取' : '开始抓取';
      els.fetchBtn.classList.remove('stop');
    }
    updateAuthorLabel();
  }

  /* ------------------------------ 导出 ------------------------------ */

  function csvCell(v) {
    const s = v == null ? '' : String(v);
    return '"' + s.replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
  }

  function mdEscape(s) {
    return String(s || '').replace(/([\\`*_{}\[\]()#+\-.!>])/g, '\\$1');
  }

  function toMarkdown(items) {
    const lines = [];
    lines.push(`# 知乎时间线 · ${state.name || state.token || ''}`);
    lines.push('');
    lines.push(`> 导出时间：${fmtDateTime(Math.floor(Date.now() / 1000))} · 共 ${items.length} 条 · 按时间${state.filter.asc ? '正序' : '倒序'}`);
    let last = '';
    for (const it of items) {
      const mk = monthKey(it.created);
      if (mk !== last) {
        last = mk;
        lines.push('');
        lines.push(`## ${mk}`);
        lines.push('');
      }
      const voteLabel = it.type === 'pin' ? '赞' : '赞同';
      lines.push(`- **[${mdEscape(it.title)}](${it.url})** — ${TYPE_LABELS[it.type]} · ${fmtDateTime(it.created)} · ${voteLabel} ${it.votes}`);
      const t = (it.text || '').replace(/\s+/g, ' ').trim();
      if (t) {
        lines.push(`  > ${mdEscape(t.slice(0, 300))}${t.length > 300 ? '…' : ''}`);
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  function exportData(kind) {
    const { out } = getFiltered();
    if (!out.length) {
      state.status = '当前筛选结果为空，无法导出';
      state.error = '';
      renderStatus();
      return;
    }
    const author = (state.name || state.token || '知乎答主').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
    const stamp = fmtFileStamp(new Date());
    let content = '';
    let mime = 'text/plain;charset=utf-8';
    let ext = kind;

    if (kind === 'json') {
      const payload = out.map((it) => ({
        type: TYPE_LABELS[it.type],
        typeKey: it.type,
        title: it.title,
        url: it.url,
        created: new Date(it.created * 1000).toISOString(),
        createdLocal: fmtDateTime(it.created),
        votes: it.votes,
        comments: it.comments,
        text: it.text,
      }));
      content = JSON.stringify(payload, null, 2);
      mime = 'application/json;charset=utf-8';
    } else if (kind === 'csv') {
      const rows = [['类型', '时间', '标题', '赞同/赞', '评论', '链接', '正文']];
      for (const it of out) {
        rows.push([
          TYPE_LABELS[it.type],
          fmtDateTime(it.created),
          it.title,
          it.votes,
          it.comments,
          it.url,
          (it.text || '').replace(/\s+/g, ' ').trim(),
        ]);
      }
      content = '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
      mime = 'text/csv;charset=utf-8';
    } else {
      content = toMarkdown(out);
      mime = 'text/markdown;charset=utf-8';
      ext = 'md';
    }

    try {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `知乎时间线_${author}_${stamp}.${ext}`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
      state.status = `已导出 ${out.length} 条（${ext.toUpperCase()}）`;
      state.error = '';
      renderStatus();
    } catch (e) {
      state.status = '导出失败：' + ((e && e.message) || e);
      state.error = '';
      renderStatus();
    }
  }

  /* ------------------------------ 面板与样式 ------------------------------ */

  const CSS_TEXT = `
:host { all: initial; }
.launch, .panel, .panel * { box-sizing: border-box; }

.launch {
  position: fixed;
  right: 20px;
  bottom: 96px;
  z-index: 2147483600;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 16px;
  border: 0;
  border-radius: 999px;
  background: linear-gradient(135deg, #0b6be6 0%, #3d9bff 100%);
  color: #fff;
  font: 600 13px/1 -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  letter-spacing: .3px;
  cursor: pointer;
  box-shadow: 0 8px 22px rgba(11, 107, 230, .35);
  transition: transform .15s ease, box-shadow .15s ease;
}
.launch:hover { transform: translateY(-1px); box-shadow: 0 10px 26px rgba(11, 107, 230, .42); }
.launch svg { width: 15px; height: 15px; display: block; }
.launch.hidden { display: none; }

.panel {
  position: fixed;
  top: 70px;
  right: 20px;
  bottom: 20px;
  width: 430px;
  max-width: calc(100vw - 24px);
  display: flex;
  flex-direction: column;
  background: #fff;
  color: #1f2328;
  border: 1px solid rgba(15, 23, 42, .08);
  border-radius: 16px;
  box-shadow: 0 20px 60px rgba(15, 23, 42, .2), 0 2px 8px rgba(15, 23, 42, .06);
  overflow: hidden;
  z-index: 2147483600;
  font: 13px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  text-align: left;
}
.panel.hidden { display: none; }

.hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  background: linear-gradient(135deg, #0b6be6 0%, #2f8fff 100%);
  color: #fff;
  flex: none;
}
.hd-main { min-width: 0; }
.hd-t1 { font-size: 14px; font-weight: 700; letter-spacing: .3px; }
.hd-t2 {
  font-size: 11.5px;
  opacity: .88;
  margin-top: 2px;
  max-width: 330px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.close {
  border: 0;
  background: rgba(255, 255, 255, .16);
  color: #fff;
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 8px;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
}
.close:hover { background: rgba(255, 255, 255, .3); }

.bar { display: flex; gap: 8px; padding: 10px 14px 6px; flex: none; }
.bar select {
  flex: 1;
  min-width: 0;
  height: 32px;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  padding: 0 8px;
  background: #fff;
  color: #1f2328;
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}
.bar select:focus { border-color: #0b6be6; box-shadow: 0 0 0 2px rgba(11, 107, 230, .12); }
.primary {
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  background: #0b6be6;
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  flex: none;
}
.primary:hover { background: #095cc4; }
.primary.stop { background: #d93025; }
.primary.stop:hover { background: #b7281c; }

.progress { padding: 0 14px 6px; font-size: 12px; color: #57606a; flex: none; word-break: break-all; }
.progress:empty { display: none; }
.progress.error { color: #cf222e; }

.filters {
  padding: 8px 14px 10px;
  border-top: 1px solid #eef1f4;
  border-bottom: 1px solid #eef1f4;
  background: #fafbfc;
  flex: none;
}
.filters .row { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.filters .row:first-child { margin-top: 0; }
.search {
  width: 100%;
  height: 32px;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  padding: 0 10px;
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
  background: #fff;
  color: #1f2328;
}
.search:focus { border-color: #0b6be6; box-shadow: 0 0 0 2px rgba(11, 107, 230, .12); }
.filters label { font-size: 12px; color: #57606a; display: flex; align-items: center; gap: 4px; }
.date {
  height: 30px;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  padding: 0 6px;
  font-size: 12px;
  color: #1f2328;
  background: #fff;
  outline: none;
  font-family: inherit;
}
.date:focus { border-color: #0b6be6; box-shadow: 0 0 0 2px rgba(11, 107, 230, .12); }
.ghost {
  height: 30px;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  padding: 0 10px;
  background: #fff;
  color: #57606a;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.ghost:hover { border-color: #0b6be6; color: #0b6be6; }
.chips { flex-wrap: wrap; gap: 6px; }
.chip {
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid #d0d7de;
  background: #fff;
  color: #57606a;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.chip.active { background: #e7f1fe; border-color: #0b6be6; color: #0b6be6; font-weight: 600; }
.meta { justify-content: space-between; color: #8c959f; font-size: 12px; }

.list { flex: 1; overflow-y: auto; padding: 4px 10px 10px; overscroll-behavior: contain; }
.list::-webkit-scrollbar { width: 8px; }
.list::-webkit-scrollbar-thumb { background: #d0d7de; border-radius: 8px; }
.empty { padding: 36px 16px; text-align: center; color: #8c959f; font-size: 12.5px; }
.group {
  position: sticky;
  top: 0;
  z-index: 2;
  margin: 6px 0 4px;
  padding: 4px 6px;
  font-size: 12px;
  font-weight: 700;
  color: #0b6be6;
  background: rgba(255, 255, 255, .94);
  border-bottom: 1px solid #eef1f4;
}
.item { padding: 9px 8px 10px; border-radius: 10px; border-bottom: 1px solid #f0f2f5; }
.item:hover { background: #f6f9fe; }
.it-top { display: flex; align-items: center; gap: 6px; }
.badge { font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 999px; line-height: 17px; }
.badge-answer { background: #e7f1fe; color: #0b6be6; }
.badge-pin { background: #fff1e3; color: #c2610a; }
.badge-article { background: #e9f7ef; color: #1a7f45; }
.it-date { font-size: 11.5px; color: #8c959f; }
.it-votes { margin-left: auto; font-size: 11.5px; color: #8c959f; }
.it-title {
  display: block;
  margin-top: 5px;
  font-size: 13.5px;
  font-weight: 600;
  color: #1f2328;
  text-decoration: none;
  line-height: 1.45;
}
.it-title:hover { color: #0b6be6; }
.it-text {
  margin-top: 4px;
  font-size: 12.5px;
  color: #57606a;
  line-height: 1.6;
  word-break: break-word;
}
mark { background: #fff2a8; color: inherit; border-radius: 2px; padding: 0 1px; }
.more {
  display: block;
  width: 100%;
  margin: 10px 0 4px;
  height: 34px;
  border: 1px dashed #b6c2ce;
  border-radius: 9px;
  background: #fff;
  color: #57606a;
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
}
.more:hover { border-color: #0b6be6; color: #0b6be6; }

.foot {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-top: 1px solid #eef1f4;
  background: #fafbfc;
  font-size: 12px;
  color: #8c959f;
  flex: none;
}
.foot .ghost { height: 28px; }
`;

  const HTML_TEXT = `
<button class="launch" id="launch" title="按时间线查看该答主的回答、想法与文章">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
    <circle cx="5.5" cy="6" r="1.7" fill="currentColor" stroke="none"/>
    <circle cx="5.5" cy="12" r="1.7" fill="currentColor" stroke="none"/>
    <circle cx="5.5" cy="18" r="1.7" fill="currentColor" stroke="none"/>
    <path d="M5.5 6h13M5.5 12h9.5M5.5 18h11.5"/>
  </svg>
  <span>时间线</span>
</button>
<div class="panel hidden" id="panel">
  <div class="hd">
    <div class="hd-main">
      <div class="hd-t1">知乎时间线</div>
      <div class="hd-t2" id="author">—</div>
    </div>
    <button class="close" id="close" title="收起面板">✕</button>
  </div>
  <div class="bar">
    <select id="depth" title="抓取深度">
      <option value="60">快速：每类最近 60 条</option>
      <option value="200">标准：每类最近 200 条</option>
      <option value="0">全部历史（较慢）</option>
    </select>
    <button class="primary" id="fetchBtn">开始抓取</button>
  </div>
  <div class="progress" id="progress"></div>
  <div class="filters">
    <div class="row">
      <input class="search" id="q" placeholder="关键词搜索（空格分隔多个词，需同时包含）" autocomplete="off" spellcheck="false">
    </div>
    <div class="row">
      <label>从 <input type="date" class="date" id="from"></label>
      <label>到 <input type="date" class="date" id="to"></label>
      <button class="ghost" id="clearDate">清空日期</button>
    </div>
    <div class="row chips" id="chips"></div>
    <div class="row meta">
      <span id="stat"></span>
      <button class="ghost" id="sortBtn">最新在前 ↓</button>
    </div>
  </div>
  <div class="list" id="list"></div>
  <div class="foot">
    <span>导出当前筛选结果：</span>
    <button class="ghost" data-exp="md">Markdown</button>
    <button class="ghost" data-exp="csv">CSV</button>
    <button class="ghost" data-exp="json">JSON</button>
  </div>
</div>
`;

  function buildUI() {
    if (els) return;
    const host = document.createElement('div');
    host.id = 'zhtl-host';
    (document.body || document.documentElement).appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });

    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS_TEXT);
      shadow.adoptedStyleSheets = [sheet];
    } catch (e) {
      const style = document.createElement('style');
      style.textContent = CSS_TEXT;
      shadow.appendChild(style);
    }

    const holder = document.createElement('div');
    holder.innerHTML = HTML_TEXT;
    while (holder.firstChild) shadow.appendChild(holder.firstChild);

    els = {
      host,
      shadow,
      launch: shadow.getElementById('launch'),
      panel: shadow.getElementById('panel'),
      close: shadow.getElementById('close'),
      author: shadow.getElementById('author'),
      depth: shadow.getElementById('depth'),
      fetchBtn: shadow.getElementById('fetchBtn'),
      progress: shadow.getElementById('progress'),
      q: shadow.getElementById('q'),
      from: shadow.getElementById('from'),
      to: shadow.getElementById('to'),
      clearDate: shadow.getElementById('clearDate'),
      chips: shadow.getElementById('chips'),
      stat: shadow.getElementById('stat'),
      sortBtn: shadow.getElementById('sortBtn'),
      list: shadow.getElementById('list'),
      foot: shadow.querySelector('.foot'),
    };

    els.launch.addEventListener('click', openPanel);
    els.close.addEventListener('click', closePanel);
    els.fetchBtn.addEventListener('click', () => {
      if (state.fetching) stopFetch();
      else startFetch();
    });

    els.q.addEventListener('input', () => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => {
        state.filter.q = els.q.value || '';
        state.renderLimit = RENDER_STEP;
        renderList();
      }, 180);
    });

    const onDateChange = () => {
      const from = els.from.value || '';
      const to = els.to.value || '';
      if (from && to && from > to) {
        // 起止日期颠倒时自动交换，避免误操作
        els.from.value = to;
        els.to.value = from;
        state.filter.from = to;
        state.filter.to = from;
      } else {
        state.filter.from = from;
        state.filter.to = to;
      }
      state.renderLimit = RENDER_STEP;
      renderList();
    };
    els.from.addEventListener('change', onDateChange);
    els.to.addEventListener('change', onDateChange);

    els.clearDate.addEventListener('click', () => {
      els.from.value = '';
      els.to.value = '';
      state.filter.from = '';
      state.filter.to = '';
      state.renderLimit = RENDER_STEP;
      renderList();
    });

    els.sortBtn.addEventListener('click', () => {
      state.filter.asc = !state.filter.asc;
      renderList();
    });

    els.foot.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-exp]') : null;
      if (!btn) return;
      exportData(btn.dataset.exp);
    });

    updateControls();
    renderStatus();
    renderChips();
    renderList();
  }

  function openPanel() {
    if (!els) buildUI();
    state.panelOpen = true;
    els.panel.classList.remove('hidden');
    els.launch.classList.add('hidden');
    updateControls();
    renderChips();
    renderList();
    renderStatus();
    if (state.token) loadAuthorInfo(false);
  }

  function closePanel() {
    if (!els) return;
    state.panelOpen = false;
    els.panel.classList.add('hidden');
    els.launch.classList.remove('hidden');
  }

  /* ------------------------------ 页面切换（SPA）处理 ------------------------------ */

  function resetForNewToken() {
    state.gen++;
    state.fetching = false;
    state.stopFlag = true;
    state.name = '';
    state.headline = '';
    state.authorLoadedFor = null;
    state.byType = { answer: [], pin: [], article: [] };
    state.items = [];
    state.totals = { answer: null, pin: null, article: null };
    state.status = '';
    state.error = '';
    state.filter = { type: 'all', q: '', from: '', to: '', asc: false };
    state.renderLimit = RENDER_STEP;

    if (els) {
      els.q.value = '';
      els.from.value = '';
      els.to.value = '';
      updateControls();
      renderStatus();
      renderChips();
      renderList();
    }
    if (state.panelOpen && state.token) loadAuthorInfo(false);
  }

  function checkNavigation() {
    const token = getTokenFromLocation();
    if (!token) return;
    if (token !== state.token) {
      state.token = token;
      resetForNewToken();
    }
  }

  /* ------------------------------ 初始化 ------------------------------ */

  function init() {
    try {
      buildUI();
    } catch (e) {
      return;
    }
    checkNavigation();
    setInterval(checkNavigation, 800);
    window.addEventListener('popstate', checkNavigation);
    window.addEventListener('hashchange', checkNavigation);

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ZHTL_OPEN_PANEL') {
          checkNavigation();
          openPanel();
          sendResponse({ ok: true });
          return;
        }
        if (msg.type === 'ZHTL_STATUS') {
          sendResponse({
            ok: true,
            token: state.token,
            count: state.items.length,
            open: state.panelOpen,
            fetching: state.fetching,
          });
        }
      });
    }
  }

  if (document.body) {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
