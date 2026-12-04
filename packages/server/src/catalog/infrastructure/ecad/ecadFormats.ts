import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

/**
 * Pure helpers for native ECAD design files: member classification, design selection and a bounded ZIP
 * reader. Nothing here names a board or a manufacturer.
 */

export type EcadFormat = "kicad" | "eagle" | "gerber" | "altium";
export type EcadMemberKind = "kicad_pcb" | "brd" | "pcbdoc" | "gerber" | "drill" | "gbrjob";

const GERBER_EXTENSIONS = /\.(?:gbr|ger|gtl|gbl|gto|gbo|gts|gbs|gtp|gbp|gko|gm1|gml|g1|g2)$/iu;
const DRILL_EXTENSIONS = /\.(?:drl|xln|exc|ncd)$/iu;
/** Single design files, matched on a path or a ZIP member name. */
export const ECAD_DESIGN_FILE_PATTERN = /\.(?:kicad_pcb|brd|pcbdoc)$/iu;

export function ecadMemberKind(name: string): EcadMemberKind | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".kicad_pcb")) return "kicad_pcb";
  if (lower.endsWith(".brd")) return "brd";
  if (lower.endsWith(".pcbdoc")) return "pcbdoc";
  if (lower.endsWith(".gbrjob")) return "gbrjob";
  if (GERBER_EXTENSIONS.test(lower)) return "gerber";
  if (DRILL_EXTENSIONS.test(lower)) return "drill";
  return null;
}

/** ZIP members that can belong to an ECAD design. Used to decide whether an archive is worth retrieving. */
export function ecadMemberNames(names: readonly string[]): string[] {
  return names.filter((name) => ecadMemberKind(name) !== null);
}

export interface EcadDesignPlan {
  readonly format: EcadFormat;
  /** Design file for single-file formats; null for Gerber sets. */
  readonly mainFile: string | null;
  /** Every member the reader needs. */
  readonly members: readonly string[];
}

export interface EcadSelectionInput {
  readonly name: string;
  /** First bytes of the member, used to tell EAGLE XML from other `.brd` files. */
  readonly head?: Uint8Array;
}

function looksLikeEagleXml(head: Uint8Array | undefined): boolean {
  if (head === undefined) return true;
  return Buffer.from(head).toString("utf8").includes("<eagle");
}

/**
 * Native route priority: KiCad, EAGLE XML, Gerber/Excellon set, then Altium (recognised, not readable).
 * Within a format the shallowest path and the shortest name win; equal names resolve alphabetically.
 */
export function selectEcadDesigns(members: readonly EcadSelectionInput[]): EcadDesignPlan[] {
  const order = (a: string, b: string): number => a.split("/").length - b.split("/").length || a.length - b.length || a.localeCompare(b);
  const plans: EcadDesignPlan[] = [];
  const named = (kind: EcadMemberKind): EcadSelectionInput[] => members.filter((member) => ecadMemberKind(member.name) === kind).sort((a, b) => order(a.name, b.name));
  const kicad = named("kicad_pcb")[0];
  if (kicad !== undefined) plans.push({ format: "kicad", mainFile: kicad.name, members: [kicad.name] });
  const eagle = named("brd").find((member) => looksLikeEagleXml(member.head));
  if (eagle !== undefined) plans.push({ format: "eagle", mainFile: eagle.name, members: [eagle.name] });
  const gerber = members.filter((member) => {
    const kind = ecadMemberKind(member.name);
    return kind === "gerber" || kind === "drill" || kind === "gbrjob";
  }).map((member) => member.name).sort(order);
  if (members.some((member) => ecadMemberKind(member.name) === "gerber")) plans.push({ format: "gerber", mainFile: null, members: gerber });
  const altium = named("pcbdoc")[0];
  if (altium !== undefined) plans.push({ format: "altium", mainFile: altium.name, members: [altium.name] });
  return plans;
}

// ------------------------------------------------------------------ bounded ZIP reader

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export interface ZipLimits {
  readonly maxArchiveBytes: number;
  readonly maxTotalBytes: number;
  readonly maxEntries: number;
}

export interface ZipMember {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

interface CentralEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compressed: number;
  readonly uncompressed: number;
  readonly local: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? (0xedb88320 ^ (value >>> 1)) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Normalized ZIP entry name, as Python's zipfile does for extraction (ITC inspect-technical): backslashes become
 * "/", "./" and repeated "/" are dropped, and a trailing "/" marks a directory. Real traversal is still rejected:
 * absolute paths, drive letters, ".." segments, and control characters. Returns null for directory entries.
 */
export function normalizeZipEntryName(raw: string): string | null {
  const name = raw.replaceAll("\\", "/");
  if (name.length === 0) throw new Error("ZIP entry path is empty");
  if (name.startsWith("/") || /^[A-Za-z]:/u.test(name)) throw new Error("ZIP entry path is absolute");
  if (/[\u0000-\u001f]/u.test(name)) throw new Error("ZIP entry path contains control characters");
  const segments = name.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === "..")) throw new Error("ZIP entry path contains traversal");
  if (name.endsWith("/") || segments.length === 0) return null;
  return segments.join("/");
}

/** Resource-fork and metadata entries that archive tools add; never design content. */
export function isZipMetadataEntry(name: string): boolean {
  return /(?:^|\/)__MACOSX\//u.test(name) || /(?:^|\/)\._/u.test(name) || /(?:^|\/)\.DS_Store$/u.test(name) || /(?:^|\/)Thumbs\.db$/iu.test(name);
}

/** Entry names decoded as UTF-8 (flag bit 11, and what most tools write); ASCII names are unaffected. */
function decodeEntryName(bytes: Uint8Array, _flags: number): string {
  return Buffer.from(bytes).toString("utf8");
}

function centralDirectory(input: Uint8Array, limits: ZipLimits): CentralEntry[] {
  if (input.byteLength > limits.maxArchiveBytes) throw new Error("ZIP archive exceeds the byte limit");
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let eocd = -1;
  for (let offset = input.byteLength - 22; offset >= Math.max(0, input.byteLength - 65_557); offset -= 1) {
    if (view.getUint32(offset, true) === EOCD) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error("ZIP end-of-central-directory record is missing");
  const entries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0 || entries === 0 || entries > limits.maxEntries) {
    throw new Error("ZIP uses unsupported disks or entry count");
  }
  if (centralOffset + centralSize > eocd) throw new Error("ZIP central directory is out of bounds");
  const result: CentralEntry[] = [];
  let cursor = centralOffset;
  let declared = 0;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > input.byteLength || view.getUint32(cursor, true) !== CENTRAL) throw new Error("ZIP central entry is invalid");
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > input.byteLength || (flags & 1) !== 0 || ![0, 8].includes(method)) throw new Error("ZIP entry is encrypted, unsupported, or truncated");
    const name = normalizeZipEntryName(decodeEntryName(input.subarray(cursor + 46, cursor + 46 + nameLength), flags));
    const uncompressed = view.getUint32(cursor + 24, true);
    declared += uncompressed;
    if (declared > limits.maxTotalBytes) throw new Error("ZIP declared output exceeds the byte limit");
    if (name !== null && !isZipMetadataEntry(name)) {
      if (result.some((entry) => entry.name === name)) throw new Error(`ZIP has two entries that normalize to ${name}`);
      result.push({ name, method, crc: view.getUint32(cursor + 16, true), compressed: view.getUint32(cursor + 20, true), uncompressed, local: view.getUint32(cursor + 42, true) });
    }
    cursor = end;
  }
  return result;
}

export function listZipMembers(input: Uint8Array, limits: ZipLimits): string[] {
  return centralDirectory(input, limits).map((entry) => entry.name);
}

/** Extracts the named members after validating path, size, method and CRC. */
export function extractZipMembers(input: Uint8Array, limits: ZipLimits, wanted: ReadonlySet<string>): ZipMember[] {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const members: ZipMember[] = [];
  for (const entry of centralDirectory(input, limits)) {
    if (!wanted.has(entry.name)) continue;
    if (entry.local + 30 > input.byteLength || view.getUint32(entry.local, true) !== LOCAL) throw new Error("ZIP local entry is invalid");
    const start = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true);
    const end = start + entry.compressed;
    if (end > input.byteLength) throw new Error("ZIP compressed payload is out of bounds");
    const raw = input.subarray(start, end);
    const bytes = entry.method === 0 ? Uint8Array.from(raw) : Uint8Array.from(inflateRawSync(raw, { maxOutputLength: limits.maxTotalBytes }));
    if (bytes.byteLength !== entry.uncompressed || crc32(bytes) !== entry.crc) throw new Error(`ZIP member ${entry.name} failed size or CRC validation`);
    members.push({ name: entry.name, bytes, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return members;
}
