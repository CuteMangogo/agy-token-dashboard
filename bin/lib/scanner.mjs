/*
 * scanner.mjs — read-only parse of Antigravity's local conversation logs.
 *
 * Source of truth (read only, never written):
 *   <brain>/<conversation-id>/.system_generated/logs/transcript.jsonl
 *
 * One JSON object per line. Observed fields:
 *   step_index, source, type, status, created_at,
 *   content, thinking, tool_calls, media, error, truncated_fields,
 *   model, input_tokens, cache_read_tokens, output_tokens
 *
 * Token semantics verified against per-step sequences across the 28 local
 * conversations on this machine:
 *   promptTokens(turn) = input_tokens + cache_read_tokens
 *   cache_read_tokens  = the cached (previously seen) prefix of that prompt
 *   output_tokens      = generated tokens, thinking included
 * So input_tokens is the *uncached delta*, and input+cache is the true size of
 * the prompt for that turn. The dashboard keeps both readings.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { measure, estimateTokens, estimateValue, cleanUserText, IMAGE_TOKENS } from './text.mjs';

export const TRANSCRIPT_REL = path.join('.system_generated', 'logs', 'transcript.jsonl');

export function defaultBrainDir() {
  return process.env.AGY_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Cheap signature; used only to drop byte-identical duplicate lines. */
function signature(o) {
  const c = typeof o.content === 'string' ? o.content : '';
  const t = typeof o.thinking === 'string' ? o.thinking : '';
  const tc = o.tool_calls ? JSON.stringify(o.tool_calls) : '';
  return [o.step_index, o.type, o.created_at, c.length, t.length, tc.length, c.slice(0, 48), t.slice(0, 32)].join('|');
}

function parseLines(text, onWarn) {
  const out = [];
  const seen = new Set();
  let bad = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      bad++;
      continue;
    }
    const sig = signature(obj);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(obj);
  }
  if (bad) onWarn?.(`跳过 ${bad} 行无法解析的 JSON`);
  return out;
}

function atMs(createdAt) {
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? t : null;
}

function mediaTokens(media) {
  if (!Array.isArray(media)) return 0;
  let total = 0;
  for (const m of media) {
    const mime = typeof m?.mime_type === 'string' ? m.mime_type : '';
    if (mime.startsWith('image/')) total += IMAGE_TOKENS;
  }
  return total;
}

function isTruncated(raw) {
  return Array.isArray(raw.truncated_fields) && raw.truncated_fields.length > 0;
}

/**
 * 一行可读摘要，给明细列表用。
 * 工具结果里常带 "Created At: … / Completed At: …" 这类簿记噪声，先剥掉。
 */
function buildPreview(type, content, thinking, errorText) {
  let text;
  if (type === 'USER_INPUT') {
    text = cleanUserText(content);
  } else {
    text = content || thinking || errorText;
    text = text
      .replace(/(?:Created|Completed|Updated) At:\s*\S+/g, ' ')
      .replace(/<USER_REQUEST>|<\/USER_REQUEST>/g, ' ')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, ' ');
  }
  if (!text) return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 220);
}

/* ------------------------------------------------------------------ */
/* Raw layer                                                           */
/* ------------------------------------------------------------------ */

/** Read one conversation's transcript as raw records. Never throws. */
export function readRawConversation(convId, warn) {
  const brainDir = defaultBrainDir();
  const file = path.join(brainDir, convId, TRANSCRIPT_REL);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    warn?.(`读取失败 ${convId.slice(0, 8)}: ${err.code || err.message}`);
    return null;
  }
  const raws = parseLines(text, msg => warn?.(`${convId.slice(0, 8)}: ${msg}`));
  if (!raws.length) return null;

  raws.sort((a, b) => {
    const ta = atMs(a.created_at) ?? 0;
    const tb = atMs(b.created_at) ?? 0;
    return ta - tb || (num(a.step_index) ?? 0) - (num(b.step_index) ?? 0);
  });

  return {
    id: convId,
    file,
    bytes: stat.size,
    mtimeMs: stat.mtimeMs,
    raws,
  };
}

/** Scan the whole brain directory at the raw layer. */
export function scanRaw({ brainDir = defaultBrainDir(), warn } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch (err) {
    return { brainDir, conversations: [], error: `无法读取 brain 目录：${err.code || err.message}` };
  }
  const conversations = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const conv = readRawConversation(entry.name, warn);
    if (conv) conversations.push(conv);
  }
  return { brainDir, conversations, error: null };
}

/* ------------------------------------------------------------------ */
/* Normalised layer                                                    */
/* ------------------------------------------------------------------ */

/**
 * Normalise one raw record. `model` is the (auto-calibrated) estimator used
 * for every field that has no real usage numbers attached.
 */
export function normaliseRecord(raw, model) {
  const type = typeof raw.type === 'string' ? raw.type : 'UNKNOWN';
  const source = typeof raw.source === 'string' ? raw.source : '';
  const status = typeof raw.status === 'string' ? raw.status : '';
  const at = atMs(raw.created_at);
  const content = typeof raw.content === 'string' ? raw.content : '';
  const thinking = typeof raw.thinking === 'string' ? raw.thinking : '';
  const errorText = typeof raw.error === 'string' ? raw.error : '';
  const toolJson = raw.tool_calls ? JSON.stringify(raw.tool_calls) : '';

  const buckets = { user: 0, thinking: 0, reply: 0, tools: 0, system: 0 };

  if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
    buckets.user = estimateTokens(content, model) + mediaTokens(raw.media);
  } else if (type === 'PLANNER_RESPONSE') {
    buckets.thinking = estimateTokens(thinking, model);
    buckets.reply = estimateTokens(content, model);
    buckets.tools = estimateValue(raw.tool_calls, model);
  } else if (type === 'GENERIC') {
    buckets.tools = estimateTokens(content, model) + estimateValue(raw.media, model);
  } else if (type === 'ERROR_MESSAGE') {
    buckets.system = estimateTokens(errorText || content, model);
  } else {
    buckets.system = estimateTokens(content, model) + estimateTokens(errorText, model);
  }

  const isModelCall = type === 'PLANNER_RESPONSE';
  const input = isModelCall ? num(raw.input_tokens) : null;
  const cacheRead = isModelCall ? num(raw.cache_read_tokens) : null;
  const output = isModelCall ? num(raw.output_tokens) : null;
  const hasUsage = input !== null || cacheRead !== null || output !== null;

  const real = hasUsage
    ? {
        input: input ?? 0,
        cacheRead: cacheRead ?? 0,
        output: output ?? 0,
        prompt: (input ?? 0) + (cacheRead ?? 0),
        total: (input ?? 0) + (cacheRead ?? 0) + (output ?? 0),
      }
    : null;

  const est = buckets.user + buckets.thinking + buckets.reply + buckets.tools + buckets.system;
  const chars = content.length + thinking.length + toolJson.length + errorText.length;
  const truncated = isTruncated(raw);

  const preview = buildPreview(type, content, thinking, errorText);

  let fit = null;
  if (hasUsage && output !== null && !truncated) {
    const m = measure([thinking, content, toolJson].filter(Boolean).join('\n'));
    if (m.chars > 0) fit = { cjk: m.cjk, nonCjk: m.nonCjk, tokens: output };
  }

  return {
    step: num(raw.step_index) ?? 0,
    type,
    source,
    status,
    at,
    createdAt: typeof raw.created_at === 'string' ? raw.created_at : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    buckets,
    est,
    chars,
    mediaCount: Array.isArray(raw.media) ? raw.media.length : 0,
    toolCount: Array.isArray(raw.tool_calls) ? raw.tool_calls.length : 0,
    real,
    hasUsage: !!real,
    truncated,
    pending: status === 'RUNNING',
    failed: status === 'ERROR' || status === 'INVALID' || type === 'ERROR_MESSAGE',
    title: type === 'USER_INPUT' ? cleanUserText(content) : '',
    preview,
    fit,
  };
}

/** Normalise a whole raw conversation. */
export function normaliseConversation(rawConv, model) {
  const records = rawConv.raws.map(r => normaliseRecord(r, model));
  const fitSamples = [];
  for (const r of records) if (r.fit) fitSamples.push(r.fit);
  return {
    id: rawConv.id,
    file: rawConv.file,
    bytes: rawConv.bytes,
    mtimeMs: rawConv.mtimeMs,
    records,
    fitSamples,
  };
}
