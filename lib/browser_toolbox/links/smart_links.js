// SPDX-License-Identifier: GPL-3.0-or-later
// 只处理调用方提供的元数据；不读取页面、请求网址或保存原始链接。
const TRACKING_KEYS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "gclid",
  "fbclid",
  "msclkid",
  "yclid",
  "ttclid",
  "twclid",
  "mc_cid",
  "mc_eid",
]);
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_INSPECTION_BYTES = 4 * MAX_OUTPUT_BYTES;
const MAX_TOTAL_INPUT_BYTES = 8 * MAX_OUTPUT_BYTES;
const MAX_FIELDS = 4096;
const MAX_TITLE_LENGTH = 16 * 1024;
const MAX_TITLE_URLS = 16;
const MAX_TRACKED_TITLE_VALUES = 256;
const MAX_SENSITIVE_MATCH_WORK = 64 * MAX_OUTPUT_BYTES;
const MAX_NESTED_DEPTH = 4;
const encoder = new TextEncoder();

// 字段名按语义检查，删除跟踪参数时仍只匹配原串中的精确小写名称。
const normalizedName = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const BUSINESS_ID_NAME =
  /^(?:news|goods|business|class|address|process|status|analysis|axis|assess)[^a-z0-9]*id$/i;
const isSessionIdName = (name) => {
  const normalized = normalizedName(name);
  // 独立 sess 及其连写变体按会话处理，常见动词 assess 不作为会话名。
  if (/(?:^|[^a-z0-9])(?:sid|sess)$/i.test(name)) return true;
  if (normalized.endsWith("sess") && !/^(?:re)?assess$/.test(normalized)) return true;
  if (!normalized.endsWith("sid")) return false;
  // 独立 sid、驼峰 Sid 及明确分词的 s_id、sess_id 优先于业务词。
  if (
    /(?:^|[^a-z0-9])sid$/i.test(name) || /[a-z0-9]S[iI][dD]$/.test(name) ||
    /(?:^|[^a-z0-9])s[^a-z0-9]+id$/i.test(name) ||
    /(?:^|[a-z0-9])S[^a-z0-9]+[iI][dD]$/.test(name) ||
    /(?:^|[^a-z0-9])sess[^a-z0-9]*id$/i.test(name) ||
    /Sess[^a-z0-9]*[iI][dD]$/.test(name) ||
    /(?:^|[a-z0-9])SESS[^a-z0-9]*[iI][dD]$/.test(name) ||
    /phpsess[^a-z0-9]*id$/i.test(name)
  ) return true;
  // 只豁免完整常见业务词和明确分开的 id；其他连写无法确认，进入复核。
  if (BUSINESS_ID_NAME.test(name) || /[^a-z0-9]id$/i.test(name)) return false;
  return true;
};
const isSessionName = (name) => {
  const normalized = normalizedName(name);
  return /(?:token|password|passwd|secret|authorization|credential|session|sessionid|apikey|accesskey|privatekey|secretkey|jwt)$/
    .test(normalized) || /^(?:auth|access)$/.test(normalized) || isSessionIdName(name);
};
const isSignatureName = (name) =>
  /^(?:sig|signature|xamzsignature|xgoogsignature|xamzcredential|xgoogcredential|keypairid|awsaccesskeyid|googleaccessid)$/
    .test(
      normalizedName(name),
    );
const isCallbackName = (name) =>
  /^(?:code|state|auth)$/.test(normalizedName(name)) ||
  isSessionName(name) || isSignatureName(name);
const isCallbackPath = (path) =>
  /(?:^|[\/#])(?:oauth2?|callback|authorize|authorization|login|signin|sso|openid)(?:[\/#?]|$)/i
    .test(path);
const isSensitivePathName = (name) =>
  /^(?:token|accesstoken|refreshtoken|authtoken|idtoken|password|passwd|secret|clientsecret|apikey|accesskey|privatekey|secretkey|credential|session|sessionid|sid|jwt|auth|access)$/
    .test(normalizedName(name)) || isSessionIdName(name);
const knownSecret = (value) =>
  /-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----|\bBearer\s+[^\s&]+/i.test(value) ||
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:$|[^A-Za-z0-9_-])/
    .test(value) ||
  /(?:^|[^A-Za-z0-9_-])(?:gh[pousr]_|sk-(?:proj-)?|sk_(?:live|test)_|xox[baprs]-|AIza)[A-Za-z0-9_-]{12,}/
    .test(value);
// 候选名只扫描一次；赋值符和空格逐字符检查，避免长输入上的回溯。
const ASSIGNMENT_NAME = /(?:^|[?&#;/\s"'=])([^?&#;/\s"'=:]+)/g;
function* assignments(value, classify = isSessionName) {
  for (const match of value.matchAll(ASSIGNMENT_NAME)) {
    let at = match.index + match[0].length;
    if (value[at] === '"' || value[at] === "'") at++;
    while (at < value.length && /\s/u.test(value[at])) at++;
    if (value[at] !== "=" && value[at] !== ":") continue;
    at++;
    while (at < value.length && /\s/u.test(value[at])) at++;
    if (at >= value.length || value[at] === "&") continue;
    const reason = classify(match[1]);
    if (reason) yield { start: at, reason };
  }
}
const sessionAssignment = (value) =>
  (value.includes("=") || value.includes(":")) && !assignments(value).next().done;
const signatureAssignment = (value) =>
  /(?:^|[?&#;/\s"'])(?:x[-_]?amz[-_]?signature|x[-_]?goog[-_]?signature|signature|sig)["']?\s*[:=]/i
    .test(value);

function decodingStages(value) {
  const stages = [value];
  let current = value;
  // 原始百分号和 UTF-8 必须可解析；后续只解码确实存在的转义，限制层数。
  if (current.includes("%")) {
    current = decodeURIComponent(current);
    stages.push(current);
  }
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(current); i++) {
    current = decodeURIComponent(current);
    stages.push(current);
  }
  if (/%[0-9a-f]{2}/i.test(current)) throw new Error("ambiguous encoding");
  return stages;
}

function hasSensitiveSegments(value) {
  const pieces = value.split(/[\/#?&;]/);
  return pieces.some((piece, index) =>
    index > 0 && piece && isSensitivePathName(pieces[index - 1])
  );
}

function hasSensitivePath(path, checkAssignments = true) {
  return decodingStages(path).some((value) =>
    knownSecret(value) || checkAssignments && sessionAssignment(value) || hasSensitiveSegments(value)
  );
}

function fieldsOf(query) {
  let count = 1;
  for (let at = query.indexOf("&"); at >= 0; at = query.indexOf("&", at + 1)) {
    if (++count > MAX_FIELDS) throw new Error("too many fields");
  }
  return query.split("&").map((raw) => {
    const equals = raw.indexOf("=");
    const rawKey = equals < 0 ? raw : raw.slice(0, equals);
    const rawValue = equals < 0 ? "" : raw.slice(equals + 1);
    return {
      raw,
      rawKey,
      rawValue,
      keys: decodingStages(rawKey.replace(/\+/g, " ")),
      values: decodingStages(rawValue.replace(/\+/g, " ")),
    };
  });
}

function inspectFields(fields, callback, depth, base, rememberNested, budget) {
  if (!fields.length) return "";
  let problem = "";
  if (
    callback && fields.some((field) =>
      field.keys.some(isCallbackName) ||
      [...field.keys, ...field.values].some((value) =>
        !assignments(value, isCallbackName).next().done
      )
    )
  ) problem = "callback";
  if (!problem && fields.some((field) => field.keys.some(isSignatureName))) {
    problem = "signature";
  }
  for (const field of fields) {
    for (const value of field.values) {
      // 相对跳转也可能省略开头的斜线，如 accounts/callback?code=...。
      const nested = /^(?:https?:\/\/|\/|\?|#|\.\.?\/)/i.test(value) ||
        /[\/?#]/.test(value) && (isCallbackPath(value) || hasSensitiveSegments(value));
      if (!nested) continue;
      if (depth >= MAX_NESTED_DEPTH) {
        // 更深层的值无法收集，整批都不能再可靠判断是否含有回显。
        budget.remaining = -1;
        return problem || "nested";
      }
      // 很多短相对地址可能反复展开同一长路径。整条来源的各级跳转共用上界。
      budget.remaining -= base.length + value.length;
      if (budget.remaining < 0) return problem || "nested";
      let resolved;
      try {
        resolved = new URL(value, base).href;
      } catch (_) {
        problem ||= "nested";
        break;
      }
      const nestedResult = inspectUrl(resolved, false, depth + 1, false, budget);
      if (nestedResult.reason || nestedResult.review) {
        rememberNested(nestedResult);
        problem ||= "nested";
      }
      break;
    }
  }
  if (problem) return problem;
  if (fields.some((field) => [...field.keys, ...field.values].some(signatureAssignment))) {
    return "signature";
  }
  if (
    fields.some((field) =>
      field.keys.some(isSessionName) && field.values.at(-1).includes(";") ||
      [...field.keys, ...field.values].some((value) =>
        knownSecret(value) || sessionAssignment(value)
      )
    )
  ) return "session";
  return "";
}

function excluded(reason, tooLarge = false) {
  return { reason, review: false, tooLarge };
}

function inspectUrl(raw, stripTracking, depth = 0, includeReviewDetails = false, budget = { remaining: MAX_TOTAL_INPUT_BYTES }) {
  if (typeof raw !== "string" || !raw) return excluded("invalid");
  if (!/^https?:\/\//i.test(raw)) {
    return excluded(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? "restricted" : "malformed");
  }
  if (raw.length > MAX_INSPECTION_BYTES || encoder.encode(raw).length > MAX_INSPECTION_BYTES) {
    return excluded("invalid", true);
  }
  if (/[\u0000-\u0020\u007f-\u009f\\\u202a-\u202e\u2066-\u2069]/.test(raw)) {
    return excluded("malformed");
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return excluded("malformed");
  }
  if (!parsed.hostname || !["http:", "https:"].includes(parsed.protocol)) {
    return excluded("malformed");
  }
  const authorityStart = raw.indexOf("//") + 2;
  const restStart = raw.slice(authorityStart).search(/[/?#]/);
  const authorityEnd = restStart < 0 ? raw.length : authorityStart + restStart;
  const authority = raw.slice(authorityStart, authorityEnd);
  const at = authority.lastIndexOf("@");
  const rawTail = raw.slice(authorityEnd);
  const hashAt = rawTail.indexOf("#");
  const beforeHash = hashAt < 0 ? rawTail : rawTail.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : rawTail.slice(hashAt);
  const queryAt = beforeHash.indexOf("?");
  const path = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt);
  const hasQuery = queryAt >= 0;
  const rawQuery = hasQuery ? beforeHash.slice(queryAt + 1) : "";

  try {
    decodingStages(authority);
    let sensitiveValues = null, sensitiveOverflow = false;
    const rememberSensitive = (value, reason) => {
      if (value) {
        sensitiveValues ||= new Map();
        if (!sensitiveValues.has(value)) {
          if (sensitiveValues.size >= MAX_TRACKED_TITLE_VALUES) sensitiveOverflow = true;
          else sensitiveValues.set(value, reason);
        }
      }
    };
    const rememberNested = (result) => {
      sensitiveOverflow ||= result.sensitiveOverflow === true;
      for (const [value, reason] of result.sensitiveValues || []) {
        rememberSensitive(value, reason);
      }
    };
    const rememberValue = (value, reason) => {
      rememberSensitive(value, reason);
      // 带引号的赋值、片段和分号分隔的参数可能只回显值本身。
      const literal = value.trim().match(/^["']?([^"';&#,]+)/)?.[1];
      if (literal && literal !== value) rememberSensitive(literal, reason);
    };
    let remaining = MAX_SENSITIVE_MATCH_WORK;
    const rememberAssignments = (fields, callback) => {
      // 保留被排除项的明确赋值。code 和 state 只在授权回调里具有敏感含义。
      const classify = (key) =>
        isSignatureName(key)
          ? "signature"
          : isSessionName(key)
          ? "session"
          : callback && isCallbackName(key)
          ? "callback"
          : "";
      for (const field of fields) {
        const direct = classify(field.keys.at(-1));
        if (direct) rememberValue(field.values.at(-1), direct);
        for (const value of [field.keys.at(-1), field.values.at(-1)]) {
          const separator = /[\s&]/g;
          let end = 0;
          for (const { start, reason } of assignments(value, classify)) {
            if (start >= end) {
              separator.lastIndex = start;
              end = separator.exec(value)?.index ?? value.length;
            }
            remaining -= end - start;
            if (remaining < 0) sensitiveOverflow = true;
            else rememberValue(value.slice(start, end), reason);
            if (sensitiveOverflow) break;
          }
          if (sensitiveOverflow) break;
        }
        if (sensitiveOverflow) break;
      }
    };
    const rememberPath = (pathValue) => {
      const stages = decodingStages(pathValue);
      for (const stage of stages) {
        const pieces = stage.split(/[\/#?&;]/);
        for (let i = 1; i < pieces.length; i++) {
          if (pieces[i] && isSensitivePathName(pieces[i - 1])) {
            let value = pieces[i];
            try {
              value = decodingStages(value).at(-1);
            } catch (_) {
              // 已解码阶段中的字面百分号无需再次解码。
            }
            rememberSensitive(value, "session");
            if (sensitiveOverflow) break;
          }
        }
        if (sensitiveOverflow) break;
      }
      rememberAssignments([{ keys: [""], values: stages }]);
    };
    if (at >= 0) {
      const credentials = authority.slice(0, at);
      const colon = credentials.indexOf(":");
      const parts = colon < 0
        ? [credentials]
        : [credentials.slice(0, colon), credentials.slice(colon + 1)];
      for (const part of parts) rememberSensitive(decodingStages(part).at(-1), "credentials");
    }
    const fields = hasQuery ? fieldsOf(rawQuery) : [];
    const callback = decodingStages(path).some(isCallbackPath);
    const base = parsed.origin + path;
    // 排除原因按原顺序取第一项，但不能漏掉同一网址其他位置的敏感值。
    let problem = hasSensitivePath(path) ? "path" : "";
    if (problem) rememberPath(path);
    const queryProblem = inspectFields(fields, callback, depth, base, rememberNested, budget);
    problem ||= queryProblem;
    let safeHash = hash;
    let fragmentReview = false;
    if (hash) {
      const fragment = hash.slice(1);
      if (hasSensitivePath(fragment, false)) {
        rememberPath(fragment);
        problem ||= "path";
      }
      const fragmentStages = decodingStages(fragment);
      const fragmentCallback = callback || fragmentStages.some(isCallbackPath);
      for (const stage of fragmentStages) {
        // 片段的问号前若已有赋值，也须检查，不能将其当作普通路由丢掉。
        const at = stage.indexOf("?");
        const prefix = at < 0 ? "" : stage.slice(0, at);
        const fragmentFields = fieldsOf(
          (prefix.includes("=") ? prefix + "&" : "") + stage.slice(at + 1),
        );
        const fragmentProblem = inspectFields(
          fragmentFields,
          fragmentCallback,
          depth,
          base,
          rememberNested,
          budget,
        );
        problem ||= fragmentProblem;
        if (problem) {
          rememberAssignments(fragmentFields, fragmentCallback);
          continue;
        }
        for (const field of fragmentFields) {
          if (field.keys.some(isSessionName)) {
            rememberValue(field.values.at(-1), "session");
            safeHash = "";
            fragmentReview = true;
          }
        }
      }
    }
    if (problem) {
      rememberAssignments(fields, callback);
      sensitiveOverflow ||= budget.remaining < 0;
      return { ...excluded(problem), sensitiveValues, sensitiveOverflow };
    }

    let reviewReason = at >= 0 ? "credentials" : fragmentReview ? "session" : "";
    let removed = 0;
    const removedValues = [];
    const removedKeys = [];
    const kept = [];
    for (const field of fields) {
      const sensitive = field.keys.some(isSessionName);
      const tracking = stripTracking && TRACKING_KEYS.has(field.rawKey);
      if (sensitive || tracking) {
        if (sensitive) {
          reviewReason ||= "session";
          rememberValue(field.values.at(-1), "session");
        }
        if (tracking) {
          removed++;
          removedKeys.push(field.rawKey);
        }
        removedValues.push(...new Set([field.rawValue, ...field.values].filter(Boolean)));
      } else {
        kept.push(field.raw);
      }
    }
    const prefix = raw.slice(0, authorityStart) + (at < 0 ? authority : authority.slice(at + 1));
    const query = hasQuery && (kept.length || !fields.length) ? `?${kept.join("&")}` : "";
    const result = {
      url: prefix + path + query + safeHash,
      host: parsed.host,
      review: Boolean(reviewReason),
      reviewReason,
      removed,
      removedValues,
      sensitiveValues,
      sensitiveOverflow,
      removedKeys,
    };
    if (includeReviewDetails) {
      result.removedKeys = [...new Set(removedKeys)];
      result.keptParts = removed ? [...kept.filter(Boolean), ...(safeHash ? [safeHash] : [])] : [];
    }
    return result;
  } catch (_) {
    return excluded("malformed");
  }
}

function matchingSensitiveValue(value, sensitiveValues, formValue = value, ignoreCase = false) {
  const variants = /%[0-9a-f]{2}/i.test(value) ? decodingStages(value) : [value];
  if (formValue !== value) {
    variants.push(...(/%[0-9a-f]{2}/i.test(formValue) ? decodingStages(formValue) : [formValue]));
  }
  const candidates = ignoreCase ? variants.map((part) => part.toLowerCase()) : variants;
  for (const [secret, reason] of sensitiveValues) {
    const expected = ignoreCase ? secret.toLowerCase() : secret;
    if (candidates.some((candidate) => containsWholeValue(candidate, expected, true))) {
      return reason;
    }
  }
  return "";
}

function sensitiveUrlForms(url) {
  const hashAt = url.indexOf("#");
  const queryAt = url.indexOf("?");
  const beforeHash = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  const hasQuery = queryAt >= 0 && (hashAt < 0 || queryAt < hashAt);
  const prefix = hasQuery ? beforeHash.slice(0, queryAt) : beforeHash;
  // 查询中的 + 表示空格；路径和普通锚点里的 + 可以是字面字符。
  const query = hasQuery ? beforeHash.slice(queryAt).replace(/\+/g, " ") : "";
  const literalHash = prefix + query + hash;
  const formHash = hash.includes("+") ? prefix + query + hash.replace(/\+/g, " ") : literalHash;
  return [literalHash, formHash];
}

function matchingSensitiveUrlPart(url, symbolValues) {
  if (!symbolValues.size) return "";
  const authorityStart = url.indexOf("//") + 2;
  const restStart = url.slice(authorityStart).search(/[/?#]/);
  const authorityEnd = restStart < 0 ? url.length : authorityStart + restStart;
  const authority = url.slice(authorityStart, authorityEnd);
  const tail = url.slice(authorityEnd);
  const hashAt = tail.indexOf("#");
  const beforeHash = hashAt < 0 ? tail : tail.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : tail.slice(hashAt + 1);
  const queryAt = beforeHash.indexOf("?");
  const path = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt);
  const fields = queryAt < 0 ? [] : fieldsOf(beforeHash.slice(queryAt + 1));
  const parts = [
    ...authority.split(/[.:]/),
    ...path.split("/"),
    ...fields.flatMap((field) => [field.keys.at(-1), field.values.at(-1)]),
    ...hash.split(/[/?&=;]/),
  ];
  for (const part of parts) {
    const reason = matchingSensitiveValue(part, symbolValues, part.replace(/\+/g, " "));
    if (reason) return reason;
  }
  return "";
}

function containsWholeValue(text, value, sensitive = false) {
  if (!value) return false;
  if (sensitive && value.length < 12 && !/[\p{L}\p{N}_]/u.test(value)) {
    if (text === value) return true;
    if (!value.trim()) return false;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
      const before = at ? text[at - 1] : "";
      const after = text[at + value.length] || "";
      if ((!before || /\s/u.test(before)) && (!after || /\s/u.test(after))) return true;
    }
    return false;
  }
  // 较长的敏感值、混合值、全大写值和长编号紧贴其他文字时也不能回流。
  // 短值和普通词仍要求完整词边界，避免将 mail 误判为 Email。
  if (
    sensitive && value.length >= 12 ||
    value.length >= 6 && /[a-z]/i.test(value) && /[0-9]/.test(value) ||
    value.length >= 8 && /[a-z]/.test(value) && /[A-Z]/.test(value) ||
    value.length >= 8 && /^[A-Z]+$/.test(value) ||
    value.length >= 10 && /^[0-9]+$/.test(value)
  ) {
    return text.includes(value);
  }
  const word = sensitive ? /[\p{L}\p{N}_-]/u : /[\p{L}\p{N}_]/u;
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    const before = at ? text[at - 1] : "";
    const after = text[at + value.length] || "";
    if ((!before || !word.test(before)) && (!after || !word.test(after))) return true;
  }
  return false;
}

function safeTitle(rawTitle, rawUrl, result) {
  const original = typeof rawTitle === "string" ? rawTitle : "";
  if (
    original.length > MAX_TITLE_LENGTH || result.removedValues.length > MAX_TRACKED_TITLE_VALUES
  ) {
    return { title: result.host, review: true };
  }
  let title = original.replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .trim();
  if (!title || title === rawUrl) return { title: result.host, review: false };
  if (result.review) return { title: result.host, review: false };
  title = title.split(rawUrl).join(result.url);
  let variants;
  try {
    variants = /%[0-9a-f]{2}/i.test(title) ? decodingStages(title) : [title];
  } catch (_) {
    return { title: result.host, review: true };
  }
  let titleUrlCount = 0;
  const suspicious = variants.some((value) =>
    knownSecret(value) ||
    sessionAssignment(value) || signatureAssignment(value) ||
    /https?:\/\/[^\s/@]+@/i.test(value) ||
    result.removedValues.some((removed) => containsWholeValue(value, removed)) ||
    [...value.matchAll(/https?:\/\/\S+/gi)].some(([url]) => {
      if (++titleUrlCount > MAX_TITLE_URLS) return true;
      const found = inspectUrl(url, false);
      return Boolean(found.reason || found.review);
    })
  );
  const hiddenControls =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/
      .test(original);
  return suspicious || hiddenControls
    ? { title: result.host, review: true }
    : { title, review: false };
}

function markdownTitle(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/[\\`*_{}\[\]()#+.!|~\-]/g, "\\$&");
}

function markdownTarget(value) {
  return value.replace(/&/g, "&amp;").replace(/[()<>\\]/g, "\\$&");
}

// 列表只需要安全的展示字段，不必为每一行生成剪贴板文本和位置索引。
// 有清理、凭据或跨字段回显风险时仍走完整处理，批量分享始终由 buildLinkOutput 复核。
export function inspectDisplayLink({ url, title }) {
  const result = inspectUrl(url, false);
  if (result.reason) return { title: "", url: "", status: "excluded", reason: result.reason };
  if (result.review || result.sensitiveValues || result.sensitiveOverflow) {
    const row = buildLinkOutput([{ url, title }], { format: "url" }).rows[0];
    return { title: row.title, url: row.url, status: row.status, reason: row.reason };
  }
  const safe = safeTitle(title, url, result);
  return {
    title: safe.title,
    url: result.url,
    status: safe.review ? "review" : "kept",
    reason: safe.review ? "title" : "",
  };
}

export function buildLinkOutput(items, options = {}) {
  const input = Array.isArray(items) ? items : [];
  const format = ["url", "title", "markdown"].includes(options?.format)
    ? options.format
    : "markdown";
  const stripTracking = options?.stripTracking === true;
  const merge = options?.merge === true;
  const includeReviewDetails = options?.includeReviewDetails === true;
  const rows = [];
  const included = [];
  const seen = new Set();
  let excludedCount = 0, merged = 0, review = false, tooLarge = false, inputBytes = 0;
  const inspected = [];
  const sensitiveValues = new Map();
  let sensitiveOverflow = false;
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    let result;
    if (item?.invalid === true) result = excluded("invalid");
    else if (typeof item?.url === "string" && item.url.length <= MAX_INSPECTION_BYTES) {
      inputBytes += encoder.encode(item.url).length;
      if (typeof item.title === "string" && item.title.length <= MAX_TITLE_LENGTH) {
        inputBytes += encoder.encode(item.title).length;
      }
      result = inputBytes > MAX_TOTAL_INPUT_BYTES
        ? excluded("invalid", true)
        : inspectUrl(item.url, stripTracking, 0, includeReviewDetails);
    } else result = inspectUrl(item?.url, stripTracking);
    inspected.push(result);
    sensitiveOverflow ||= result.sensitiveOverflow === true;
    for (const [value, reason] of result.sensitiveValues || []) {
      if (sensitiveValues.has(value)) continue;
      if (sensitiveValues.size >= MAX_TRACKED_TITLE_VALUES) sensitiveOverflow = true;
      else sensitiveValues.set(value, reason);
    }
  }
  const symbolValues = new Map(
    [...sensitiveValues].filter(([value]) => value.length < 12 && !/[\p{L}\p{N}_]/u.test(value)),
  );

  // 同批其他项也可能回显已删除的值；无法检查的项不猜测、不输出。
  let remainingSensitiveWork = MAX_SENSITIVE_MATCH_WORK;
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    let result = inspected[index];
    tooLarge ||= result.tooLarge === true;
    if (!result.reason && (sensitiveValues.size || sensitiveOverflow)) {
      const fallbackReason = result.reviewReason || sensitiveValues.values().next().value || "nested";
      const titleLength = typeof item?.title === "string"
        ? Math.min(item.title.length, MAX_TITLE_LENGTH)
        : 0;
      const work = (result.url.length * 6 + titleLength * 3 + result.host.length * 2 +
        result.removedKeys.join("").length) * sensitiveValues.size;
      let match = fallbackReason;
      if (!sensitiveOverflow && work <= remainingSensitiveWork) {
        remainingSensitiveWork -= work;
        try {
          const [literalHash, formHash] = sensitiveUrlForms(result.url);
          match = matchingSensitiveValue(literalHash, sensitiveValues, formHash) ||
            matchingSensitiveValue(result.host, sensitiveValues, result.host, true) ||
            matchingSensitiveValue(result.removedKeys.join(" "), sensitiveValues) ||
            matchingSensitiveUrlPart(result.url, symbolValues);
        } catch (_) {
          // 不能可靠比较编码时，按相应敏感原因跳过。
        }
      }
      if (match) result = excluded(match);
    }
    if (result.reason) {
      excludedCount++;
      const row = {
        index,
        title: "",
        host: "",
        url: "",
        status: "excluded",
        reason: result.reason,
        start: null,
        end: null,
      };
      if (includeReviewDetails && item?.invalid === true) {
        row.invalidReason = ["closed", "navigated", "invalid"].includes(item.invalidReason)
          ? item.invalidReason
          : "invalid";
      }
      rows.push(row);
      continue;
    }
    // 部分 Markdown 解析器会对这些仍被 URL 接口保留的字符重新编码，
    // 例如将 IPv6 主机方括号编码进主机名；无法证明目标一致时不输出。
    if (format === "markdown" && /[\[\]^|`{}]/.test(new URL(result.url).href)) {
      excludedCount++;
      rows.push({
        index,
        title: "",
        host: "",
        url: "",
        status: "excluded",
        reason: "malformed",
        start: null,
        end: null,
      });
      continue;
    }
    let safe = safeTitle(item?.title, item.url, result);
    if (sensitiveValues.size && !safe.review) {
      try {
        if (matchingSensitiveValue(safe.title, sensitiveValues)) {
          safe = { title: result.host, review: true };
        }
      } catch (_) {
        safe = { title: result.host, review: true };
      }
    }
    const needsReview = result.review || safe.review;
    review ||= needsReview;
    const duplicate = merge && seen.has(result.url);
    const status = duplicate
      ? "merged"
      : needsReview
      ? "review"
      : result.removed
      ? "cleaned"
      : "kept";
    const reason = duplicate
      ? "merged"
      : result.reviewReason || (safe.review ? "title" : result.removed ? "tracking" : "");
    const row = {
      index,
      title: safe.title,
      host: result.host,
      url: result.url,
      status,
      reason,
      start: null,
      end: null,
    };
    if (includeReviewDetails) {
      row.removedKeys = result.removedKeys;
      row.keptParts = result.keptParts;
    }
    rows.push(row);
    if (duplicate) {
      merged++;
    } else {
      seen.add(result.url);
      included.push({ row, removed: result.removed });
    }
  }

  const count = included.length;
  let text = "", cleaned = 0, removed = 0;
  for (const { row, removed: rowRemoved } of included) {
    if (text) text += format === "title" ? "\n\n" : "\n";
    row.start = text.length;
    if (format === "title") text += `${row.title}\n`;
    else if (format === "markdown") {
      text += `${count > 1 ? "- " : ""}[${markdownTitle(row.title)}](`;
    }
    if (includeReviewDetails) row.urlStart = text.length;
    text += format === "markdown" ? markdownTarget(row.url) : row.url;
    if (includeReviewDetails) {
      row.urlEnd = text.length;
      row.outputKeptParts = format === "markdown"
        ? row.keptParts.map(markdownTarget)
        : row.keptParts;
    }
    if (format === "markdown") text += ")";
    row.end = text.length;
    if (rowRemoved) cleaned++;
    removed += rowRemoved;
  }
  return {
    text,
    rows,
    count,
    cleaned,
    removed,
    excluded: excludedCount,
    merged,
    review,
    tooLarge: tooLarge || encoder.encode(text).length > MAX_OUTPUT_BYTES,
  };
}
