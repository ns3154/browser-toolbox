// SPDX-License-Identifier: GPL-3.0-or-later
import { writeCsv } from "../shared/data/index.js";
import { diagnostic, LIMITS } from "../shared/limits.js";

function address(raw, base) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 16384) return null;
  try {
    const url = new URL(raw, base);
    if (
      /^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= 16384
    ) return url;
  } catch { /* 非法网址不进入候选。 */ }
  return null;
}

export function readLinks(data, scope, untitled) {
  const page = address(data.url);
  if (
    !page || !["page", "selection"].includes(scope) || !Array.isArray(data.links) ||
    !Number.isSafeInteger(data.scanned) || data.scanned > LIMITS.links ||
    !Number.isSafeInteger(data.excluded) || data.excluded < 0 ||
    data.scanned !== data.links.length + data.excluded
  ) throw diagnostic("INVALID_OPTIONS");
  const base = address(data.baseURI) || page;
  const rows = [], groups = new Map(), ids = new Set();
  let last = 0, excluded = data.excluded;
  for (const { id, text, href, url, position } of data.links) {
    if (
      !id || typeof id !== "string" || ids.has(id) || typeof text !== "string" ||
      !Number.isSafeInteger(position) || position <= last || position > data.scanned
    ) throw diagnostic("INVALID_OPTIONS");
    ids.add(id);
    last = position;
    const dest = address(href, base);
    if (!dest || url !== dest.href) {
      excluded++;
      continue;
    }
    const file = dest.pathname.split("/").at(-1);
    const extension = file.lastIndexOf(".") > 0
      ? file.slice(file.lastIndexOf(".") + 1).toLowerCase()
      : "";
    const row = {
      id,
      title: text || untitled,
      href,
      url,
      position,
      domain: dest.hostname,
      site: dest.hostname === page.hostname ? "internal" : "external",
      anchor: url.includes("#") && url.split("#")[0] === page.href.split("#")[0],
      extension,
      count: 1,
      ids: [id],
    };
    rows.push(row);
    const group = groups.get(url);
    if (group) {
      group.count++;
      group.ids.push(id);
    } else groups.set(url, { ...row, ids: [id] });
  }
  return {
    scope,
    title: data.title || untitled,
    url: page.href,
    base: base.href,
    rows,
    unique: [...groups.values()],
    complete: data.complete === true,
    scanned: data.scanned,
    excluded,
  };
}

// 选中原始记录的 ID。合并时只改变展示，取消勾选才清除整组，拆开不会自动多选。
export function filterLinks(
  source,
  { dedupe, anchors, site, keyword, type, domain, selected, include },
) {
  const rows = dedupe ? source.unique : source.rows;
  const needle = keyword.trim().toLowerCase();
  const counts = { all: 0, internal: 0, external: 0 };
  const visible = [], output = [], checked = new Set();
  let hidden = 0;
  for (const row of rows) {
    const matches = (!domain || row.domain === domain) && !(anchors && row.anchor) &&
      (!type || row.extension === type) &&
      (!needle || row.title.toLowerCase().includes(needle) ||
        row.url.toLowerCase().includes(needle));
    if (matches) {
      counts.all++;
      counts[row.site]++;
    }
    const show = matches && (site === "all" || site === row.site);
    if (show) visible.push(row);
    if (!row.ids.some((id) => selected.has(id))) continue;
    if (show) checked.add(row.id);
    else hidden++;
    if (show || include) output.push(row);
  }
  return { counts, visible, checked, hidden, output };
}

export function markdown(rows) {
  return rows.map(({ title, url }) => {
    const label = title.replace(/[\r\n\u2028\u2029]+/g, " ").replace(
      /[\\[\]_*~<>&!|\x60]/g,
      "\\$&",
    );
    // Markdown 的反斜线转义保留目标地址中的原始括号与实体，不改变请求路径。
    return "- [" + label + "](" + url.replace(/[\\()&<>]/g, "\\$&") + ")";
  }).join("\n");
}

export function csv(rows, headers, protect = true) {
  return writeCsv([headers, ...rows.map(({ title, url }) => [title, url])], { protect });
}

export async function navigate(rows, current, create) {
  let opened = 0;
  for (const { url } of rows) {
    if (!current() || address(url)?.href !== url) break;
    try {
      await create({ url, active: false });
      opened++;
    } catch {
      break;
    }
  }
  return opened;
}
