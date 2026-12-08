// SyncingBoard Figma Companion Plugin - Background script
// One package runs in both Figma (design companion) and FigJam (target mirror).
// Branch on figma.editorType so the design-file companion logic never runs in FigJam.
const EDITOR_TYPE = typeof figma.editorType === 'string' ? figma.editorType : 'figma';

// FigJam editor: give the mirror a tall plugin window so its cards + footer
// fit without scrollbars. The Figma design sidebar keeps its default height.
// Must run AFTER figma.showUI — resizing before the UI exists is a no-op.
const IS_FIGJAM = EDITOR_TYPE !== 'figma';

figma.showUI(__html__, {
  width: 320,
  height: 700,
  themeColors: true,
});

if (IS_FIGJAM) {
  try {
    figma.ui.resize(390, 880);
  } catch (e) {}
}

let globalFileKey = 'unknown';
let previewHost = '';

// Announce which editor this plugin runs in so the UI can render the right mode.
figma.ui.postMessage({ action: 'editor-type', editorType: EDITOR_TYPE });

// FigJam target: snapshot the currently tracked rectangles so the hosted
// mirror UI can render the sync list on open.
if (IS_FIGJAM) {
  try {
    figma.ui.postMessage({ action: 'figjam-state', tracked: figjamTrackedSummary() });
  } catch (e) {}
}

// Pre-load saved fileKey from storage in the background
try {
  figma.clientStorage.getAsync('syncingboard_file_key').then((val) => {
    if (val) globalFileKey = val;
  }).catch(() => {});
} catch (e) {}
// Pre-load saved preview host override (optional testing/self-host target)
try {
  figma.clientStorage.getAsync('syncingboard_preview_host').then((val) => {
    if (typeof val === 'string') previewHost = val;
  }).catch(() => {});
} catch (e) {}

// Normalize a preview host: trim, strip trailing slashes, keep the scheme.
// Bare hostnames default to https://. Invalid input returns '' (use default).
function normalizeHost(raw) {
  if (typeof raw !== 'string') return '';
  let host = raw.trim().replace(/\/+$/, '');
  if (!host) return '';
  let scheme = 'https://';
  const match = host.match(/^(https?:\/\/)/i);
  if (match) {
    scheme = match[1].toLowerCase();
    host = host.slice(match[1].length);
  }
  if (!/^[a-zA-Z0-9.-]+(:[0-9]{1,5})?$/.test(host)) return '';
  return scheme + host;
}

// Resolve the current file key: figma.fileKey > document metadata > clientStorage > memory
// FigJam files have no design fileKey, so a FigJam instance resolves to '' (target side).
function resolveFileKey() {
  if (IS_FIGJAM) return '';
  let docFileKey;
  try {
    docFileKey = figma.root.getPluginData('syncingboard_file_key');
  } catch (e) {
    // No plugin ID in manifest
  }
  return figma.fileKey || docFileKey || globalFileKey || 'unknown';
}

// ---- FigJam target mirror (editorType === 'figjam') -------------------------
// The FigJam board is a destination. These helpers create a tracked Rectangle
// with an IMAGE fill and update it in place (imageHash swap), deduplicated by
// fileKey|nodeId. They mirror the FigJam client logic (src/app/figjam-mirror/useFigJamPlugin.ts).
const SB_META_KEY = 'syncingboard';

function figjamKey(fileKey, nodeId) {
  return `${fileKey}|${nodeId}`;
}

function figjamAllTracked() {
  try {
    return figma.currentPage.findAll(function (n) {
      try {
        return typeof n.getPluginData === 'function' && !!n.getPluginData(SB_META_KEY);
      } catch (e) {
        return false;
      }
    });
  } catch (e) {
    return [];
  }
}

function figjamFindByKey(fileKey, nodeId) {
  return figjamFindAllByKey(fileKey, nodeId)[0] || null;
}

// Duplicates of a rect share the pluginData key but are separate nodes;
// syncing must update ALL of them in place (the mirror counts them as one
// frame, and copies stay in sync like Miro's in-place updates).
function figjamFindAllByKey(fileKey, nodeId) {
  try {
    return figjamAllTracked().filter(function (n) {
      try {
        const meta = JSON.parse(n.getPluginData(SB_META_KEY) || '{}');
        return meta.fileKey === fileKey && meta.nodeId === nodeId;
      } catch (e) {
        return false;
      }
    });
  } catch (e) {
    return [];
  }
}

function figjamMeta(node) {
  try {
    return JSON.parse(node.getPluginData(SB_META_KEY) || '{}');
  } catch (e) {
    return {};
  }
}

function figjamTrackedSummary() {
  return figjamAllTracked().map(function (n) {
    const meta = figjamMeta(n);
    return {
      id: n.id,
      key: meta.key || figjamKey(meta.fileKey || '', meta.nodeId || ''),
      fileKey: meta.fileKey || '',
      nodeId: meta.nodeId || '',
      name: meta.name || n.name || '',
      format: meta.format || 'png',
      scale: meta.scale || 1,
      platform: meta.platform || 'figma',
    };
  });
}

// Place (create or in-place update) a rendered figure as an image Rectangle.

// True when a node really accepted the given image fill. Fill writes on
// locked instances/components are silently ignored — the caller then swaps
// the node object instead of leaving the old artwork overlapping the new.
function fillImageMatches(node, newFill) {
  try {
    const f = node.fills && node.fills[0];
    return !!f && f.type === 'IMAGE' && f.imageHash === newFill.imageHash;
  } catch (e) {
    return false;
  }
}
// Figma re-literally removes the node, its children get REPARENTED to the
// removed node's parent — a component/instance swap would leave old artwork
// floating over the new position (the "old content overlapping the synced
// image" report). Delete the subtree children-first, then the node.
function removeNodeAndChildren(node) {
  if (!node || typeof node.removed === 'undefined' || node.removed) return;
  // Instances are atomic: their internals are not re-parentable — removing
  // the instance itself removes its content (no child traversal needed).
  if (node.type === 'INSTANCE') {
    try {
      node.remove();
    } catch (e) {}
    return;
  }
  const children = node.children || [];
  for (let i = children.length - 1; i >= 0; i--) removeNodeAndChildren(children[i]);
  try {
    node.remove();
  } catch (e) {}
}
function swapTargetParent(node) {
  try {
    return node.parent && typeof node.removed !== 'undefined' && !node.removed ? node.parent : null;
  } catch (e) {
    return null;
  }
}
// A node that still carries artwork UNDER its own image surface: a
// component/instance (its children are component internals and stay
// visible once an instance fill override is written) or any node with
// children. Replacing such a node in-place leaves the inner content on
// top — so these always get the FULL node swap instead of a fill rewrite.
function nodeLooksLikeArtwork(node) {
  if (!node) return false;
  if (node.type === 'COMPONENT' || node.type === 'INSTANCE') return true;
  try {
    return !!(node.children && node.children.length > 0);
  } catch (e) {
    return false;
  }
}

async function figjamPlace(payload) {
  // Whole-body try/catch: FigJam runs this inside the editor and any
  // synchronous throw (node lookup, createRectangle, appendChild...) would
  // otherwise silence the result entirely and leave the mirror waiting on
  // its watchdog. Always answer with a result.
  try {
    if (!payload || typeof payload.dataUrl !== 'string') {
      return { ok: false, error: 'missing dataUrl' };
    }
    const fileKey = String(payload.fileKey || '');
    const nodeId = String(payload.nodeId || '');
    if (!fileKey || !nodeId) {
      return { ok: false, error: 'missing fileKey/nodeId' };
    }
    const cleanName = (payload.name && payload.name !== 'Loading...' && payload.name !== 'Pasted Screen')
      ? String(payload.name).trim()
      : '';
    const layerName = cleanName || (nodeId ? `Frame ${nodeId}` : 'Frame');

    // IMPORT NEW: Import's "Place on Canvas" must ALWAYS create a fresh
    // rect — it must never rewrite an existing copy of the same frame key
    // (that made a second placement silently overwrite the first).
    const placeNew = payload.placeNew === true;
    const existingAll = placeNew ? [] : figjamFindAllByKey(fileKey, nodeId);
    // Replace mode (Import → Replace Selected): forceNodeIds targets the
    // SELECTED nodes directly — mirrors AND foreign nodes (images placed by
    // hand or other plugins). Their plugin data is rewritten to the new key.
    let targetNodes = null;
    if (Array.isArray(payload.forceNodeIds) && payload.forceNodeIds.length > 0) {
      const resolved = await Promise.all(
        payload.forceNodeIds.map(async function (id) {
          try {
            const node =
              typeof figma.getNodeByIdAsync === 'function'
                ? await figma.getNodeByIdAsync(String(id))
                : figma.getNodeById(String(id));
            return node && typeof node.fills !== 'undefined' ? node : null;
          } catch {
            return null;
          }
        })
      );
      targetNodes = resolved.filter(Boolean);
    }
    if (!targetNodes || targetNodes.length === 0) {
      // Selection-driven default: update ONLY the instances the caller names.
      // Sync tab sends the selected nodeIds; "update all copies" (allCopies)
      // opts into every instance of the key.
      targetNodes =
        payload.allCopies
          ? existingAll
          : (Array.isArray(payload.nodeIds) && payload.nodeIds.length > 0
              ? existingAll.filter((n) => payload.nodeIds.includes(n.id))
              : existingAll);
    }
    // "Keep canvas size": never resize, the FILL crop stays by design.
    const keepSize = payload.preserveSize === true;
    let image;
    try {
      image = await figma.createImageAsync(payload.dataUrl);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `createImageAsync failed (${detail})` };
    }

    // Recover the PNG's own pixel size from the data-URL. The exported PNG
    // is already scaled by the render request (design size x scale), so the
    // rect gets exactly those pixels: scale=2 visibly doubles the canvas
    // object while staying crisp. SVG has no pixels — parse its width/height
    // attributes (design size) and multiply by scale for the same intent.
    const isSvg = String(payload.format || 'png').toLowerCase() === 'svg';
    const scale = Number.isFinite(payload.scale) && payload.scale > 0 ? payload.scale : 1;
    let targetW = null;
    let targetH = null;
    if (isSvg) {
      const svg = svgDimensions(payload.dataUrl);
      if (svg) {
        targetW = Math.max(1, Math.round(svg.width * scale));
        targetH = Math.max(1, Math.round(svg.height * scale));
      }
    } else {
      const png = pngDimensions(payload.dataUrl);
      if (png) {
        targetW = Math.max(1, Math.round(png.width));
        targetH = Math.max(1, Math.round(png.height));
      }
    }

  if (targetNodes.length > 0) {
    // In-place update: only the requested instances are resized + re-filled.
    const resultNodes = [];
    for (const existing of targetNodes) {
      // Keep the user's crop position: carry the previous FILL transform over
      // so re-syncing does not reset the image inside the rectangle.
      let prevTransform;
      try {
        const prevFill = existing.fills && existing.fills[0];
        if (prevFill && prevFill.type === 'IMAGE') prevTransform = prevFill.imageTransform;
      } catch (e) {}
      const gx0 = existing.x;
      const gy0 = existing.y;
      const gw0 = existing.width;
      const gh0 = existing.height;
      const prevName = existing.name;
      if (!keepSize && targetW && targetH) existing.resize(targetW, targetH);
      const newFill = { type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' };
      if (prevTransform) newFill.imageTransform = prevTransform;
      existing.fills = [newFill];
      // Components/instances/nodes-with-children can never be replaced in
      // place — their internals remain visible (the reported overlap).
      const artSwap = nodeLooksLikeArtwork(existing);
      if (!artSwap && fillImageMatches(existing, newFill)) {
        if (cleanName) {
          try {
            existing.name = cleanName;
          } catch (e) {}
        }
        try {
          existing.setPluginData(SB_META_KEY, JSON.stringify({
            fileKey: fileKey, nodeId: nodeId, key: figjamKey(fileKey, nodeId),
            imageHash: image.hash, name: cleanName || figjamMeta(existing).name || '',
            format: payload.format || 'png',
            scale: payload.scale || 1,
            platform: payload.platform || 'figma',
          }));
        } catch (e) {}
        resultNodes.push(existing);
        continue;
      }
      // Cannot edit this node's fills (locked component / other plugin
      // artwork): physically replace the node at its own position.
      const swapParent = swapTargetParent(existing);
      removeNodeAndChildren(existing);
      const body = figma.createRectangle();
      body.name = cleanName || prevName || layerName;
      const swapW = keepSize ? gw0 : (targetW || gw0);
      const swapH = keepSize ? gh0 : (targetH || gh0);
      body.resize(Math.max(1, swapW), Math.max(1, swapH));
      body.x = gx0;
      body.y = gy0;
      body.fills = [newFill];
      try {
        body.setPluginData(SB_META_KEY, JSON.stringify({
          fileKey: fileKey, nodeId: nodeId, key: figjamKey(fileKey, nodeId),
          imageHash: image.hash, name: cleanName || prevName || '',
          format: payload.format || 'png',
          scale: payload.scale || 1,
          platform: payload.platform || 'figma',
        }));
      } catch (e) {}
      (swapParent || figma.currentPage).appendChild(body);
      resultNodes.push(body);
    }
    figma.currentPage.selection = resultNodes;
    return { ok: true, nodeId: resultNodes[0].id, key: figjamKey(fileKey, nodeId), name: payload.name || '', created: false, updated: resultNodes.length, swap: true };
  }

  const rect = figma.createRectangle();
  rect.name = layerName;
  const W = targetW || (Number.isFinite(payload.width) ? payload.width : 240);
  const H = targetH || (Number.isFinite(payload.height) ? payload.height : 160);
  if (!keepSize) rect.resize(W, H);
  if (figma.viewport && Number.isFinite(figma.viewport.center.x) && Number.isFinite(figma.viewport.center.y)) {
    rect.x = Math.round(figma.viewport.center.x - W / 2);
    rect.y = Math.round(figma.viewport.center.y - H / 2);
  }
  const newFill = { type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' };
  rect.fills = [newFill];
  try {
    rect.setPluginData(SB_META_KEY, JSON.stringify({
      fileKey: fileKey, nodeId: nodeId, key: figjamKey(fileKey, nodeId),
      imageHash: image.hash,
      name: payload.name || '', format: payload.format || 'png', scale: payload.scale || 1,
      platform: payload.platform || 'figma',
    }));
  } catch (e) {}
  figma.currentPage.appendChild(rect);
  figma.currentPage.selection = [rect];
  return { ok: true, nodeId: rect.id, key: figjamKey(fileKey, nodeId), name: payload.name || '', created: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `figjam-place failed (${detail})` };
  }
}

// Return { width, height } from a PNG data-URL (IHDR is always at bytes
// 16-23, big-endian). Falls back to null so callers keep their defaults.
function pngDimensions(dataUrl) {
  try {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const bytes = figma.base64Decode(dataUrl.slice(comma + 1));
    if (bytes.length < 24) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = dv.getUint32(16);
    const height = dv.getUint32(20);
    if (width > 0 && height > 0 && width < 100000 && height < 100000) {
      return { width, height };
    }
  } catch (e) {}
  return null;
}

// Parse dimension info out of an SVG data-URL: width/height attributes
// first, then the viewBox. Returns design-space {width, height} or null.
function svgDimensions(dataUrl) {
  try {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const isB64 = !/^data:image\/svg[^;]*(;charset[^;]*)?;base64,/i.test(dataUrl.slice(0, comma + 1));
    let text;
    if (isB64 || dataUrl.slice(0, comma).indexOf('base64') > -1) {
      const bytes = figma.base64Decode(dataUrl.slice(comma + 1));
      text = String.fromCharCode.apply(null, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    } else {
      text = decodeURIComponent(dataUrl.slice(comma + 1));
    }
    const head = text.slice(0, 4096);
    const num = /\b(width|height)=["']([\d.]+)["']/g;
    const w = /\bwidth=["']([\d.]+)/.exec(head);
    const h = /\bheight=["']([\d.]+)/.exec(head);
    let width = w ? parseFloat(w[1]) : NaN;
    let height = h ? parseFloat(h[1]) : NaN;
    if (!isFinite(width) || !isFinite(height)) {
      const vb = /\bviewBox=["']([-\d.\s]+)["']/.exec(head);
      if (vb && vb[1]) {
        const parts = vb[1].trim().split(/[\s,]+/).map(Number);
        if (parts.length === 4 && parts.every((n) => isFinite(n))) {
          if (!isFinite(width)) width = parts[2];
          if (!isFinite(height)) height = parts[3];
        }
      }
    }
    if (isFinite(width) && isFinite(height) && width > 0 && height > 0 && width < 100000 && height < 100000) {
      return { width, height };
    }
  } catch (e) {}
  return null;
}

// Push the current file key to the UI so it can load the companion iframe
function pushFileKey() {
  figma.ui.postMessage({ action: 'file-key', fileKey: resolveFileKey() });
}

function figjamNodeSummary(n) {
  const meta = figjamMeta(n);
  const summary = {
    id: n.id,
    key: meta.key || figjamKey(meta.fileKey || '', meta.nodeId || ''),
    fileKey: meta.fileKey || '',
    nodeId: meta.nodeId || '',
    name: meta.name || n.name || '',
    format: meta.format || 'png',
    scale: meta.scale || 1,
    platform: meta.platform || 'figma',
  };
  if (meta.platform === 'github') {
    summary.githubUrl = meta.githubUrl || meta.fileKey || '';
    summary.githubBranch = meta.githubBranch || 'main';
    summary.sectionId = meta.sectionId || meta.nodeId || '';
    summary.sectionHeading = meta.sectionHeading || meta.name || '';
    summary.contentHash = meta.contentHash || '';
    summary.etag = meta.etag || '';
    summary.widgetType = meta.widgetType || 'text';
  }
  return summary;
}

// ---- FigJam Docs-as-Code Text Sync (GitHub Markdown) ------------------------
async function figjamApplyTextRanges(textSublayer, characters, ranges, isTextNode) {
  if (!textSublayer) throw new Error('Target node has no editable text layer');

  // Load any existing fonts on the text layer first (required by Figma Plugin API before mutating .characters)
  try {
    if (typeof textSublayer.getRangeAllFontNames === 'function' && textSublayer.characters && textSublayer.characters.length > 0) {
      const existingFonts = textSublayer.getRangeAllFontNames(0, textSublayer.characters.length);
      if (Array.isArray(existingFonts)) {
        await Promise.all(
          existingFonts.map((f) => figma.loadFontAsync(f).catch(() => {}))
        );
      }
    }
  } catch { /* ignore */ }

  // Determine base font family (always reset base style to Regular so headings/bold don't bleed into body text)
  let baseFamily = 'Inter';
  try {
    const fn = textSublayer.fontName;
    if (fn && typeof fn === 'object' && typeof fn.family === 'string') {
      baseFamily = fn.family;
    } else if (typeof textSublayer.getRangeFontName === 'function' && textSublayer.characters && textSublayer.characters.length > 0) {
      const firstFn = textSublayer.getRangeFontName(0, 1);
      if (firstFn && typeof firstFn === 'object' && typeof firstFn.family === 'string') {
        baseFamily = firstFn.family;
      }
    }
  } catch { /* ignore */ }

  // Always load Regular base font first
  try {
    await figma.loadFontAsync({ family: baseFamily, style: 'Regular' });
  } catch {
    baseFamily = 'Inter';
    await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
  }

  // Preload bold/italic variants on a best-effort basis
  const loadedStyles = { regular: true, bold: false, italic: false, boldItalic: false };
  const tryLoad = async (style, key) => {
    try {
      await figma.loadFontAsync({ family: baseFamily, style });
      loadedStyles[key] = true;
    } catch { /* font variant unavailable */ }
  };
  await Promise.all([
    tryLoad('Bold', 'bold'),
    tryLoad('Italic', 'italic'),
    tryLoad('Bold Italic', 'boldItalic'),
  ]);

  const safeChars = typeof characters === 'string' ? characters : '';
  textSublayer.characters = safeChars;

  if (safeChars.length === 0) return;

  // Reset full text range to clean base formatting BEFORE applying styled spans
  // (prevents previous heading/bold/link styles from bleeding across the updated text)
  try {
    textSublayer.setRangeFontName(0, safeChars.length, { family: baseFamily, style: 'Regular' });
  } catch { /* ignore */ }
  if (isTextNode) {
    try {
      if (typeof textSublayer.setRangeFontSize === 'function') {
        textSublayer.setRangeFontSize(0, safeChars.length, 14);
      }
    } catch { /* ignore */ }
  }
  try {
    if (typeof textSublayer.setRangeHyperlink === 'function') {
      textSublayer.setRangeHyperlink(0, safeChars.length, null);
    }
  } catch { /* ignore */ }

  if (!Array.isArray(ranges)) return;

  for (const r of ranges) {
    if (!r || typeof r.start !== 'number' || typeof r.end !== 'number') continue;
    const start = Math.max(0, Math.min(safeChars.length, r.start));
    const end = Math.max(start, Math.min(safeChars.length, r.end));
    if (end <= start) continue;

    try {
      if (r.bold && r.italic && loadedStyles.boldItalic) {
        textSublayer.setRangeFontName(start, end, { family: baseFamily, style: 'Bold Italic' });
      } else if (r.bold && loadedStyles.bold) {
        textSublayer.setRangeFontName(start, end, { family: baseFamily, style: 'Bold' });
      } else if (r.italic && loadedStyles.italic) {
        textSublayer.setRangeFontName(start, end, { family: baseFamily, style: 'Italic' });
      }
    } catch { /* ignore unsupported font style */ }

    if (typeof r.headingLevel === 'number' && r.headingLevel >= 1) {
      const headingSize = r.headingLevel === 1 ? 24 : r.headingLevel === 2 ? 20 : r.headingLevel === 3 ? 17 : 15;
      try {
        if (typeof textSublayer.setRangeFontSize === 'function') {
          textSublayer.setRangeFontSize(start, end, headingSize);
        }
      } catch { /* Sticky/ShapeWithText may restrict font size */ }
    }

    const linkUrl = typeof r.href === 'string' ? r.href : typeof r.linkUrl === 'string' ? r.linkUrl : '';
    if (linkUrl && linkUrl.startsWith('http')) {
      try {
        if (typeof textSublayer.setRangeHyperlink === 'function') {
          textSublayer.setRangeHyperlink(start, end, { type: 'URL', value: linkUrl });
        }
      } catch { /* ignore */ }
    }
  }
}

async function figjamPlaceDoc(payload) {
  try {
    const widgetType = payload && payload.widgetType ? String(payload.widgetType) : 'text';
    const githubUrl = String((payload && payload.githubUrl) || '');
    const githubBranch = String((payload && payload.githubBranch) || 'main');
    const sectionId = String((payload && payload.sectionId) || 'document');
    const sectionHeading = String((payload && payload.sectionHeading) || 'GitHub Doc');
    const characters = String((payload && payload.characters) || '');
    const ranges = Array.isArray(payload && payload.ranges) ? payload.ranges : [];
    const contentHash = String((payload && payload.contentHash) || '');
    const etag = String((payload && payload.etag) || '');
    const offsetX = typeof (payload && payload.offsetX) === 'number' ? payload.offsetX : 0;
    const offsetY = typeof (payload && payload.offsetY) === 'number' ? payload.offsetY : 0;

    let node;
    let textSublayer;
    if (widgetType === 'sticky_note' && typeof figma.createSticky === 'function') {
      node = figma.createSticky();
      textSublayer = node.text;
    } else if (widgetType === 'shape' && typeof figma.createShapeWithText === 'function') {
      node = figma.createShapeWithText();
      node.shapeType = 'ROUNDED_RECTANGLE';
      textSublayer = node.text;
    } else {
      node = figma.createText();
      textSublayer = node;
    }

    const center = (figma.viewport && figma.viewport.center) || { x: 0, y: 0 };
    node.x = Math.round(center.x + offsetX);
    node.y = Math.round(center.y + offsetY);
    if (typeof node.name === 'string') {
      node.name = sectionHeading;
    }

    await figjamApplyTextRanges(textSublayer, characters, ranges, node.type === 'TEXT');

    if (node.type === 'TEXT' && typeof node.resize === 'function') {
      try {
        node.textAutoResize = 'HEIGHT';
        node.resize(480, Math.max(80, node.height));
      } catch { /* ignore */ }
    }

    const meta = {
      fileKey: githubUrl,
      nodeId: sectionId,
      key: figjamKey(githubUrl, sectionId),
      name: sectionHeading,
      platform: 'github',
      githubUrl,
      githubBranch,
      sectionId,
      sectionHeading,
      contentHash,
      etag,
      widgetType,
    };
    node.setPluginData(SB_META_KEY, JSON.stringify(meta));
    figma.currentPage.appendChild(node);
    figma.currentPage.selection = [node];

    const sbSel = figjamSelectionSummary();
    figma.ui.postMessage({ action: 'figjam-selection', tracked: sbSel.tracked, foreign: sbSel.foreign });
    return { ok: true, nodeId: node.id, name: sectionHeading, created: true };
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    return { ok: false, error: `figjam-place-doc failed (${detail})` };
  }
}

async function figjamUpdateDoc(payload) {
  try {
    const nodeIds = Array.isArray(payload && payload.nodeIds)
      ? payload.nodeIds
      : payload && payload.nodeId
        ? [payload.nodeId]
        : [];
    const characters = String((payload && payload.characters) || '');
    const ranges = Array.isArray(payload && payload.ranges) ? payload.ranges : [];
    const sectionId = payload && payload.sectionId ? String(payload.sectionId) : '';
    const sectionHeading = payload && payload.sectionHeading ? String(payload.sectionHeading) : '';
    const contentHash = payload && payload.contentHash ? String(payload.contentHash) : '';
    const etag = payload && payload.etag ? String(payload.etag) : '';

    let updatedCount = 0;
    for (const id of nodeIds) {
      const node =
        typeof figma.getNodeByIdAsync === 'function'
          ? await figma.getNodeByIdAsync(String(id))
          : figma.getNodeById(String(id));
      if (!node) continue;
      const textSublayer = node.type === 'TEXT' ? node : node.text;
      if (!textSublayer) continue;

      await figjamApplyTextRanges(textSublayer, characters, ranges, node.type === 'TEXT');

      const prevMeta = figjamMeta(node);
      const nextSectionId = sectionId || prevMeta.sectionId || prevMeta.nodeId || 'document';
      const nextHeading = sectionHeading || prevMeta.sectionHeading || prevMeta.name || 'GitHub Doc';
      const githubUrl = (payload && payload.githubUrl ? String(payload.githubUrl) : '') || prevMeta.githubUrl || prevMeta.fileKey || '';
      const githubBranch = (payload && payload.githubBranch ? String(payload.githubBranch) : '') || prevMeta.githubBranch || 'main';
      const updatedMeta = Object.assign({}, prevMeta, {
        fileKey: githubUrl,
        nodeId: nextSectionId,
        key: figjamKey(githubUrl, nextSectionId),
        name: nextHeading,
        platform: 'github',
        githubUrl,
        githubBranch,
        sectionId: nextSectionId,
        sectionHeading: nextHeading,
        contentHash: contentHash || prevMeta.contentHash || '',
        etag: etag || prevMeta.etag || '',
      });
      node.setPluginData(SB_META_KEY, JSON.stringify(updatedMeta));
      if (typeof node.name === 'string') {
        node.name = nextHeading;
      }
      updatedCount += 1;
    }

    const sbSel = figjamSelectionSummary();
    figma.ui.postMessage({ action: 'figjam-selection', tracked: sbSel.tracked, foreign: sbSel.foreign });
    return { ok: true, updatedCount, name: sectionHeading };
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    return { ok: false, error: `figjam-update-doc failed (${detail})` };
  }
}

// Selection state sent to the mirror: ONLY the currently selected tracked
// rectangles (the Sync tab + badge are selection-driven, like Miro).
// The summary carries each node's persisted format/scale/platform so the
// mirror cards round-trip the group settings.
// `foreign` lists every OTHER selected node (e.g. images placed by hand or
// other plugins): the Import tab can then REPLACE those too, not only the
// mirrors SyncingBoard placed.
// Replace mode (Import → Replace Selected): the plugin reads the CURRENT
// selection at message time — the mirror never guesses which nodes are
// selected (tracked mirrors AND foreign images behave identically). Every
// selected node is replaced in place and its plugin data switches to the
// new frame key; with no selection it degrades to the placement path.
async function figjamReplace(payload) {
  try {
    if (!payload || typeof payload.dataUrl !== 'string') {
      return { ok: false, error: 'missing dataUrl' };
    }
    const fileKey = String(payload.fileKey || '');
    const nodeId = String(payload.nodeId || '');
    if (!fileKey || !nodeId) {
      return { ok: false, error: 'missing fileKey/nodeId' };
    }
    const targets = (figma.currentPage.selection || []).filter(function (n) {
      return n && typeof n.fills !== 'undefined';
    });
    if (targets.length === 0) {
      // Nothing selected to replace — fall back to plain placement.
      return figjamPlace(payload);
    }
    // Replace rewrites ONLY the nodes currently selected on the canvas.
    const allTargets = targets;
    const keepSize = payload.preserveSize === true;
    let image;
    try {
      image = await figma.createImageAsync(payload.dataUrl);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `createImageAsync failed (${detail})` };
    }
    const isSvg = String(payload.format || 'png').toLowerCase() === 'svg';
    const scale = Number.isFinite(payload.scale) && payload.scale > 0 ? payload.scale : 1;
    let targetW = null;
    let targetH = null;
    if (isSvg) {
      const svg = svgDimensions(payload.dataUrl);
      if (svg) {
        targetW = Math.max(1, Math.round(svg.width * scale));
        targetH = Math.max(1, Math.round(svg.height * scale));
      }
    } else {
      const png = pngDimensions(payload.dataUrl);
      if (png) {
        targetW = Math.max(1, Math.round(png.width));
        targetH = Math.max(1, Math.round(png.height));
      }
    }
    const cleanName = (payload.name && payload.name !== 'Loading...' && payload.name !== 'Pasted Screen')
      ? String(payload.name).trim()
      : '';
    const layerName = cleanName || (nodeId ? `Frame ${nodeId}` : 'Frame');

    const resultNodes = [];
    for (const existing of allTargets) {
      // Keep the user's crop position: carry the previous FILL transform
      // over so replacing does not reset the image inside the rectangle.
      let prevTransform;
      try {
        const prevFill = existing.fills && existing.fills[0];
        if (prevFill && prevFill.type === 'IMAGE') prevTransform = prevFill.imageTransform;
      } catch (e) {}
      const gx0 = existing.x;
      const gy0 = existing.y;
      const gw0 = existing.width;
      const gh0 = existing.height;
      const prevName = existing.name;
      if (!keepSize && targetW && targetH) existing.resize(targetW, targetH);
      const newFill = { type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' };
      if (prevTransform) newFill.imageTransform = prevTransform;
      existing.fills = [newFill];
      // Components/instances/nodes-with-children can never be replaced in
      // place — their inner artwork stays visible (the reported overlap).
      const artSwap = nodeLooksLikeArtwork(existing);
      if (!artSwap && fillImageMatches(existing, newFill)) {
        if (cleanName) {
          try {
            existing.name = cleanName;
          } catch (e) {}
        }
        try {
          existing.setPluginData(
            SB_META_KEY,
            JSON.stringify({
              fileKey: fileKey,
              nodeId: nodeId,
              key: figjamKey(fileKey, nodeId),
              imageHash: image.hash,
              name: cleanName || figjamMeta(existing).name || '',
              format: payload.format || 'png',
              scale: payload.scale || 1,
              platform: payload.platform || 'figma',
            })
          );
        } catch (e) {}
        resultNodes.push(existing);
        continue;
      }
      // Cannot change this node's fill (locked component) — swap it.
      const swapParent = swapTargetParent(existing);
      removeNodeAndChildren(existing);
      const body = figma.createRectangle();
      body.name = cleanName || prevName || layerName;
      const swapW = keepSize ? gw0 : (targetW || gw0);
      const swapH = keepSize ? gh0 : (targetH || gh0);
      body.resize(Math.max(1, swapW), Math.max(1, swapH));
      body.x = gx0;
      body.y = gy0;
      body.fills = [newFill];
      try {
        body.setPluginData(
          SB_META_KEY,
          JSON.stringify({
            fileKey: fileKey,
            nodeId: nodeId,
            key: figjamKey(fileKey, nodeId),
            imageHash: image.hash,
            name: cleanName || prevName || '',
            format: payload.format || 'png',
            scale: payload.scale || 1,
            platform: payload.platform || 'figma',
          })
        );
      } catch (e) {}
      (swapParent || figma.currentPage).appendChild(body);
      resultNodes.push(body);
    }
    figma.currentPage.selection = resultNodes;
    return {
      ok: true,
      nodeId: resultNodes[0].id,
      key: figjamKey(fileKey, nodeId),
      created: false,
      updated: resultNodes.length,
      swap: true,
      name: payload.name || '',
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `figjam-replace failed (${detail})` };
  }
}

function figjamSelectionSummary() {
  const selection = figma.currentPage.selection || [];
  const tracked = [];
  const foreign = [];
  for (const n of selection) {
    if (!n) continue;
    let isTracked = false;
    try {
      isTracked = typeof n.getPluginData === 'function' && !!n.getPluginData(SB_META_KEY);
    } catch (e) {}
    if (isTracked) {
      tracked.push(figjamNodeSummary(n));
    } else {
      foreign.push({ id: n.id, name: n.name || '' });
    }
  }
  return { tracked, foreign };
}

// Serialize current Figma selection with descendant deduplication + absoluteBoundingBox
// so SyncingBridge batch imports preserve exact relative frame layout in Miro while
// staying 100% backward-compatible with single-item consumers (top-level id/name/fileKey).
function serializeFigmaSelection(selection) {
  if (!selection || selection.length === 0) return null;
  const selectedIds = new Set(selection.map((n) => n.id));
  const topLevel = selection.filter((node) => {
    let cur = node.parent;
    while (cur) {
      if (selectedIds.has(cur.id)) return false;
      cur = cur.parent;
    }
    return true;
  });
  const nodes = topLevel.length > 0 ? topLevel : [selection[0]];
  const fileKey = resolveFileKey();
  const items = nodes.map((n) => {
    const box = n.absoluteBoundingBox || null;
    return {
      id: n.id,
      name: n.name,
      fileKey,
      x: box && typeof box.x === 'number' ? box.x : (typeof n.x === 'number' ? n.x : undefined),
      y: box && typeof box.y === 'number' ? box.y : (typeof n.y === 'number' ? n.y : undefined),
      width: box && typeof box.width === 'number' ? box.width : (typeof n.width === 'number' ? n.width : undefined),
      height: box && typeof box.height === 'number' ? box.height : (typeof n.height === 'number' ? n.height : undefined),
    };
  });
  return {
    id: items[0].id,
    name: items[0].name,
    fileKey,
    items,
  };
}

// Listen to selection changes on the active page: the mirror's Sync tab is
// SELECTION-DRIVEN (like Miro) — the badge counts selected tracked mirrors
// and cards show only the selected ones.
figma.on('selectionchange', () => {
  const sbSel = figjamSelectionSummary();
  figma.ui.postMessage({ action: 'figjam-selection', tracked: sbSel.tracked, foreign: sbSel.foreign });
  // M3 relay-pull: in the Figma design editor, also stream the current
  // selection to the companion UI so it can publish it to the pairing
  // channel (the FigJam mirror / Miro sidebar fills its Import card live).
  if (EDITOR_TYPE === 'figma') {
    const serialized = serializeFigmaSelection(figma.currentPage.selection);
    figma.ui.postMessage({
      action: 'selection-changed-locally',
      data: serialized,
    });
  }
});

// Message listener from UI
figma.ui.onmessage = async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.action === 'ui-ready') {
    // Refresh saved fileKey from storage to keep the cache hot, then reply
    // so the UI can load the iframe with the resolved file key.
    try {
      const saved = await figma.clientStorage.getAsync('syncingboard_file_key');
      if (saved) globalFileKey = saved;
    } catch (e) {}
    pushFileKey();
    return;
  }

  if (msg.action === 'get-host-config') {
    figma.ui.postMessage({ action: 'host-config', previewHost });
    return;
  }

  if (msg.action === 'set-preview-host') {
    // Empty host = cleared (production default); invalid = ignored.
    const host = normalizeHost(msg.host);
    previewHost = host;
    try {
      if (host) {
        await figma.clientStorage.setAsync('syncingboard_preview_host', host);
      } else {
        await figma.clientStorage.deleteAsync('syncingboard_preview_host');
      }
    } catch (e) {}
    figma.ui.postMessage({ action: 'host-config', previewHost });
    return;
  }

  if (msg.action === 'link-file') {
    if (typeof msg.fileKey !== 'string') return;
    try {
      figma.root.setPluginData('syncingboard_file_key', msg.fileKey);
    } catch (e) {
      // No plugin ID in manifest - fall back to clientStorage
      await figma.clientStorage.setAsync('syncingboard_file_key', msg.fileKey);
    }
    globalFileKey = msg.fileKey;
    // Reload the iframe with the newly linked file key
    pushFileKey();
    return;
  }

  if (msg.action === 'figjam-place') {
    // Destination: place (create or in-place update) a rendered figure.
    const result = await figjamPlace(msg.payload);
    figma.ui.postMessage({
      action: 'figjam-place-result',
      requestId: msg.requestId,
      ...result,
    });
    return;
  }

  if (msg.action === 'figjam-replace') {
    // Replace: rewrite the CURRENT selection in place (plugin-side).
    const result = await figjamReplace(msg.payload);
    figma.ui.postMessage({
      action: 'figjam-place-result',
      requestId: msg.requestId,
      ...result,
    });
    return;
  }

  if (msg.action === 'figjam-deselect') {
    const idsToDeselect = Array.isArray(msg.nodeIds) ? msg.nodeIds : [];
    const current = figma.currentPage.selection || [];
    figma.currentPage.selection = current.filter(function (n) {
      return idsToDeselect.indexOf(n.id) === -1;
    });
    return;
  }

  if (msg.action === 'get-selection-state') {
    const sbSel = figjamSelectionSummary();
  figma.ui.postMessage({ action: 'figjam-selection', tracked: sbSel.tracked, foreign: sbSel.foreign });
    return;
  }

  // Persist per-instance render settings (format/scale) from the mirror's
  // Sync tab group controls; propagate extends to sibling copies of the key.
  if (msg.action === 'figjam-set-meta') {
    const ids = Array.isArray(msg.nodeIds) ? msg.nodeIds : [];
    const next = {};
    if (typeof msg.format === 'string') next.format = msg.format;
    if (Number.isFinite(msg.scale) && msg.scale > 0) next.scale = msg.scale;
    if (typeof msg.platform === 'string') next.platform = msg.platform;
    if (typeof msg.sectionId === 'string') {
      next.sectionId = msg.sectionId;
      next.nodeId = msg.sectionId;
      next.etag = '';
    }
    if (typeof msg.sectionHeading === 'string') {
      next.sectionHeading = msg.sectionHeading;
      next.name = msg.sectionHeading;
    }
    if (typeof msg.githubUrl === 'string') {
      next.githubUrl = msg.githubUrl;
      next.fileKey = msg.githubUrl;
      next.etag = '';
    }
    if (typeof msg.githubBranch === 'string') {
      next.githubBranch = msg.githubBranch;
      next.etag = '';
    }
    try {
      figjamAllTracked()
        .filter(function (n) {
          if (ids.includes(n.id)) return true;
          if (msg.propagate) {
            const meta = figjamMeta(n);
            return ids.some(function (id) {
              const node = figjamAllTracked().find(function (m) { return m.id === id; });
              if (!node) return false;
              const m = figjamMeta(node);
              return meta.fileKey === m.fileKey && meta.nodeId === m.nodeId;
            });
          }
          return false;
        })
        .forEach(function (n) {
          const meta = figjamMeta(n);
          const nextFileKey = next.fileKey || meta.fileKey || '';
          const nextNodeId = next.nodeId || meta.nodeId || '';
          const updated = Object.assign({}, meta, next, { key: figjamKey(nextFileKey, nextNodeId) });
          n.setPluginData(SB_META_KEY, JSON.stringify(updated));
        });
    } catch (e) {}
    const sbSel = figjamSelectionSummary();
  figma.ui.postMessage({ action: 'figjam-selection', tracked: sbSel.tracked, foreign: sbSel.foreign });
    return;
  }

  if (msg.action === 'figjam-list') {
    figma.ui.postMessage({ action: 'figjam-state', tracked: figjamTrackedSummary() });
    return;
  }

  if (msg.action === 'figjam-place-doc') {
    const result = await figjamPlaceDoc(msg.payload);
    figma.ui.postMessage({
      action: 'figjam-doc-result',
      requestId: msg.requestId,
      ...result,
    });
    return;
  }

  if (msg.action === 'figjam-update-doc') {
    const result = await figjamUpdateDoc(msg.payload);
    figma.ui.postMessage({
      action: 'figjam-doc-result',
      requestId: msg.requestId,
      ...result,
    });
    return;
  }

  if (msg.action === 'node-info') {
    if (EDITOR_TYPE !== 'figma') {
      figma.ui.postMessage({
        action: 'export-result',
        requestId: msg.requestId,
        data: null,
        error: 'NODE_NOT_IN_OPEN_FILE',
      });
      return;
    }
    try {
      const openFileKey = resolveFileKey();
      if (msg.fileKey && openFileKey && openFileKey !== 'unknown' && msg.fileKey !== openFileKey) {
        figma.ui.postMessage({
          action: 'export-result',
          requestId: msg.requestId,
          data: null,
          error: 'NODE_NOT_IN_OPEN_FILE',
        });
        return;
      }

      const rawId = typeof msg.shapeId === 'string' ? msg.shapeId : '';
      let node = rawId ? await figma.getNodeByIdAsync(rawId) : null;
      if (!node && rawId.includes('-')) {
        node = await figma.getNodeByIdAsync(rawId.replace(/-/g, ':'));
      }
      if (!node) {
        figma.ui.postMessage({
          action: 'export-result',
          requestId: msg.requestId,
          data: null,
          error: 'NODE_NOT_IN_OPEN_FILE',
        });
        return;
      }

      figma.ui.postMessage({
        action: 'export-result',
        requestId: msg.requestId,
        data: {
          name: node.name || '',
        },
      });
    } catch (err) {
      figma.ui.postMessage({
        action: 'export-result',
        requestId: msg.requestId,
        data: null,
        error: err && err.message ? err.message : 'Node lookup failed',
      });
    }
    return;
  }

  if (msg.action === 'export-shape') {
    if (EDITOR_TYPE !== 'figma') {
      figma.ui.postMessage({
        action: 'export-result',
        requestId: msg.requestId,
        data: null,
        error: 'NODE_NOT_IN_OPEN_FILE',
      });
      return;
    }
    try {
      const openFileKey = resolveFileKey();
      if (msg.fileKey && openFileKey && openFileKey !== 'unknown' && msg.fileKey !== openFileKey) {
        figma.ui.postMessage({
          action: 'export-result',
          requestId: msg.requestId,
          data: null,
          error: 'NODE_NOT_IN_OPEN_FILE',
        });
        return;
      }

      const node = await figma.getNodeByIdAsync(msg.shapeId);
      if (!node || typeof node.exportAsync !== 'function') {
        figma.ui.postMessage({
          action: 'export-result',
          requestId: msg.requestId,
          data: null,
          error: 'NODE_NOT_IN_OPEN_FILE',
        });
        return;
      }

      const fmt = msg.format === 'svg' ? 'SVG' : 'PNG';
      const scaleVal = typeof msg.scale === 'number' && msg.scale > 0 ? msg.scale : 2;
      const exportSettings =
        fmt === 'SVG'
          ? { format: 'SVG' }
          : { format: 'PNG', constraint: { type: 'SCALE', value: scaleVal } };

      const bytes = await node.exportAsync(exportSettings);
      const base64 = figma.base64Encode(bytes);
      const mime = fmt === 'SVG' ? 'image/svg+xml' : 'image/png';
      const dataUrl = `data:${mime};base64,${base64}`;

      figma.ui.postMessage({
        action: 'export-result',
        requestId: msg.requestId,
        data: {
          dataUrl,
          name: node.name || '',
          width: typeof node.width === 'number' ? node.width : undefined,
          height: typeof node.height === 'number' ? node.height : undefined,
        },
      });
    } catch (err) {
      figma.ui.postMessage({
        action: 'export-result',
        requestId: msg.requestId,
        data: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.action === 'get-selection') {
    if (EDITOR_TYPE !== 'figma') {
      // FigJam is the destination: its own selection is not a source. The
      // source selection lives in the Figma design file (or a pasted link).
      figma.ui.postMessage({
        action: 'selection-result',
        requestId: msg.requestId,
        data: null,
        error: 'No source selection yet — choose a frame in Figma Files, or paste a Figma frame link here (source-side relay comes with M3).',
      });
      return;
    }
    try {
      const selection = figma.currentPage.selection; // Synchronous read
      const serialized = serializeFigmaSelection(selection);
      figma.ui.postMessage({
        action: 'selection-result',
        requestId: msg.requestId,
        data: serialized,
        selectionCount: serialized ? serialized.items.length : 0,
      });
    } catch (err) {
      figma.ui.postMessage({
        action: 'selection-result',
        requestId: msg.requestId,
        data: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
};
