// Byte-level .class file editing for the JAR String Editor.
//
// Java class files store string constants as CONSTANT_Utf8 entries in the
// constant pool. To edit a string without breaking the class (e.g. a Utf8 that
// is also used as a method descriptor), we use COPY-ON-WRITE: append a new
// Utf8 entry at the end of the pool, redirect only the target CONSTANT_String
// to point at it, and leave all other references untouched. This mirrors
// jdec.app's /jar-string-editor approach.
//
// All encoding is Modified UTF-8 (CESU-8) per JVMS §4.4.7 — NOT standard UTF-8.

import { zipSync } from 'fflate';

// ---------------------------------------------------------------------------
// Constant pool tag constants (JVMS §4.4)
// ---------------------------------------------------------------------------
const TAG_UTF8 = 1;
const TAG_INTEGER = 3;
const TAG_FLOAT = 4;
const TAG_LONG = 5;
const TAG_DOUBLE = 6;
const TAG_CLASS = 7;
const TAG_STRING = 8;
const TAG_FIELDREF = 9;
const TAG_METHODREF = 10;
const TAG_INTERFACE_METHODREF = 11;
const TAG_NAME_AND_TYPE = 12;
const TAG_METHOD_HANDLE = 15;
const TAG_METHOD_TYPE = 16;
const TAG_DYNAMIC = 17;
const TAG_INVOKE_DYNAMIC = 18;
const TAG_MODULE = 19;
const TAG_PACKAGE = 20;

export const TAG_NAMES: Record<number, string> = {
  [TAG_UTF8]: 'Utf8',
  [TAG_INTEGER]: 'Integer',
  [TAG_FLOAT]: 'Float',
  [TAG_LONG]: 'Long',
  [TAG_DOUBLE]: 'Double',
  [TAG_CLASS]: 'Class',
  [TAG_STRING]: 'String',
  [TAG_FIELDREF]: 'Fieldref',
  [TAG_METHODREF]: 'Methodref',
  [TAG_INTERFACE_METHODREF]: 'InterfaceMethodref',
  [TAG_NAME_AND_TYPE]: 'NameAndType',
  [TAG_METHOD_HANDLE]: 'MethodHandle',
  [TAG_METHOD_TYPE]: 'MethodType',
  [TAG_DYNAMIC]: 'Dynamic',
  [TAG_INVOKE_DYNAMIC]: 'InvokeDynamic',
  [TAG_MODULE]: 'Module',
  [TAG_PACKAGE]: 'Package',
};

// ---------------------------------------------------------------------------
// Read big-endian integers from a byte buffer
// ---------------------------------------------------------------------------
function readU2(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}
function readU4(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

// ---------------------------------------------------------------------------
// Scan the raw class file bytes to build a map of constant-pool entries with
// their byte offsets. java-class-tools parses into objects but doesn't keep
// offsets, so we do a lightweight pass ourselves.
// ---------------------------------------------------------------------------
export interface CpScanEntry {
  index: number;       // 1-based CP index
  tag: number;
  offset: number;      // byte offset of the tag byte
  size: number;        // total bytes of this entry (including tag)
  // Resolved fields for specific tags:
  nameIndex?: number;          // Class, Module, Package
  stringIndex?: number;        // String → Utf8
  classIndex?: number;         // Fieldref, Methodref, InterfaceMethodref
  nameAndTypeIndex?: number;   // Fieldref, Methodref, InterfaceMethodref, Dynamic, InvokeDynamic
  descriptorIndex?: number;    // NameAndType, MethodType
  referenceKind?: number;      // MethodHandle
  referenceIndex?: number;     // MethodHandle
  bootstrapMethodIndex?: number; // Dynamic, InvokeDynamic
  utf8Length?: number;         // Utf8
  // For numeric constants:
  rawValue?: number | [number, number]; // Integer/Float (single), Long/Double (hi,lo)
}

export interface CpScan {
  cpCount: number;           // constant_pool_count value
  cpCountOffset: number;     // byte offset of cp_count field (always 8)
  cpStartOffset: number;     // byte offset of first CP entry (always 10)
  accessFlagsOffset: number; // byte offset where CP ends (access_flags starts)
  entries: Map<number, CpScanEntry>;
}

export function scanConstantPool(bytes: Uint8Array): CpScan {
  // Verify magic
  if (bytes.length < 10 || readU4(bytes, 0) !== 0xCAFEBABE) {
    throw new Error('Not a valid .class file (bad magic)');
  }

  const cpCountOffset = 8;
  const cpCount = readU2(bytes, cpCountOffset);
  const cpStartOffset = 10;
  const entries = new Map<number, CpScanEntry>();

  let offset = cpStartOffset;
  let index = 1;

  while (index < cpCount && offset < bytes.length) {
    const tag = bytes[offset];
    const entry: CpScanEntry = { index, tag, offset, size: 0 };

    switch (tag) {
      case TAG_UTF8: {
        const len = readU2(bytes, offset + 1);
        entry.utf8Length = len;
        entry.size = 1 + 2 + len;
        break;
      }
      case TAG_INTEGER:
      case TAG_FLOAT:
        entry.rawValue = readU4(bytes, offset + 1);
        entry.size = 1 + 4;
        break;
      case TAG_LONG:
      case TAG_DOUBLE:
        entry.rawValue = [readU4(bytes, offset + 1), readU4(bytes, offset + 5)];
        entry.size = 1 + 8;
        // Long/Double occupy TWO CP slots — skip the next index
        break;
      case TAG_CLASS:
      case TAG_MODULE:
      case TAG_PACKAGE:
        entry.nameIndex = readU2(bytes, offset + 1);
        entry.size = 1 + 2;
        break;
      case TAG_STRING:
        entry.stringIndex = readU2(bytes, offset + 1);
        entry.size = 1 + 2;
        break;
      case TAG_FIELDREF:
      case TAG_METHODREF:
      case TAG_INTERFACE_METHODREF:
        entry.classIndex = readU2(bytes, offset + 1);
        entry.nameAndTypeIndex = readU2(bytes, offset + 3);
        entry.size = 1 + 4;
        break;
      case TAG_NAME_AND_TYPE:
        entry.descriptorIndex = readU2(bytes, offset + 3);
        // also need name_index at offset+1 but we use a generic field
        (entry as any).nameIndex = readU2(bytes, offset + 1);
        entry.size = 1 + 4;
        break;
      case TAG_METHOD_HANDLE:
        entry.referenceKind = bytes[offset + 1];
        entry.referenceIndex = readU2(bytes, offset + 2);
        entry.size = 1 + 3;
        break;
      case TAG_METHOD_TYPE:
        entry.descriptorIndex = readU2(bytes, offset + 1);
        entry.size = 1 + 2;
        break;
      case TAG_DYNAMIC:
      case TAG_INVOKE_DYNAMIC:
        entry.bootstrapMethodIndex = readU2(bytes, offset + 1);
        entry.nameAndTypeIndex = readU2(bytes, offset + 3);
        entry.size = 1 + 4;
        break;
      default:
        throw new Error(`Unknown constant pool tag ${tag} at offset ${offset} (index ${index})`);
    }

    entries.set(index, entry);
    offset += entry.size;

    // Long/Double occupy two CP indices — the next index is unusable
    if (tag === TAG_LONG || tag === TAG_DOUBLE) {
      index += 2;
    } else {
      index += 1;
    }
  }

  return {
    cpCount,
    cpCountOffset,
    cpStartOffset,
    accessFlagsOffset: offset,
    entries,
  };
}

// ---------------------------------------------------------------------------
// Modified UTF-8 encoding (JVMS §4.4.7 / CESU-8)
//
// Differences from standard UTF-8:
//   - U+0000 is encoded as 0xC0 0x80 (not 0x00, which would terminate C strings)
//   - Supplementary characters (U+10000+) are encoded as two 3-byte surrogate
//     sequences (CESU-8), not 4-byte sequences
// ---------------------------------------------------------------------------
export function encodeModifiedUtf8(str: string): Uint8Array {
  const out: number[] = [];
  for (const ch of str) {
    const c = ch.codePointAt(0)!;
    if (c === 0x00) {
      out.push(0xc0, 0x80);
    } else if (c <= 0x7f) {
      out.push(c);
    } else if (c <= 0x7ff) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c <= 0xffff) {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      // Supplementary: encode as surrogate pair in CESU-8
      const v = c - 0x10000;
      const hi = 0xd800 + (v >> 10);
      const lo = 0xdc00 + (v & 0x3ff);
      out.push(
        0xed, 0xa0 | ((hi >> 6) & 0x0f), 0x80 | (hi & 0x3f),
        0xed, 0xb0 | ((lo >> 6) & 0x0f), 0x80 | (lo & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

/** Decode Modified UTF-8 bytes to a string (for verification / display). */
export function decodeModifiedUtf8(bytes: Uint8Array): string {
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b === 0xc0 && bytes[i + 1] === 0x80) {
      out.push('\0');
      i += 2;
    } else if (b < 0x80) {
      out.push(String.fromCharCode(b));
      i += 1;
    } else if ((b & 0xe0) === 0xc0) {
      out.push(String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f)));
      i += 2;
    } else if ((b & 0xf0) === 0xe0) {
      // Could be a 3-byte char or part of a CESU-8 surrogate pair
      const c = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      if (c >= 0xd800 && c <= 0xdbff && bytes[i + 3] === 0xed) {
        // High surrogate followed by low surrogate — combine
        const lo = ((bytes[i + 4] & 0x0f) << 12) | ((bytes[i + 5] & 0x3f) << 6) | (bytes[i + 6] & 0x3f);
        const code = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
        out.push(String.fromCodePoint(code));
        i += 6;
      } else {
        out.push(String.fromCharCode(c));
        i += 3;
      }
    } else {
      i += 1; // skip unexpected byte
    }
  }
  return out.join('');
}

// ---------------------------------------------------------------------------
// Copy-on-write string constant edit
//
// Instead of modifying the existing CONSTANT_Utf8 (which might be shared with
// method descriptors, names, etc.), we:
//   1. Append a NEW CONSTANT_Utf8 entry at the end of the pool
//   2. Change the target CONSTANT_String's string_index to point to the new entry
//   3. Bump constant_pool_count by 1
//
// This is safe because:
//   - Other references to the old Utf8 are unchanged
//   - The new entry goes at the end (no offsets shift for existing entries)
//   - Only the access_flags+ region shifts by the new entry's size
// ---------------------------------------------------------------------------
export function editStringConstant(
  classBytes: Uint8Array,
  stringCpIndex: number,
  newValue: string,
): { bytes: Uint8Array; newUtf8Index: number } {
  const scan = scanConstantPool(classBytes);

  const strEntry = scan.entries.get(stringCpIndex);
  if (!strEntry) throw new Error(`CP entry #${stringCpIndex} not found`);
  if (strEntry.tag !== TAG_STRING) throw new Error(`CP entry #${stringCpIndex} is not a CONSTANT_String (tag=${strEntry.tag})`);

  // Encode the new value as Modified UTF-8
  const utf8Bytes = encodeModifiedUtf8(newValue);
  if (utf8Bytes.length > 65535) {
    throw new Error(`Encoded value is ${utf8Bytes.length} bytes — exceeds the 65535-byte CONSTANT_Utf8 limit`);
  }

  // Build the new Utf8 entry: tag(1) + length(2) + bytes
  const newEntrySize = 1 + 2 + utf8Bytes.length;
  const newEntry = new Uint8Array(newEntrySize);
  newEntry[0] = TAG_UTF8;
  newEntry[1] = (utf8Bytes.length >> 8) & 0xff;
  newEntry[2] = utf8Bytes.length & 0xff;
  newEntry.set(utf8Bytes, 3);

  // The new entry's CP index = old constant_pool_count (1-based; goes at the end)
  const newUtf8Index = scan.cpCount;
  const newCpCount = scan.cpCount + 1;

  // The CONSTANT_String entry's string_index is at offset+1 (2 bytes, big-endian)
  const stringIndexFieldOffset = strEntry.offset + 1;

  // Rebuild the class file:
  //   [0..8)         magic + minor + major         — unchanged
  //   [8..10)        new constant_pool_count       — +1
  //   [10..strOff+1) CP entries before String's string_index — unchanged
  //   [strOff+1..+3) new string_index              — points to newUtf8Index
  //   [strOff+3..accessFlagsOff) rest of CP        — unchanged
  //   [accessFlagsOff..+newEntrySize) new Utf8 entry — appended
  //   [accessFlagsOff+newEntrySize..) access_flags + rest — unchanged (shifted)
  const result = new Uint8Array(classBytes.length + newEntrySize);
  let pos = 0;

  // 1. magic + minor + major (bytes 0..8)
  result.set(classBytes.subarray(0, 8), pos); pos += 8;

  // 2. new cp_count
  result[pos++] = (newCpCount >> 8) & 0xff;
  result[pos++] = newCpCount & 0xff;

  // 3. CP entries up to (but not including) the String's string_index field
  result.set(classBytes.subarray(10, stringIndexFieldOffset), pos);
  pos += stringIndexFieldOffset - 10;

  // 4. new string_index (2 bytes, pointing to newUtf8Index)
  result[pos++] = (newUtf8Index >> 8) & 0xff;
  result[pos++] = newUtf8Index & 0xff;

  // 5. Rest of CP (after string_index, up to accessFlagsOffset)
  const afterStringIndex = stringIndexFieldOffset + 2;
  result.set(classBytes.subarray(afterStringIndex, scan.accessFlagsOffset), pos);
  pos += scan.accessFlagsOffset - afterStringIndex;

  // 6. Append new Utf8 entry
  result.set(newEntry, pos); pos += newEntrySize;

  // 7. Everything after the constant pool (access_flags onward) — unchanged
  result.set(classBytes.subarray(scan.accessFlagsOffset), pos);

  return { bytes: result, newUtf8Index };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Direct Utf8 edit — replace a CONSTANT_Utf8 entry's bytes in-place.
//
// Used by the String Editor when the user selects a search result (which gives
// a Utf8 CP index, not a String CP index). This directly modifies the Utf8
// bytes, which means ALL references to this Utf8 (String constants, method
// descriptors, class names, etc.) see the new value.
//
// This is safe for the common case of editing a string constant that is ONLY
// referenced by CONSTANT_String. For Utf8 entries shared with descriptors,
// the user should use the Constant Pool tab's copy-on-write editor instead.
//
// The entry size changes when the new value has a different byte length, so
// we rebuild the class file: everything before the entry stays, the entry is
// replaced, everything after shifts accordingly. Constant_pool_count is
// UNCHANGED (we're modifying, not adding).
// ---------------------------------------------------------------------------
export function editUtf8Direct(
  classBytes: Uint8Array,
  utf8CpIndex: number,
  newValue: string,
): { bytes: Uint8Array } {
  const scan = scanConstantPool(classBytes);

  const entry = scan.entries.get(utf8CpIndex);
  if (!entry) throw new Error(`CP entry #${utf8CpIndex} not found`);
  if (entry.tag !== TAG_UTF8) throw new Error(`CP entry #${utf8CpIndex} is not a CONSTANT_Utf8 (tag=${entry.tag})`);

  // Encode the new value
  const utf8Bytes = encodeModifiedUtf8(newValue);
  if (utf8Bytes.length > 65535) {
    throw new Error(`Encoded value is ${utf8Bytes.length} bytes — exceeds the 65535-byte CONSTANT_Utf8 limit`);
  }

  // Build the replacement entry: tag(1) + length(2) + bytes
  const newSize = 1 + 2 + utf8Bytes.length;
  const newEntry = new Uint8Array(newSize);
  newEntry[0] = TAG_UTF8;
  newEntry[1] = (utf8Bytes.length >> 8) & 0xff;
  newEntry[2] = utf8Bytes.length & 0xff;
  newEntry.set(utf8Bytes, 3);

  const oldSize = entry.size;
  const entryOffset = entry.offset;

  // Rebuild:
  //   [0..entryOffset)           — unchanged
  //   [entryOffset..+newSize)    — new Utf8 entry
  //   [entryOffset+oldSize..end) — unchanged (shifted by newSize-oldSize)
  const result = new Uint8Array(classBytes.length - oldSize + newSize);
  let pos = 0;

  // Before entry
  result.set(classBytes.subarray(0, entryOffset), pos); pos += entryOffset;

  // New entry
  result.set(newEntry, pos); pos += newSize;

  // After entry
  result.set(classBytes.subarray(entryOffset + oldSize), pos);

  return { bytes: result };
}

// JAR repack: rebuild a JAR/ZIP from entries, applying modifications and
// removing signature files (so the edited JAR doesn't fail signature checks).
// ---------------------------------------------------------------------------

/** File extensions that mark Java signature files — must be removed on edit. */
const SIGNATURE_EXT = /\.(SF|RSA|DSA|EC)$/i;

export interface RepackOptions {
  /** Entry paths → modified byte content. Replaces the original entry bytes. */
  modifications?: Map<string, Uint8Array>;
  /** Remove META-INF signature files (*.SF, *.RSA, *.DSA, *.EC). Default true. */
  removeSignatures?: boolean;
}

/** Repack a JAR from its entries, applying edits and stripping signatures. */
export function repackJar(
  entries: Array<{ path: string; bytes: Uint8Array }>,
  opts: RepackOptions = {},
): Uint8Array {
  const mods = opts.modifications ?? new Map();
  const stripSigs = opts.removeSignatures !== false;

  const files: Record<string, Uint8Array> = {};
  for (const entry of entries) {
    // Skip directory markers (zero-byte entries ending with /)
    if (entry.path.endsWith('/') && entry.bytes.byteLength === 0) continue;

    // Remove signature files
    if (stripSigs && /^META-INF\//i.test(entry.path) && SIGNATURE_EXT.test(entry.path)) {
      continue;
    }

    // Apply modification if present
    const modded = mods.get(entry.path);
    files[entry.path] = modded ?? entry.bytes;
  }

  // fflate zipSync — compression level 6 (default), stores as DEFLATE
  return zipSync(files, { level: 6 });
}
