import { JavaClassFileReader, InstructionParser, ConstantType, Modifier, Opcode } from 'java-class-tools';
import { TextDecoder } from 'node:util';

const decoder = new TextDecoder('utf-8');

// java-class-tools typings are extensive but narrowing by tag is awkward in TS,
// so we treat the parsed class file as a structural any here. Fields mirror JVMS §4.1.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyClassFile = any;

export function parseClass(bytes: Uint8Array | Buffer): AnyClassFile {
  return new JavaClassFileReader().read(bytes as Uint8Array);
}

/** Decode a CONSTANT_Utf8 entry at the given constant pool index. */
export function utf8(cf: AnyClassFile, index: number): string {
  const entry = cf.constant_pool[index];
  if (!entry || entry.tag !== ConstantType.UTF8) return '';
  return decoder.decode(new Uint8Array(entry.bytes as number[]));
}

/** Resolve a CONSTANT_Class_info index to its internal class name (slashes). */
export function className(cf: AnyClassFile, index: number): string {
  const entry = cf.constant_pool[index];
  if (!entry || entry.tag !== ConstantType.CLASS) return '';
  return utf8(cf, entry.name_index);
}

const MODIFIER_BITS: [number, string][] = [
  [Modifier.PUBLIC, 'public'],
  [Modifier.PRIVATE, 'private'],
  [Modifier.PROTECTED, 'protected'],
  [Modifier.STATIC, 'static'],
  [Modifier.FINAL, 'final'],
  [Modifier.SYNCHRONIZED, 'synchronized'],
  [Modifier.VOLATILE, 'volatile'],
  [Modifier.TRANSIENT, 'transient'],
  [Modifier.NATIVE, 'native'],
  [Modifier.INTERFACE, 'interface'],
  [Modifier.ABSTRACT, 'abstract'],
  [Modifier.STRICT, 'strictfp'],
  [Modifier.SYNTHETIC, 'synthetic'],
  [Modifier.ANNOTATION, 'annotation'],
  [Modifier.ENUM, 'enum'],
  [Modifier.BRIDGE, 'bridge'],
  [Modifier.VARARGS, 'varargs'],
  [Modifier.MODULE, 'module'],
];

export function modifierNames(flags: number): string[] {
  const out: string[] = [];
  for (const [bit, name] of MODIFIER_BITS) {
    if (flags & bit) out.push(name);
  }
  return out;
}

export interface MemberInfo {
  kind: 'field' | 'method';
  name: string;
  descriptor: string;
  modifiers: string[];
}

export function listMembers(cf: AnyClassFile): { fields: MemberInfo[]; methods: MemberInfo[] } {
  const fields: MemberInfo[] = cf.fields.map((f: any) => ({
    kind: 'field',
    name: utf8(cf, f.name_index),
    descriptor: utf8(cf, f.descriptor_index),
    modifiers: modifierNames(f.access_flags),
  }));
  const methods: MemberInfo[] = cf.methods.map((m: any) => ({
    kind: 'method',
    name: utf8(cf, m.name_index),
    descriptor: utf8(cf, m.descriptor_index),
    modifiers: modifierNames(m.access_flags),
  }));
  return { fields, methods };
}

export function findMethod(cf: AnyClassFile, methodName: string): any {
  return cf.methods.find((m: any) => utf8(cf, m.name_index) === methodName);
}

function getCodeAttribute(cf: AnyClassFile, method: any): any {
  return method?.attributes?.find((a: any) => utf8(cf, a.attribute_name_index) === 'Code');
}

export interface BytecodeLine {
  offset: number;
  mnemonic: string;
  operands: number[];
}

/** Disassemble a single method's bytecode using java-class-tools. Free / local. */
export function formatBytecode(cf: AnyClassFile, methodName: string): {
  header: string;
  stack: number;
  locals: number;
  lines: BytecodeLine[];
} | null {
  const method = findMethod(cf, methodName);
  if (!method) return null;
  const code = getCodeAttribute(cf, method);
  if (!code) return null;

  const lines: BytecodeLine[] = InstructionParser.fromBytecode(code.code).map((ins: any) => ({
    offset: ins.bytecodeOffset,
    mnemonic: ins.toString().match(/opcode: (\S+)/)?.[1] ?? String(ins.opcode),
    operands: ins.operands,
  }));

  const header = `${modifierNames(method.access_flags).join(' ')} ${methodName}${utf8(cf, method.descriptor_index)}`.trim();
  return { header, stack: code.max_stack, locals: code.max_locals, lines };
}

/** List all CONSTANT_Utf8 strings in a class (used by search_strings). */
export function* iterStrings(cf: AnyClassFile): Generator<{ index: number; value: string }> {
  for (let i = 1; i < cf.constant_pool.length; i++) {
    const entry = cf.constant_pool[i];
    if (entry && entry.tag === ConstantType.UTF8) {
      yield { index: i, value: utf8(cf, i) };
    }
  }
}

// ---------------------------------------------------------------------------
// Constant pool dump (for the Constant Pool viewer tab)
// ---------------------------------------------------------------------------

export interface CpEntry {
  index: number;
  tag: number;
  tag_name: string;
  value: string;
  /** For String entries: the Utf8 index it points to (enables editing). */
  string_index?: number;
}

const CP_TAG_NAMES: Record<number, string> = {
  1: 'Utf8', 3: 'Integer', 4: 'Float', 5: 'Long', 6: 'Double',
  7: 'Class', 8: 'String', 9: 'Fieldref', 10: 'Methodref',
  11: 'InterfaceMethodref', 12: 'NameAndType', 15: 'MethodHandle',
  16: 'MethodType', 17: 'Dynamic', 18: 'InvokeDynamic',
  19: 'Module', 20: 'Package',
};

/** Dump the entire constant pool as structured, human-readable entries. */
export function dumpConstantPool(cf: AnyClassFile): CpEntry[] {
  const out: CpEntry[] = [];
  for (let i = 1; i < cf.constant_pool.length; i++) {
    const e = cf.constant_pool[i];
    if (!e) continue; // skip null slots (Long/Double second slot)

    const tagName = CP_TAG_NAMES[e.tag] || `Unknown(${e.tag})`;
    let value = '';

    switch (e.tag) {
      case 1: // Utf8
        value = utf8(cf, i);
        break;
      case 3: // Integer
        value = String((e.bytes >>> 0) | 0);
        break;
      case 4: // Float
        value = String(Math.fround(e.bytes >>> 0)) + 'f';
        break;
      case 5: // Long
        value = String(((e.high_bytes << 16) | e.low_bytes)) + 'L';
        break;
      case 6: // Double
        value = String(e.high_bytes) + 'D';
        break;
      case 7: // Class
      case 19: // Module
      case 20: // Package
        value = className(cf, i);
        break;
      case 8: // String
        value = utf8(cf, e.string_index);
        out.push({ index: i, tag: e.tag, tag_name: tagName, value, string_index: e.string_index });
        continue; // already pushed
      case 9: // Fieldref
      case 10: // Methodref
      case 11: // InterfaceMethodref
        {
          const cls = className(cf, e.class_index);
          const nt = cf.constant_pool[e.name_and_type_index];
          const name = nt ? utf8(cf, nt.name_index) : '?';
          const desc = nt ? utf8(cf, nt.descriptor_index) : '';
          value = `${cls}.${name}${desc}`;
        }
        break;
      case 12: // NameAndType
        value = `${utf8(cf, e.name_index)} : ${utf8(cf, e.descriptor_index)}`;
        break;
      case 15: // MethodHandle
        value = `kind=${e.reference_kind} → #${e.reference_index}`;
        break;
      case 16: // MethodType
        value = utf8(cf, e.descriptor_index);
        break;
      case 17: // Dynamic
      case 18: // InvokeDynamic
        {
          const nt = cf.constant_pool[e.name_and_type_index];
          const name = nt ? utf8(cf, nt.name_index) : '?';
          value = `bsm=#${e.bootstrap_method_attr_index} ${name}`;
        }
        break;
      default:
        value = '(unrecognized)';
    }

    out.push({ index: i, tag: e.tag, tag_name: tagName, value });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reference extraction (Phase 2)
//
// java-class-tools gives us raw instruction operands as a number[] of bytes.
// Operand bytes that encode a constant-pool index are big-endian. The JVMS §6.5
// instruction set determines which opcodes carry a CP reference and where it
// sits in the operands array. We encode that as a static map below.
// ---------------------------------------------------------------------------

/** Opcode number -> (operand byte offset of CP index, byte length of that index). */
const CP_INDEX_INFO: Record<number, { offset: number; bytes: 1 | 2 }> = {
  // LDC (0x12=18): 1-byte CP index
  18: { offset: 0, bytes: 1 },
  // LDC_W (0x13=19), LDC2_W (0x14=20): 2-byte CP index
  19: { offset: 0, bytes: 2 },
  20: { offset: 0, bytes: 2 },
  // Field ops: GETSTATIC, PUTSTATIC, GETFIELD, PUTFIELD (0xB2..0xB5 = 178..181)
  178: { offset: 0, bytes: 2 },
  179: { offset: 0, bytes: 2 },
  180: { offset: 0, bytes: 2 },
  181: { offset: 0, bytes: 2 },
  // Method invoke ops: INVOKEVIRTUAL, INVOKESPECIAL, INVOKESTATIC (0xB6..0xB8)
  182: { offset: 0, bytes: 2 },
  183: { offset: 0, bytes: 2 },
  184: { offset: 0, bytes: 2 },
  // INVOKEINTERFACE (0xB9=185): 2-byte index + count + 0
  185: { offset: 0, bytes: 2 },
  // INVOKEDYNAMIC (0xBA=186): 2-byte index + 0 0
  186: { offset: 0, bytes: 2 },
  // Type ops: NEW, ANEWARRAY, CHECKCAST, INSTANCEOF (0xBB,0xBD,0xC0,0xC1)
  187: { offset: 0, bytes: 2 },
  189: { offset: 0, bytes: 2 },
  192: { offset: 0, bytes: 2 },
  193: { offset: 0, bytes: 2 },
  // MULTIANEWARRAY (0xC5=197): 2-byte index + dimensions
  197: { offset: 0, bytes: 2 },
};

export interface Instruction {
  offset: number;
  opcode: number;
  mnemonic: string;
  operands: number[];
  /** Constant-pool index referenced by this instruction, if any. */
  cpIndex?: number;
}

/** Iterate every instruction in a single method's Code attribute. */
export function* iterInstructions(cf: AnyClassFile, method: any): Generator<Instruction> {
  const code = method?.attributes?.find((a: any) => utf8(cf, a.attribute_name_index) === 'Code');
  if (!code?.code) return;
  const instrs = InstructionParser.fromBytecode(code.code);
  for (const ins of instrs) {
    const cpInfo = CP_INDEX_INFO[ins.opcode];
    let cpIndex: number | undefined;
    if (cpInfo) {
      const op = ins.operands as number[];
      cpIndex = cpInfo.bytes === 1 ? op[cpInfo.offset] : (op[cpInfo.offset] << 8) | op[cpInfo.offset + 1];
    }
    yield {
      offset: ins.bytecodeOffset ?? 0,
      opcode: ins.opcode,
      mnemonic: ins.toString().match(/opcode: (\S+)/)?.[1] ?? String(ins.opcode),
      operands: ins.operands,
      cpIndex,
    };
  }
}

/** Iterate instructions across all methods (or one) of a class. Each item is tagged with the method name+descriptor. */
export function* iterMethodInstructions(
  cf: AnyClassFile,
): Generator<Instruction & { method_name: string; method_desc: string }> {
  for (const m of cf.methods) {
    const methodName = utf8(cf, m.name_index);
    const methodDesc = utf8(cf, m.descriptor_index);
    for (const ins of iterInstructions(cf, m)) {
      yield { ...ins, method_name: methodName, method_desc: methodDesc };
    }
  }
}

export type RefKind =
  | 'class'
  | 'field'
  | 'method'
  | 'interface_method'
  | 'string'
  | 'dynamic'
  | 'invokedynamic'
  | 'method_handle'
  | 'method_type';

export interface ResolvedRef {
  kind: RefKind;
  /** For class refs: internal name (com/example/Foo). For field/method: owner internal name. */
  owner?: string;
  /** Member name (field/method). */
  name?: string;
  /** Member descriptor (field/method). */
  descriptor?: string;
  /** For string refs: the literal string value. */
  string_value?: string;
}

/** Resolve a constant-pool entry to a structured reference. */
export function resolveCpRef(cf: AnyClassFile, cpIndex: number): ResolvedRef | null {
  const entry = cf.constant_pool[cpIndex];
  if (!entry) return null;
  switch (entry.tag) {
    case ConstantType.CLASS:
      return { kind: 'class', owner: utf8(cf, entry.name_index) };
    case ConstantType.STRING:
      return { kind: 'string', string_value: utf8(cf, entry.string_index) };
    case ConstantType.FIELDREF:
    case ConstantType.METHODREF:
    case ConstantType.INTERFACE_METHODREF: {
      const classEntry = cf.constant_pool[entry.class_index];
      const owner = classEntry ? utf8(cf, classEntry.name_index) : '';
      const nt = cf.constant_pool[entry.name_and_type_index];
      const name = nt ? utf8(cf, nt.name_index) : '';
      const descriptor = nt ? utf8(cf, nt.descriptor_index) : '';
      const kind: RefKind = entry.tag === ConstantType.FIELDREF ? 'field' : entry.tag === ConstantType.METHODREF ? 'method' : 'interface_method';
      return { kind, owner, name, descriptor };
    }
    case ConstantType.DYNAMIC:
      return { kind: 'dynamic' };
    case ConstantType.INVOKE_DYNAMIC:
      return { kind: 'invokedynamic' };
    case ConstantType.METHOD_HANDLE:
      return { kind: 'method_handle' };
    case ConstantType.METHOD_TYPE:
      return { kind: 'method_type' };
    default:
      return null;
  }
}

/** A single reference usage site: who (instruction) referenced what. */
export interface RefSite {
  /** Internal name (slashes) of the class the referencing instruction lives in. */
  in_class: string;
  /** Method name of the referencing instruction's method (or "<clinit>"/"<init>"). */
  in_method: string;
  in_descriptor: string;
  /** Bytecode offset of the referencing instruction. */
  offset: number;
  mnemonic: string;
  ref: ResolvedRef;
  /** Bytecode opcode (for filtering, e.g. only INVOKE* for method refs). */
  opcode: number;
}

/** Walk all methods of a class and yield every bytecode CP reference as a RefSite. */
export function* iterRefSites(cf: AnyClassFile, selfClassName: string): Generator<RefSite> {
  for (const m of cf.methods) {
    const inMethod = utf8(cf, m.name_index);
    const inDesc = utf8(cf, m.descriptor_index);
    for (const ins of iterInstructions(cf, m)) {
      if (ins.cpIndex === undefined) continue;
      const ref = resolveCpRef(cf, ins.cpIndex);
      if (!ref) continue;
      yield {
        in_class: selfClassName,
        in_method: inMethod,
        in_descriptor: inDesc,
        offset: ins.offset,
        mnemonic: ins.mnemonic,
        ref,
        opcode: ins.opcode,
      };
    }
  }
}

/** Class references that come from structural attributes (not instructions).
 *  Currently: exception_table catch types, InnerClasses entries. */
export function* iterAttributeClassRefs(cf: AnyClassFile, selfClassName: string): Generator<{ owner: string; source: string }> {
  for (const m of cf.methods) {
    const code = m?.attributes?.find((a: any) => utf8(cf, a.attribute_name_index) === 'Code');
    if (code?.exception_table) {
      for (const ex of code.exception_table) {
        if (ex.catch_type && ex.catch_type !== 0) {
          const owner = className(cf, ex.catch_type);
          if (owner) yield { owner, source: `exception_handler:${utf8(cf, m.name_index)}` };
        }
      }
    }
  }
  for (const a of cf.attributes ?? []) {
    const aname = utf8(cf, a.attribute_name_index);
    if (aname === 'InnerClasses' && a.classes) {
      for (const c of a.classes) {
        const owner = className(cf, c.inner_class_info_index);
        if (owner && owner !== selfClassName) yield { owner, source: 'InnerClasses' };
      }
    }
    if (aname === 'EnclosingMethod' && a.class_index) {
      const owner = className(cf, a.class_index);
      if (owner && owner !== selfClassName) yield { owner, source: 'EnclosingMethod' };
    }
  }
}

// ---------------------------------------------------------------------------
// Descriptor / internal-name helpers (JVMS §4.3)
// ---------------------------------------------------------------------------

/** "java/lang/String" -> "java.lang.String". */
export function internalToDotted(name: string): string {
  return name.replace(/\//g, '.');
}

/** "java.lang.String" -> "java/lang/String". */
export function dottedToInternal(name: string): string {
  return name.replace(/\./g, '/');
}

const PRIMITIVE_TYPES: Record<string, string> = {
  B: 'byte', C: 'char', D: 'double', F: 'float', I: 'int', J: 'long', S: 'short', Z: 'boolean', V: 'void',
};

/** Parse a single field descriptor like "Ljava/lang/String;" or "[I" -> "java.lang.String" / "int[]". */
export function parseFieldDescriptor(desc: string): string {
  let dims = 0;
  let i = 0;
  while (desc[i] === '[') { dims++; i++; }
  let base: string;
  const c = desc[i];
  if (c === 'L') {
    // Object type: L...;
    const semi = desc.indexOf(';', i);
    base = internalToDotted(desc.slice(i + 1, semi));
  } else if (PRIMITIVE_TYPES[c]) {
    base = PRIMITIVE_TYPES[c];
  } else {
    base = desc.slice(i); // unknown / malformed; keep raw
  }
  return base + '[]'.repeat(dims);
}

/** Parse a method descriptor like "(Ljava/lang/String;I)V" -> { params: [...], returns: 'void' }. */
export function parseMethodDescriptor(desc: string): { params: string[]; returns: string } {
  let i = 1; // skip '('
  const params: string[] = [];
  while (desc[i] !== ')') {
    let dims = 0;
    while (desc[i] === '[') { dims++; i++; }
    let base: string;
    const c = desc[i];
    if (c === 'L') {
      const semi = desc.indexOf(';', i);
      base = internalToDotted(desc.slice(i + 1, semi));
      i = semi + 1;
    } else if (PRIMITIVE_TYPES[c]) {
      base = PRIMITIVE_TYPES[c];
      i++;
    } else {
      // malformed; bail
      base = desc.slice(i);
      i = desc.length;
    }
    params.push(base + '[]'.repeat(dims));
  }
  i++; // skip ')'
  const returns = parseFieldDescriptor(desc.slice(i));
  return { params, returns };
}

/** True if `name` is `<init>` or `<clinit>` (JVM-special method names). */
export function isSpecialMethod(name: string): boolean {
  return name === '<init>' || name === '<clinit>';
}

/** True if `method` declares a <clinit> (static initializer). */
export function hasStaticInitializer(cf: AnyClassFile): boolean {
  return cf.methods.some((m: any) => utf8(cf, m.name_index) === '<clinit>');
}

/** Convert a self-class index (this_class) into its internal name. */
export function selfName(cf: AnyClassFile): string {
  return className(cf, cf.this_class);
}
