// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { buildDemoXlsxBytes, buildZipArchive } from './dev/demoRichMediaFixtures';
import {
  XLSX_MAX_CELL_CHARS,
  XLSX_MAX_RENDERED_CHARS,
  XLSX_MAX_ZIP_ENTRIES,
  XlsxParseError,
  columnIndexToLabel,
  parseXlsxWorkbook,
  parseXlsxWorkbookAsync,
} from './xlsxParser';

describe('xlsxParser', () => {
  it('converts column indices to Excel letters', () => {
    expect(columnIndexToLabel(0)).toBe('A');
    expect(columnIndexToLabel(25)).toBe('Z');
    expect(columnIndexToLabel(26)).toBe('AA');
    expect(columnIndexToLabel(51)).toBe('AZ');
    expect(columnIndexToLabel(701)).toBe('ZZ');
    expect(columnIndexToLabel(702)).toBe('AAA');
  });

  it('parses multi-sheet OOXML workbooks with shared strings, dates, percentages, booleans, and cached formulas', () => {
    const workbook = parseXlsxWorkbook(buildDemoXlsxBytes());
    expect(workbook.sheetNames).toEqual(['Latency', 'Regions']);

    const sheet1 = workbook.readSheet(0);
    expect(sheet1.headers).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(sheet1.totalRows).toBe(5);
    expect(sheet1.totalColumns).toBe(5);
    expect(sheet1.truncatedRows).toBe(false);
    expect(sheet1.truncatedColumns).toBe(false);
    expect(sheet1.rows[0]).toEqual(['Region', 'Date', 'p50 (ms)', 'p99 (ms)', 'Success Rate']);
    expect(sheet1.rows[1]).toEqual(['us-west', '2026-12-09', '41', '132', '99.94%']);
    expect(sheet1.rows[4]).toEqual(['Average', 'Q4 Rollup', '85', '244.67', '99.83%']);

    const sheet2 = workbook.readSheet(1);
    expect(sheet2.name).toBe('Regions');
    expect(sheet2.rows[1]).toEqual(['us-west', 'SJC', '18', 'TRUE']);
  });

  it('handles 1904 dates, rich text skipping phonetic runs, custom date formats, formula-only cells, and omitted refs', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content: [
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
          '  <workbookPr date1904="1" />',
          '  <sheets>',
          '    <sheet name="Hidden" sheetId="1" r:id="rId1" state="hidden" />',
          '    <sheet name="Data" sheetId="2" r:id="rId2" />',
          '  </sheets>',
          '</workbook>',
        ].join(''),
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: [
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
          '  <Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml" />',
          '  <Relationship Id="rId2" Target="worksheets/sheet2.xml" />',
          '</Relationships>',
        ].join(''),
      },
      {
        name: 'xl/sharedStrings.xml',
        content: [
          '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <si><r><t>Hello </t></r><r><t>World</t></r><rPh sb="0" eb="1"><t>ruby</t></rPh></si>',
          '</sst>',
        ].join(''),
      },
      {
        name: 'xl/styles.xml',
        content: [
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm" /><numFmt numFmtId="165" formatCode="hh:mm:ss" /></numFmts>',
          '  <cellXfs>',
          '    <xf numFmtId="0" />',
          '    <xf numFmtId="164" />',
          '    <xf numFmtId="165" />',
          '  </cellXfs>',
          '</styleSheet>',
        ].join(''),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData /></worksheet>',
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row>',
          '    <c t="s"><v>0</v></c>',
          '    <c s="1"><v>1.5</v></c>',
          '    <c s="2"><v>0.25</v></c>',
          '    <c><f>SUM(A1:A2)</f></c>',
          '    <c t="e"><v>#DIV/0!</v></c>',
          '    <c t="str"><v>cached</v></c>',
          '    <c t="b"><v>0</v></c>',
          '  </row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const wb = parseXlsxWorkbook(zip);
    expect(wb.sheetNames).toEqual(['Data']);
    const sheet = wb.readSheet(0);
    expect(sheet.rows).toEqual([
      ['Hello World', '1904-01-02 12:00', '06:00', '=SUM(A1:A2)', '#DIV/0!', 'cached', 'FALSE'],
    ]);
  });

  it('truncates wide and tall sheets while reporting exact total dimensions', () => {
    const rowCells = Array.from({ length: 105 }, (_, i) => `<c r="${columnIndexToLabel(i)}1"><v>${i}</v></c>`).join('');
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Wide" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${rowCells}</row><row r="350"><c r="A350"><v>99</v></c></row></sheetData></worksheet>`,
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.totalColumns).toBe(105);
    expect(sheet.headers).toHaveLength(100);
    expect(sheet.truncatedColumns).toBe(true);
    expect(sheet.totalRows).toBe(350);
    expect(sheet.rows).toHaveLength(300);
    expect(sheet.truncatedRows).toBe(true);
  });

  it('rejects OLE2 legacy/encrypted files, corrupt zips, DOCTYPE XML, and excessive zip entry counts', () => {
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    expect(() => parseXlsxWorkbook(ole2)).toThrowError(XlsxParseError);
    try {
      parseXlsxWorkbook(ole2);
    } catch (err) {
      expect((err as XlsxParseError).code).toBe('encrypted-or-legacy');
    }

    expect(() => parseXlsxWorkbook(new Uint8Array([1, 2, 3, 4]))).toThrowError(XlsxParseError);

    const xxeZip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content: '<!DOCTYPE foo [<!ENTITY xxe "boom">]><workbook />',
      },
    ]);
    try {
      parseXlsxWorkbook(xxeZip);
      expect.fail('expected DOCTYPE rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(XlsxParseError);
      expect((err as XlsxParseError).code).toBe('invalid-xml');
    }

    const manyFiles = Array.from({ length: XLSX_MAX_ZIP_ENTRIES + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      content: 'x',
      compress: false,
    }));
    const tooManyZip = buildZipArchive(manyFiles);
    try {
      parseXlsxWorkbook(tooManyZip);
      expect.fail('expected entry limit rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(XlsxParseError);
      expect((err as XlsxParseError).code).toBe('zip-limit-exceeded');
    }
  });

  it('preserves elapsed hours and minutes in duration formats while keeping clock times wrapped', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Timesheet" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        content: [
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <numFmts count="2">',
          '    <numFmt numFmtId="164" formatCode="[h]:mm:ss" />',
          '    <numFmt numFmtId="165" formatCode="[m]:ss" />',
          '  </numFmts>',
          '  <cellXfs count="5">',
          '    <xf numFmtId="0" />',
          '    <xf numFmtId="46" />',
          '    <xf numFmtId="164" />',
          '    <xf numFmtId="165" />',
          '    <xf numFmtId="20" />',
          '  </cellXfs>',
          '</styleSheet>',
        ].join(''),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row r="1">',
          '    <c r="A1" s="1"><v>1.5</v></c>',
          '    <c r="B1" s="2"><v>1.5005</v></c>',
          '    <c r="C1" s="3"><v>0.0625</v></c>',
          '    <c r="D1" s="1"><v>-0.25</v></c>',
          '    <c r="E1" s="4"><v>1.5</v></c>',
          '  </row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.rows[0]).toEqual(['36:00', '36:00:43', '90:00', '-06:00', '12:00']);
  });

  it('interprets Excel East Asian localized time format IDs 32 and 33 as times', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="CJKTimes" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        content: [
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <cellXfs count="3">',
          '    <xf numFmtId="0" />',
          '    <xf numFmtId="32" />',
          '    <xf numFmtId="33" />',
          '  </cellXfs>',
          '</styleSheet>',
        ].join(''),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row r="1">',
          '    <c r="A1" s="1"><v>0.5</v></c>',
          '    <c r="B1" s="2"><v>0.5005</v></c>',
          '  </row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.rows[0]).toEqual(['12:00', '12:00:43']);
  });

  it('preserves Excel worksheet namespaces and handles self-closing row tags', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="ExcelExport" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x14ac" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac">',
          '  <sheetData>',
          '    <row r="1" x14ac:dyDescent="0.25"><c r="A1" t="inlineStr"><is><t>ExcelOK</t></is></c></row>',
          '    <row r="2" ht="30" customHeight="1"/>',
          '  </sheetData>',
          '</worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.totalRows).toBe(1);
    expect(sheet.rows).toEqual([['ExcelOK']]);
  });

  it('preserves full integer/percentage precision and ignores empty styled cells beyond the row limit', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Precision" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        content: [
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <cellXfs count="2">',
          '    <xf numFmtId="0" />',
          '    <xf numFmtId="10" />',
          '  </cellXfs>',
          '</styleSheet>',
        ].join(''),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row r="1">',
          '    <c r="A1"><v>1234567890123456</v></c>',
          '    <c r="B1" s="1"><v>0.29</v></c>',
          '    <c r="C1" s="1"><v>0.12345678901234</v></c>',
          '  </row>',
          '  <row r="2001">',
          '    <c r="A2001"><v>7</v></c>',
          '    <c r="XFD2001" s="1"/>',
          '    <c r="XFC2001" s="1"><v></v></c>',
          '  </row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.rows[0]).toEqual(['1234567890123456', '29%', '12.345678901234%']);
    expect(sheet.totalRows).toBe(2001);
    expect(sheet.totalColumns).toBe(3);
    expect(sheet.truncatedColumns).toBe(false);
    expect(sheet.truncatedRows).toBe(true);
  });

  it('preserves formulas without cached values on typed cells and scans sparse empty rows linearly', () => {
    const emptyRows = Array.from({ length: 1500 }, (_, i) => `<row r="${i + 2}">   </row>`).join('');
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Formulas" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row r="1">',
          '    <c r="A1" t="str"><f>CONCAT(B1,C1)</f></c>',
          '    <c r="B1" t="b"><f>1=1</f></c>',
          '    <c r="C1" t="e"><f>1/0</f></c>',
          '  </row>',
          emptyRows,
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.totalRows).toBe(1);
    expect(sheet.rows).toEqual([['=CONCAT(B1,C1)', '=1=1', '=1/0']]);
  });

  it('lazily resolves shared strings without DOMParser while handling comments, CDATA, self-closing tags, and DOCTYPE rejection', () => {
    const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const sharedStringsXml = [
      '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="5" uniqueCount="5">',
      '  <!-- <si><t>ignored comment</t></si> -->',
      '  <si/>',
      '  <si><t>Skipped unreferenced</t></si>',
      '  <si><r><t/></r><r><t>A &amp; &#x20AC; &#65; </t></r><r><t><![CDATA[<!-- keep --> </si> & </t>]]></t></r><rPh sb="0" eb="1"><t>phonetic</t></rPh></si>',
      '  <si><t>Second sheet value</t></si>',
      '</sst>',
    ].join('');
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1" /><sheet name="S2" sheetId="2" r:id="rId2" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /><Relationship Id="rId2" Target="worksheets/sheet2.xml" /></Relationships>',
      },
      { name: 'xl/sharedStrings.xml', content: sharedStringsXml },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>2</v></c></row></sheetData></worksheet>',
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>3</v></c></row></sheetData></worksheet>',
      },
    ]);

    try {
      const wb = parseXlsxWorkbook(zip);
      expect(wb.readSheet(0).rows).toEqual([['', 'A & € A <!-- keep --> </si> & </t>']]);
      expect(wb.readSheet(1).rows).toEqual([['Second sheet value']]);
      const parsedDocs = parseSpy.mock.calls.map(([xml]) => String(xml));
      expect(parsedDocs.some((doc) => doc.includes('<sst'))).toBe(false);
    } finally {
      parseSpy.mockRestore();
    }

    const badSstZip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      { name: 'xl/sharedStrings.xml', content: '<!DOCTYPE sst><sst><si><t>x</t></si></sst>' },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
      },
    ]);
    expect(() => parseXlsxWorkbook(badSstZip)).toThrowError(XlsxParseError);
  });

  it('preserves worksheet cells with mixed CDATA and plain text and supports cancellable async sheet reads', async () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Mixed" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row r="1">',
          '    <c r="A1" t="inlineStr"><is><t>before<![CDATA[&]]>after</t></is></c>',
          '    <c r="B1" t="inlineStr"><is><r><t/></r><r><t>mix <![CDATA[<ok>]]></t></r></is></c>',
          '  </row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const workbook = await parseXlsxWorkbookAsync(zip);
    const sheet = await workbook.readSheetAsync(0);
    expect(sheet.totalRows).toBe(1);
    expect(sheet.totalColumns).toBe(2);
    expect(sheet.rows).toEqual([['before&after', 'mix <ok>']]);

    const controller = new AbortController();
    controller.abort();
    await expect(parseXlsxWorkbookAsync(zip, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(workbook.readSheetAsync(0, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('ignores XML comments and CDATA closing tags when scanning worksheet boundaries', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Comments" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '<!-- <sheetData><row r="1"><c r="A1"><v>ghost</v></c></row></sheetData> -->',
          '<sheetData>',
          '  <!-- <row r="1"><c r="A1"><v>commented-row</v></c></row> -->',
          '  <row r="1">',
          '    <c r="A1" t="inlineStr"><is><t><![CDATA[example </c> and </row> markup]]></t></is></c>',
          '    <!-- <c r="B1"><v>commented-cell</v></c> -->',
          '    <c r="C1"><v>42</v></c>',
          '  </row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.totalRows).toBe(1);
    expect(sheet.totalColumns).toBe(3);
    expect(sheet.rows).toEqual([['example </c> and </row> markup', '', '42']]);
  });

  it('treats month-only custom date formats as dates while keeping hh:mm as clock time', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Months" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        content: [
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <numFmts count="3">',
          '    <numFmt numFmtId="164" formatCode="mmm" />',
          '    <numFmt numFmtId="165" formatCode="mmmm" />',
          '    <numFmt numFmtId="166" formatCode="hh:mm" />',
          '  </numFmts>',
          '  <cellXfs count="4">',
          '    <xf numFmtId="0" />',
          '    <xf numFmtId="164" />',
          '    <xf numFmtId="165" />',
          '    <xf numFmtId="166" />',
          '  </cellXfs>',
          '</styleSheet>',
        ].join(''),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row r="1">',
          '    <c r="A1" s="1"><v>46000</v></c>',
          '    <c r="B1" s="2"><v>46031</v></c>',
          '    <c r="C1" s="3"><v>0.375</v></c>',
          '  </row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.rows[0]).toEqual(['2025-12-09', '2026-01-09', '09:00']);
  });

  it('rejects damaged ZIP entries on CRC mismatch, preserves date-only calendar days, and decodes SpreadsheetML _xHHHH_ escapes', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Main" sheetId="1" r:id="rId1" /></sheets></workbook>',
        compress: false,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
        compress: false,
      },
      {
        name: 'xl/sharedStrings.xml',
        content:
          '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Line1_x000D_Line2</t></si><si><t>_x005F_x000D_</t></si></sst>',
        compress: false,
      },
      {
        name: 'xl/styles.xml',
        content:
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf numFmtId="0" /><xf numFmtId="14" /></cellXfs></styleSheet>',
        compress: false,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" s="1"><v>45658.99999999</v></c><c r="D1" t="inlineStr"><is><t>In_x000A_line</t></is></c></row></sheetData></worksheet>',
        compress: false,
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.rows[0]).toEqual(['Line1\rLine2', '_x000D_', '2025-01-01', 'In\nline']);

    const corrupted = zip.slice();
    const marker = new TextEncoder().encode('45658.99999999');
    let hit = -1;
    for (let i = 0; i <= corrupted.length - marker.length; i += 1) {
      let ok = true;
      for (let j = 0; j < marker.length; j += 1) {
        if (corrupted[i + j] !== marker[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        hit = i;
        break;
      }
    }
    expect(hit).toBeGreaterThan(0);
    corrupted[hit] = '9'.charCodeAt(0);
    expect(() => parseXlsxWorkbook(corrupted).readSheet(0)).toThrowError(XlsxParseError);
  });

  it('resolves non-default sharedStrings and styles parts via workbook relationships and preserves formulas with empty v tags', async () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="RelParts" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: [
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
          '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" />',
          '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="strings.xml" />',
          '  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="customStyles.xml" />',
          '</Relationships>',
        ].join(''),
      },
      {
        name: 'xl/strings.xml',
        content: '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>FromRel</t></si></sst>',
      },
      {
        name: 'xl/customStyles.xml',
        content:
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf numFmtId="0" /><xf numFmtId="10" /></cellXfs></styleSheet>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>0.5</v></c><c r="C1" t="b"><f>1=1</f><v/></c><c r="D1" t="e"><f>1/0</f><v/></c><c r="E1" t="s"><f>A1</f><v/></c></row></sheetData></worksheet>',
      },
    ]);

    expect(parseXlsxWorkbook(zip).readSheet(0).rows).toEqual([['FromRel', '50%', '=1=1', '=1/0', '=A1']]);
    const asyncWb = await parseXlsxWorkbookAsync(zip);
    expect((await asyncWb.readSheetAsync(0)).rows).toEqual([['FromRel', '50%', '=1=1', '=1/0', '=A1']]);
  });

  it('applies default style index 0 when s is omitted and preserves 1904-01-01 in 1904-system datetimes', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="1" /><sheets><sheet name="Defaults" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        content:
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf numFmtId="10" /><xf numFmtId="22" /></cellXfs></styleSheet>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>0.5</v></c><c r="B1" s="0"><v>0.5</v></c><c r="C1" s="1"><v>0.5</v></c></row></sheetData></worksheet>',
      },
    ]);

    expect(parseXlsxWorkbook(zip).readSheet(0).rows).toEqual([['50%', '50%', '1904-01-01 12:00']]);
  });

  it('rejects unresolved shared-string references and excludes chart sheets from worksheets', () => {
    const missingSstZip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
      },
    ]);
    expect(() => parseXlsxWorkbook(missingSstZip).readSheet(0)).toThrowError(XlsxParseError);

    const withChartSheetZip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="SummaryChart" sheetId="1" r:id="rId1" /><sheet name="Numbers" sheetId="2" r:id="rId2" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: [
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
          '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml" />',
          '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" />',
          '</Relationships>',
        ].join(''),
      },
      {
        name: 'xl/chartsheets/sheet1.xml',
        content: '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><drawing r:id="rId1" /></chartsheet>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData></worksheet>',
      },
    ]);
    const wb = parseXlsxWorkbook(withChartSheetZip);
    expect(wb.sheetNames).toEqual(['Numbers']);
    expect(wb.readSheet(0).rows).toEqual([['7']]);
  });

  it('omits hidden/filtered rows while retaining original 1-based worksheet row numbers', () => {
    const hiddenBlock = Array.from({ length: 320 }, (_, i) => `<row r="${i + 2}" hidden="1"><c r="A${i + 2}"><v>${i}</v></c></row>`).join('');
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Filtered" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
          '  <row r="1"><c r="A1" t="inlineStr"><is><t>Header</t></is></c></row>',
          hiddenBlock,
          '  <row r="322"><c r="A322" t="inlineStr"><is><t>VisibleAfterFilter</t></is></c></row>',
          '  <row r="323" hidden="true"><c r="A323" t="inlineStr"><is><t>HiddenTail</t></is></c></row>',
          '</sheetData></worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.totalRows).toBe(2);
    expect(sheet.truncatedRows).toBe(false);
    expect(sheet.rows).toEqual([['Header'], ['VisibleAfterFilter']]);
    expect(sheet.rowNumbers).toEqual([1, 322]);
  });

  it('omits hidden columns while keeping original column headers and treats CJK time IDs 55/56 as times', () => {
    const zip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="ColsAndTimes" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        content:
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts><numFmt numFmtId="14" formatCode="hh:mm" /></numFmts><cellXfs><xf numFmtId="0" /><xf numFmtId="56" /><xf numFmtId="14" /></cellXfs></styleSheet>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <cols><col min="2" max="2" hidden="1" /></cols>',
          '  <sheetData>',
          '    <row r="1">',
          '      <c r="A1" s="1"><v>0.5</v></c>',
          '      <c r="B1"><v>999</v></c>',
          '      <c r="C1" s="2"><v>0.25</v></c>',
          '    </row>',
          '  </sheetData>',
          '</worksheet>',
        ].join(''),
      },
    ]);

    const sheet = parseXlsxWorkbook(zip).readSheet(0);
    expect(sheet.headers).toEqual(['A', 'C']);
    expect(sheet.totalColumns).toBe(2);
    expect(sheet.rows).toEqual([['12:00', '06:00']]);
  });

  it('applies inherited row/column styles, rejects chart-only workbooks with hidden sheets, and bounds aggregate rendered text', () => {
    const inheritedZip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Styles" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/styles.xml',
        content:
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf numFmtId="0" /><xf numFmtId="10" /><xf numFmtId="14" /></cellXfs></styleSheet>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: [
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
          '  <cols><col min="2" max="2" style="2" /></cols>',
          '  <sheetData>',
          '    <row r="1" customFormat="1" s="1"><c r="A1"><v>0.42</v></c></row>',
          '    <row r="2"><c r="A2"><v>0.42</v></c><c r="B2"><v>45658</v></c></row>',
          '  </sheetData>',
          '</worksheet>',
        ].join(''),
      },
    ]);
    const styledSheet = parseXlsxWorkbook(inheritedZip).readSheet(0);
    expect(styledSheet.rows).toEqual([
      ['42%', ''],
      ['0.42', '2025-01-01'],
    ]);

    const chartAndHiddenZip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Chart" sheetId="1" r:id="rId1" /><sheet name="Secret" sheetId="2" r:id="rId2" state="veryHidden" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: [
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
          '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml" />',
          '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" />',
          '</Relationships>',
        ].join(''),
      },
      { name: 'xl/chartsheets/sheet1.xml', content: '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" />' },
      { name: 'xl/worksheets/sheet1.xml', content: '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>' },
    ]);
    expect(() => parseXlsxWorkbook(chartAndHiddenZip)).toThrowError(XlsxParseError);

    const longString = 'A'.repeat(XLSX_MAX_CELL_CHARS + 500);
    const repeatedRows = Array.from(
      { length: 280 },
      (_, r) => `<row r="${r + 1}"><c r="A${r + 1}" t="s"><v>0</v></c><c r="B${r + 1}" t="s"><v>0</v></c></row>`,
    ).join('');
    const bigTextZip = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="BigText" sheetId="1" r:id="rId1" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" /></Relationships>',
      },
      {
        name: 'xl/sharedStrings.xml',
        content: `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>${longString}</t></si></sst>`,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${repeatedRows}</sheetData></worksheet>`,
      },
    ]);
    const boundedSheet = parseXlsxWorkbook(bigTextZip).readSheet(0);
    expect(boundedSheet.rows[0]![0]!.length).toBe(XLSX_MAX_CELL_CHARS + 1);
    const totalRendered = boundedSheet.rows.reduce((sum, row) => sum + row.reduce((acc, cell) => acc + cell.length, 0), 0);
    expect(totalRendered).toBeLessThanOrEqual(XLSX_MAX_RENDERED_CHARS);
    expect(boundedSheet.truncatedRows).toBe(true);
  });
});
