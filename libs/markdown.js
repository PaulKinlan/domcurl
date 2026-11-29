/**
 * Copyright 2017 Google Inc. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Self-contained DOM-to-Markdown serializer suitable for execution inside
 * `page.evaluate(domToMarkdown)` as well as unit testing in Node with a
 * DOM-like node tree.
 *
 * @param {Object} [rootElement] Optional root node to convert.
 * @param {Function} [getStyle] Optional style resolver function.
 * @return {string} Clean, readable Markdown string.
 */
function domToMarkdown(rootElement, getStyle) {
  const browserDoc = typeof globalThis !== 'undefined' ? globalThis.document : undefined;
  const browserWin = typeof globalThis !== 'undefined' ? globalThis.window : undefined;
  const doc = rootElement && rootElement.ownerDocument ?
    rootElement.ownerDocument :
    (browserDoc || null);
  const root = rootElement || (doc ? (doc.body || doc.documentElement) : null);
  if (!root) {
    return '';
  }

  const computeStyle = getStyle ||
    (browserWin && typeof browserWin.getComputedStyle === 'function' ?
      browserWin.getComputedStyle.bind(browserWin) :
      null);

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'META', 'LINK', 'TITLE'
  ]);
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'DL', 'DT', 'DD',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'HEADER', 'HGROUP',
    'MAIN', 'NAV', 'P', 'SECTION', 'TABLE'
  ]);

  const getAttr = (el, name) => {
    if (!el || typeof el.getAttribute !== 'function') {
      return '';
    }
    const val = el.getAttribute(name);
    return val == null ? '' : String(val);
  };

  const isHidden = (el) => {
    if (!el) {
      return false;
    }
    if (el.hidden === true ||
      (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden'))) {
      return true;
    }
    if (getAttr(el, 'aria-hidden').toLowerCase() === 'true') {
      return true;
    }
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) {
      return true;
    }
    if (computeStyle) {
      try {
        const computed = computeStyle(el);
        if (computed && (computed.display === 'none' || computed.visibility === 'hidden')) {
          return true;
        }
      } catch (err) {
        // Ignore nodes that cannot be resolved by getComputedStyle.
      }
    }
    return false;
  };

  const cleanInline = (text) => text.replace(/[ \t]*\n[ \t]*/g, ' ').replace(/\s+/g, ' ').trim();

  const wrapInline = (text, marker) => {
    const trimmed = text.trim();
    if (!trimmed) {
      return '';
    }
    const leading = /^\s/.test(text) ? ' ' : '';
    const trailing = /\s$/.test(text) ? ' ' : '';
    return `${leading}${marker}${trimmed}${marker}${trailing}`;
  };

  const formatInlineCode = (raw) => {
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) {
      return '';
    }
    const matches = text.match(/`+/g) || [];
    let maxRun = 0;
    for (const run of matches) {
      if (run.length > maxRun) {
        maxRun = run.length;
      }
    }
    const fence = '`'.repeat(maxRun + 1);
    const needsPad = text.startsWith('`') || text.endsWith('`');
    const pad = needsPad ? ' ' : '';
    return `${fence}${pad}${text}${pad}${fence}`;
  };

  const extractPreText = (node) => {
    if (!node) {
      return '';
    }
    if (node.nodeType === 3) {
      return node.nodeValue != null ? node.nodeValue : (node.textContent || '');
    }
    if (node.nodeType !== 1) {
      return '';
    }
    const tag = (node.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag) || isHidden(node)) {
      return '';
    }
    if (tag === 'BR') {
      return '\n';
    }
    let out = '';
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      out += extractPreText(children[i]);
    }
    return out;
  };

  const detectCodeLanguage = (preEl) => {
    const candidates = [preEl];
    const children = preEl.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      if (children[i].nodeType === 1 &&
        (children[i].tagName || '').toUpperCase() === 'CODE') {
        candidates.unshift(children[i]);
        break;
      }
    }
    for (const el of candidates) {
      const cls = el.className && typeof el.className === 'string' ?
        el.className :
        getAttr(el, 'class');
      const match = cls.match(/(?:^|\s)(?:language|lang)-([A-Za-z0-9_+-]+)/);
      if (match) {
        return match[1];
      }
    }
    return '';
  };

  const formatPreBlock = (preEl) => {
    const raw = extractPreText(preEl).replace(/\r\n?/g, '\n');
    const body = raw.replace(/^\n+|\n+$/g, '');
    if (!body) {
      return '';
    }
    const matches = body.match(/`{3,}/g) || [];
    let maxRun = 2;
    for (const run of matches) {
      if (run.length > maxRun) {
        maxRun = run.length;
      }
    }
    const fence = '`'.repeat(maxRun + 1);
    const lang = detectCodeLanguage(preEl);
    return `\n\n${fence}${lang}\n${body}\n${fence}\n\n`;
  };

  const renderChildren = (el, ctx) => {
    const children = el.childNodes || [];
    let out = '';
    for (let i = 0; i < children.length; i++) {
      out += renderNode(children[i], ctx);
    }
    return out;
  };

  const renderList = (listEl, ctx) => {
    const tag = (listEl.tagName || '').toUpperCase();
    const isOrdered = tag === 'OL';
    const startAttr = parseInt(getAttr(listEl, 'start'), 10);
    let index = Number.isFinite(startAttr) ? startAttr : 1;
    const indent = '  '.repeat(ctx.listDepth);
    const items = [];
    const children = listEl.childNodes || [];

    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.nodeType !== 1) {
        continue;
      }
      const childTag = (child.tagName || '').toUpperCase();
      if (childTag !== 'LI' || isHidden(child)) {
        continue;
      }
      const marker = isOrdered ? `${index++}.` : '-';
      const childCtx = {listDepth: ctx.listDepth + 1, inPre: false};
      const rawBody = renderChildren(child, childCtx);
      const lines = rawBody.replace(/\n{3,}/g, '\n\n').trim().split('\n');
      if (lines.length === 0 || (lines.length === 1 && !lines[0].trim())) {
        continue;
      }
      const formattedLines = lines.map((line, lineIdx) => {
        if (lineIdx === 0) {
          return `${indent}${marker} ${line.trim()}`;
        }
        if (/^\s*(?:[-*]|\d+\.)\s/.test(line)) {
          return line;
        }
        const trimmed = line.trim();
        return trimmed ? `${indent}  ${trimmed}` : '';
      });
      items.push(formattedLines.filter((l, idx, arr) => {
        return l !== '' || (idx > 0 && idx < arr.length - 1);
      }).join('\n'));
    }

    if (items.length === 0) {
      return '';
    }
    const joined = items.join('\n');
    return ctx.listDepth === 0 ? `\n\n${joined}\n\n` : `\n${joined}`;
  };

  const collectTableRows = (tableEl) => {
    const rows = [];
    const visit = (el) => {
      const children = el.childNodes || [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.nodeType !== 1 || isHidden(child)) {
          continue;
        }
        const tag = (child.tagName || '').toUpperCase();
        if (tag === 'TR') {
          rows.push(child);
        } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
          visit(child);
        }
      }
    };
    visit(tableEl);
    return rows;
  };

  const renderTable = (tableEl, ctx) => {
    const rowEls = collectTableRows(tableEl);
    const tableRows = [];
    for (const tr of rowEls) {
      const cells = [];
      const children = tr.childNodes || [];
      for (let i = 0; i < children.length; i++) {
        const cell = children[i];
        if (cell.nodeType !== 1 || isHidden(cell)) {
          continue;
        }
        const cellTag = (cell.tagName || '').toUpperCase();
        if (cellTag === 'TH' || cellTag === 'TD') {
          cells.push(cleanInline(renderChildren(cell, ctx)).replace(/\|/g, '\\|'));
        }
      }
      if (cells.length > 0) {
        tableRows.push(cells);
      }
    }
    if (tableRows.length === 0) {
      return '';
    }
    const colCount = Math.max(...tableRows.map(r => r.length));
    const padRow = (row) => {
      const padded = row.slice();
      while (padded.length < colCount) {
        padded.push('');
      }
      return `| ${padded.join(' | ')} |`;
    };
    const header = padRow(tableRows[0]);
    const separator = `| ${new Array(colCount).fill('---').join(' | ')} |`;
    const body = tableRows.slice(1).map(padRow);
    return `\n\n${[header, separator, ...body].join('\n')}\n\n`;
  };

  const normalizeOutput = (text) => {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    let inFence = false;
    let fenceMarker = '';
    const cleaned = [];
    for (const line of lines) {
      const trimmedLeft = line.trimStart();
      if (!inFence && /^`{3,}/.test(trimmedLeft)) {
        inFence = true;
        fenceMarker = trimmedLeft.match(/^(`{3,})/)[1];
        cleaned.push(line.trimEnd());
        continue;
      }
      if (inFence) {
        cleaned.push(line);
        if (trimmedLeft.startsWith(fenceMarker) &&
          trimmedLeft.slice(fenceMarker.length).trim() === '') {
          inFence = false;
          fenceMarker = '';
        }
        continue;
      }
      cleaned.push(line.replace(/[ \t]+$/g, ''));
    }
    return cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  };

  function renderNode(node, ctx) {
    if (!node) {
      return '';
    }
    if (node.nodeType === 3) {
      const text = node.nodeValue != null ? node.nodeValue : (node.textContent || '');
      return ctx.inPre ? text : text.replace(/\s+/g, ' ');
    }
    if (node.nodeType !== 1) {
      return '';
    }

    const tag = (node.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag) || isHidden(node)) {
      return '';
    }

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      const text = cleanInline(renderChildren(node, ctx));
      return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
    }

    switch (tag) {
      case 'BR':
        return '\n';
      case 'HR':
        return '\n\n---\n\n';
      case 'IMG': {
        const rawSrc = getAttr(node, 'src');
        const src = node.currentSrc || node.src || rawSrc || '';
        if (!src) {
          return '';
        }
        const alt = getAttr(node, 'alt').replace(/[\r\n]+/g, ' ').trim();
        return `![${alt}](${src})`;
      }
      case 'A': {
        const rawHref = getAttr(node, 'href');
        const resolvedHref = rawHref.startsWith('#') ?
          rawHref :
          (node.href || rawHref);
        const label = renderChildren(node, ctx).replace(/\s*\n\s*/g, ' ').trim();
        if (!label) {
          return '';
        }
        if (!resolvedHref || /^\s*javascript:/i.test(rawHref || resolvedHref)) {
          return label;
        }
        return `[${label}](${resolvedHref})`;
      }
      case 'PRE':
        return formatPreBlock(node);
      case 'CODE':
        return ctx.inPre ?
          renderChildren(node, ctx) :
          formatInlineCode(node.textContent || '');
      case 'STRONG':
      case 'B':
        return wrapInline(renderChildren(node, ctx), '**');
      case 'EM':
      case 'I':
        return wrapInline(renderChildren(node, ctx), '*');
      case 'DEL':
      case 'S':
        return wrapInline(renderChildren(node, ctx), '~~');
      case 'BLOCKQUOTE': {
        const inner = normalizeOutput(renderChildren(node, ctx));
        if (!inner) {
          return '';
        }
        const quoted = inner.split('\n').map(l => (l ? `> ${l}` : '>')).join('\n');
        return `\n\n${quoted}\n\n`;
      }
      case 'UL':
      case 'OL':
        return renderList(node, ctx);
      case 'TABLE':
        return renderTable(node, ctx);
      case 'P': {
        const inner = normalizeOutput(renderChildren(node, ctx));
        return inner ? `\n\n${inner}\n\n` : '';
      }
      default: {
        const inner = renderChildren(node, ctx);
        if (BLOCK_TAGS.has(tag)) {
          return inner.trim() ? `\n${inner.replace(/^[ \t]+|[ \t]+$/gm, '')}\n` : '';
        }
        return inner;
      }
    }
  }

  return normalizeOutput(renderNode(root, {listDepth: 0, inPre: false}));
}

module.exports = {
  domToMarkdown
};
