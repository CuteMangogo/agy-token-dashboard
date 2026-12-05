/*
 * text.mjs — Token estimation for Antigravity transcript text.
 *
 * Antigravity's transcript.jsonl carries *real* usage on some records
 * (`input_tokens`, `cache_read_tokens`, `output_tokens`). Those are used
 * verbatim whenever present. For records with no usage fields we fall back to
 * a local estimator.
 *
 * The estimator is a two-class linear model over UTF-16 code units:
 *
 *     tokens ≈ CJK_PER_CHAR * cjkChars + NON_CJK_PER_CHAR * nonCjkChars
 *
 * The default coefficients were fitted by weighted least squares against every
 * transcript record on this machine that carries a real `output_tokens` value
 * (see `fitEstimator` below, which re-fits at runtime on the live corpus). The
 * constants below are only the cold-start fallback.
 *
 * Measured on the local corpus: +0.7% aggregate bias, ~22% token-weighted MAPE.
 * This is an estimate, and the dashboard says so.
 */

export const COLD_START_MODEL = Object.freeze({
  cjkPerChar: 1.2519,
  nonCjkPerChar: 0.531,
  samples: 0,
  mape: null,
  fitted: false,
});

/** Images are billed by tile count, not by characters. */
export const IMAGE_TOKENS = 258;

const CJK_RE = /[\u1100-\u11ff\u2e80-\u2fdf\u3040-\u30ff\u3130-\u318f\u3400-\u4dbf\u4e00-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;

/** Classify a string into CJK vs non-CJK code unit counts. */
export function measure(text) {
  if (!text) return { cjk: 0, nonCjk: 0, chars: 0 };
  let cjk = 0;
  let nonCjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (CJK_RE.test(text[i])) cjk++;
    else nonCjk++;
  }
  return { cjk, nonCjk, chars: cjk + nonCjk };
}

/** Estimate tokens for one string under `model`. */
export function estimateTokens(text, model = COLD_START_MODEL) {
  const m = measure(text);
  if (!m.chars) return 0;
  const t = m.cjk * model.cjkPerChar + m.nonCjk * model.nonCjkPerChar;
  return Math.max(1, Math.round(t));
}

/** Estimate tokens for an arbitrary JSON-ish value (stable, compact). */
export function estimateValue(value, model = COLD_START_MODEL) {
  if (value === undefined || value === null) return 0;
  const text = typeof value === 'string' ? value : safeStringify(value);
  return estimateTokens(text, model);
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Re-fit the two-class estimator by weighted least squares.
 * `samples` = [{ cjk, nonCjk, tokens }]; weights are the token counts, so the
 * fit minimises aggregate token error rather than per-record error.
 *
 * Returns the cold-start model when the sample is too small or degenerate.
 */
export function fitEstimator(samples) {
  const usable = samples.filter(
    s => s && s.tokens > 0 && s.cjk + s.nonCjk > 0 && Number.isFinite(s.tokens),
  );
  if (usable.length < 20) return { ...COLD_START_MODEL };

  let a11 = 0;
  let a12 = 0;
  let a22 = 0;
  let y1 = 0;
  let y2 = 0;
  for (const s of usable) {
    const w = s.tokens;
    a11 += w * s.cjk * s.cjk;
    a12 += w * s.cjk * s.nonCjk;
    a22 += w * s.nonCjk * s.nonCjk;
    y1 += w * s.cjk * s.tokens;
    y2 += w * s.nonCjk * s.tokens;
  }
  const det = a11 * a22 - a12 * a12;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-6) return { ...COLD_START_MODEL };

  const cjkPerChar = (y1 * a22 - y2 * a12) / det;
  const nonCjkPerChar = (a11 * y2 - a12 * y1) / det;

  // Reject physically impossible fits (negative or wildly out of range).
  if (
    !Number.isFinite(cjkPerChar) ||
    !Number.isFinite(nonCjkPerChar) ||
    cjkPerChar <= 0.2 ||
    cjkPerChar > 6 ||
    nonCjkPerChar <= 0.05 ||
    nonCjkPerChar > 3
  ) {
    return { ...COLD_START_MODEL };
  }

  const model = { cjkPerChar, nonCjkPerChar, samples: usable.length, mape: null, fitted: true };
  let absErr = 0;
  let total = 0;
  for (const s of usable) {
    const pred = s.cjk * cjkPerChar + s.nonCjk * nonCjkPerChar;
    absErr += Math.abs(pred - s.tokens);
    total += s.tokens;
  }
  model.mape = total > 0 ? absErr / total : null;
  return model;
}

/** Strip Antigravity's XML-ish wrappers so a request reads as a title. */
export function cleanUserText(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw;
  const request = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (request) text = request[1];
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, ' ')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, ' ')
    .replace(/<[^>]{1,80}>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}
