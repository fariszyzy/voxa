'use strict';

const { EXTRA_LANGUAGE_OPTIONS } = require('./bilingual');

/**
 * Returns a self-contained script to inject into Voxa's renderer window.
 * Keeps upstream index.html 100% unmodified while adding:
 *   1. Arabic + English (mixed) and Arabic options in Settings -> Language, synced with saved config.
 *   2. Elevation status indicator in Settings -> Desktop access.
 */
function buildRendererPatchScript({ elevated, savedLang }) {
  const payload = JSON.stringify({
    elevated: Boolean(elevated),
    savedLang: savedLang || '',
    extraOptions: EXTRA_LANGUAGE_OPTIONS,
  });

  return `(function(cfg) {
  function applyLangOptions() {
    var sel = document.querySelector('#lang');
    if (!sel) return false;
    var anchor = sel.querySelector('option[value="en"]');
    var insertRef = anchor ? anchor.nextSibling : sel.firstChild;
    cfg.extraOptions.forEach(function(opt) {
      if (!sel.querySelector('option[value="' + opt.value + '"]')) {
        var el = document.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        sel.insertBefore(el, insertRef);
      }
    });
    if (cfg.savedLang && !sel.dataset.voxaUserChanged) {
      if (sel.querySelector('option[value="' + cfg.savedLang + '"]')) {
        sel.value = cfg.savedLang;
      }
    }
    if (!sel.dataset.voxaOverrideBound) {
      sel.dataset.voxaOverrideBound = '1';
      sel.addEventListener('change', function() {
        sel.dataset.voxaUserChanged = '1';
      });
    }
    return true;
  }

  function applyElevationBadge() {
    var perms = document.querySelector('#perms');
    if (!perms) return;
    var existing = document.querySelector('#voxaElevBadge');
    if (!existing) {
      existing = document.createElement('span');
      existing.id = 'voxaElevBadge';
      perms.appendChild(existing);
    }
    existing.textContent = cfg.elevated
      ? 'elevated: yes (High IL)'
      : 'elevated: no (standard)';
  }

  applyLangOptions();
  applyElevationBadge();

  if (!window.__voxaOverridesWatchers) {
    window.__voxaOverridesWatchers = true;
    // Re-apply after async boot2() finishes load()/bindSettings()/perms().
    setTimeout(function() { applyLangOptions(); applyElevationBadge(); }, 350);
    setTimeout(function() { applyLangOptions(); applyElevationBadge(); }, 1000);
    var perms = document.querySelector('#perms');
    if (perms && typeof MutationObserver !== 'undefined') {
      new MutationObserver(function() {
        if (!document.querySelector('#voxaElevBadge')) {
          applyElevationBadge();
        }
      }).observe(perms, { childList: true });
    }
  }
})(${payload});`;
}

module.exports = { buildRendererPatchScript };
