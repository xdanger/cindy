/** Reading a CSV or TSV file into the rows the file viewer draws as a table. */

/** Rows and columns drawn; the file itself can be longer and is still downloaded whole. */
export const TABLE_MAX_ROWS = 2_000;
export const TABLE_MAX_COLUMNS = 100;
/**
 * Cells drawn at most. A table is all in the page at once, so it is the number of cells, not the
 * size of the file, that decides how long it takes to draw: a wide table shows fewer rows.
 */
export const TABLE_MAX_CELLS = 30_000;

export interface DelimitedTable {
  header: string[];
  /** The rows drawn, each padded or cut to the header's width. */
  rows: string[][];
  /** Rows in the file after the header, including the ones not drawn. */
  totalRows: number;
  /** Columns in the widest row of the file, including the ones not drawn. */
  totalColumns: number;
  /** For each column, whether every filled cell drawn in it is a number. */
  numeric: boolean[];
}

const NUMBER_RE = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?:[eE][-+]?\d+)?%?$/;

/**
 * Splits delimited text the way spreadsheets write it (RFC 4180): a quoted cell may hold the
 * separator, line breaks, and `""` for a quote. The first row is the header.
 */
export function parseDelimitedText(text: string, delimiter: string): DelimitedTable {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const kept: string[][] = [];
  let total = 0;
  let widest = 0;
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let rowHasContent = false;

  const endRow = () => {
    row.push(cell);
    cell = '';
    // A blank line between records is not a record.
    if (rowHasContent || row.length > 1) {
      total += 1;
      // Counted for every row, drawn or not: a wider row far down still means columns are left out.
      widest = Math.max(widest, row.length);
      if (kept.length <= TABLE_MAX_ROWS) kept.push(row);
    }
    row = [];
    rowHasContent = false;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
      continue;
    }
    if (ch === '"' && cell === '') {
      quoted = true;
      rowHasContent = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      endRow();
    } else {
      cell += ch;
      rowHasContent = true;
    }
  }
  if (cell !== '' || row.length > 0 || rowHasContent) endRow();

  const header = (kept[0] ?? []).slice(0, TABLE_MAX_COLUMNS);
  const width = Math.min(
    TABLE_MAX_COLUMNS,
    kept.reduce((max, r) => Math.max(max, r.length), 0),
  );
  while (header.length < width) header.push('');
  const rowLimit = Math.min(TABLE_MAX_ROWS, Math.max(1, Math.floor(TABLE_MAX_CELLS / Math.max(1, width))));
  const rows = kept.slice(1, 1 + rowLimit).map((r) => {
    const fitted = r.slice(0, width);
    while (fitted.length < width) fitted.push('');
    return fitted;
  });
  const numeric = header.map((_, column) => {
    let filled = 0;
    for (const r of rows) {
      const value = r[column]!.trim();
      if (!value) continue;
      if (!NUMBER_RE.test(value) || !/\d/.test(value)) return false;
      filled += 1;
    }
    return filled > 0;
  });
  return { header, rows, totalRows: Math.max(0, total - 1), totalColumns: widest, numeric };
}
