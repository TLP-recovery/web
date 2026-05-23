/* =========================================================================
   editor.js — WYSIWYG edit mode for SC-MAN guide pages.

   Activated by adding `?edit` to the URL. Provides:
     • a top edit banner with Pick folder / Save / Discard buttons
     • per-step "+ Add screen" and "− Remove screen" controls
     • drag-to-move on every callout circle (mouse + touch)
     • click on the bare image surface to add a callout
     • click on a callout circle to open an inline title/body editor with delete
     • Save writes <guide>.callouts.json back to disk via the File System
       Access API; Discard reloads from disk and rewinds in-memory edits

   Caches the picked directory handle in IndexedDB so it survives reloads
   inside one browser session. Browser security means the user must re-grant
   permission once per session — that's by design and the UI flows around it.

   editor.js depends on callouts.js for the initial render and on the
   following globals it exposes:
     • window.__calloutsData  – parsed JSON
     • window.__calloutsPath  – relative path to the JSON file
     • window.SCManCallouts.renderStep(host, step) – re-render one step
   ========================================================================= */

(function () {
  'use strict';

  /* ----- Mode detection: bail out fast if ?edit is absent --------------- */
  var params = new URLSearchParams(window.location.search);
  if (!params.has('edit')) return;
  document.body.classList.add('edit-mode');

  /* ----- Small helpers --------------------------------------------------- */

  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'class') n.className = attrs[k];
      else if (k === 'text') n.textContent = attrs[k];
      else if (k === 'html') n.innerHTML = attrs[k];
      else if (k === 'style' && typeof attrs[k] === 'object') {
        Object.keys(attrs[k]).forEach(function (s) { n.style[s] = attrs[k][s]; });
      }
      else n.setAttribute(k, attrs[k]);
    });
    if (children) (Array.isArray(children) ? children : [children]).forEach(function (c) {
      if (c == null) return;
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  }
  function clampPct(v) {
    var n = Number(v);
    if (!isFinite(n)) return 50;
    return Math.max(0, Math.min(100, n));
  }
  function pointerXY(e) {
    if (e.touches && e.touches.length) return { x: e.touches[0].clientX, y: e.touches[0].clientY };
    if (e.changedTouches && e.changedTouches.length) return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY };
    return { x: e.clientX, y: e.clientY };
  }

  /* ----- IndexedDB handle cache ----------------------------------------- */

  var DB_NAME = 'sc-man-callouts-editor', DB_VER = 1, STORE = 'handles';
  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function putHandle(key, handle) {
    return openDb().then(function (db) {
      return new Promise(function (res, rej) {
        var t = db.transaction(STORE, 'readwrite');
        t.objectStore(STORE).put(handle, key);
        t.oncomplete = function () { res(); };
        t.onerror = function () { rej(t.error); };
      });
    });
  }
  function getHandle(key) {
    return openDb().then(function (db) {
      return new Promise(function (res, rej) {
        var t = db.transaction(STORE, 'readonly');
        var r = t.objectStore(STORE).get(key);
        r.onsuccess = function () { res(r.result || null); };
        r.onerror = function () { rej(r.error); };
      });
    });
  }
  function verifyPerm(handle, write) {
    var opts = { mode: write ? 'readwrite' : 'read' };
    return handle.queryPermission(opts).then(function (s) {
      if (s === 'granted') return true;
      return handle.requestPermission(opts).then(function (s2) { return s2 === 'granted'; });
    });
  }

  /* ----- State ---------------------------------------------------------- */

  var dirHandle = null;       // FileSystemDirectoryHandle (web/)
  var fileHandle = null;      // FileSystemFileHandle for <guide>.callouts.json
  var savedSnapshot = null;   // JSON string of last saved state, for Discard
  var openPopover = null;     // currently open callout editor element
  var statusEl = null;        // banner status text node
  var saveBtn = null, discardBtn = null, pickBtn = null;

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.className = 'edit-status' + (kind ? ' ' + kind : '');
  }
  function setDirty(isDirty) {
    document.body.classList.toggle('edit-dirty', !!isDirty);
    if (saveBtn) saveBtn.disabled = !isDirty || !fileHandle;
    if (discardBtn) discardBtn.disabled = !isDirty;
  }
  function markDirty() { setDirty(true); }

  /* ----- Banner --------------------------------------------------------- */

  function buildBanner() {
    var banner = el('div', { 'class': 'edit-banner', role: 'toolbar', 'aria-label': 'Edit mode controls' }, [
      el('span', { 'class': 'edit-label' }, ['Edit mode']),
      el('span', { 'class': 'dirty-dot', title: 'Unsaved changes' }),
      el('span', { 'class': 'edit-hint' }, [
        'Click image to add · drag a number to move · click a number to edit · use Add screen for multi-screen steps.'
      ])
    ]);

    pickBtn = el('button', { 'class': 'edit-btn', type: 'button' }, ['Pick folder…']);
    saveBtn = el('button', { 'class': 'edit-btn primary', type: 'button', disabled: 'disabled' }, ['Save']);
    discardBtn = el('button', { 'class': 'edit-btn danger', type: 'button', disabled: 'disabled' }, ['Discard']);
    statusEl = el('span', { 'class': 'edit-status' }, ['Pick a folder to enable saving.']);

    pickBtn.addEventListener('click', pickFolder);
    saveBtn.addEventListener('click', saveJson);
    discardBtn.addEventListener('click', discardChanges);

    banner.appendChild(pickBtn);
    banner.appendChild(saveBtn);
    banner.appendChild(discardBtn);
    banner.appendChild(statusEl);

    // Insert after the topbar so it sits below it but above content.
    var topbar = document.querySelector('.topbar');
    if (topbar && topbar.nextSibling) topbar.parentNode.insertBefore(banner, topbar.nextSibling);
    else document.body.insertBefore(banner, document.body.firstChild);

    // Snapshot starting state so Discard works even before a folder is picked.
    if (window.__calloutsData) savedSnapshot = JSON.stringify(window.__calloutsData);
  }

  /* ----- File System Access ---------------------------------------------- */

  function ensureFsaSupport() {
    if (!('showDirectoryPicker' in window)) {
      setStatus('This browser does not support saving — use Chrome, Edge, Brave, or Arc.', 'error');
      pickBtn.disabled = true;
      return false;
    }
    return true;
  }

  function pickFolder() {
    if (!ensureFsaSupport()) return;
    setStatus('Choose the web/ folder so we can read/write the JSON…');
    window.showDirectoryPicker({ id: 'sc-man-guides', mode: 'readwrite' })
      .then(function (handle) {
        return verifyPerm(handle, true).then(function (ok) {
          if (!ok) throw new Error('Permission denied for that folder.');
          return handle;
        });
      })
      .then(function (handle) {
        dirHandle = handle;
        return putHandle('webDir', handle).catch(function () { /* non-fatal */ })
          .then(function () { return openCalloutsFile(handle); });
      })
      .then(function () {
        setStatus('Folder connected — Save is ready.', 'ok');
        setDirty(document.body.classList.contains('edit-dirty')); // re-eval save enable
      })
      .catch(function (e) {
        setStatus(e && e.message ? e.message : String(e), 'error');
      });
  }

  function openCalloutsFile(handle) {
    var rel = window.__calloutsPath || 'receiving.callouts.json';
    // rel might be "receiving.callouts.json" or include subfolders. Walk them.
    var parts = rel.split('/').filter(Boolean);
    var p = Promise.resolve(handle);
    parts.forEach(function (seg, i) {
      var last = i === parts.length - 1;
      p = p.then(function (h) {
        return last
          ? h.getFileHandle(seg, { create: false })
          : h.getDirectoryHandle(seg, { create: false });
      });
    });
    return p.then(function (fh) {
      fileHandle = fh;
      // Re-load from disk so what's on screen matches what we'll write back.
      return fh.getFile().then(function (file) { return file.text(); }).then(function (txt) {
        try {
          var fresh = JSON.parse(txt);
          window.__calloutsData = fresh;
          savedSnapshot = JSON.stringify(fresh);
          setDirty(false);
          rerenderAllSteps();
        } catch (e) {
          throw new Error('callouts.json is not valid JSON: ' + e.message);
        }
      });
    });
  }

  function tryRestoreHandle() {
    if (!('showDirectoryPicker' in window)) return Promise.resolve(null);
    return getHandle('webDir').then(function (handle) {
      if (!handle) return null;
      return verifyPerm(handle, true).then(function (ok) {
        if (!ok) {
          setStatus('Click "Pick folder…" to re-grant access (per-session security).');
          return null;
        }
        dirHandle = handle;
        return openCalloutsFile(handle).then(function () {
          setStatus('Folder reconnected — Save is ready.', 'ok');
          return handle;
        });
      });
    }).catch(function () { return null; });
  }

  function saveJson() {
    if (!fileHandle) { setStatus('Pick a folder first.', 'error'); return; }
    setStatus('Saving…');
    var data = JSON.stringify(window.__calloutsData, null, 2) + '\n';
    fileHandle.createWritable()
      .then(function (w) { return w.write(data).then(function () { return w.close(); }); })
      .then(function () {
        savedSnapshot = JSON.stringify(window.__calloutsData);
        setDirty(false);
        setStatus('Saved · ' + new Date().toLocaleTimeString(), 'ok');
        toast('Saved');
      })
      .catch(function (e) {
        setStatus('Save failed: ' + (e && e.message ? e.message : e), 'error');
        toast('Save failed', 'error');
      });
  }

  function discardChanges() {
    if (savedSnapshot == null) return;
    if (!confirm('Discard unsaved changes?')) return;
    window.__calloutsData = JSON.parse(savedSnapshot);
    setDirty(false);
    rerenderAllSteps();
    setStatus('Reverted to last saved state.', 'ok');
  }

  /* ----- Toast ---------------------------------------------------------- */

  function toast(msg, kind) {
    var t = el('div', { 'class': 'edit-toast' + (kind === 'error' ? ' error' : '') }, [msg]);
    document.body.appendChild(t);
    requestAnimationFrame(function () { t.classList.add('visible'); });
    setTimeout(function () {
      t.classList.remove('visible');
      setTimeout(function () { t.parentNode && t.parentNode.removeChild(t); }, 250);
    }, 1600);
  }

  /* ----- Find step by ID in the data ------------------------------------ */

  function findStep(id) {
    var d = window.__calloutsData;
    if (!d || !d.steps) return null;
    for (var i = 0; i < d.steps.length; i++) if (d.steps[i].id === id) return d.steps[i];
    return null;
  }

  /* ----- Re-render one step in place + re-bind editing ------------------ */

  function rerenderStep(stepId) {
    var host = document.querySelector('.annotated-screens[data-step-id="' + stepId + '"]');
    if (!host) return;
    var step = findStep(stepId);
    if (!step) return;
    closePopover();
    window.SCManCallouts.renderStep(host, step);
    bindStepEditing(host, step);
  }
  function rerenderAllSteps() {
    var hosts = document.querySelectorAll('.annotated-screens[data-step-id]');
    hosts.forEach(function (h) { rerenderStep(h.getAttribute('data-step-id')); });
  }

  /* ----- Per-step toolbar ----------------------------------------------- */

  function ensureToolbar(step, host) {
    var section = host.closest('.step');
    if (!section) return;
    var existing = section.querySelector('.step-toolbar');
    if (existing) existing.remove();

    var bar = el('div', { 'class': 'step-toolbar' });
    var addBtn = el('button', { 'class': 'edit-btn', type: 'button' }, ['+ Add screen']);
    var removeBtn = el('button', { 'class': 'edit-btn', type: 'button' }, ['− Remove last screen']);

    addBtn.addEventListener('click', function () {
      var img = prompt(
        'Image path for the new screen (relative to web/), e.g.\nslides/rcv-damaged-2.jpg',
        'slides/'
      );
      if (!img) return;
      var alt = prompt('Short alt text for the image (optional):', '') || '';
      step.screens = step.screens || [];
      // Going from 1 → 2 screens: drop any explicit width on the existing
      // screen so the pair lays out 50/50 by default. Without this, screen
      // 1's 77% plus screen 2's flex basis won't fit on one row and screen
      // 2 wraps below at full width. Drag either resize handle afterward to
      // set new widths (e.g. 60/40).
      if (step.screens.length === 1 && step.screens[0].width != null) {
        delete step.screens[0].width;
      }
      step.screens.push({ image: img, alt: alt, callouts: [] });
      markDirty();
      rerenderStep(step.id);
    });

    removeBtn.addEventListener('click', function () {
      if (!step.screens || !step.screens.length) return;
      var last = step.screens[step.screens.length - 1];
      var n = (last.callouts || []).length;
      if (n && !confirm('That screen has ' + n + ' callout(s). Remove anyway?')) return;
      step.screens.pop();
      markDirty();
      rerenderStep(step.id);
    });
    removeBtn.disabled = !step.screens || step.screens.length <= 1;

    bar.appendChild(addBtn);
    bar.appendChild(removeBtn);

    // Insert at the top of the step body row.
    var stepBody = section.querySelector('.step-body');
    if (stepBody) section.insertBefore(bar, stepBody);
    else section.appendChild(bar);
  }

  /* ----- Drag + click-to-add + click-to-edit handlers ------------------- */

  var DRAG_THRESHOLD = 4; // px before a mousedown becomes a drag

  function bindStepEditing(host, step) {
    ensureToolbar(step, host);

    // 1) Image click → add callout. We bind to each figure; we ignore
    //    events that originated on a .callout or the resize handle.
    var figures = host.querySelectorAll('figure.annotated');
    figures.forEach(function (fig, screenIdx) {
      // Resize handle on each figure
      attachResizeHandle(fig, host, step, screenIdx);
      // Reorder arrows on each figure (only meaningful when 2+ screens)
      attachReorderControls(fig, host, step, screenIdx);

      fig.addEventListener('click', function (e) {
        if (openPopover) return;          // a popover is open; ignore stray clicks
        if (e.target.closest('.callout')) return; // click was on a circle
        if (e.target.closest('.annotated-resize')) return; // click was on handle
        if (e.target.closest('.annotated-reorder')) return; // click was on reorder arrow
        if (!e.target.matches('img')) return;     // only when clicking the image surface
        var rect = e.target.getBoundingClientRect();
        var x = ((e.clientX - rect.left) / rect.width) * 100;
        var y = ((e.clientY - rect.top) / rect.height) * 100;
        var screen = step.screens[screenIdx];
        screen.callouts = screen.callouts || [];
        screen.callouts.push({ x: clampPct(x), y: clampPct(y), title: '', text: '' });
        markDirty();
        rerenderStep(step.id);
        // Open the editor for the newly added one. It's the last circle in the step.
        setTimeout(function () {
          var circles = host.querySelectorAll('.callout');
          var last = circles[circles.length - 1];
          if (last) openCalloutEditor(step, last);
        }, 0);
      });
    });

    // 2) Each callout circle is draggable, and clicking it (no drag) opens the editor.
    var circles = host.querySelectorAll('.callout');
    circles.forEach(function (circle) {
      attachDrag(circle, host, step);
    });

    // 3) In edit mode, list items are clickable too — needed for text-only
    //    callouts that have no circle to click, and convenient for the rest.
    var listHost = document.querySelector('[data-callout-list-for="' + step.id + '"]');
    if (listHost) {
      listHost.querySelectorAll('.callout-list li').forEach(function (li) {
        li.addEventListener('click', function (e) {
          if (openPopover) return;
          // If a circle exists for this callout, prefer it as anchor so the
          // popover lands over the image instead of in the right column.
          var sIdx = li.getAttribute('data-screen-index');
          var lIdx = li.getAttribute('data-local-index');
          var matchingCircle = host.querySelector(
            '.callout[data-screen-index="' + sIdx + '"][data-local-index="' + lIdx + '"]'
          );
          openCalloutEditor(step, matchingCircle || li);
        });
      });
    }
  }

  /* ----- Resize handle on a figure -------------------------------------- */

  // Must match the --img-pct multiplier in style.css. Used by the single-screen
  // resize math so the dragged value matches what the CSS will render.
  var IMG_COL_FRAC = 0.45;

  function attachResizeHandle(fig, host, step, screenIdx) {
    if (fig.querySelector('.annotated-resize')) return; // already attached
    var handle = el('span', { 'class': 'annotated-resize', title: 'Drag to resize this image', 'aria-label': 'Resize image' });
    fig.appendChild(handle);

    var isSingleScreen = step.screens.length === 1;
    var resizing = false, tag = null;

    function pctFromClientX(clientX) {
      if (isSingleScreen) {
        // Single-screen: image fills the (collapsed) grid cell. width% in JSON
        // means "% of the original image col", which is step-body × IMG_COL_FRAC.
        // So pct = (cursor distance from step-body left) / (step-body × IMG_COL_FRAC).
        var sb = host.closest('.step-body');
        var sbRect = sb.getBoundingClientRect();
        var px = clientX - sbRect.left;
        var pct = (px / (sbRect.width * IMG_COL_FRAC)) * 100;
        return Math.max(15, Math.min(100, pct));
      } else {
        // Multi-screen: figure is a percent flex item of .annotated-screens.
        var hostRect = host.getBoundingClientRect();
        var figRect = fig.getBoundingClientRect();
        var newPx = clientX - figRect.left;
        var pct = (newPx / hostRect.width) * 100;
        return Math.max(15, Math.min(100, pct));
      }
    }

    function showTag(pct) {
      if (!tag) {
        tag = el('span', { 'class': 'annotated-width-tag' });
        fig.appendChild(tag);
      }
      tag.textContent = Math.round(pct) + '%';
    }
    function hideTag() {
      if (tag && tag.parentNode) tag.parentNode.removeChild(tag);
      tag = null;
    }

    function onDown(e) {
      if (openPopover) closePopover();
      e.preventDefault(); e.stopPropagation();
      resizing = true;
      handle.classList.add('resizing');
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('mouseup', onUp, true);
      document.addEventListener('touchmove', onMove, { passive: false, capture: true });
      document.addEventListener('touchend', onUp, true);
    }

    function onMove(e) {
      if (!resizing) return;
      if (e.cancelable) e.preventDefault();
      var pct = pctFromClientX(pointerXY(e).x);
      if (isSingleScreen) {
        // Drive the grid via the CSS var; the cell (and figure) resize together.
        var sb = host.closest('.step-body');
        if (sb) {
          sb.style.setProperty('--img-pct', pct + '%');
          sb.classList.add('has-fitted-image');
        }
        fig.setAttribute('data-width', String(pct));
      } else {
        fig.style.flex = '0 0 ' + pct + '%';
        fig.style.maxWidth = pct + '%';
        fig.setAttribute('data-width', String(pct));
      }
      showTag(pct);
    }

    function onUp(e) {
      if (!resizing) return;
      resizing = false;
      handle.classList.remove('resizing');
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
      document.removeEventListener('touchmove', onMove, true);
      document.removeEventListener('touchend', onUp, true);
      var pct = parseFloat(fig.getAttribute('data-width'));
      if (isFinite(pct)) {
        var screen = step.screens[screenIdx];
        screen.width = Math.round(pct * 10) / 10; // one decimal
        markDirty();
      }
      hideTag();
    }

    handle.addEventListener('mousedown', onDown);
    handle.addEventListener('touchstart', onDown, { passive: false });

    // Double-click on handle clears the explicit width so it returns to auto/flex sizing.
    handle.addEventListener('dblclick', function (e) {
      e.preventDefault(); e.stopPropagation();
      var screen = step.screens[screenIdx];
      if (screen.width != null) {
        delete screen.width;
        markDirty();
        rerenderStep(step.id);
      }
    });
  }

  /* ----- Reorder controls (← / → arrows on each figure) ----------------- */

  function attachReorderControls(fig, host, step, screenIdx) {
    if (fig.querySelector('.annotated-reorder')) return;
    var N = step.screens.length;
    if (N < 2) return; // No reordering for single-screen steps

    var wrap = el('div', { 'class': 'annotated-reorder' });
    var leftBtn  = el('button', { type: 'button', title: 'Move screen left',  'aria-label': 'Move left'  }, ['◀']);
    var rightBtn = el('button', { type: 'button', title: 'Move screen right', 'aria-label': 'Move right' }, ['▶']);
    if (screenIdx === 0)     leftBtn.disabled  = true;
    if (screenIdx === N - 1) rightBtn.disabled = true;

    function move(delta) {
      var j = screenIdx + delta;
      if (j < 0 || j >= step.screens.length) return;
      var t = step.screens[screenIdx];
      step.screens[screenIdx] = step.screens[j];
      step.screens[j] = t;
      markDirty();
      rerenderStep(step.id);
    }
    leftBtn .addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); move(-1); });
    rightBtn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); move(+1); });

    wrap.appendChild(leftBtn);
    wrap.appendChild(rightBtn);
    fig.appendChild(wrap);
  }

  function attachDrag(circle, host, step) {
    var dragging = false, moved = false;
    var downP = null, fig = circle.closest('figure.annotated'), img = fig && fig.querySelector('img');

    function pctFromEvent(e) {
      var rect = img.getBoundingClientRect();
      var p = pointerXY(e);
      return {
        x: clampPct(((p.x - rect.left) / rect.width) * 100),
        y: clampPct(((p.y - rect.top) / rect.height) * 100)
      };
    }

    function onDown(e) {
      if (openPopover) return;
      e.preventDefault();
      dragging = true; moved = false;
      downP = pointerXY(e);
      circle.classList.add('dragging');
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('mouseup', onUp, true);
      document.addEventListener('touchmove', onMove, { passive: false, capture: true });
      document.addEventListener('touchend', onUp, true);
    }

    function onMove(e) {
      if (!dragging) return;
      var p = pointerXY(e);
      if (!moved && (Math.abs(p.x - downP.x) > DRAG_THRESHOLD || Math.abs(p.y - downP.y) > DRAG_THRESHOLD)) {
        moved = true;
      }
      if (moved) {
        if (e.cancelable) e.preventDefault();
        var pct = pctFromEvent(e);
        circle.style.left = pct.x + '%';
        circle.style.top  = pct.y + '%';
      }
    }

    function onUp(e) {
      if (!dragging) return;
      dragging = false;
      circle.classList.remove('dragging');
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
      document.removeEventListener('touchmove', onMove, true);
      document.removeEventListener('touchend', onUp, true);

      var screenIdx = +circle.getAttribute('data-screen-index');
      var localIdx  = +circle.getAttribute('data-local-index');
      var cb = step.screens[screenIdx] && step.screens[screenIdx].callouts[localIdx];
      if (!cb) return;

      if (moved) {
        cb.x = parseFloat(circle.style.left);
        cb.y = parseFloat(circle.style.top);
        markDirty();
        // No need to re-render — the DOM is already at the new coords.
      } else {
        // Treat as a click → open the inline editor for this callout.
        openCalloutEditor(step, circle);
      }
    }

    circle.addEventListener('mousedown', onDown);
    circle.addEventListener('touchstart', onDown, { passive: false });
  }

  /* ----- Inline callout editor popover ---------------------------------- */

  function closePopover() {
    if (openPopover && openPopover.parentNode) openPopover.parentNode.removeChild(openPopover);
    openPopover = null;
  }

  function openCalloutEditor(step, anchor) {
    closePopover();
    var screenIdx = +anchor.getAttribute('data-screen-index');
    var localIdx  = +anchor.getAttribute('data-local-index');
    var num = anchor.getAttribute('data-callout-index'); // may be null for text-only
    var cb = step.screens[screenIdx] && step.screens[screenIdx].callouts[localIdx];
    if (!cb) return;

    var pop = el('div', { 'class': 'callout-editor', role: 'dialog', 'aria-label': 'Edit callout' });
    var heading = el('h4', null, [
      el('span', { 'class': 'num' + (num ? '' : ' text-only') }, [num || '·']),
      'Edit callout'
    ]);

    var titleInput = el('input', { type: 'text', value: cb.title || '', placeholder: 'Short title (optional)' });
    var bodyInput  = el('textarea', { placeholder: 'What the operator should do at this spot.' });
    bodyInput.value = cb.text || '';

    // "Show numbered circle on image" toggle.
    var circleToggle = el('input', { type: 'checkbox', id: 'scman-circle-toggle' });
    circleToggle.checked = !cb.noCircle;
    var toggleRow = el('label', {
      style: {
        display: 'flex', alignItems: 'center', gap: '0.5rem',
        margin: '0.6rem 0 0', fontSize: '0.82rem',
        color: 'var(--navy-deep)', fontWeight: '600', cursor: 'pointer',
        textTransform: 'none', letterSpacing: 'normal'
      }
    });
    toggleRow.appendChild(circleToggle);
    toggleRow.appendChild(document.createTextNode('Show numbered circle on image'));

    var doneBtn   = el('button', { 'class': 'editor-btn primary', type: 'button' }, ['Done']);
    var deleteBtn = el('button', { 'class': 'editor-btn danger',  type: 'button' }, ['Delete callout']);
    var cancelBtn = el('button', { 'class': 'editor-btn',         type: 'button' }, ['Cancel']);

    function commit() {
      var newTitle = titleInput.value.trim();
      var newText  = bodyInput.value.trim();
      var newNoCircle = !circleToggle.checked;
      var changed =
        newTitle !== (cb.title || '') ||
        newText  !== (cb.text  || '') ||
        newNoCircle !== !!cb.noCircle;
      if (changed) {
        cb.title = newTitle;
        cb.text  = newText;
        if (newNoCircle) cb.noCircle = true; else delete cb.noCircle;
        markDirty();
        rerenderStep(step.id);
      } else {
        closePopover();
      }
    }
    function deleteCallout() {
      step.screens[screenIdx].callouts.splice(localIdx, 1);
      markDirty();
      rerenderStep(step.id);
    }

    doneBtn.addEventListener('click', commit);
    cancelBtn.addEventListener('click', closePopover);
    deleteBtn.addEventListener('click', deleteCallout);

    pop.appendChild(heading);
    pop.appendChild(el('label', null, ['Title']));
    pop.appendChild(titleInput);
    pop.appendChild(el('label', null, ['Body']));
    pop.appendChild(bodyInput);
    pop.appendChild(toggleRow);
    pop.appendChild(el('div', { 'class': 'row' }, [
      deleteBtn,
      el('span', { style: { display: 'flex', gap: '0.5rem' } }, [cancelBtn, doneBtn])
    ]));

    // Anchor the popover to whatever was clicked — a .callout circle on the
    // image OR a list item on the right column. Stay within the .step bounds.
    var section = anchor.closest('.step');
    section.style.position = section.style.position || 'relative';
    pop.style.position = 'absolute';
    section.appendChild(pop);

    var anchorRect = anchor.getBoundingClientRect();
    var sectionRect = section.getBoundingClientRect();
    var popRect = pop.getBoundingClientRect();
    var left = anchorRect.left - sectionRect.left + 18;
    var top  = anchorRect.top  - sectionRect.top  + 18;
    var maxLeft = section.clientWidth  - popRect.width - 8;
    var maxTop  = section.clientHeight - popRect.height - 8;
    if (left > maxLeft) left = Math.max(8, maxLeft);
    if (top  > maxTop)  top  = Math.max(8, maxTop);
    pop.style.left = left + 'px';
    pop.style.top  = top  + 'px';

    openPopover = pop;
    titleInput.focus();
  }

  // Close popover when clicking outside it.
  document.addEventListener('mousedown', function (e) {
    if (!openPopover) return;
    if (openPopover.contains(e.target)) return;
    if (e.target.closest('.callout')) return;
    closePopover();
  }, true);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && openPopover) closePopover();
  });

  /* ----- Boot ----------------------------------------------------------- */

  function boot() {
    buildBanner();
    if (!ensureFsaSupport()) return;
    // After callouts.js has done its initial render, wire editing onto every step.
    function wireExisting() {
      var hosts = document.querySelectorAll('.annotated-screens[data-step-id]');
      hosts.forEach(function (host) {
        var id = host.getAttribute('data-step-id');
        var step = findStep(id);
        if (step) bindStepEditing(host, step);
      });
      // Snapshot in case it wasn't ready earlier.
      if (savedSnapshot == null && window.__calloutsData) {
        savedSnapshot = JSON.stringify(window.__calloutsData);
      }
      // Try to silently restore the previously picked directory handle.
      tryRestoreHandle();
    }
    if (window.__calloutsData) {
      wireExisting();
    } else {
      document.addEventListener('callouts:rendered', wireExisting, { once: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // Tiny test/debug surface used by the headless test.
  window.SCManEditor = {
    findStep: findStep,
    rerenderStep: rerenderStep,
    markDirty: markDirty,
    openCalloutEditor: openCalloutEditor,
    closePopover: closePopover,
    state: function () {
      return {
        editMode: true,
        dirty: document.body.classList.contains('edit-dirty'),
        hasFolder: !!dirHandle,
        hasFile: !!fileHandle,
        steps: (window.__calloutsData && window.__calloutsData.steps) || []
      };
    }
  };
})();
