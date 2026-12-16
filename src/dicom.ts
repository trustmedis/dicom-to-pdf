import dicomParser from 'dicom-parser';

export class DicomError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DicomError';
  }
}

const ENCAPSULATED_DOCUMENT_TAG = 'x00420011';

function hasPreamble(bytes: Uint8Array): boolean {
  return (
    bytes.length > 132 &&
    bytes[128] === 0x44 &&
    bytes[129] === 0x49 &&
    bytes[130] === 0x43 &&
    bytes[131] === 0x4d
  );
}

// DataSet is exported at runtime but declared as an interface in the typings.
type DataSetCtor = new (
  byteArrayParser: dicomParser.ByteArrayParser,
  byteArray: Uint8Array,
  elements: Record<string, dicomParser.Element>,
) => dicomParser.DataSet;
const DataSetCtor = (dicomParser as unknown as { DataSet: DataSetCtor }).DataSet;

type DataSetParser = (
  dataSet: dicomParser.DataSet,
  byteStream: dicomParser.ByteStream,
  maxPosition?: number,
  options?: { untilTag: string },
) => void;

function parseDataSet(bytes: Uint8Array, offset: number, parserFn: DataSetParser): dicomParser.DataSet {
  const parser = dicomParser.littleEndianByteArrayParser;
  const dataSet = new DataSetCtor(parser, bytes, {});
  const byteStream = new dicomParser.ByteStream(parser, bytes, offset);
  parserFn(dataSet, byteStream, bytes.length);
  return dataSet;
}

/**
 * Parse DICOM bytes. Tolerates files without the 128-byte "DICM" preamble
 * (raw data sets, explicit or implicit VR little endian).
 */
export function parseDicom(bytes: Uint8Array): dicomParser.DataSet {
  const offset = hasPreamble(bytes) ? 132 : 0;
  if (offset) {
    try {
      return dicomParser.parseDicom(bytes);
    } catch {
      // Part 10 structure present but meta header unreadable — fall through
      // and treat the payload after the preamble as a raw data set.
    }
  }
  for (const parserFn of [dicomParser.parseDicomDataSetExplicit, dicomParser.parseDicomDataSetImplicit]) {
    try {
      return parseDataSet(bytes, offset, parserFn);
    } catch {
      // try next parser
    }
  }
  throw new DicomError('Failed to parse DICOM file');
}

/**
 * Extract the embedded document (PDF) from element (0042,0011) EncapsulatedDocument.
 */
export function extractEncapsulatedPdf(bytes: Uint8Array): Uint8Array {
  const dataSet = parseDicom(bytes);
  const el = dataSet.elements[ENCAPSULATED_DOCUMENT_TAG];
  if (!el || el.length === 0) {
    throw new DicomError('DICOM file has no EncapsulatedDocument (0042,0011)');
  }
  const doc = dataSet.byteArray.subarray(el.dataOffset, el.dataOffset + el.length);
  // Strip a single trailing padding byte (DICOM pads OB values to even length).
  if (doc.length > 0 && doc[doc.length - 1] === 0x00) {
    return doc.subarray(0, doc.length - 1);
  }
  return doc;
}

export interface DumpedElement {
  tag: string;
  vr: string | null;
  name?: string;
  value: unknown;
}

interface TagInfo {
  name: string;
  vr?: string;
}

// Minimal dictionary for common tag names + implicit-VR lookup.
const TAG_INFO: Record<string, TagInfo> = {
  '00020000': { name: 'FileMetaInformationGroupLength', vr: 'UL' },
  '00020001': { name: 'FileMetaInformationVersion', vr: 'OB' },
  '00020002': { name: 'MediaStorageSOPClassUID', vr: 'UI' },
  '00020003': { name: 'MediaStorageSOPInstanceUID', vr: 'UI' },
  '00020010': { name: 'TransferSyntaxUID', vr: 'UI' },
  '00020012': { name: 'ImplementationClassUID', vr: 'UI' },
  '00020013': { name: 'ImplementationVersionName', vr: 'SH' },
  '00020016': { name: 'SourceApplicationEntityTitle', vr: 'AE' },
  '00080005': { name: 'SpecificCharacterSet', vr: 'CS' },
  '00080008': { name: 'ImageType', vr: 'CS' },
  '00080012': { name: 'InstanceCreationDate', vr: 'DA' },
  '00080013': { name: 'InstanceCreationTime', vr: 'TM' },
  '00080016': { name: 'SOPClassUID', vr: 'UI' },
  '00080018': { name: 'SOPInstanceUID', vr: 'UI' },
  '00080020': { name: 'StudyDate', vr: 'DA' },
  '00080021': { name: 'SeriesDate', vr: 'DA' },
  '00080023': { name: 'ContentDate', vr: 'DA' },
  '00080030': { name: 'StudyTime', vr: 'TM' },
  '00080031': { name: 'SeriesTime', vr: 'TM' },
  '00080033': { name: 'ContentTime', vr: 'TM' },
  '00080050': { name: 'AccessionNumber', vr: 'SH' },
  '00080060': { name: 'Modality', vr: 'CS' },
  '00080064': { name: 'ConversionType', vr: 'CS' },
  '00080070': { name: 'Manufacturer', vr: 'LO' },
  '00080080': { name: 'InstitutionName', vr: 'LO' },
  '00081030': { name: 'StudyDescription', vr: 'LO' },
  '0008103e': { name: 'SeriesDescription', vr: 'LO' },
  '00081090': { name: 'ManufacturerModelName', vr: 'LO' },
  '00082118': { name: 'ReferencedSOPInstanceUID', vr: 'UI' },
  '00082112': { name: 'SourceImageSequence', vr: 'SQ' },
  '00100010': { name: 'PatientName', vr: 'PN' },
  '00100020': { name: 'PatientID', vr: 'LO' },
  '00100030': { name: 'PatientBirthDate', vr: 'DA' },
  '00100040': { name: 'PatientSex', vr: 'CS' },
  '0012100a': { name: 'ClinicalTrialTimePointID', vr: 'LO' },
  '0020000d': { name: 'StudyInstanceUID', vr: 'UI' },
  '0020000e': { name: 'SeriesInstanceUID', vr: 'UI' },
  '00200010': { name: 'StudyID', vr: 'SH' },
  '00200011': { name: 'SeriesNumber', vr: 'IS' },
  '00200013': { name: 'InstanceNumber', vr: 'IS' },
  '00280010': { name: 'Rows', vr: 'US' },
  '00280011': { name: 'Columns', vr: 'US' },
  '00280100': { name: 'BitsAllocated', vr: 'US' },
  '00280101': { name: 'BitsStored', vr: 'US' },
  '00280102': { name: 'HighBit', vr: 'US' },
  '00280103': { name: 'PixelRepresentation', vr: 'US' },
  '00280105': { name: 'SmallestImagePixelValue', vr: 'US' },
  '00280106': { name: 'LargestImagePixelValue', vr: 'US' },
  '00280107': { name: 'LargestImagePixelValue', vr: 'US' },
  '00400008': { name: 'ScheduledStationAETitle', vr: 'AE' },
  '00420010': { name: 'DocumentTitle', vr: 'ST' },
  '00420011': { name: 'EncapsulatedDocument', vr: 'OB' },
  '00420012': { name: 'MIMETypeOfEncapsulatedDocument', vr: 'LO' },
  '00420013': { name: 'ListOfMIMETypes', vr: 'LO' },
  '7fe00010': { name: 'PixelData', vr: 'OB' },
};

const STRING_VRS = new Set([
  'AE', 'AS', 'CS', 'DA', 'DS', 'DT', 'IS', 'LO', 'LT',
  'PN', 'SH', 'ST', 'TM', 'UC', 'UI', 'UR', 'UT',
]);

const BINARY_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'UN', 'SQ']);

function formatTag(tag: string): string {
  return `(${tag.slice(1, 5)},${tag.slice(5)})`.toUpperCase();
}

function isPrintableAscii(bytes: Uint8Array): boolean {
  for (const b of bytes) {
    if (b !== 0x00 && (b < 0x20 || b > 0x7e)) return false;
  }
  return true;
}

function readNumericValues(
  dataSet: dicomParser.DataSet,
  el: dicomParser.Element,
  vr: string,
): unknown {
  const readers: Record<string, (tag: string, i: number) => number | string | undefined> = {
    US: (t, i) => dataSet.uint16(t, i),
    SS: (t, i) => dataSet.int16(t, i),
    UL: (t, i) => dataSet.uint32(t, i),
    SL: (t, i) => dataSet.int32(t, i),
    FL: (t, i) => dataSet.float(t, i),
    FD: (t, i) => dataSet.double(t, i),
    AT: (t, i) => {
      const g = dataSet.uint16(t, i * 2);
      const e = dataSet.uint16(t, i * 2 + 1);
      if (g === undefined || e === undefined) return undefined;
      return `(${g.toString(16).padStart(4, '0')},${e.toString(16).padStart(4, '0')})`;
    },
  };
  const sizes: Record<string, number> = { US: 2, SS: 2, AT: 4, UL: 4, SL: 4, FL: 4, FD: 8 };
  const size = sizes[vr];
  const read = readers[vr];
  if (!size || !read) return undefined;

  const count = el.length / size;
  if (!Number.isInteger(count) || count === 0) return undefined;
  if (count > 8) return `<${count} ${vr} values>`;
  const values: unknown[] = [];
  for (let i = 0; i < count; i++) values.push(read(el.tag, i));
  return count === 1 ? values[0] : values;
}

function dumpElement(dataSet: dicomParser.DataSet, el: dicomParser.Element): DumpedElement {
  const bareTag = el.tag.slice(1);
  const info = TAG_INFO[bareTag];
  const vr = el.vr ?? info?.vr ?? null;
  const out: DumpedElement = { tag: formatTag(el.tag), vr, value: null };
  if (info?.name) out.name = info.name;

  // sequence
  if (el.items && el.items.length > 0) {
    out.vr = vr ?? 'SQ';
    out.value = el.items.map((item) =>
      item.dataSet ? dumpDataSet(item.dataSet) : '<empty item>',
    );
    return out;
  }

  if (!vr) {
    const raw = dataSet.byteArray.subarray(el.dataOffset, el.dataOffset + el.length);
    out.value = isPrintableAscii(raw)
      ? dataSet.string(el.tag)
      : `<binary ${el.length} bytes>`;
    return out;
  }

  if (STRING_VRS.has(vr)) {
    out.value = dataSet.string(el.tag);
    return out;
  }

  if (BINARY_VRS.has(vr)) {
    out.value = `<binary ${el.length} bytes>`;
    return out;
  }

  const numeric = readNumericValues(dataSet, el, vr);
  out.value = numeric ?? `<binary ${el.length} bytes>`;
  return out;
}

/** Dump all DICOM elements (used by `mode=parser`). */
export function dumpTags(bytes: Uint8Array): DumpedElement[] {
  const dataSet = parseDicom(bytes);
  return dumpDataSet(dataSet);
}

function dumpDataSet(dataSet: dicomParser.DataSet): DumpedElement[] {
  const out: DumpedElement[] = [];
  for (const key of Object.keys(dataSet.elements)) {
    const el = dataSet.elements[key];
    if (!el.tag) continue;
    try {
      out.push(dumpElement(dataSet, el));
    } catch {
      out.push({ tag: formatTag(el.tag), vr: el.vr ?? null, value: `<binary ${el.length} bytes>` });
    }
  }
  return out;
}
