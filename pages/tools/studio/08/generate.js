// SPDX-License-Identifier: GPL-3.0-or-later
import { LIMITS } from "../shared/limits.js";
import "../../../../lib/browser_toolbox/tools/zip.js";

// 根名和人工名称跨语言保留，生成前同时排除三种目标的硬关键字及声明冲突。
const javaWords =
  "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public record return sealed short static strictfp super switch synchronized this throw throws transient try void volatile while yield var true false null";
const kotlinWords =
  "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while";
const tsWords =
  "await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield";
const keywords = new Set(
  [javaWords, kotlinWords, tsWords, "_ constructor prototype getClass"].join(" ").split(" "),
);
const reserved =
  "Object String Integer Boolean Int Long Double BigInteger BigDecimal List JsonProperty Any Array Number Unit Nothing Class System Unknown Never Symbol Undefined Bigint Void Intrinsic This Require Java Kotlin Con Prn Aux Nul"
    .toLowerCase().split(" ");
const valid = (name) =>
  /^[a-zA-Z_][a-zA-Z_0-9]{0,127}$/.test(name) && !keywords.has(name) && name !== "Class" &&
  !/^_+$/.test(name);
const validType = (name) =>
  name.length <= 80 && valid(name) && !reserved.includes(name.toLowerCase()) &&
  !/^(?:com|lpt)\d$/i.test(name);
const upper = (s) => s[0].toUpperCase() + s.slice(1);
function base(key, camel) {
  if (key === "Class") return "classValue";
  if (!camel && valid(key)) return key;
  const name =
    key.replace(/[^a-zA-Z0-9]+([A-Za-z0-9])?/g, (_, s) => s?.toUpperCase() ?? "").replace(
      /^([0-9])/,
      "field$1",
    ).slice(0, 70) || "field";
  const out = name[0].toLowerCase() + name.slice(1);
  return valid(out) ? out : out + "Value";
}
function unique(name, used) {
  let out = name, n = 2;
  while (used.has(out.toLowerCase())) out = name.slice(0, 74) + n++;
  used.add(out.toLowerCase());
  return out;
}
function quote(key, lang) {
  const literal = JSON.stringify(key).replace(
    /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  if (lang === "kt") {
    return literal.replaceAll("$", "\\$").replace(
      /(\\+)(f)/g,
      (_, slashes) => slashes.length % 2 ? slashes.slice(1) + "\\u000c" : slashes + "f",
    );
  }
  return literal;
}
export const choices = [
  "Object",
  "String",
  "Boolean",
  "Integer",
  "Long",
  "BigInteger",
  "BigDecimal",
  "Double",
];
export function typeName(type, lang) {
  if (lang === "ts") {
    return ({ Object: "unknown", String: "string", Boolean: "boolean" })[type] ?? "number";
  }
  if (lang === "kt") return ({ Object: "Any", Integer: "Int" })[type] ?? type;
  return type;
}
export function version(field) {
  const list = [];
  for (let f = field; f; f = f.item) list.push(f.version);
  return JSON.stringify(list);
}

// 同一份结构同时驱动确认表、声明、单文件、整包。覆盖仅对路径和观察值均相同的字段生效。
export function generate(
  model,
  {
    root = "Order",
    lang = "java",
    camel = lang !== "ts",
    jackson = true,
    single = false,
    edits = new Map(),
    pendingLabel = "待确认",
    accessors = false,
  } = {},
) {
  if (!validType(root) || !["java", "ts", "kt"].includes(lang)) throw new Error("NAME");
  const types = new Set([root.toLowerCase()]), classes = [], rows = [], mappings = [], errors = [];
  let precision = false, annotation = false;
  function visit(name, fields) {
    const unit = { name, rows: [], imports: new Set(), refs: new Set() };
    classes.push(unit);
    const names = new Set();
    for (const f of fields) {
      const stored = edits.get(f.id);
      const edit = stored && stored.version === version(f) ? stored : {};
      const original = lang === "ts" && !camel;
      let prop = original ? f.key : base(f.key, camel);
      const collision = !original && names.has(prop.toLowerCase());
      if (!original) {
        prop = unique(prop, names);
        if (edit.prop !== undefined && edit.prop !== prop) {
          names.delete(prop.toLowerCase());
          if (!valid(edit.prop) || names.has(edit.prop.toLowerCase())) errors.push(f.id);
          else {
            prop = edit.prop;
            names.add(prop.toLowerCase());
          }
        }
      }
      const reasons = [...f.reasons];
      if (collision) reasons.push("Rename");
      if (original) names.add(prop.toLowerCase());
      const mapped = prop !== f.key;
      if (mapped) mappings.push([f.id, prop]);
      const annotated = mapped && lang !== "ts" && jackson;
      if (annotated) {
        annotation = true;
        unit.imports.add("com.fasterxml.jackson.annotation.JsonProperty");
      }
      const nullable = edit.nullable ?? (lang === "ts" ? f.nulls > 0 : f.nullable);
      const layers = [];
      let leaf = f;
      while (leaf.type === "List") {
        layers.push(leaf.item?.nullable ?? false);
        if (!leaf.item) {
          leaf = null;
          break;
        }
        leaf = leaf.item;
      }
      const inferred = leaf?.type ?? "Object";
      const kind = edit.kind ?? inferred;
      if (!choices.includes(kind) && !(kind === "Class" && inferred === "Class")) {
        throw new Error("TYPE");
      }
      let className;
      if (inferred === "Class") {
        let stem = upper(base(f.key, true));
        if (layers.length && stem.length > 1) {
          stem = stem.replace(/ies$/, "y").replace(/([^s])s$/, "$1");
        }
        if (!validType(stem)) stem = validType(stem + "Model") ? stem + "Model" : "NestedModel";
        if (types.has(stem.toLowerCase())) reasons.push("Rename");
        const custom = edit.className;
        if (custom !== undefined && (!validType(custom) || types.has(custom.toLowerCase()))) {
          errors.push(f.id);
        }
        className = unique(custom && validType(custom) ? custom : stem, types);
        if (kind === "Class") {
          unit.refs.add(className);
          visit(className, leaf.children);
        }
      }
      if (leaf?.unsafe || leaf?.precision > 15 || kind === "BigInteger") precision = true;
      if (lang !== "ts" && ["BigInteger", "BigDecimal"].includes(kind)) {
        unit.imports.add("java.math." + kind);
      }
      if (layers.length && lang === "java") unit.imports.add("java.util.List");
      let type = kind === "Class" ? className : typeName(kind, lang);
      const elementNullable = edit.elementNullable ?? layers[0] ?? false;
      for (let i = layers.length - 1; i >= 0; i--) {
        const optional = i === 0 ? elementNullable : layers[i];
        if (optional) type += lang === "kt" ? "?" : lang === "ts" ? " | null" : "";
        type = (lang === "ts" ? "Array" : "List") + "<" + type + ">";
      }
      const proposal = JSON.stringify([collision ? prop : null, className]);
      const nameConfirmed = edit.confirmedProposal === proposal;
      const pending = reasons.some((reason) =>
        reason === "Rename" ? !nameConfirmed : !edit.confirmed
      );
      const row = {
        ...f,
        leaf,
        prop,
        kind,
        inferred,
        nullable,
        layers,
        elementNullable,
        className,
        proposal,
        nameConfirmed,
        type,
        annotated,
        reasons,
        pending,
        edit,
      };
      unit.rows.push(row);
      rows.push(row);
    }
  }
  visit(root, model.fields);
  const pending = rows.filter((r) => r.pending);
  function body(unit, nested) {
    const lines = [], methods = [];
    for (const row of unit.rows) {
      const { prop, key, nullable, type, annotated, missing } = row;
      const note = row.pending ? " // " + pendingLabel : "";
      if (annotated) {
        lines.push(
          "    " + (lang === "kt" ? "@field:" : "@") + "JsonProperty(" + quote(key, lang) + ")",
        );
      }
      if (lang === "java") {
        lines.push("    private " + type + " " + prop + ";" + note);
        if (accessors) {
          methods.push(
            "    public " + type + " get" + upper(prop) + "() { return " + prop + "; }",
            "    public void set" + upper(prop) + "(" + type + " value) { this." + prop +
              " = value; }",
          );
        }
      } else if (lang === "kt") {
        lines.push("    val " + prop + ": " + type + (nullable ? "? = null" : "") + "," + note);
      } else {
        lines.push(
          "    " + (valid(prop) ? prop : quote(prop, lang)) + (missing ? "?" : "") + ": " + type +
            (nullable ? " | null" : "") + ";" + note,
        );
      }
    }
    if (lang === "kt") {
      return lines.length
        ? "data class " + unit.name + "(\n" + lines.join("\n") + "\n)"
        : "class " + unit.name;
    }
    const start = lang === "java"
      ? "public " + (nested ? "static " : "") + "class "
      : "export interface ";
    return start + unit.name + " {\n" + [...lines, ...methods].join("\n") + "\n}";
  }
  const files = (single ? classes.slice(0, 1) : classes).map((unit) => {
    const imports = single ? new Set(classes.flatMap((u) => [...u.imports])) : unit.imports;
    const prefix = lang === "ts"
      ? (single ? [] : [...unit.refs].map((n) => "import type { " + n + ' } from "./' + n + '";'))
      : [...imports].sort().map((n) => "import " + n + (lang === "java" ? ";" : ""));
    let content = body(unit, false);
    if (single && classes.length > 1) {
      const rest = classes.slice(1).map((u) => body(u, true)).join("\n\n");
      content = lang === "java"
        ? content.slice(0, -1) + "\n" + rest.replace(/^/gm, "    ") + "\n}"
        : content + "\n\n" + rest;
    }
    return {
      name: unit.name + "." + lang,
      text: (pending.length ? "// " + pendingLabel + " (" + pending.length + ")\n" : "") +
        (prefix.length ? prefix.join("\n") + "\n\n" : "") + content + "\n",
    };
  });
  const all = files.map((file) => "// ===== " + file.name + " =====\n" + file.text).join("\n");
  if (new TextEncoder().encode(all).length > LIMITS.textBytes) throw new Error("LIMIT_EXCEEDED");
  return { files, all, rows, pending, mappings, errors, annotation, precision };
}
export function archive(files) {
  return new Blob(
    globalThis.BrowserToolboxZip.writeZip(
      files.map(({ name, text }) => ({ path: name, bytes: new TextEncoder().encode(text) })),
    ),
    { type: "application/zip" },
  );
}
