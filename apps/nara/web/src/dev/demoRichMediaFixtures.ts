import pako from 'pako';

const UTF8_ENCODER = new TextEncoder();

export const DEMO_DRAWIO_XML = [
  '<mxfile host="app.diagrams.net" agent="Nara" version="30.0.4">',
  '  <diagram id="relay-topology" name="Relay Topology">',
  '    <mxGraphModel dx="980" dy="540" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="920" pageHeight="420">',
  '      <root>',
  '        <mxCell id="0" />',
  '        <mxCell id="1" parent="0" />',
  '        <mxCell id="browser" value="Browser&#xa;core.wasm (Noise E2EE)" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#ede9f7;strokeColor=#5b4696;fontColor=#241a3d;fontSize=13;fontStyle=1;" vertex="1" parent="1">',
  '          <mxGeometry x="30" y="130" width="180" height="72" as="geometry" />',
  '        </mxCell>',
  '        <mxCell id="relay" value="Cloudflare Worker&#xa;Stateless Ciphertext Relay" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#fef3dc;strokeColor=#a07013;fontColor=#4f3506;fontSize=13;fontStyle=1;" vertex="1" parent="1">',
  '          <mxGeometry x="345" y="130" width="210" height="72" as="geometry" />',
  '        </mxCell>',
  '        <mxCell id="device" value="Cindy Desktop&#xa;Local Keys &amp; Tools" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#e6f4ee;strokeColor=#1f7a53;fontColor=#133d2b;fontSize=13;fontStyle=1;" vertex="1" parent="1">',
  '          <mxGeometry x="690" y="130" width="180" height="72" as="geometry" />',
  '        </mxCell>',
  '        <mxCell id="edge1" value="ChaCha20-Poly1305" style="edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;strokeColor=#5b4696;fontColor=#5a546a;fontSize=11;endArrow=classic;startArrow=classic;verticalAlign=bottom;labelBackgroundColor=none;" edge="1" parent="1" source="browser" target="relay">',
  '          <mxGeometry y="10" relative="1" as="geometry"><mxPoint as="offset" /></mxGeometry>',
  '        </mxCell>',
  '        <mxCell id="edge2" value="Opaque Frames" style="edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;strokeColor=#1f7a53;fontColor=#5a546a;fontSize=11;endArrow=classic;startArrow=classic;verticalAlign=bottom;labelBackgroundColor=none;" edge="1" parent="1" source="relay" target="device">',
  '          <mxGeometry y="10" relative="1" as="geometry"><mxPoint as="offset" /></mxGeometry>',
  '        </mxCell>',
  '      </root>',
  '    </mxGraphModel>',
  '  </diagram>',
  '</mxfile>',
].join('\n');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZipArchive(files: ReadonlyArray<{ name: string; content: string | Uint8Array; compress?: boolean }>): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = UTF8_ENCODER.encode(file.name);
    const data = typeof file.content === 'string' ? UTF8_ENCODER.encode(file.content) : file.content;
    const useDeflate = file.compress !== false;
    const payload = useDeflate ? pako.deflateRaw(data) : data;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(data);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(6, 0, true);
    lfhView.setUint16(8, method, true);
    lfhView.setUint16(10, 0, true);
    lfhView.setUint16(12, 0, true);
    lfhView.setUint32(14, checksum, true);
    lfhView.setUint32(18, payload.length, true);
    lfhView.setUint32(22, data.length, true);
    lfhView.setUint16(26, nameBytes.length, true);
    lfhView.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdhView = new DataView(cdh.buffer);
    cdhView.setUint32(0, 0x02014b50, true);
    cdhView.setUint16(4, 20, true);
    cdhView.setUint16(6, 20, true);
    cdhView.setUint16(8, 0, true);
    cdhView.setUint16(10, method, true);
    cdhView.setUint16(12, 0, true);
    cdhView.setUint16(14, 0, true);
    cdhView.setUint32(16, checksum, true);
    cdhView.setUint32(20, payload.length, true);
    cdhView.setUint32(24, data.length, true);
    cdhView.setUint16(28, nameBytes.length, true);
    cdhView.setUint16(30, 0, true);
    cdhView.setUint16(32, 0, true);
    cdhView.setUint16(34, 0, true);
    cdhView.setUint16(36, 0, true);
    cdhView.setUint32(38, 0, true);
    cdhView.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, payload);
    centralParts.push(cdh);
    offset += lfh.length + payload.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const part of centralParts) cdSize += part.length;

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, files.length, true);
  eocdView.setUint16(10, files.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdStart, true);
  eocdView.setUint16(20, 0, true);

  const totalLen = cdStart + cdSize + eocd.length;
  const result = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    result.set(part, pos);
    pos += part.length;
  }
  return result;
}

export function buildDemoXlsxBytes(): Uint8Array {
  const workbookXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    '  <sheets>',
    '    <sheet name="Latency" sheetId="1" r:id="rId1" />',
    '    <sheet name="Regions" sheetId="2" r:id="rId2" />',
    '  </sheets>',
    '</workbook>',
  ].join('\n');

  const relsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml" />',
    '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml" />',
    '</Relationships>',
  ].join('\n');

  const sharedStringsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="12" uniqueCount="12">',
    '  <si><t>Region</t></si>',
    '  <si><t>Date</t></si>',
    '  <si><t>p50 (ms)</t></si>',
    '  <si><t>p99 (ms)</t></si>',
    '  <si><t>Success Rate</t></si>',
    '  <si><t>us-west</t></si>',
    '  <si><t>eu-central</t></si>',
    '  <si><t>ap-northeast</t></si>',
    '  <si><t>POP</t></si>',
    '  <si><t>Active Nodes</t></si>',
    '  <si><t>Failover Ready</t></si>',
    '  <si><t>Average</t></si>',
    '</sst>',
  ].join('\n');

  const stylesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '  <cellXfs count="3">',
    '    <xf numFmtId="0" />',
    '    <xf numFmtId="14" />',
    '    <xf numFmtId="10" />',
    '  </cellXfs>',
    '</styleSheet>',
  ].join('\n');

  const sheet1Xml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '  <sheetData>',
    '    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>',
    '    <row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2" s="1"><v>46365</v></c><c r="C2"><v>41</v></c><c r="D2"><v>132</v></c><c r="E2" s="2"><v>0.9994</v></c></row>',
    '    <row r="3"><c r="A3" t="s"><v>6</v></c><c r="B3" s="1"><v>46366</v></c><c r="C3"><v>96</v></c><c r="D3"><v>262</v></c><c r="E3" s="2"><v>0.9981</v></c></row>',
    '    <row r="4"><c r="A4" t="s"><v>7</v></c><c r="B4" s="1"><v>46367</v></c><c r="C4"><v>118</v></c><c r="D4"><v>340</v></c><c r="E4" s="2"><v>0.9975</v></c></row>',
    '    <row r="5"><c r="A5" t="s"><v>11</v></c><c r="B5" t="inlineStr"><is><t>Q4 Rollup</t></is></c><c r="C5"><f>AVERAGE(C2:C4)</f><v>85</v></c><c r="D5"><f>AVERAGE(D2:D4)</f><v>244.67</v></c><c r="E5" s="2"><f>AVERAGE(E2:E4)</f><v>0.9983</v></c></row>',
    '  </sheetData>',
    '</worksheet>',
  ].join('\n');

  const sheet2Xml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '  <sheetData>',
    '    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>8</v></c><c r="C1" t="s"><v>9</v></c><c r="D1" t="s"><v>10</v></c></row>',
    '    <row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2" t="inlineStr"><is><t>SJC</t></is></c><c r="C2"><v>18</v></c><c r="D2" t="b"><v>1</v></c></row>',
    '    <row r="3"><c r="A3" t="s"><v>6</v></c><c r="B3" t="inlineStr"><is><t>FRA</t></is></c><c r="C3"><v>14</v></c><c r="D3" t="b"><v>1</v></c></row>',
    '    <row r="4"><c r="A4" t="s"><v>7</v></c><c r="B4" t="inlineStr"><is><t>NRT</t></is></c><c r="C4"><v>12</v></c><c r="D4" t="b"><v>1</v></c></row>',
    '  </sheetData>',
    '</worksheet>',
  ].join('\n');

  return buildZipArchive([
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: relsXml },
    { name: 'xl/sharedStrings.xml', content: sharedStringsXml },
    { name: 'xl/styles.xml', content: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml },
    { name: 'xl/worksheets/sheet2.xml', content: sheet2Xml },
  ]);
}

export function buildDemoGlbBytes(): Uint8Array {
  const vertices: number[][] = [
    [0, 1, 0],
    [0.85, 0, 0.85],
    [0.85, 0, -0.85],
    [-0.85, 0, -0.85],
    [-0.85, 0, 0.85],
    [0, -1, 0],
  ];
  const faces: [number, number, number][] = [
    [0, 4, 1],
    [0, 1, 2],
    [0, 2, 3],
    [0, 3, 4],
    [5, 1, 4],
    [5, 2, 1],
    [5, 3, 2],
    [5, 4, 3],
  ];

  const posArray = new Float32Array(faces.length * 9);
  const normArray = new Float32Array(faces.length * 9);
  for (let f = 0; f < faces.length; f += 1) {
    const [ia, ib, ic] = faces[f]!;
    const a = vertices[ia]!;
    const b = vertices[ib]!;
    const c = vertices[ic]!;
    const ux = b[0]! - a[0]!;
    const uy = b[1]! - a[1]!;
    const uz = b[2]! - a[2]!;
    const vx = c[0]! - a[0]!;
    const vy = c[1]! - a[1]!;
    const vz = c[2]! - a[2]!;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    const base = f * 9;
    posArray.set([a[0]!, a[1]!, a[2]!, b[0]!, b[1]!, b[2]!, c[0]!, c[1]!, c[2]!], base);
    normArray.set(
      [nx / len, ny / len, nz / len, nx / len, ny / len, nz / len, nx / len, ny / len, nz / len],
      base,
    );
  }

  const posBytes = new Uint8Array(posArray.buffer);
  const normBytes = new Uint8Array(normArray.buffer);
  const binUnpaddedLen = posBytes.byteLength + normBytes.byteLength;
  const binChunkLen = (binUnpaddedLen + 3) & ~3;
  const binChunk = new Uint8Array(binChunkLen);
  binChunk.set(posBytes, 0);
  binChunk.set(normBytes, posBytes.byteLength);

  const gltf = {
    asset: { version: '2.0', generator: 'Nara Demo' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'PrismCrystal' }],
    materials: [
      {
        name: 'Amethyst',
        pbrMetallicRoughness: {
          baseColorFactor: [0.46, 0.36, 0.78, 1.0],
          metallicFactor: 0.25,
          roughnessFactor: 0.32,
        },
      },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1 },
            material: 0,
          },
        ],
      },
    ],
    buffers: [{ byteLength: binUnpaddedLen }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength, target: 34962 },
      { buffer: 0, byteOffset: posBytes.byteLength, byteLength: normBytes.byteLength, target: 34962 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: faces.length * 3,
        type: 'VEC3',
        min: [-0.85, -1, -0.85],
        max: [0.85, 1, 0.85],
      },
      {
        bufferView: 1,
        componentType: 5126,
        count: faces.length * 3,
        type: 'VEC3',
      },
    ],
  };

  const jsonRaw = UTF8_ENCODER.encode(JSON.stringify(gltf));
  const jsonChunkLen = (jsonRaw.byteLength + 3) & ~3;
  const jsonChunk = new Uint8Array(jsonChunkLen);
  jsonChunk.fill(0x20);
  jsonChunk.set(jsonRaw, 0);

  const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen;
  const glb = new Uint8Array(totalLen);
  const view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonChunk, 20);
  const binHeaderOffset = 20 + jsonChunkLen;
  view.setUint32(binHeaderOffset, binChunkLen, true);
  view.setUint32(binHeaderOffset + 4, 0x004e4942, true);
  glb.set(binChunk, binHeaderOffset + 8);
  return glb;
}

export function buildDemoWavBytes(durationSeconds = 2, sampleRate = 8000): Uint8Array {
  const sampleCount = Math.floor(durationSeconds * sampleRate);
  const dataBytes = sampleCount * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  wav.set(UTF8_ENCODER.encode('RIFF'), 0);
  view.setUint32(4, 36 + dataBytes, true);
  wav.set(UTF8_ENCODER.encode('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  wav.set(UTF8_ENCODER.encode('data'), 36);
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < sampleCount; i += 1) {
    const t = i / sampleRate;
    const envelope = Math.min(1, t / 0.05) * Math.max(0, 1 - t / durationSeconds);
    const wave =
      Math.sin(2 * Math.PI * 523.25 * t) * 0.5 +
      Math.sin(2 * Math.PI * 659.25 * t) * 0.35 +
      Math.sin(2 * Math.PI * 783.99 * t) * 0.15;
    const sample = Math.max(-32767, Math.min(32767, Math.round(wave * envelope * 10000)));
    view.setInt16(44 + i * 2, sample, true);
  }
  return wav;
}
