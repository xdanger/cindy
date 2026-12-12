import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Download } from 'lucide-react';
import { useI18n } from '../../i18n';
import { parseXlsxWorkbookAsync, type XlsxSheetData, type XlsxWorkbook } from '../../xlsxParser';
import { FileGlyph } from '../FileGlyph';

export interface XlsxPreviewPaneProps {
  active?: boolean;
  bytes: Uint8Array;
  fileName: string;
  onDownload: () => void;
  downloadDisabled: boolean;
}

type WorkbookState =
  | { status: 'loading' }
  | { status: 'ready'; workbook: XlsxWorkbook }
  | { status: 'error' };
type SheetState = { status: 'loading' } | { status: 'ready'; data: XlsxSheetData } | { status: 'error' };

export default function XlsxPreviewPane({
  active = true,
  bytes,
  fileName,
  onDownload,
  downloadDisabled,
}: XlsxPreviewPaneProps) {
  const { t, locale } = useI18n();
  const [selectedSheet, setSelectedSheet] = useState(0);
  const [workbookState, setWorkbookState] = useState<WorkbookState>({ status: 'loading' });
  const [sheetState, setSheetState] = useState<SheetState>({ status: 'loading' });
  const parsedBytesRef = useRef<Uint8Array | null>(null);
  const loadedSheetRef = useRef<{ workbook: XlsxWorkbook; index: number } | null>(null);
  const tabRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const numberFormat = useMemo(() => new Intl.NumberFormat(locale), [locale]);

  useEffect(() => {
    if (parsedBytesRef.current === bytes) return;
    loadedSheetRef.current = null;
    setWorkbookState({ status: 'loading' });
    setSheetState({ status: 'loading' });
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      void parseXlsxWorkbookAsync(bytes, controller.signal).then(
        (workbook) => {
          if (!controller.signal.aborted) {
            parsedBytesRef.current = bytes;
            setWorkbookState({ status: 'ready', workbook });
          }
        },
        (error: unknown) => {
          if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
          parsedBytesRef.current = bytes;
          setWorkbookState({ status: 'error' });
        },
      );
    }, 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [bytes, active]);

  const activeIndex =
    workbookState.status === 'ready'
      ? Math.max(0, Math.min(selectedSheet, workbookState.workbook.sheetNames.length - 1))
      : 0;

  useEffect(() => {
    if (!active || workbookState.status !== 'ready') return;
    const { workbook } = workbookState;
    if (loadedSheetRef.current?.workbook === workbook && loadedSheetRef.current.index === activeIndex) {
      return;
    }
    loadedSheetRef.current = null;
    setSheetState({ status: 'loading' });
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      void workbook.readSheetAsync(activeIndex, controller.signal).then(
        (data) => {
          if (!controller.signal.aborted) {
            loadedSheetRef.current = { workbook, index: activeIndex };
            setSheetState({ status: 'ready', data });
          }
        },
        (error: unknown) => {
          if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
          loadedSheetRef.current = { workbook, index: activeIndex };
          setSheetState({ status: 'error' });
        },
      );
    }, 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, workbookState, activeIndex]);

  if (workbookState.status === 'loading') {
    return (
      <div className="nara-file-preview-status is-loading" role="status" aria-busy="true">
        <div className="nara-fp-skeleton" aria-hidden="true">
          {[62, 88, 74, 40, 0, 81, 56, 93].map((width, index) => (
            <span key={index} style={{ width: `${width}%` }} />
          ))}
        </div>
      </div>
    );
  }

  if (workbookState.status === 'error') {
    return (
      <div className="nara-file-preview-status" role="status">
        <span className="nara-fp-empty-glyph" aria-hidden="true">
          <FileGlyph fileName={fileName} size={26} />
        </span>
        <span className="nara-fp-empty-name">{fileName}</span>
        <span className="nara-fp-empty-reason">{t('filePreview.xlsxFailed')}</span>
        <button
          type="button"
          className="nara-btn-secondary nara-fp-download-btn"
          onClick={onDownload}
          disabled={downloadDisabled}
          aria-label={t('composer.attachDownload', { name: fileName })}
        >
          <Download size={14} aria-hidden="true" />
          <span>{t('composer.attachDownload', { name: fileName })}</span>
        </button>
      </div>
    );
  }

  const { workbook } = workbookState;
  const sheet = sheetState.status === 'ready' ? sheetState.data : null;
  const shownRows = sheet ? sheet.rows.length : 0;
  const shownCols = sheet ? sheet.headers.length : 0;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = workbook.sheetNames.length;
    if (count <= 1) return;
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % count;
    else if (event.key === 'ArrowLeft') next = (index - 1 + count) % count;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = count - 1;
    if (next === null) return;
    event.preventDefault();
    tabRefs.current.get(next)?.focus();
    setSelectedSheet(next);
  };

  const truncationText = sheet
    ? [
        sheet.truncatedRows &&
          t('filePreview.rowsShown', {
            shown: numberFormat.format(shownRows),
            total: numberFormat.format(sheet.totalRows),
          }),
        sheet.truncatedColumns &&
          t('filePreview.columnsShown', {
            shown: numberFormat.format(shownCols),
            total: numberFormat.format(sheet.totalColumns),
          }),
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <div className="nara-fp-xlsx">
      <div className="nara-file-preview-body is-table" tabIndex={0}>
        {sheetState.status === 'loading' ? (
          <div className="nara-file-preview-status is-loading" role="status" aria-busy="true">
            <div className="nara-fp-skeleton" aria-hidden="true">
              {[62, 88, 74, 40, 0, 81, 56, 93].map((width, index) => (
                <span key={index} style={{ width: `${width}%` }} />
              ))}
            </div>
          </div>
        ) : !sheet ? (
          <div className="nara-file-preview-status" role="status">
            <span className="nara-fp-empty-glyph" aria-hidden="true">
              <FileGlyph fileName={fileName} size={26} />
            </span>
            <span className="nara-fp-empty-name">{workbook.sheetNames[activeIndex] ?? fileName}</span>
            <span className="nara-fp-empty-reason">{t('filePreview.xlsxFailed')}</span>
            <button
              type="button"
              className="nara-btn-secondary nara-fp-download-btn"
              onClick={onDownload}
              disabled={downloadDisabled}
              aria-label={t('composer.attachDownload', { name: fileName })}
            >
              <Download size={14} aria-hidden="true" />
              <span>{t('composer.attachDownload', { name: fileName })}</span>
            </button>
          </div>
        ) : shownRows === 0 || shownCols === 0 ? (
          <div className="nara-file-preview-status" role="status">
            <span className="nara-fp-empty-reason">{t('filePreview.xlsxEmptySheet')}</span>
          </div>
        ) : (
          <>
            <table className="nara-fp-table">
              <thead>
                <tr>
                  <th className="nara-fp-table-index" aria-hidden="true" />
                  {sheet.headers.map((label, col) => (
                    <th key={col} className={sheet.numeric[col] ? 'is-num' : undefined} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sheet.rows.map((row, rowIndex) => (
                  <tr key={sheet.rowNumbers[rowIndex] ?? rowIndex}>
                    <td className="nara-fp-table-index" aria-hidden="true">
                      {sheet.rowNumbers[rowIndex] ?? rowIndex + 1}
                    </td>
                    {row.map((cell, col) => (
                      <td
                        key={col}
                        className={sheet.numeric[col] ? 'is-num' : undefined}
                        title={cell.length > 48 ? cell.slice(0, 500) : undefined}
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {truncationText && (
              <div className="nara-fp-table-more" role="status">
                {truncationText}
              </div>
            )}
          </>
        )}
      </div>

      <div className="nara-fp-sheet-bar">
        <div className="nara-fp-sheet-tabs" role="tablist" aria-label={t('filePreview.xlsxSheets')}>
          {workbook.sheetNames.map((sheetName, index) => {
            const active = index === activeIndex;
            return (
              <button
                key={`${sheetName}-${index}`}
                ref={(el) => {
                  if (el) tabRefs.current.set(index, el);
                  else tabRefs.current.delete(index);
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={`nara-fp-sheet-tab ${active ? 'is-active' : ''}`}
                onClick={() => setSelectedSheet(index)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
              >
                {sheetName}
              </button>
            );
          })}
        </div>
        {sheet && (sheet.totalRows > 0 || sheet.totalColumns > 0) && (
          <span className="nara-fp-sheet-dims">
            {numberFormat.format(sheet.totalRows)} × {numberFormat.format(sheet.totalColumns)}
          </span>
        )}
      </div>
    </div>
  );
}
