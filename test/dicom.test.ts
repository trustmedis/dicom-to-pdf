import { describe, expect, it } from 'vitest';
import { DicomError, dumpTags, extractEncapsulatedPdf, parseDicom } from '../src/dicom';
import { explicitElement, minimalEncapsulatedDicom, PDF_BYTES, tryFixture } from './helpers';

// Real-world sample is gitignored — fixture-dependent tests skip when absent.
const fixture = tryFixture('encapsulated-pdf.dcm');

describe('parseDicom', () => {
  it.runIf(fixture !== null)('parses a real DICOM file with preamble', () => {
    const ds = parseDicom(fixture!);
    expect(ds.elements['x00420011']).toBeDefined();
  });

  it('parses a DICOM without preamble (raw data set)', () => {
    const ds = parseDicom(minimalEncapsulatedDicom(false));
    expect(ds.elements['x00420011']).toBeDefined();
  });

  it('throws DicomError on non-DICOM bytes', () => {
    // lenient parsing may "succeed" on garbage — what matters is
    // that extraction rejects it
    expect(() => extractEncapsulatedPdf(new TextEncoder().encode('definitely not dicom'))).toThrow(
      DicomError,
    );
  });
});

describe('extractEncapsulatedPdf', () => {
  it.runIf(fixture !== null)('extracts the embedded PDF from a real encapsulated DICOM', () => {
    const pdf = extractEncapsulatedPdf(fixture!);
    expect(pdf.length).toBeGreaterThan(0);
    expect(String.fromCharCode(...pdf.subarray(0, 5))).toBe('%PDF-');
  });

  it('extracts from a minimal synthetic DICOM', () => {
    const pdf = extractEncapsulatedPdf(minimalEncapsulatedDicom(true));
    expect(new TextDecoder().decode(pdf)).toContain('%PDF-1.4');
  });

  it('strips trailing padding byte', () => {
    // PDF_BYTES length is odd → builder pads with 0x00; extraction must remove it
    expect(PDF_BYTES.length % 2).toBe(1);
    const pdf = extractEncapsulatedPdf(minimalEncapsulatedDicom(true));
    expect(new TextDecoder().decode(pdf)).toBe(new TextDecoder().decode(PDF_BYTES));
  });

  it('throws when DICOM has no EncapsulatedDocument', () => {
    const noDoc = minimalEncapsulatedDicom(true).subarray(0, 60); // cut before (0042,0011)
    // truncated file may fail parse — either way it must throw DicomError
    expect(() => extractEncapsulatedPdf(noDoc)).toThrow(DicomError);
    expect(() =>
      extractEncapsulatedPdf(
        (() => {
          const el = [explicitElement(0x0008, 0x0016, 'UI', '1.2.3')];
          const body = el[0];
          const pre = new Uint8Array(132);
          pre.set([0x44, 0x49, 0x43, 0x4d], 128);
          const out = new Uint8Array(pre.length + body.length);
          out.set(pre, 0);
          out.set(body, pre.length);
          return out;
        })(),
      ),
    ).toThrow(DicomError);
  });
});

describe('dumpTags (mode=parser)', () => {
  it.runIf(fixture !== null)('returns an element list including the EncapsulatedDocument', () => {
    const tags = dumpTags(fixture!);
    expect(Array.isArray(tags)).toBe(true);
    expect(tags.length).toBeGreaterThan(5);

    const encap = tags.find((t) => t.tag === '(0042,0011)');
    expect(encap).toBeDefined();
    expect(encap!.vr).toBe('OB');
    expect(encap!.name).toBe('EncapsulatedDocument');
    expect(String(encap!.value)).toContain('binary');
  });

  it.runIf(fixture !== null)('decodes string VR values', () => {
    const tags = dumpTags(fixture!);
    const sopClass = tags.find((t) => t.tag === '(0008,0016)');
    expect(sopClass).toBeDefined();
    expect(String(sopClass!.value)).toContain('1.2.840');
  });
});
