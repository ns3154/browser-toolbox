// SPDX-License-Identifier: GPL-3.0-or-later
const TEXT = {
  zh_CN: {
    image: "图片",
    attachment: "附件",
    unavailable: "不可外带",
    missing: "未保存",
    original: "原链接",
    source: "来源",
    table: "表格",
    heading: "标题",
    column: (n) => `列 ${n}`,
    cell: (r, c) => `行 ${r}，列 ${c}`,
    spans: "合并单元格",
  },
  zh_TW: {
    image: "圖片",
    attachment: "附件",
    unavailable: "無法外帶",
    missing: "未儲存",
    original: "原連結",
    source: "來源",
    table: "表格",
    heading: "標題",
    column: (n) => `欄 ${n}`,
    cell: (r, c) => `第 ${r} 列，第 ${c} 欄`,
    spans: "合併儲存格",
  },
  en: {
    image: "Image",
    attachment: "Attachment",
    unavailable: "unavailable for export",
    missing: "not saved",
    original: "Original link",
    source: "Source",
    table: "Table",
    heading: "Heading",
    column: (n) => `Column ${n}`,
    cell: (r, c) => `Row ${r}, column ${c}`,
    spans: "Merged cells",
  },
  ja: {
    image: "画像",
    attachment: "添付ファイル",
    unavailable: "外部に持ち出せません",
    missing: "未保存",
    original: "元のリンク",
    source: "出典",
    table: "表",
    heading: "見出し",
    column: (n) => `列 ${n}`,
    cell: (r, c) => `${r} 行 ${c} 列`,
    spans: "結合セル",
  },
  es: {
    image: "Imagen",
    attachment: "Archivo adjunto",
    unavailable: "no disponible para exportar",
    missing: "no guardado",
    original: "Enlace original",
    source: "Fuente",
    table: "Tabla",
    heading: "Encabezado",
    column: (n) => `Columna ${n}`,
    cell: (r, c) => `Fila ${r}, columna ${c}`,
    spans: "Celdas combinadas",
  },
};
export function markdownStrings(locale) {
  const value = String(locale || "en").toLowerCase().replace(/-/g, "_");
  const key = value.startsWith("zh_tw") || value.startsWith("zh_hk") || value.startsWith("zh_hant")
    ? "zh_TW"
    : value.startsWith("zh")
    ? "zh_CN"
    : value.startsWith("ja")
    ? "ja"
    : value.startsWith("es")
    ? "es"
    : "en";
  return { locale: key, ...TEXT[key] };
}
