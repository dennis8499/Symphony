import { codec } from "./vendor";
import type { Checkout, ChangedFile, Git, Review } from "./git";

export type CodePage = "utf8" | "utf16le" | "utf16be" | "cp950";
export interface Decoded {
  text: string;
  encoding: CodePage;
  bom: boolean;
  eol: string;
}
export const maxText = 4 * 1024 * 1024;
export function decode(bytes: Buffer, big5 = false, chosen?: CodePage): Decoded | undefined {
  if (bytes.length > maxText) return;
  const prefix = bytes.subarray(0, 3).toString("hex");
  const bom: CodePage | undefined =
    prefix === "efbbbf"
      ? "utf8"
      : prefix.startsWith("fffe")
        ? "utf16le"
        : prefix.startsWith("feff")
          ? "utf16be"
          : undefined;
  const buf = bom ? bytes.subarray(bom === "utf8" ? 3 : 2) : bytes;
  if (bom && chosen && bom !== chosen) return;
  const encodings: CodePage[] = chosen ? [chosen] : bom ? [bom] : big5 ? ["cp950", "utf8"] : ["utf8", "cp950"];
  for (const encoding of encodings) {
    if (buf.includes(0) && !encoding.startsWith("utf16")) continue;
    const text = codec.decode(buf, encoding, { stripBOM: false });
    if (text.includes("\0") || !codec.encode(text, encoding).equals(buf)) continue;
    const formats = new Set(text.match(/\r\n|\r|\n/g));
    const eol =
      formats.size > 1
        ? "混合"
        : formats.has("\r\n")
          ? "CRLF"
          : formats.has("\n")
            ? "LF"
            : formats.has("\r")
              ? "CR"
              : "無";
    return { text, encoding, bom: Boolean(bom), eol };
  }
  return;
}
export function encode(text: string, encoding: CodePage, bom: boolean) {
  const raw = codec.encode(text, encoding);
  const decoded = codec.decode(raw, encoding, { stripBOM: false });
  if (decoded !== text) {
    let i = 0;
    while (i < text.length && decoded[i] === text[i]) i++;
    throw new Error(`第 ${text.slice(0, i).split("\n").length} 行含無法以 ${encoding} 表示的字元。請選擇轉存 UTF-8。`);
  }
  return bom && encoding !== "cp950"
    ? Buffer.concat([
        Buffer.from(encoding === "utf8" ? "efbbbf" : encoding === "utf16le" ? "fffe" : "feff", "hex"),
        raw,
      ])
    : raw;
}
export function preview(bytes: Buffer, big5 = false, encoding?: CodePage) {
  return decode(bytes, big5, encoding)?.text ?? `二進位、無法解碼或超過 4 MiB（${bytes.length} 位元組）。`;
}
export function compare(before: Buffer | undefined, after: Buffer | undefined, big5: boolean) {
  const a = before && decode(before, big5),
    b = after && decode(after, big5);
  if ((before && !a) || (after && !b)) return "未檢查編碼（大型、二進位或無法解碼）";
  const notes = [];
  if (a && b) {
    if (a.encoding !== b.encoding) notes.push(a.encoding + " → " + b.encoding);
    if (a.bom !== b.bom) notes.push(b.bom ? "新增 BOM" : "移除 BOM");
    if (a.eol !== b.eol) notes.push(a.eol + " → " + b.eol);
  }
  if ((b?.text.match(/�/g)?.length ?? 0) > (a?.text.match(/�/g)?.length ?? 0)) notes.push("新增替代字元");
  return notes.join("、");
}
export async function encodingNotices(
  git: Git,
  work: Checkout,
  review: Review,
  files: ChangedFile[],
  big5: boolean,
  signal: AbortSignal,
) {
  const result: string[] = [];
  for (const f of files) {
    signal.throwIfAborted();
    let warning;
    try {
      const before = f.status === "A" ? undefined : await git.blob(work, review.baseSha, f.path, signal);
      const after = f.status === "D" ? undefined : await git.blob(work, review.sha, f.path, signal);
      warning = compare(before, after, big5);
    } catch {
      signal.throwIfAborted();
      warning = "未檢查編碼";
    }
    if (warning) result.push(JSON.stringify(f.path) + " · " + warning);
  }
  return result;
}
