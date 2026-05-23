/* =========================================================================
   callouts.js — render layer for the SC-MAN guide pages.

   What it does
   ------------
   1. Picks a JSON file based on the current HTML filename
      (yard-mgt.html  -> yard-mgt.callouts.json,
       receiving.html -> receiving.callouts.json, etc.).
       Can be overridden with <body data-callouts="custom.json">.
   2. Finds every <div class="annotated-screens" data-step-id="..."> placeholder.
   3. For each matching step in the JSON, replaces the placeholder with
      one or more <figure class="annotated"> blocks (one per screen) plus a
      <ol class="callout-list"> sibling. Numbering is GLOBAL within the
      step — screen 1 callouts come first, then screen 2, etc.
   4. Everything is data-driven; editor.js (Phase 2) will mutate the same
      DOM nodes and write the JSON back.
   ========================================================================= */

(function () {
  'use strict';

  /* ----------------------------- config ---------------------------------- */

  function inferJsonPath() {
    var override = document.body && document.body.getAttribute('data-callouts');
    if (override) return override;
    var path = window.location.pathname || '';
    var file = path.split('/').pop() || 'index.html';
    var base = file.replace(/\.html?$/i, '');
    if (!base || base === 'index') {
      // index.html as a portal has no callouts of its own.
      return null;
    }
    return base + '.callouts.json';
  }

  /* ----------------------------- helpers --------------------------------- */

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k === 'style' && typeof attrs[k] === 'object') {
          Object.keys(attrs[k]).forEach(function (s) { node.style[s] = attrs[k][s]; });
        } else node.setAttribute(k, attrs[k]);
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach(function (c) {
        if (c == null) return;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      });
    }
    return node;
  }

  function clampPct(v) {
    var n = Number(v);
    if (!isFinite(n)) return 50;
    if (n < 0) return 0;
    if (n > 100) return 100;
    return n;
  }

  // T-06: parse [[Label|color]] tokens in body/title strings into styled keycaps.
  // `color` is optional and limited to a small palette so authors can match
  // in-app button colors. Optional whitespace around the | and inside [[...]]
  // is tolerated so [[Mark Missing | red]] works the same as [[Mark Missing|red]].
  // Returns a DocumentFragment safe to appendChild.
  // Examples:
  //   "Tap [[Locate|green]] at the top."   → "Tap [Locate-green-keycap] at the top."
  //   "Tap [[Mark Missing | red]]"         → "Tap [Mark Missing-red-keycap]"
  //   "Confirm by tapping [[Save]]"        → "Confirm by tapping [Save-neutral-keycap]"
  var KEYCAP_RE = /\[\[\s*([^\]|]+?)\s*(?:\|\s*(red|green|orange|blue)\s*)?\]\]/g;
  function renderInline(str) {
    var frag = document.createDocumentFragment();
    if (!str) return frag;
    var last = 0, m;
    KEYCAP_RE.lastIndex = 0;
    while ((m = KEYCAP_RE.exec(str)) !== null) {
      if (m.index > last) {
        frag.appendChild(document.createTextNode(str.slice(last, m.index)));
      }
      var span = document.createElement('span');
      span.className = 'key' + (m[2] ? ' key--' + m[2] : '');
      span.textContent = m[1];
      frag.appendChild(span);
      last = KEYCAP_RE.lastIndex;
    }
    if (last < str.length) {
      frag.appendChild(document.createTextNode(str.slice(last)));
    }
    return frag;
  }

  /* ----------------------------- rendering -------------------------------- */

  /**
   * Render one step into the given placeholder.
   * @param {HTMLElement} host - the .annotated-screens placeholder
   * @param {Object} step - one step from the JSON
   */
  function renderStep(host, step) {
    host.innerHTML = '';
    host.classList.remove('loading', 'error');

    var screens = Array.isArray(step.screens) ? step.screens : [];
    if (!screens.length) {
      host.classList.add('error');
      host.textContent = 'No screens defined for step "' + step.id + '".';
      return;
    }

    // Count only NON-inset screens for layout classes (insets render inside
    // their parent figure, so they don't take their own slot).
    var mainCount = 0;
    screens.forEach(function (s) { if (typeof s.insetOf !== 'number') mainCount++; });
    host.classList.toggle('two-screens', mainCount > 1);
    host.classList.toggle('one-screen', mainCount === 1);

    // Render each screen. Main screens become their own <figure>; screens with
    // `insetOf: N` render as a positioned <div.annotated-inset> inside the
    // already-rendered main figure at index N (so insets must come after their
    // parent in the JSON). Numbering stays global across all screens.
    var globalIndex = 0;
    var figureByIdx = {};

    screens.forEach(function (screen, screenIdx) {
      var callouts = Array.isArray(screen.callouts) ? screen.callouts : [];

      // ----- Inset variant (T-08) ---------------------------------------
      if (typeof screen.insetOf === 'number') {
        var parentFig = figureByIdx[screen.insetOf];
        if (!parentFig) {
          // Inset references a parent that wasn't rendered (or comes before
          // the parent in the array). Fall through to main rendering so the
          // screen isn't lost.
          console.warn('inset screen', screenIdx, 'references missing parent index', screen.insetOf);
        } else {
          var pos = screen.insetPosition || { x: 70, y: 20, w: 30 };
          var inset = el('div', {
            'class': 'annotated-inset',
            'data-screen-index': String(screenIdx),
            style: {
              left: clampPct(pos.x) + '%',
              top:  clampPct(pos.y) + '%',
              width: clampPct(pos.w || 30) + '%'
            }
          });
          inset.appendChild(el('img', { src: screen.image || '', alt: screen.alt || '' }));
          callouts.forEach(function (cb, localIdx) {
            if (cb.noCircle) return;
            globalIndex += 1;
            var n = globalIndex;
            inset.appendChild(el('span', {
              'class': 'callout',
              'data-callout-index': String(n),
              'data-screen-index': String(screenIdx),
              'data-local-index': String(localIdx),
              style: { left: clampPct(cb.x) + '%', top: clampPct(cb.y) + '%' },
              'aria-label': 'Callout ' + n
            }, [String(n)]));
          });
          if (screen.insetLabel) {
            inset.appendChild(el('div', { 'class': 'annotated-inset-label', text: screen.insetLabel }));
          }
          parentFig.appendChild(inset);
          return;
        }
      }

      // ----- Main figure -------------------------------------------------
      var fig = el('figure', {
        'class': 'annotated',
        'data-screen-index': String(screenIdx)
      });
      if (typeof screen.width === 'number' && screen.width > 0) {
        var w = Math.max(10, Math.min(100, screen.width));
        fig.setAttribute('data-width', String(w));
        if (mainCount > 1) {
          fig.style.flex = '0 0 ' + w + '%';
          fig.style.maxWidth = w + '%';
        }
      }
      fig.appendChild(el('img', { src: screen.image || '', alt: screen.alt || '' }));
      callouts.forEach(function (cb, localIdx) {
        if (cb.noCircle) return;
        globalIndex += 1;
        var n = globalIndex;
        fig.appendChild(el('span', {
          'class': 'callout',
          'data-callout-index': String(n),
          'data-screen-index': String(screenIdx),
          'data-local-index': String(localIdx),
          style: { left: clampPct(cb.x) + '%', top: clampPct(cb.y) + '%' },
          'aria-label': 'Callout ' + n
        }, [String(n)]));
      });
      if (screen.caption) {
        fig.appendChild(el('figcaption', { text: screen.caption }));
      }
      figureByIdx[screenIdx] = fig;
      host.appendChild(fig);
    });

    // Single-screen with explicit width: collapse the step-body grid so the
    // image column = the figure's visual width (no empty space between image
    // right edge and the callout text column). Insets don't count toward this
    // — they render inside the main figure, not as separate screens.
    var stepBody = host.closest('.step-body');
    if (stepBody) {
      var firstMain = screens.find(function (s) { return typeof s.insetOf !== 'number'; });
      if (mainCount === 1 && firstMain && typeof firstMain.width === 'number' && firstMain.width > 0) {
        stepBody.classList.add('has-fitted-image');
        stepBody.style.setProperty('--img-pct', firstMain.width + '%');
      } else {
        stepBody.classList.remove('has-fitted-image');
        stepBody.style.removeProperty('--img-pct');
      }
    }

    // The numbered list sits in a sibling element with [data-callout-list-for="<step-id>"].
    // It's defined in the HTML so authors can control where it appears.
    var listHost = document.querySelector(
      '[data-callout-list-for="' + step.id + '"]'
    );
    if (listHost) {
      listHost.innerHTML = '';
      listHost.appendChild(el('h3', {
        'class': 'callouts-heading',
        text: step.listHeading || "What you'll see on this screen"
      }));
      var ol = el('ol', { 'class': 'callout-list' });
      var listNum = 0;
      screens.forEach(function (screen, screenIdx) {
        (screen.callouts || []).forEach(function (cb, localIdx) {
          var liAttrs = {
            'data-screen-index': String(screenIdx),
            'data-local-index': String(localIdx)
          };
          if (cb.noCircle) {
            liAttrs['class'] = 'text-only';
          } else {
            listNum += 1;
            liAttrs['data-callout-index'] = String(listNum);
          }
          var li = el('li', liAttrs);
          var text = el('div', { 'class': 'callout-text' });
          if (cb.title) {
            var t = el('div', { 'class': 'callout-title' });
            t.appendChild(renderInline(cb.title));
            text.appendChild(t);
          }
          if (cb.text) {
            var bd = el('div', { 'class': 'callout-body' });
            bd.appendChild(renderInline(cb.text));
            text.appendChild(bd);
          }
          li.appendChild(text);
          ol.appendChild(li);
        });
      });
      listHost.appendChild(ol);
    }
  }

  /* ----------------------------- entry point ----------------------------- */

  function showError(host, msg) {
    host.classList.remove('loading');
    host.classList.add('error');
    host.textContent = msg;
  }

  function init() {
    var placeholders = document.querySelectorAll('.annotated-screens[data-step-id]');
    if (!placeholders.length) return;

    // Mark every placeholder as loading so the page never shows a blank box.
    placeholders.forEach(function (p) { p.classList.add('loading'); p.textContent = 'Loading…'; });

    var jsonPath = inferJsonPath();
    if (!jsonPath) {
      placeholders.forEach(function (p) {
        showError(p, 'No callouts JSON path could be inferred for this page.');
      });
      return;
    }

    fetch(jsonPath, { cache: 'no-cache' })
      .then(function (r) {
        if (!r.ok) throw new Error('Could not load ' + jsonPath + ' (HTTP ' + r.status + ')');
        return r.json();
      })
      .then(function (data) {
        var stepsById = {};
        (data.steps || []).forEach(function (s) { if (s && s.id) stepsById[s.id] = s; });

        // Expose on window so editor.js (Phase 2) can pick up the same data.
        window.__calloutsData = data;
        window.__calloutsPath = jsonPath;

        placeholders.forEach(function (host) {
          var id = host.getAttribute('data-step-id');
          var step = stepsById[id];
          if (!step) {
            showError(host, 'No step "' + id + '" found in ' + jsonPath + '.');
            return;
          }
          try { renderStep(host, step); }
          catch (e) { showError(host, 'Render failed: ' + e.message); }
        });

        document.dispatchEvent(new CustomEvent('callouts:rendered', {
          detail: { data: data, path: jsonPath }
        }));
      })
      .catch(function (err) {
        placeholders.forEach(function (p) {
          showError(p, err.message || String(err));
        });
      });
  }

  /* ----------------------------- hero phase strip (T-01) ----------------- */

  function setupPhaseStrip() {
    var chips = document.querySelectorAll('.hero-flow .ph[data-phase]');
    if (!chips.length) return;
    var data = window.__calloutsData;
    if (!data || !data.steps) return;
    // Map step-id -> phase, only for steps that declare one.
    var phaseById = {};
    data.steps.forEach(function (s) { if (s.phase) phaseById[s.id] = s.phase; });

    var sections = Array.prototype.filter.call(
      document.querySelectorAll('section.step[id]'),
      function (s) { return phaseById[s.id]; }
    );
    if (!sections.length) return;

    function setCurrent(phase) {
      chips.forEach(function (c) {
        c.classList.toggle('cur', c.getAttribute('data-phase') === phase);
      });
    }
    // Default to the first declared phase so the strip isn't blank on first paint.
    setCurrent(phaseById[sections[0].id]);

    var io = new IntersectionObserver(function (entries) {
      // Pick the entry whose top is closest-but-not-below the threshold band.
      var visible = entries.filter(function (e) { return e.isIntersecting; });
      if (!visible.length) return;
      // Sort by document order; pick the topmost intersecting section.
      visible.sort(function (a, b) {
        return a.target.getBoundingClientRect().top - b.target.getBoundingClientRect().top;
      });
      var ph = phaseById[visible[0].target.id];
      if (ph) setCurrent(ph);
    }, { rootMargin: '-25% 0% -65% 0%' });

    sections.forEach(function (s) { io.observe(s); });
  }
  document.addEventListener('callouts:rendered', setupPhaseStrip);

  /* ----------------------------- sidebar scrollspy (T-07) --------------- */

  function setupScrollspy() {
    var steps = document.querySelectorAll('section.step[id]');
    if (!steps.length) return;
    var links = {};
    document.querySelectorAll('.sidebar-list a[href^="#"]').forEach(function (a) {
      links[a.getAttribute('href').slice(1)] = a.parentElement;
    });
    var bar = document.querySelector('.sidebar-progress-bar');
    var stepsArr = Array.prototype.slice.call(steps);
    var total = stepsArr.length;

    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        var li = links[e.target.id];
        if (!li) return;
        if (e.isIntersecting) {
          document.querySelectorAll('.sidebar-list li.active').forEach(function (n) {
            n.classList.remove('active');
          });
          li.classList.add('active');
          if (bar) {
            var idx = stepsArr.indexOf(e.target);
            bar.style.width = (((idx + 1) / total) * 100) + '%';
          }
        }
      });
    }, { rootMargin: '-30% 0% -60% 0%' });

    stepsArr.forEach(function (s) { io.observe(s); });
  }
  document.addEventListener('callouts:rendered', setupScrollspy);

  /* ----------------------------- per-step footer nav (T-10) ------------- */

  function addStepFooters() {
    var steps = Array.prototype.slice.call(document.querySelectorAll('section.step'));
    steps.forEach(function (s, i) {
      if (s.querySelector('.step-foot')) return;
      var prev = steps[i - 1] || null;
      var next = steps[i + 1] || null;
      var titleOf = function (el) {
        if (!el) return '';
        var t = el.querySelector('.step-title');
        return t ? t.textContent.trim() : '';
      };
      var foot = document.createElement('div');
      foot.className = 'step-foot';
      foot.innerHTML =
        '<a class="prev" href="' + (prev ? '#' + prev.id : '#') + '"' +
        (prev ? '' : ' aria-disabled="true"') + '>' +
          '<span class="arrow">←</span><span>' + (prev ? titleOf(prev) : '') + '</span>' +
        '</a>' +
        '<span class="center">' + (i + 1) + ' of ' + steps.length + '</span>' +
        '<a class="next" href="' + (next ? '#' + next.id : '#') + '"' +
        (next ? '' : ' aria-disabled="true"') + '>' +
          '<span>' + (next ? titleOf(next) : '') + '</span><span class="arrow">→</span>' +
        '</a>';
      s.appendChild(foot);
    });
  }
  document.addEventListener('callouts:rendered', addStepFooters);

  // Expose a tiny API so editor.js and tests can re-render in place.
  window.SCManCallouts = {
    init: init,
    renderStep: renderStep,
    inferJsonPath: inferJsonPath
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
