(function () {
  'use strict';

  function normalizePreference(value) {
    return value === 'gemini' || value === 'sonnet' ? value : 'default';
  }

  function modelName(model) {
    if (typeof model !== 'string' || !model) return 'Model not recorded';
    // The response canary's model has a code name rather than a version.
    if (model === 'gemini-4-hydrogen') return 'Gemini 4 Hydrogen';
    const gemini = model.match(/^gemini-(\d+\.\d+)/);
    if (gemini) return `Gemini ${gemini[1]}`;
    if (model.includes('sonnet')) return 'Sonnet';
    if (model.includes('haiku')) return 'Haiku';
    if (model.includes('opus')) return 'Opus';
    return model.slice(0, 80);
  }

  function appendInfo(container, info) {
    if (!info) return;
    const badge = document.createElement('div');
    badge.className = 'message-model';
    const actual = info.source === 'local' ? 'System response' : modelName(info.model);
    // Prefer the recorded request so older turns keep the version they asked for.
    const requested = info.requested_model ? modelName(info.requested_model)
      : info.selected === 'gemini' ? 'Gemini' : modelName(info.requested_model);
    let label = info.fallback && requested !== actual ? `${requested} → ${actual}` : actual;
    if (info.fallback && ['primary_unavailable', 'primary_rate_limited', 'primary_timeout'].includes(info.fallback_reason)) {
      label += ' · provider fallback';
    }
    if (Number.isFinite(info.latency_ms) && info.latency_ms >= 0) {
      label += ` · ${(info.latency_ms / 1000).toFixed(1)}s`;
    }
    badge.textContent = label;
    badge.title = `Selected: ${normalizePreference(info.selected)}. ${info.model || actual}`;
    container.insertBefore(badge, container.querySelector('.message-feedback'));
  }

  window.AddieChatModels = { normalizePreference, appendInfo };
})();
