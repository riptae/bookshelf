import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { Document, Page, pdfjs } from "react-pdf";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import "./App.css";


pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;

const PDF_DOCUMENT_OPTIONS = {
  cMapUrl: "/cmaps/",
  cMapPacked: true,
  standardFontDataUrl: "/standard_fonts/",
};

type Library = {
  id: string;
  name: string;
  path: string;
};

type ScannedBook = {
  id: string;
  title: string;
  type: "PDF" | "TXT" | "MD";
  path: string;
  updatedAt: number;
};

type Book = ScannedBook & {
  libraryId: string;
  libraryName: string;
  author: string;
  color: string;
  progress: number;
};

const LIBRARY_STORAGE_KEY = "bookshelf-libraries";
const BOOK_ORDER_STORAGE_KEY = "bookshelf-book-order";
const READING_STATS_STORAGE_KEY = "bookshelf-reading-stats";
const TOC_STORAGE_KEY = "bookshelf-custom-toc";
const LIBRARY_WIDTH_STORAGE_KEY = "bookshelf-library-width";
const SHELF_LAYOUT_STORAGE_KEY = "bookshelf-shelf-layout";
const PAGE_VIEW_STORAGE_KEY = "bookshelf-page-view";
const LAST_LIBRARY_STORAGE_KEY = "bookshelf-last-library";
const CALENDAR_TARGET_STORAGE_KEY = "bookshelf-calendar-target";
const APP_STORAGE_KEYS = [
  LIBRARY_STORAGE_KEY,
  BOOK_ORDER_STORAGE_KEY,
  READING_STATS_STORAGE_KEY,
  TOC_STORAGE_KEY,
  LIBRARY_WIDTH_STORAGE_KEY,
  SHELF_LAYOUT_STORAGE_KEY,
  PAGE_VIEW_STORAGE_KEY,
  LAST_LIBRARY_STORAGE_KEY,
  CALENDAR_TARGET_STORAGE_KEY,
] as const;

function collectAppStorage() {
  return Object.fromEntries(
    APP_STORAGE_KEYS.flatMap((key) => {
      const value = localStorage.getItem(key);
      return value === null ? [] : [[key, value]];
    }),
  );
}

type BookOrderMetadata = Record<string, { order: number }>;
type ReadingStats = Record<string, { seconds: number; count: number }>;
type HighlightLevel = 1 | 2 | 3;
type TocEntry = {
  id: string;
  level: HighlightLevel;
  text: string;
  quote?: string;
  page: number;
};
type TocMetadata = Record<string, TocEntry[]>;
type ShelfLayouts = Record<string, number[]>;
type FolderOption = {
  name: string;
  path: string;
  libraryId?: string;
  libraryName?: string;
};

function loadTocMetadata() {
  try {
    return JSON.parse(
      localStorage.getItem(TOC_STORAGE_KEY) ?? "{}",
    ) as TocMetadata;
  } catch {
    return {};
  }
}

function loadShelfLayouts(): ShelfLayouts {
  try {
    return JSON.parse(
      localStorage.getItem(SHELF_LAYOUT_STORAGE_KEY) ?? "{}",
    ) as ShelfLayouts;
  } catch {
    return {};
  }
}

function normalizeShelfCounts(
  savedCounts: number[] | undefined,
  totalBooks: number,
  capacity: number,
) {
  const counts: number[] = [];
  let remaining = totalBooks;

  for (const savedCount of savedCounts ?? []) {
    if (remaining <= 0) break;
    const count = Math.min(Math.max(1, savedCount), capacity, remaining);
    counts.push(count);
    remaining -= count;
  }

  while (remaining > 0) {
    const count = Math.min(capacity, remaining);
    counts.push(count);
    remaining -= count;
  }

  return counts;
}

function loadReadingStats() {
  try {
    return JSON.parse(
      localStorage.getItem(READING_STATS_STORAGE_KEY) ?? "{}",
    ) as ReadingStats;
  } catch {
    return {};
  }
}

function formatReadingTime(totalSeconds: number) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return [hours, minutes, seconds]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function loadBookOrder() {
  try {
    return JSON.parse(
      localStorage.getItem(BOOK_ORDER_STORAGE_KEY) ?? "{}",
    ) as BookOrderMetadata;
  } catch {
    return {};
  }
}

function saveBookOrder(books: Book[]) {
  const metadata = Object.fromEntries(
    books.map((book, order) => [book.path, { order }]),
  );

  localStorage.setItem(BOOK_ORDER_STORAGE_KEY, JSON.stringify(metadata));
}

const bookColors = [
  "#b45f4b",
  "#536b78",
  "#617a55",
  "#7a5c87",
  "#9b7445",
  "#765750",
  "#466b66",
  "#6c6547",
];

function getBookColor(value: string) {
  let hash = 0;

  for (let index = 0; index < value.length; index += 1) {
    hash = value.charCodeAt(index) + ((hash << 5) - hash);
  }

  return bookColors[Math.abs(hash) % bookColors.length];
}

function decodeTextFile(data: Uint8Array) {
  try {
    const utf8Decoder = new TextDecoder("utf-8", {
      fatal: true,
    });

    return utf8Decoder.decode(data);
  } catch {
    const koreanDecoder = new TextDecoder("euc-kr");

    return koreanDecoder.decode(data);
  }
}

function resolveDocumentAssetPath(documentPath: string, relativePath: string) {
  if (/^(?:[a-z]+:|[\\/])/i.test(relativePath)) {
    return relativePath;
  }
  const separatorIndex = Math.max(
    documentPath.lastIndexOf("\\"),
    documentPath.lastIndexOf("/"),
  );
  const parent = documentPath.slice(0, separatorIndex);
  return `${parent}\\${relativePath.replace(/\//g, "\\")}`;
}

function MarkdownAssetImage({
  documentPath,
  source,
  alt,
  widthPercent,
  heightPercent,
  onResize,
}: {
  documentPath: string;
  source: string;
  alt: string;
  widthPercent: number;
  heightPercent: number;
  onResize?: (size: { width: number; height: number }) => void;
}) {
  const [imageUrl, setImageUrl] = useState("");
  const [previewWidth, setPreviewWidth] = useState(widthPercent);
  const [previewHeight, setPreviewHeight] = useState(heightPercent);
  const resizeRef = useRef<{
    startX: number;
    startY: number;
    startWidth: number;
    startHeight: number;
    currentWidth: number;
    currentHeight: number;
    containerWidth: number;
    containerHeight: number;
  } | null>(null);

  useEffect(() => setPreviewWidth(widthPercent), [widthPercent]);
  useEffect(() => setPreviewHeight(heightPercent), [heightPercent]);

  useEffect(() => {
    let objectUrl = "";
    let cancelled = false;
    const extension = source.split(".").pop()?.toLowerCase();
    const mimeType =
      extension === "jpg" || extension === "jpeg"
        ? "image/jpeg"
        : extension === "gif"
          ? "image/gif"
          : extension === "webp"
            ? "image/webp"
            : "image/png";

    void invoke<ArrayBuffer>("read_asset", {
      path: resolveDocumentAssetPath(documentPath, source),
    })
      .then((data) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(
          new Blob([new Uint8Array(data)], { type: mimeType }),
        );
        setImageUrl(objectUrl);
      })
      .catch((cause) => console.error(cause));

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [documentPath, source]);

  return imageUrl ? (
    <span
      className="markdown-image-frame"
      style={{
        width: `${previewWidth}%`,
        height: `${previewHeight}%`,
      }}
    >
      <img src={imageUrl} alt={alt} draggable={false} />
      {onResize && (
        <button
          type="button"
          className="markdown-image-resizer"
          title="드래그하여 이미지 크기 조절"
          aria-label="이미지 크기 조절"
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.setPointerCapture(event.pointerId);
            const container = event.currentTarget.parentElement?.parentElement;
            resizeRef.current = {
              startX: event.clientX,
              startY: event.clientY,
              startWidth: previewWidth,
              startHeight: previewHeight,
              currentWidth: previewWidth,
              currentHeight: previewHeight,
              containerWidth: container?.clientWidth ?? 1,
              containerHeight: container?.clientHeight ?? 1,
            };
          }}
          onPointerMove={(event) => {
            const resize = resizeRef.current;
            if (!resize) return;
            const deltaPercent =
              ((event.clientX - resize.startX) / resize.containerWidth) * 100;
            const deltaHeightPercent =
              ((event.clientY - resize.startY) / resize.containerHeight) * 100;
            resize.currentWidth = Math.min(
              100,
              Math.max(20, resize.startWidth + deltaPercent),
            );
            resize.currentHeight = Math.min(
              100,
              Math.max(15, resize.startHeight + deltaHeightPercent),
            );
            setPreviewWidth(resize.currentWidth);
            setPreviewHeight(resize.currentHeight);
          }}
          onPointerUp={(event) => {
            if (!resizeRef.current) return;
            event.currentTarget.releasePointerCapture(event.pointerId);
            onResize({
              width: Math.round(resizeRef.current.currentWidth),
              height: Math.round(resizeRef.current.currentHeight),
            });
            resizeRef.current = null;
          }}
          onPointerCancel={() => {
            resizeRef.current = null;
            setPreviewWidth(widthPercent);
            setPreviewHeight(heightPercent);
          }}
        />
      )}
    </span>
  ) : (
    <span className="markdown-image-loading">이미지 불러오는 중…</span>
  );
}

function MarkdownContent({
  text,
  documentPath,
  onTextChange,
}: {
  text: string;
  documentPath: string;
  onTextChange?: (text: string) => void;
}) {
  const imagePattern =
    /!\[([^\]]*)\]\(([^)]+)\)(?:\{width=(\d+)%(?:;height=(\d+)%)?\})?/g;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = imagePattern.exec(text)) !== null) {
    const matchIndex = match.index;
    const fullMatch = match[0];
    const imageAlt = match[1];
    const imageSource = match[2];
    const widthPercent = Math.min(100, Math.max(20, Number(match[3]) || 90));
    const heightPercent = Math.min(100, Math.max(15, Number(match[4]) || 72));
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    parts.push(
      <MarkdownAssetImage
        key={`${matchIndex}-${imageSource}`}
        documentPath={documentPath}
        source={imageSource}
        alt={imageAlt}
        widthPercent={widthPercent}
        heightPercent={heightPercent}
        onResize={
          onTextChange
            ? (newSize) => {
                const replacement =
                  `![${imageAlt}](${imageSource})` +
                  `{width=${newSize.width}%;height=${newSize.height}%}`;
                onTextChange(
                  text.slice(0, matchIndex) +
                    replacement +
                    text.slice(matchIndex + fullMatch.length),
                );
              }
            : undefined
        }
      />,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return <>{parts}</>;
}

function MiniCalendar() {
  const [today, setToday] = useState(() => new Date());
  const [targetValue, setTargetValue] = useState(
    () => localStorage.getItem(CALENDAR_TARGET_STORAGE_KEY) ?? "",
  );

  useEffect(() => {
    const timer = window.setInterval(() => setToday(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const year = today.getFullYear();
  const month = today.getMonth();
  const todayDate = new Date(year, month, today.getDate());
  const minimumDateValue = [
    year,
    String(month + 1).padStart(2, "0"),
    String(today.getDate()).padStart(2, "0"),
  ].join("-");
  const parsedTarget = targetValue
    ? (() => {
        const [targetYear, targetMonth, targetDay] = targetValue
          .split("-")
          .map(Number);
        return new Date(targetYear, targetMonth - 1, targetDay);
      })()
    : null;
  const targetDate =
    parsedTarget && parsedTarget >= todayDate ? parsedTarget : null;
  const calendarStart = targetDate
    ? new Date(
        year,
        month,
        today.getDate() - todayDate.getDay(),
      )
    : new Date(year, month, 1 - new Date(year, month, 1).getDay());
  const calendarEnd = targetDate
    ? new Date(
        targetDate.getFullYear(),
        targetDate.getMonth(),
        targetDate.getDate() + (6 - targetDate.getDay()),
      )
    : new Date(year, month + 1, 0);
  if (!targetDate) {
    calendarEnd.setDate(calendarEnd.getDate() + (6 - calendarEnd.getDay()));
  }
  const cellCount =
    Math.round(
      (calendarEnd.getTime() - calendarStart.getTime()) / 86_400_000,
    ) + 1;
  const cells = Array.from({ length: cellCount }, (_, index) => {
    const date = new Date(calendarStart);
    date.setDate(calendarStart.getDate() + index);
    const inCurrentMonth =
      date.getFullYear() === year && date.getMonth() === month;
    const inRange =
      !!targetDate && date >= todayDate && date <= targetDate;
    return {
      date,
      visible: targetDate ? inRange : inCurrentMonth,
      inRange,
      isToday: date.getTime() === todayDate.getTime(),
      isTarget: !!targetDate && date.getTime() === targetDate.getTime(),
    };
  });
  const headerText = targetDate
    ? `${month + 1}월 ${today.getDate()}일 — ${
        targetDate.getMonth() + 1
      }월 ${targetDate.getDate()}일`
    : `${year}년 ${month + 1}월`;

  return (
    <section className="mini-calendar" aria-label={headerText}>
      <header>
        <span>{headerText}</span>
        <label className="calendar-add-button" title="목표 날짜 선택">
          <span aria-hidden="true">+</span>
          <input
            type="date"
            min={minimumDateValue}
            value={targetValue}
            onChange={(event) => {
              const value = event.target.value;
              setTargetValue(value);
              if (value) {
                localStorage.setItem(CALENDAR_TARGET_STORAGE_KEY, value);
              } else {
                localStorage.removeItem(CALENDAR_TARGET_STORAGE_KEY);
              }
            }}
            aria-label="목표 날짜 선택"
          />
        </label>
      </header>
      <div className="mini-calendar-weekdays" aria-hidden="true">
        {["일", "월", "화", "수", "목", "금", "토"].map((weekday) => (
          <span key={weekday}>{weekday}</span>
        ))}
      </div>
      <div
        className="mini-calendar-days"
        style={{
          gridTemplateRows: `repeat(${Math.max(
            targetDate ? 5 : 1,
            cellCount / 7,
          )}, minmax(0, 1fr))`,
        }}
      >
        {cells.map((cell, index) => (
          <span
            key={index}
            className={[
              cell.visible ? "" : "empty",
              cell.inRange ? "range" : "",
              cell.isToday ? "today" : "",
              cell.isTarget ? "target" : "",
            ].filter(Boolean).join(" ")}
          >
            {cell.visible
              ? cell.date.getDate() === 1
                ? `${cell.date.getMonth() + 1}/1`
                : cell.date.getDate()
              : null}
          </span>
        ))}
      </div>
    </section>
  );
}

function saveLibraries(libraries: Library[]) {
  localStorage.setItem(
    LIBRARY_STORAGE_KEY,
    JSON.stringify(libraries),
  );
}

function App() {
  const [isNativeStorageReady, setIsNativeStorageReady] = useState(false);
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [books, setBooks] = useState<Book[]>([]);
  const [activeLibraryId, setActiveLibraryId] = useState("all");
  const [lastLibraryId, setLastLibraryId] = useState(
    () => localStorage.getItem(LAST_LIBRARY_STORAGE_KEY) ?? "",
  );
  const [librarySwap, setLibrarySwap] = useState<{
    direction: "left" | "right";
    sequence: number;
  } | null>(null);
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isLibraryListExpanded, setIsLibraryListExpanded] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [documentData, setDocumentData] =
  useState<ArrayBuffer | null>(null);

  useEffect(() => {
    const hydrateNativeStorage = async () => {
      try {
        const savedContent = await invoke<string | null>("load_app_storage");
        const localLibraries = localStorage.getItem(LIBRARY_STORAGE_KEY);

        if (savedContent && !localLibraries) {
          const savedValues = JSON.parse(savedContent) as Record<string, string>;
          for (const key of APP_STORAGE_KEYS) {
            const value = savedValues[key];
            if (typeof value === "string") {
              localStorage.setItem(key, value);
            }
          }
          window.location.reload();
          return;
        }

        const currentValues = collectAppStorage();
        if (Object.keys(currentValues).length > 0) {
          await invoke("save_app_storage", {
            content: JSON.stringify(currentValues),
          });
        }
      } catch (cause) {
        console.error("Failed to synchronize native app storage", cause);
      } finally {
        setIsNativeStorageReady(true);
      }
    };

    void hydrateNativeStorage();
  }, []);

  useEffect(() => {
    if (!isNativeStorageReady) {
      return;
    }

    const syncStorage = () => {
      void invoke("save_app_storage", {
        content: JSON.stringify(collectAppStorage()),
      }).catch((cause) => {
        console.error("Failed to save native app storage", cause);
      });
    };
    const timer = window.setInterval(syncStorage, 1000);
    window.addEventListener("beforeunload", syncStorage);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener("beforeunload", syncStorage);
      syncStorage();
    };
  }, [isNativeStorageReady]);

  const [textContent, setTextContent] = useState("");
  const [isTextSaving, setIsTextSaving] = useState(false);
  const [textSaveError, setTextSaveError] = useState("");
  const [editingTextPageIndex, setEditingTextPageIndex] = useState<
    number | null
  >(null);
  const [shelfMenu, setShelfMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [isCreateTextOpen, setIsCreateTextOpen] = useState(false);
  const [createTextLibraryId, setCreateTextLibraryId] = useState("");
  const [createTextName, setCreateTextName] = useState("새 문서");
  const [createTextError, setCreateTextError] = useState("");
  const [isCreatingText, setIsCreatingText] = useState(false);
  const [bookMenu, setBookMenu] = useState<{
    x: number;
    y: number;
    bookId: string;
  } | null>(null);
  const [libraryMenu, setLibraryMenu] = useState<{
    x: number;
    y: number;
    libraryId: string;
  } | null>(null);
  const [editingLibrary, setEditingLibrary] = useState<Library | null>(null);
  const [editLibraryName, setEditLibraryName] = useState("");
  const [editFolderName, setEditFolderName] = useState("");
  const [editLibraryError, setEditLibraryError] = useState("");
  const [isEditingLibrary, setIsEditingLibrary] = useState(false);
  const [isCreateFolderOpen, setIsCreateFolderOpen] = useState(false);
  const [createFolderLibraryId, setCreateFolderLibraryId] = useState("");
  const [createFolderName, setCreateFolderName] = useState("새 폴더");
  const [createFolderError, setCreateFolderError] = useState("");
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [isMoveBookOpen, setIsMoveBookOpen] = useState(false);
  const [moveBook, setMoveBook] = useState<Book | null>(null);
  const [moveFolders, setMoveFolders] = useState<FolderOption[]>([]);
  const [moveTargetPath, setMoveTargetPath] = useState("");
  const [moveBookError, setMoveBookError] = useState("");
  const [isMovingBook, setIsMovingBook] = useState(false);
  const [documentError, setDocumentError] = useState("");
  const [isDocumentLoading, setIsDocumentLoading] =
  useState(false);

  const [pageNumber, setPageNumber] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1);
  const [textPages, setTextPages] = useState<string[]>([""]);
  const [textPageNumber, setTextPageNumber] = useState(1);
  const [pageViewMode, setPageViewMode] = useState<1 | 2>(() =>
    localStorage.getItem(PAGE_VIEW_STORAGE_KEY) === "1" ? 1 : 2,
  );

  const readerContentRef = useRef<HTMLDivElement | null>(null);
  const bookshelfRef = useRef<HTMLElement | null>(null);
  const textPageBodyRef = useRef<HTMLDivElement | null>(null);
  const textMeasureRef = useRef<HTMLPreElement | null>(null);
  const [readerSize, setReaderSize] = useState({ width: 800, height: 600 });
  const [textBodySize, setTextBodySize] = useState({ width: 0, height: 0 });
  const [pdfAspectRatio, setPdfAspectRatio] = useState(1 / Math.sqrt(2));
  const [booksPerShelf, setBooksPerShelf] = useState(5);
  const [libraryWidth, setLibraryWidth] = useState(() => {
    const savedWidth = Number(
      localStorage.getItem(LIBRARY_WIDTH_STORAGE_KEY) ?? 320,
    );
    return Math.min(330, Math.max(250, savedWidth));
  });
  const [isResizingLibrary, setIsResizingLibrary] = useState(false);
  const [shelfLayouts, setShelfLayouts] = useState<ShelfLayouts>(
    loadShelfLayouts,
  );
  const [draggedBookId, setDraggedBookId] = useState<string | null>(null);
  const [dragOverBookId, setDragOverBookId] = useState<string | null>(null);
  const [readingStats, setReadingStats] = useState<ReadingStats>(
    loadReadingStats,
  );
  const [tocMetadata, setTocMetadata] = useState<TocMetadata>(loadTocMetadata);
  const [highlightLevel, setHighlightLevel] = useState<HighlightLevel | null>(
    null,
  );
  const bookDragRef = useRef<{
    id: string;
    x: number;
    y: number;
    dragging: boolean;
  } | null>(null);
  const suppressBookClickRef = useRef(false);
  const pressedKeysRef = useRef(new Set<string>());
  const isAddingBlankPageRef = useRef(false);

  const scanLibraries = useCallback(
    async (targetLibraries: Library[], showLoading = true) => {
      if (showLoading) {
        setIsLoading(true);
      }

      setError("");

      try {
        const results = await Promise.all(
          targetLibraries.map(async (library) => {
            const scannedBooks = await invoke<ScannedBook[]>(
              "scan_books",
              {
                directory: library.path,
              },
            );

            return scannedBooks.map<Book>((book) => ({
              ...book,
              id: `${library.id}:${book.path}`,
              libraryId: library.id,
              libraryName: library.name,
              author:
                book.type === "PDF"
                  ? "PDF 문서"
                  : "텍스트 문서",
              color: getBookColor(book.path),
              progress: 0,
            }));
          }),
        );

        const libraryPathLength = new Map(
          targetLibraries.map((library) => [
            library.id,
            library.path.replace(/[\\/]+$/, "").length,
          ]),
        );
        const booksByPath = new Map<string, Book>();

        for (const book of results.flat()) {
          const pathKey = book.path.replace(/\//g, "\\").toLowerCase();
          const existing = booksByPath.get(pathKey);

          if (
            !existing ||
            (libraryPathLength.get(book.libraryId) ?? 0) >
              (libraryPathLength.get(existing.libraryId) ?? 0)
          ) {
            booksByPath.set(pathKey, book);
          }
        }

        const scannedBooks = Array.from(booksByPath.values());
        const savedOrder = loadBookOrder();

        scannedBooks.sort((firstBook, secondBook) => {
          const firstOrder = savedOrder[firstBook.path]?.order;
          const secondOrder = savedOrder[secondBook.path]?.order;

          if (firstOrder !== undefined && secondOrder !== undefined) {
            return firstOrder - secondOrder;
          }

          if (firstOrder !== undefined) {
            return 1;
          }

          if (secondOrder !== undefined) {
            return -1;
          }

          return secondBook.updatedAt - firstBook.updatedAt;
        });

        setBooks(scannedBooks);
      } catch (cause) {
        console.error(cause);

        setError(
          typeof cause === "string"
            ? cause
            : "책장 폴더를 검색하지 못했습니다.",
        );
      } finally {
        if (showLoading) {
          setIsLoading(false);
        }
      }
    },
    [],
  );

  // 앱을 실행할 때 저장된 책장 폴더를 자동으로 불러온다.
  useEffect(() => {
    const savedValue = localStorage.getItem(
      LIBRARY_STORAGE_KEY,
    );

    if (!savedValue) {
      return;
    }

    try {
      const savedLibraries =
        JSON.parse(savedValue) as Library[];

      setLibraries(savedLibraries);
      if (savedLibraries.some((library) => library.id === lastLibraryId)) {
        setActiveLibraryId(lastLibraryId);
      }
      void scanLibraries(savedLibraries);
    } catch {
      localStorage.removeItem(LIBRARY_STORAGE_KEY);
      setError("저장된 책장 정보를 읽지 못했습니다.");
    }
  }, [scanLibraries]);

  const selectedBook =
    books.find((book) => book.id === selectedBookId) ?? null;

  const selectedReadingStats = selectedBook
    ? readingStats[selectedBook.path] ?? { seconds: 0, count: 0 }
    : { seconds: 0, count: 0 };
  const selectedTocEntries = selectedBook
    ? tocMetadata[selectedBook.path] ?? []
    : [];

  const numberedTocEntries = useMemo(() => {
    let h1 = 0;
    let h2 = 0;
    let h3 = 0;

    return selectedTocEntries.map((entry) => {
      if (entry.level === 1) {
        h1 += 1;
        h2 = 0;
        h3 = 0;
      } else if (entry.level === 2) {
        h2 += 1;
        h3 = 0;
      } else {
        h3 += 1;
      }

      const number = entry.level === 1
        ? `${h1}`
        : entry.level === 2
          ? `${h1}.${h2}`
          : `${h1}.${h2}.${h3}`;

      return { ...entry, number };
    });
  }, [selectedTocEntries]);

  useEffect(() => {
    if (!selectedBook) {
      return;
    }

    const bookPath = selectedBook.path;
    setReadingStats((current) => {
      const previous = current[bookPath] ?? { seconds: 0, count: 0 };
      const updated = {
        ...current,
        [bookPath]: {
          ...previous,
          seconds: 0,
        },
      };

      localStorage.setItem(
        READING_STATS_STORAGE_KEY,
        JSON.stringify(updated),
      );

      return updated;
    });

    const timer = window.setInterval(() => {
      setReadingStats((current) => {
        const previous = current[bookPath] ?? { seconds: 0, count: 0 };
        const updated = {
          ...current,
          [bookPath]: {
            ...previous,
            seconds: previous.seconds + 1,
          },
        };

        localStorage.setItem(
          READING_STATS_STORAGE_KEY,
          JSON.stringify(updated),
        );

        return updated;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [selectedBook?.path]);

  
  // USEMEMO
  const pdfSource = useMemo(() => {
      if (!documentData) {
        return null;
      }

      return {
        data: new Uint8Array(documentData.slice(0)),
      };
    }, [documentData]);


  // 새로 추가하는 문서 영역 너비 측정 코드
useEffect(() => {
  const readerElement = readerContentRef.current;

  if (!readerElement) {
    return;
  }

  const updateReaderSize = () => {
    setReaderSize({
      width: readerElement.clientWidth,
      height: readerElement.clientHeight,
    });
  };

  updateReaderSize();

  const resizeObserver = new ResizeObserver(
    updateReaderSize,
  );

  resizeObserver.observe(readerElement);

  return () => {
    resizeObserver.disconnect();
  };
}, []);

useEffect(() => {
  readerContentRef.current?.scrollTo({ top: 0, left: 0 });
}, [selectedBookId, pageNumber, textPageNumber]);

useEffect(() => {
  const textBody = textPageBodyRef.current;

  if (!textBody || selectedBook?.type === "PDF") {
    return;
  }

  const updateTextBodySize = () => {
    const textSheet = textBody.querySelector<HTMLElement>(".text-sheet");
    const sheetStyle = textSheet
      ? window.getComputedStyle(textSheet)
      : null;

    setTextBodySize({
      width: textSheet && sheetStyle
        ? textSheet.clientWidth -
          parseFloat(sheetStyle.paddingLeft) -
          parseFloat(sheetStyle.paddingRight)
        : textBody.clientWidth / 2,
      height: textSheet && sheetStyle
        ? textSheet.clientHeight -
          parseFloat(sheetStyle.paddingTop) -
          parseFloat(sheetStyle.paddingBottom)
        : textBody.clientHeight,
    });
  };

  updateTextBodySize();

  const resizeObserver = new ResizeObserver(updateTextBodySize);
  resizeObserver.observe(textBody);

  return () => resizeObserver.disconnect();
}, [selectedBook?.id, selectedBook?.type, readerSize, isDocumentLoading]);

useEffect(() => {
  const measureElement = textMeasureRef.current;

  if (
    !measureElement ||
    selectedBook?.type === "PDF" ||
    textBodySize.width <= 0 ||
    textBodySize.height <= 0
  ) {
    return;
  }

  measureElement.style.width = `${textBodySize.width}px`;

  const pages: string[] = [];
  const imageMarkdownPattern =
    /!\[[^\]]*\]\([^)]+\)(?:\{width=\d+%(?:;height=(\d+)%)?\})?/g;
  const lineHeight = Math.max(1, 16 * scale * 1.9);
  const measurePageSlice = (value: string) =>
    value.replace(
      imageMarkdownPattern,
      (_image, savedHeight: string | undefined) => {
        const heightPercent = Math.min(
          100,
          Math.max(15, Number(savedHeight) || 72),
        );
        const reservedImageLines = Math.max(
          4,
          Math.ceil(
            (
              textBodySize.height * (heightPercent / 100) * 0.58 +
              28
            ) / lineHeight,
          ),
        );
        return "\n".repeat(reservedImageLines);
      },
    );
  const protectImageBoundary = (end: number, pageStart: number) => {
    imageMarkdownPattern.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = imageMarkdownPattern.exec(textContent)) !== null) {
      const imageStart = match.index;
      const imageEnd = imageStart + match[0].length;
      if (imageStart < end && imageEnd > end) {
        return imageStart > pageStart ? imageStart : imageEnd;
      }
    }
    return end;
  };
  let start = 0;

  while (start < textContent.length) {
    let low = start + 1;
    let high = textContent.length;
    let bestEnd = low;

    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      measureElement.textContent = measurePageSlice(
        textContent.slice(start, middle),
      );

      if (measureElement.scrollHeight <= textBodySize.height) {
        bestEnd = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }

    if (bestEnd < textContent.length) {
      bestEnd = protectImageBoundary(bestEnd, start);
      const candidate = textContent.slice(start, bestEnd);
      const lastBreak = Math.max(
        candidate.lastIndexOf("\n"),
        candidate.lastIndexOf(" "),
      );

      if (lastBreak > candidate.length * 0.75) {
        bestEnd = start + lastBreak + 1;
      }
      bestEnd = protectImageBoundary(bestEnd, start);
    }

    pages.push(textContent.slice(start, bestEnd));
    start = bestEnd;
  }

  measureElement.textContent = "";
  setTextPages(pages.length > 0 ? pages : [""]);
  setTextPageNumber((current) => {
    const totalPages = (pages.length > 0 ? pages.length : 1) + 1;
    const lastPage =
      pageViewMode === 2 && totalPages % 2 === 0
        ? Math.max(1, totalPages - 1)
        : totalPages;
    const clamped = Math.min(Math.max(current, 1), lastPage);

    return pageViewMode === 2 && clamped > 1 && clamped % 2 === 0
      ? clamped - 1
      : clamped;
  });
}, [
  textContent,
  scale,
  textBodySize,
  selectedBook?.id,
  selectedBook?.type,
  pageViewMode,
]);

const availablePdfWidth = Math.max(240, readerSize.width - 16);
const availablePdfHeight = Math.max(240, readerSize.height - 16);
const isSinglePageMode = pageViewMode === 1;
const usePdfSpread = pageViewMode === 2;
const pdfPageWidth = Math.max(
  240,
  Math.min(
    usePdfSpread ? (availablePdfWidth - 12) / 2 : availablePdfWidth,
    availablePdfHeight * pdfAspectRatio,
  ),
);
    
  
  useEffect(() => {
  let cancelled = false;

  setDocumentData(null);
  setTextContent("");
  setEditingTextPageIndex(null);
  setTextSaveError("");
  setDocumentError("");
  setPageNumber(1);
  setNumPages(0);
  setScale(1);
  setPdfAspectRatio(1 / Math.sqrt(2));
  setTextPages([""]);
  setTextPageNumber(1);

  if (!selectedBook) {
    return () => {
      cancelled = true;
    };
  }

  async function loadDocument() {
    setIsDocumentLoading(true);

    try {
      const response = await invoke<ArrayBuffer>(
        "read_document",
        {
          path: selectedBook!.path,
        },
      );

      if (cancelled) {
        return;
      }

      if (selectedBook!.type !== "PDF") {
  const bytes = new Uint8Array(response);
  setTextContent(decodeTextFile(bytes));
} else {
  setDocumentData(response.slice(0));
}

    } catch (cause) {
      console.error(cause);

      if (!cancelled) {
        setDocumentError(
          typeof cause === "string"
            ? cause
            : "문서를 불러오지 못했습니다.",
        );
      }
    } finally {
      if (!cancelled) {
        setIsDocumentLoading(false);
      }
    }
  }

  void loadDocument();

  return () => {
    cancelled = true;
  };
}, [selectedBook?.path, selectedBook?.type]);

  async function saveEditedTextPage(pageIndex: number, pageText: string) {
    if (!selectedBook || selectedBook.type === "PDF" || isTextSaving) {
      return;
    }

    const updatedPages = textPages.map((page, index) =>
      index === pageIndex ? pageText : page,
    );
    const updatedContent = updatedPages.join("");

    if (updatedContent === textContent) {
      return;
    }

    setIsTextSaving(true);
    setTextSaveError("");

    try {
      await invoke("write_text_document", {
        path: selectedBook.path,
        content: updatedContent,
      });
      setTextContent(updatedContent);
      setTextPageNumber((current) =>
        current + (pageViewMode === 1 ? 1 : 2),
      );
      setBooks((current) =>
        current.map((book) =>
          book.id === selectedBook.id
            ? { ...book, updatedAt: Date.now() }
            : book,
        ),
      );
    } catch (cause) {
      console.error(cause);
      setTextSaveError(
        typeof cause === "string"
          ? cause
          : "TXT 파일을 저장하지 못했습니다.",
      );
    } finally {
      setIsTextSaving(false);
    }
  }

  async function appendBlankTextPage() {
    if (
      !selectedBook ||
      selectedBook.type === "PDF" ||
      isAddingBlankPageRef.current
    ) {
      return;
    }

    isAddingBlankPageRef.current = true;
    setTextSaveError("");
    const lineHeight = Math.max(1, 16 * scale * 1.9);
    const blankLines = Math.max(
      12,
      Math.ceil(textBodySize.height / lineHeight) + 3,
    );
    const updatedContent = `${textContent}${"\n".repeat(blankLines)}\u200B`;

    try {
      await invoke("write_text_document", {
        path: selectedBook.path,
        content: updatedContent,
      });
      setTextContent(updatedContent);
      setBooks((current) =>
        current.map((book) =>
          book.id === selectedBook.id
            ? { ...book, updatedAt: Date.now() }
            : book,
        ),
      );
    } catch (cause) {
      setTextSaveError(
        typeof cause === "string"
          ? cause
          : "빈 페이지를 추가하지 못했습니다.",
      );
    } finally {
      isAddingBlankPageRef.current = false;
    }
  }

  function renderTextPage(pageIndex: number, label: string) {
    if (!selectedBook || pageIndex < 0) {
      return null;
    }

    const pageText = textPages[pageIndex] ?? "";
    if (editingTextPageIndex !== pageIndex) {
      return (
        <div
          className="markdown-page"
          onDoubleClick={() => setEditingTextPageIndex(pageIndex)}
          role="document"
          tabIndex={0}
          aria-label={label}
          title="더블클릭하여 편집"
        >
          <MarkdownContent
            text={pageText}
            documentPath={selectedBook.path}
            onTextChange={(updatedText) =>
              void saveEditedTextPage(pageIndex, updatedText)
            }
          />
        </div>
      );
    }

    return (
      <pre
        contentEditable
        suppressContentEditableWarning
        spellCheck={false}
        ref={(element) => element?.focus()}
        onBlur={(event) => {
          void saveEditedTextPage(pageIndex, event.currentTarget.innerText);
          setEditingTextPageIndex(null);
        }}
        onPaste={(event) => {
          const imageFile = Array.from(event.clipboardData.items)
            .find((item) => item.type.startsWith("image/"))
            ?.getAsFile();
          if (!imageFile) return;

          event.preventDefault();
          const editor = event.currentTarget;
          const selection = window.getSelection();
          const savedRange =
            selection && selection.rangeCount > 0
              ? selection.getRangeAt(0).cloneRange()
              : null;

          void imageFile.arrayBuffer().then(async (buffer) => {
            const extension =
              imageFile.type === "image/jpeg"
                ? "jpg"
                : imageFile.type.split("/")[1] || "png";
            const relativePath = await invoke<string>("save_pasted_image", {
              documentPath: selectedBook.path,
              extension,
              data: Array.from(new Uint8Array(buffer)),
            });
            const markdown = `\n![이미지](${relativePath})\n`;
            const range = savedRange ?? document.createRange();
            if (!savedRange) {
              range.selectNodeContents(editor);
              range.collapse(false);
            }
            range.deleteContents();
            range.insertNode(document.createTextNode(markdown));
            const updatedText = editor.innerText;
            await saveEditedTextPage(pageIndex, updatedText);
            setEditingTextPageIndex(null);
          }).catch((cause) => {
            console.error(cause);
            setTextSaveError(
              typeof cause === "string"
                ? cause
                : "클립보드 이미지를 저장하지 못했습니다.",
            );
          });
        }}
        onKeyDown={(event) => {
          if (
            (event.ctrlKey || event.metaKey) &&
            event.key.toLowerCase() === "s"
          ) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        aria-label={label}
      >
        {pageText}
      </pre>
    );
  }

  const filteredBooks = useMemo(() => {
    const keyword = search.trim().toLowerCase();

    return books.filter((book) => {
      const matchesLibrary =
        activeLibraryId === "all" ||
        book.libraryId === activeLibraryId;

      const matchesSearch =
        !keyword ||
        book.title.toLowerCase().includes(keyword) ||
        book.libraryName.toLowerCase().includes(keyword) ||
        book.path.toLowerCase().includes(keyword);

      return matchesLibrary && matchesSearch;
    });
  }, [books, activeLibraryId, search]);

  function selectLibrary(libraryId: string) {
    setActiveLibraryId(libraryId);
    if (libraryId !== "all") {
      setLastLibraryId(libraryId);
      localStorage.setItem(LAST_LIBRARY_STORAGE_KEY, libraryId);
    }
  }

  function cycleCollapsedLibrary(direction: -1 | 1) {
    const cycleIds = ["all", ...libraries.map((library) => library.id)];
    if (cycleIds.length <= 1) {
      return;
    }

    const currentIndex = Math.max(0, cycleIds.indexOf(activeLibraryId));
    const nextIndex =
      (currentIndex + direction + cycleIds.length) % cycleIds.length;
    selectLibrary(cycleIds[nextIndex]);
    setLibrarySwap((current) => ({
      direction: direction < 0 ? "left" : "right",
      sequence: (current?.sequence ?? 0) + 1,
    }));
  }

  useEffect(() => {
    const bookshelf = bookshelfRef.current;

    if (!bookshelf) {
      return;
    }

    const updateBooksPerShelf = () => {
      const usableWidth = Math.max(48, bookshelf.clientWidth - 60);
      setBooksPerShelf(
        Math.min(4, Math.max(3, Math.floor((usableWidth + 8) / 56))),
      );
    };

    updateBooksPerShelf();

    const resizeObserver = new ResizeObserver(updateBooksPerShelf);
    resizeObserver.observe(bookshelf);

    return () => resizeObserver.disconnect();
  }, []);

  useEffect(() => {
    if (!isResizingLibrary) {
      return;
    }

    const handlePointerMove = (event: PointerEvent) => {
      setLibraryWidth(Math.min(330, Math.max(250, event.clientX)));
    };
    const handlePointerUp = () => {
      setIsResizingLibrary(false);
      localStorage.setItem(
        LIBRARY_WIDTH_STORAGE_KEY,
        String(libraryWidth),
      );
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp, { once: true });
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
    };
  }, [isResizingLibrary, libraryWidth]);

  const displayedShelfBooks = useMemo(() => {
    if (!draggedBookId || !dragOverBookId) {
      return filteredBooks as Array<Book | null>;
    }

    const booksWithoutDragged = filteredBooks.filter(
      (book) => book.id !== draggedBookId,
    );
    const insertionIndex = booksWithoutDragged.findIndex(
      (book) => book.id === dragOverBookId,
    );

    if (insertionIndex < 0) {
      return filteredBooks as Array<Book | null>;
    }

    const previewBooks: Array<Book | null> = [...booksWithoutDragged];
    previewBooks.splice(insertionIndex, 0, null);

    return previewBooks;
  }, [filteredBooks, draggedBookId, dragOverBookId]);

  const bookShelfRows = useMemo(() => {
    const rows: Array<Array<Book | null>> = [];
    const capacity = highlightLevel ? 3 : booksPerShelf;
    const layoutKey = activeLibraryId;
    const counts = search.trim()
      ? normalizeShelfCounts(undefined, displayedShelfBooks.length, capacity)
      : normalizeShelfCounts(
          shelfLayouts[layoutKey],
          displayedShelfBooks.length,
          capacity,
        );
    let start = 0;

    for (const count of counts) {
      rows.push(displayedShelfBooks.slice(start, start + count));
      start += count;
    }

    return rows;
  }, [
    displayedShelfBooks,
    booksPerShelf,
    highlightLevel,
    activeLibraryId,
    search,
    shelfLayouts,
  ]);

  async function handleAddLibrary() {
    try {
      setError("");

      const selectedDirectory = await open({
        directory: true,
        multiple: false,
        title: "책장으로 사용할 폴더 선택",
      });

      if (
        !selectedDirectory ||
        Array.isArray(selectedDirectory)
      ) {
        return;
      }

      const duplicateLibrary = libraries.find(
        (library) =>
          library.path.toLowerCase() ===
          selectedDirectory.toLowerCase(),
      );

      if (duplicateLibrary) {
        selectLibrary(duplicateLibrary.id);
        setError("이미 등록된 책장 폴더입니다.");
        return;
      }

      const defaultName = `책장 ${libraries.length + 1}`;

      const enteredName = window.prompt(
        "책장 이름을 입력하세요.",
        defaultName,
      );

      if (enteredName === null) {
        return;
      }

      const libraryName = enteredName.trim() || defaultName;

      const newLibrary: Library = {
        id: crypto.randomUUID(),
        name: libraryName,
        path: selectedDirectory,
      };

      const updatedLibraries = [...libraries, newLibrary];

      setLibraries(updatedLibraries);
      saveLibraries(updatedLibraries);
      selectLibrary(newLibrary.id);
      setSelectedBookId(null);

      await scanLibraries(updatedLibraries);
    } catch (cause) {
      console.error(cause);

      setError(
        typeof cause === "string"
          ? cause
          : "책장을 추가하지 못했습니다.",
      );
    }
  }

  async function handleRefresh() {
    await scanLibraries(libraries);
  }

  function openCreateTextDialog() {
    setShelfMenu(null);
    setCreateTextLibraryId(
      activeLibraryId !== "all" &&
        libraries.some((library) => library.id === activeLibraryId)
        ? activeLibraryId
        : libraries[0]?.id ?? "",
    );
    setCreateTextName("새 문서");
    setCreateTextError("");
    setIsCreateTextOpen(true);
  }

  async function handleCreateTextDocument() {
    const targetLibrary = libraries.find(
      (library) => library.id === createTextLibraryId,
    );

    if (!targetLibrary) {
      setCreateTextError("TXT 파일을 만들 책장을 선택해 주세요.");
      return;
    }

    if (!createTextName.trim()) {
      setCreateTextError("파일명을 입력해 주세요.");
      return;
    }

    setIsCreatingText(true);
    setCreateTextError("");

    try {
      const createdPath = await invoke<string>("create_text_document", {
        directory: targetLibrary.path,
        fileName: createTextName,
      });

      await scanLibraries(libraries, false);
      selectLibrary(targetLibrary.id);
      setSelectedBookId(`${targetLibrary.id}:${createdPath}`);
      setIsCreateTextOpen(false);
    } catch (cause) {
      console.error(cause);
      setCreateTextError(
        typeof cause === "string"
          ? cause
          : "TXT 파일을 만들지 못했습니다.",
      );
    } finally {
      setIsCreatingText(false);
    }
  }

  function openCreateFolderDialog() {
    setShelfMenu(null);
    setCreateFolderLibraryId(
      activeLibraryId !== "all" &&
        libraries.some((library) => library.id === activeLibraryId)
        ? activeLibraryId
        : libraries[0]?.id ?? "",
    );
    setCreateFolderName("새 폴더");
    setCreateFolderError("");
    setIsCreateFolderOpen(true);
  }

  async function handleCreateFolder() {
    const targetLibrary = libraries.find(
      (library) => library.id === createFolderLibraryId,
    );
    if (!targetLibrary || !createFolderName.trim()) {
      setCreateFolderError("책장과 폴더명을 확인해 주세요.");
      return;
    }

    setIsCreatingFolder(true);
    setCreateFolderError("");
    try {
      await invoke("create_folder", {
        directory: targetLibrary.path,
        folderName: createFolderName,
      });
      setIsCreateFolderOpen(false);
    } catch (cause) {
      setCreateFolderError(
        typeof cause === "string" ? cause : "폴더를 만들지 못했습니다.",
      );
    } finally {
      setIsCreatingFolder(false);
    }
  }

  async function openMoveBookDialog(book: Book) {
    const sourceLibrary = libraries.find((item) => item.id === book.libraryId);
    if (!sourceLibrary) {
      return;
    }

    setBookMenu(null);
    setMoveBook(book);
    setMoveBookError("");
    setMoveFolders([]);
    setMoveTargetPath("");
    setIsMoveBookOpen(true);

    try {
      const folderGroups = await Promise.all(
        libraries.map(async (library) => {
          const folders = await invoke<FolderOption[]>("list_folders", {
            directory: library.path,
          });
          return folders.map((folder) => ({
            ...folder,
            libraryId: library.id,
            libraryName: library.name,
          }));
        }),
      );
      const foldersByPath = new Map<string, FolderOption>();
      for (const folder of folderGroups.flat()) {
        const pathKey = folder.path.replace(/\//g, "\\").toLowerCase();
        const existing = foldersByPath.get(pathKey);
        const folderLibrary = libraries.find(
          (library) => library.id === folder.libraryId,
        );
        const existingLibrary = libraries.find(
          (library) => library.id === existing?.libraryId,
        );

        if (
          !existing ||
          (folderLibrary?.path.length ?? 0) >
            (existingLibrary?.path.length ?? 0)
        ) {
          foldersByPath.set(pathKey, folder);
        }
      }
      const folders = Array.from(foldersByPath.values());
      const separatorIndex = Math.max(
        book.path.lastIndexOf("\\"),
        book.path.lastIndexOf("/"),
      );
      const currentDirectory = book.path.slice(0, separatorIndex).toLowerCase();
      const availableFolders = folders.filter(
        (folder) =>
          folder.libraryId !== sourceLibrary.id ||
          folder.path.toLowerCase() !== currentDirectory,
      );
      setMoveFolders(availableFolders);
      setMoveTargetPath(availableFolders[0]?.path ?? "");
    } catch (cause) {
      setMoveBookError(
        typeof cause === "string" ? cause : "폴더 목록을 불러오지 못했습니다.",
      );
    }
  }

  async function handleMoveBook() {
    if (!moveBook || !moveTargetPath) {
      setMoveBookError("이동할 폴더를 선택해 주세요.");
      return;
    }
    const library = libraries.find((item) => item.id === moveBook.libraryId);
    const targetFolder = moveFolders.find(
      (folder) => folder.path === moveTargetPath,
    );
    const targetLibrary = libraries.find(
      (item) => item.id === targetFolder?.libraryId,
    );
    if (!library || !targetFolder || !targetLibrary) {
      setMoveBookError("이동할 폴더 정보를 확인하지 못했습니다.");
      return;
    }

    setIsMovingBook(true);
    setMoveBookError("");
    try {
      const movedPath = await invoke<string>("move_document", {
        path: moveBook.path,
        sourceLibraryDirectory: library.path,
        targetLibraryDirectory: targetLibrary.path,
        targetDirectory: moveTargetPath,
      });
      selectLibrary(targetLibrary.id);
      setSelectedBookId(`${targetLibrary.id}:${movedPath}`);
      await scanLibraries(libraries, false);
      setIsMoveBookOpen(false);
    } catch (cause) {
      setMoveBookError(
        typeof cause === "string" ? cause : "파일을 이동하지 못했습니다.",
      );
    } finally {
      setIsMovingBook(false);
    }
  }

  function handleRemoveLibrary(library: Library) {
    const approved = window.confirm(
      `"${library.name}" 책장을 정말 삭제합니까?\n\n앱의 책장 목록에서만 제거되며 실제 폴더와 책 파일은 삭제되지 않습니다.`,
    );

    if (!approved) {
      return;
    }

    const updatedLibraries = libraries.filter(
      (item) => item.id !== library.id,
    );

    setLibraries(updatedLibraries);
    saveLibraries(updatedLibraries);

    setBooks((currentBooks) =>
      currentBooks.filter(
        (book) => book.libraryId !== library.id,
      ),
    );

    if (activeLibraryId === library.id) {
      setActiveLibraryId("all");
    }

    if (selectedBook?.libraryId === library.id) {
      setSelectedBookId(null);
    }
  }

  function openEditLibraryDialog(library: Library) {
    const folderName =
      library.path.split(/[\\/]/).filter(Boolean).pop() ?? library.name;
    setLibraryMenu(null);
    setEditingLibrary(library);
    setEditLibraryName(library.name);
    setEditFolderName(folderName);
    setEditLibraryError("");
  }

  async function handleEditLibrary() {
    if (!editingLibrary) return;
    const libraryName = editLibraryName.trim();
    const folderName = editFolderName.trim();
    if (!libraryName || !folderName) {
      setEditLibraryError("폴더명과 책장 이름을 모두 입력해 주세요.");
      return;
    }

    setIsEditingLibrary(true);
    setEditLibraryError("");
    try {
      const currentFolderName =
        editingLibrary.path.split(/[\\/]/).filter(Boolean).pop() ?? "";
      const updatedPath =
        folderName === currentFolderName
          ? editingLibrary.path
          : await invoke<string>("rename_library_directory", {
              path: editingLibrary.path,
              folderName,
            });
      const updatedLibraries = libraries.map((library) =>
        library.id === editingLibrary.id
          ? { ...library, name: libraryName, path: updatedPath }
          : library,
      );

      setLibraries(updatedLibraries);
      saveLibraries(updatedLibraries);
      if (selectedBook?.libraryId === editingLibrary.id) {
        setSelectedBookId(null);
      }
      setEditingLibrary(null);
      await scanLibraries(updatedLibraries, false);
    } catch (cause) {
      setEditLibraryError(
        typeof cause === "string"
          ? cause
          : "책장 정보를 수정하지 못했습니다.",
      );
    } finally {
      setIsEditingLibrary(false);
    }
  }

  function handleBookDrop(
    targetBookId: string | null,
    sourceBookId = draggedBookId,
    targetShelfIndex?: number,
  ) {
    if (!sourceBookId || sourceBookId === targetBookId) {
      setDraggedBookId(null);
      return;
    }

    const currentCounts = normalizeShelfCounts(
      search.trim() ? undefined : shelfLayouts[activeLibraryId],
      filteredBooks.length,
      booksPerShelf,
    );
    const sourceVisibleIndex = filteredBooks.findIndex(
      (book) => book.id === sourceBookId,
    );
    let sourceShelfIndex = -1;
    let countedBooks = 0;
    for (let index = 0; index < currentCounts.length; index += 1) {
      countedBooks += currentCounts[index];
      if (sourceVisibleIndex >= 0 && sourceVisibleIndex < countedBooks) {
        sourceShelfIndex = index;
        break;
      }
    }
    const resolvedTargetShelf = targetShelfIndex ??
      bookShelfRows.findIndex((row) =>
        row.some((book) => book?.id === targetBookId),
      );

    setBooks((currentBooks) => {
      const draggedIndex = currentBooks.findIndex(
        (book) => book.id === sourceBookId,
      );
      if (draggedIndex < 0) {
        return currentBooks;
      }

      const reorderedBooks = [...currentBooks];
      const [draggedBook] = reorderedBooks.splice(draggedIndex, 1);
      let insertionIndex = targetBookId
        ? reorderedBooks.findIndex((book) => book.id === targetBookId)
        : -1;

      if (insertionIndex < 0 && resolvedTargetShelf >= 0) {
        const targetRow = bookShelfRows[resolvedTargetShelf] ?? [];
        const lastTargetBook = [...targetRow]
          .reverse()
          .find((book): book is Book => book !== null && book.id !== sourceBookId);
        insertionIndex = lastTargetBook
          ? reorderedBooks.findIndex((book) => book.id === lastTargetBook.id) + 1
          : reorderedBooks.length;
      }

      reorderedBooks.splice(insertionIndex, 0, draggedBook);
      saveBookOrder(reorderedBooks);

      return reorderedBooks;
    });

    if (
      !search.trim() &&
      sourceShelfIndex >= 0 &&
      resolvedTargetShelf >= 0 &&
      sourceShelfIndex !== resolvedTargetShelf
    ) {
      setShelfLayouts((current) => {
        const counts = normalizeShelfCounts(
          current[activeLibraryId],
          filteredBooks.length,
          booksPerShelf,
        );
        counts[sourceShelfIndex] = Math.max(
          0,
          (counts[sourceShelfIndex] ?? 0) - 1,
        );
        if (resolvedTargetShelf >= counts.length) {
          counts.push(1);
        } else {
          counts[resolvedTargetShelf] =
            (counts[resolvedTargetShelf] ?? 0) + 1;
        }
        const cleaned = counts.filter((count) => count > 0);
        const updated = { ...current, [activeLibraryId]: cleaned };
        localStorage.setItem(
          SHELF_LAYOUT_STORAGE_KEY,
          JSON.stringify(updated),
        );
        return updated;
      });
    }

    setDraggedBookId(null);
    setDragOverBookId(null);
  }

  function findBookAtPoint(x: number, y: number) {
    return document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>("[data-book-id]")
      ?.dataset.bookId ?? null;
  }

  function findShelfAtPoint(x: number, y: number) {
    const value = document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>("[data-shelf-index]")
      ?.dataset.shelfIndex;
    return value === undefined ? -1 : Number(value);
  }

  function handleBookPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = bookDragRef.current;

    if (!drag) {
      return;
    }

    if (!drag.dragging && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) {
      drag.dragging = true;
      suppressBookClickRef.current = true;
      setDraggedBookId(drag.id);
    }

    if (drag.dragging) {
      event.preventDefault();
      setDragOverBookId(findBookAtPoint(event.clientX, event.clientY));
    }
  }

  function finishBookPointerDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = bookDragRef.current;

    if (drag?.dragging) {
      const targetBookId = findBookAtPoint(event.clientX, event.clientY);
      const targetShelfIndex = findShelfAtPoint(event.clientX, event.clientY);

      if (targetBookId || targetShelfIndex >= 0) {
        handleBookDrop(targetBookId, drag.id, targetShelfIndex);
      }
    }

    bookDragRef.current = null;
    setDraggedBookId(null);
    setDragOverBookId(null);
  }

  function handleHighlightSelection() {
    if (!highlightLevel || !selectedBook) {
      return;
    }

    const selection = window.getSelection();
    const selectedQuote = selection?.toString() ?? "";
    const selectedText = selectedQuote.replace(/\s+/g, " ").trim();

    if (!selection || selection.rangeCount === 0 || !selectedText) {
      return;
    }

    const reader = readerContentRef.current;
    const range = selection.getRangeAt(0);

    if (!reader || !reader.contains(range.commonAncestorContainer)) {
      return;
    }

    const bookPath = selectedBook.path;
    const entry: TocEntry = {
      id: crypto.randomUUID(),
      level: highlightLevel,
      text: selectedText,
      quote: selectedQuote,
      page: selectedBook.type === "PDF" ? pageNumber : textPageNumber,
    };

    setTocMetadata((current) => {
      const updated = {
        ...current,
        [bookPath]: [...(current[bookPath] ?? []), entry],
      };

      localStorage.setItem(TOC_STORAGE_KEY, JSON.stringify(updated));
      return updated;
    });
  }

  useEffect(() => {
    const highlightRegistry = (
      CSS as unknown as {
        highlights?: {
          clear(): void;
          set(name: string, value: unknown): void;
        };
      }
    ).highlights;
    const HighlightConstructor = (
      window as unknown as {
        Highlight?: new (...ranges: Range[]) => unknown;
      }
    ).Highlight;

    if (!highlightRegistry || !HighlightConstructor) {
      return;
    }

    const timer = window.setTimeout(() => {
      highlightRegistry.clear();

      const reader = readerContentRef.current;

      if (!reader || !selectedBook) {
        return;
      }

      const currentPage = selectedBook.type === "PDF"
        ? pageNumber
        : textPageNumber;
      const rangesByLevel: Record<HighlightLevel, Range[]> = {
        1: [],
        2: [],
        3: [],
      };

      for (const entry of selectedTocEntries) {
        if (entry.page !== currentPage) {
          continue;
        }

        const quote = entry.quote ?? entry.text;
        const walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
        const textNodes: Text[] = [];
        let fullText = "";

        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          textNodes.push(node);
          fullText += node.data;
        }

        const quoteStart = fullText.indexOf(quote);

        if (quoteStart < 0) {
          continue;
        }

        const quoteEnd = quoteStart + quote.length;
        let position = 0;
        let startNode: Text | null = null;
        let endNode: Text | null = null;
        let startOffset = 0;
        let endOffset = 0;

        for (const node of textNodes) {
          const nextPosition = position + node.data.length;

          if (!startNode && quoteStart >= position && quoteStart <= nextPosition) {
            startNode = node;
            startOffset = quoteStart - position;
          }

          if (quoteEnd >= position && quoteEnd <= nextPosition) {
            endNode = node;
            endOffset = quoteEnd - position;
            break;
          }

          position = nextPosition;
        }

        if (startNode && endNode) {
          const range = document.createRange();
          range.setStart(startNode, startOffset);
          range.setEnd(endNode, endOffset);
          rangesByLevel[entry.level].push(range);
        }
      }

      ([1, 2, 3] as const).forEach((level) => {
        if (rangesByLevel[level].length > 0) {
          highlightRegistry.set(
            `toc-level-${level}`,
            new HighlightConstructor(...rangesByLevel[level]),
          );
        }
      });
    }, 350);

    return () => window.clearTimeout(timer);
  }, [
    selectedBook,
    selectedTocEntries,
    pageNumber,
    textPageNumber,
    isDocumentLoading,
  ]);

  function navigateToTocEntry(entry: TocEntry) {
    if (selectedBook?.type === "PDF") {
      setPageNumber(entry.page);
    } else {
      setTextPageNumber(entry.page);
    }
  }

  function removeTocEntry(entryId: string) {
    if (!selectedBook) {
      return;
    }

    const bookPath = selectedBook.path;

    setTocMetadata((current) => {
      const updated = {
        ...current,
        [bookPath]: (current[bookPath] ?? []).filter(
          (entry) => entry.id !== entryId,
        ),
      };

      localStorage.setItem(TOC_STORAGE_KEY, JSON.stringify(updated));
      return updated;
    });
  }

  useEffect(() => {
    if (!draggedBookId) {
      return;
    }

    const handlePointerMove = (event: PointerEvent) => {
      setDragOverBookId(findBookAtPoint(event.clientX, event.clientY));
    };

    const handlePointerUp = (event: PointerEvent) => {
      const targetBookId = findBookAtPoint(event.clientX, event.clientY);
      const targetShelfIndex = findShelfAtPoint(event.clientX, event.clientY);

      if (targetBookId || targetShelfIndex >= 0) {
        handleBookDrop(targetBookId, draggedBookId, targetShelfIndex);
      } else {
        setDraggedBookId(null);
        setDragOverBookId(null);
      }

      bookDragRef.current = null;
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp, true);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp, true);
    };
  }, [draggedBookId]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "F11") {
        event.preventDefault();

        if (!event.repeat) {
          const appWindow = getCurrentWindow();

          void appWindow
            .isFullscreen()
            .then((isFullscreen) => appWindow.setFullscreen(!isFullscreen))
            .catch((cause) => console.error("전체화면 전환 실패", cause));
        }

        return;
      }

      if (event.ctrlKey && event.key.toLowerCase() === "i") {
        event.preventDefault();
        setHighlightLevel((current) => current ? null : 1);
        return;
      }

      if (event.key === "Tab" && highlightLevel) {
        event.preventDefault();
        setHighlightLevel((current) =>
          current === 1 ? 2 : current === 2 ? 3 : 1,
        );
        return;
      }

      const target = event.target;

      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }

      pressedKeysRef.current.add(event.code);
      const plusPressed =
        pressedKeysRef.current.has("NumpadAdd") ||
        (pressedKeysRef.current.has("Equal") && event.shiftKey);
      const rightPressed = pressedKeysRef.current.has("ArrowRight");
      const totalTextPages = textPages.length + 1;
      const lastTextPage =
        pageViewMode === 2 && totalTextPages % 2 === 0
          ? Math.max(1, totalTextPages - 1)
          : totalTextPages;

      if (
        plusPressed &&
        rightPressed &&
        selectedBook &&
        selectedBook.type !== "PDF" &&
        textPageNumber >= lastTextPage
      ) {
        event.preventDefault();
        if (!event.repeat) {
          void appendBlankTextPage();
        }
        return;
      }

      if (
        event.ctrlKey &&
        !isLibraryListExpanded &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight")
      ) {
        event.preventDefault();
        cycleCollapsedLibrary(event.key === "ArrowLeft" ? -1 : 1);
        return;
      }

      if (event.code === "Space" && selectedBook) {
        event.preventDefault();

        if (!event.repeat) {
          const bookPath = selectedBook.path;

          setReadingStats((current) => {
            const previous = current[bookPath] ?? { seconds: 0, count: 0 };
            const updated = {
              ...current,
              [bookPath]: {
                ...previous,
                count: previous.count + 1,
              },
            };

            localStorage.setItem(
              READING_STATS_STORAGE_KEY,
              JSON.stringify(updated),
            );

            return updated;
          });
        }

        return;
      }

      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }

      event.preventDefault();

      const direction = event.key === "ArrowLeft" ? -1 : 1;

      if (event.shiftKey) {
        const currentBookIndex = filteredBooks.findIndex(
          (book) => book.id === selectedBookId,
        );
        const nextBookIndex = currentBookIndex < 0
          ? 0
          : Math.min(
              Math.max(currentBookIndex + direction, 0),
              filteredBooks.length - 1,
            );
        const nextBook = filteredBooks[nextBookIndex];

        if (nextBook) {
          setSelectedBookId(nextBook.id);
        }

        return;
      }

      if (!selectedBook) {
        return;
      }

      if (selectedBook.type === "PDF") {
        const pageDelta = direction * (usePdfSpread ? 2 : 1);
        const totalPages = numPages + 1;
        const lastSpreadStart = usePdfSpread && totalPages % 2 === 0
          ? totalPages - 1
          : totalPages;

        setPageNumber((current) =>
          Math.min(Math.max(current + pageDelta, 1), lastSpreadStart),
        );
      } else {
        const pageDelta = direction * (isSinglePageMode ? 1 : 2);
        const totalPages = textPages.length + 1;
        const lastSpreadStart = !isSinglePageMode && totalPages % 2 === 0
          ? totalPages - 1
          : totalPages;

        setTextPageNumber((current) =>
          Math.min(
            Math.max(current + pageDelta, 1),
            lastSpreadStart,
          ),
        );
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      pressedKeysRef.current.delete(event.code);
    };
    const clearPressedKeys = () => pressedKeysRef.current.clear();

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", clearPressedKeys);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", clearPressedKeys);
    };
  }, [
    selectedBook,
    selectedBookId,
    numPages,
    textPages.length,
    usePdfSpread,
    isSinglePageMode,
    filteredBooks,
    isLibraryListExpanded,
    libraries,
    activeLibraryId,
    textPageNumber,
    pageViewMode,
    textContent,
    textBodySize.height,
    scale,
  ]);

  return (
    <main
      className={`app ${highlightLevel ? "toc-open" : ""} ${
        isResizingLibrary ? "resizing-library" : ""
      }`}
      style={
        {
          "--library-width": `${libraryWidth}px`,
        } as CSSProperties
      }
    >
      <aside className="library-panel">
        <header className="library-header">
          <div>
            <p className="eyebrow">PERSONAL LIBRARY</p>
            <h1>나의 책장</h1>
          </div>

          <div className="library-header-actions">
            <button
              className="refresh-button"
              type="button"
              onClick={handleRefresh}
              disabled={isLoading || libraries.length === 0}
              title="폴더 다시 검색"
            >
              ↻
            </button>

            <button
              className={`search-toggle-button ${isSearchOpen ? "active" : ""}`}
              type="button"
              onClick={() => setIsSearchOpen((current) => !current)}
              title="책 검색"
              aria-label="책 검색"
              aria-expanded={isSearchOpen}
            >
              ⌕
            </button>

            {isSearchOpen && (
              <div className="search-popover">
                <span className="search-icon">⌕</span>
                <input
                  autoFocus
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setIsSearchOpen(false);
                    }
                  }}
                  placeholder="제목 또는 경로 검색"
                  aria-label="책 검색"
                />
              </div>
            )}

            <button
              className="add-folder-button"
              type="button"
              onClick={handleAddLibrary}
              disabled={isLoading}
              title="책장 폴더 추가"
              aria-label="책장 폴더 추가"
            >
              +
            </button>
          </div>
        </header>

        <nav className="library-list">
          {(isLibraryListExpanded || activeLibraryId === "all") && (
          <button
            key={
              !isLibraryListExpanded && activeLibraryId === "all"
                ? `all-${librarySwap?.sequence ?? 0}`
                : "all"
            }
            type="button"
            className={`library-list-button library-all-control ${
              activeLibraryId === "all" ? "active" : ""
            } ${
              !isLibraryListExpanded && activeLibraryId === "all" && librarySwap
                ? `library-card-swap swap-${librarySwap.direction}`
                : ""
            }`}
            onClick={() => {
              setIsLibraryListExpanded((current) => {
                const nextExpanded = !current;
                if (
                  !nextExpanded &&
                  activeLibraryId === "all" &&
                  libraries.some((library) => library.id === lastLibraryId)
                ) {
                  selectLibrary(lastLibraryId);
                }
                return nextExpanded;
              });
            }}
            aria-expanded={isLibraryListExpanded}
          >
            <span className="all-libraries-label">
              <span className="library-toggle-chevron">
                {isLibraryListExpanded ? "⌄" : "›"}
              </span>
              전체 책장
            </span>
            <strong>{books.length}</strong>
          </button>
          )}

          {isLibraryListExpanded && libraries.map((library) => {
            const bookCount = books.filter(
              (book) => book.libraryId === library.id,
            ).length;

            return (
              <div
                className="library-list-item"
                key={library.id}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setLibraryMenu({
                    x: Math.min(event.clientX, window.innerWidth - 210),
                    y: Math.min(event.clientY, window.innerHeight - 110),
                    libraryId: library.id,
                  });
                }}
              >
                <button
                  type="button"
                  className={`library-list-button ${
                    activeLibraryId === library.id
                      ? "active"
                      : ""
                  }`}
                  onClick={() => selectLibrary(library.id)}
                  title={library.path}
                >
                  <span>
                    <strong>{library.name}</strong>
                    <small>{library.path}</small>
                  </span>

                  <strong>{bookCount}</strong>
                </button>

              </div>
            );
          })}

          {!isLibraryListExpanded &&
            activeLibraryId !== "all" &&
            (() => {
              const activeLibrary = libraries.find(
                (library) => library.id === activeLibraryId,
              );
              if (!activeLibrary) return null;
              const bookCount = books.filter(
                (book) => book.libraryId === activeLibrary.id,
              ).length;

              return (
                <div
                  key={`${activeLibrary.id}-${librarySwap?.sequence ?? 0}`}
                  className={`library-list-item library-card-swap ${
                    librarySwap ? `swap-${librarySwap.direction}` : ""
                  }`}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setLibraryMenu({
                      x: Math.min(event.clientX, window.innerWidth - 210),
                      y: Math.min(event.clientY, window.innerHeight - 110),
                      libraryId: activeLibrary.id,
                    });
                  }}
                >
                  <button
                    type="button"
                    className="library-list-button active"
                    title={activeLibrary.path}
                    onClick={() => setIsLibraryListExpanded(true)}
                  >
                    <span>
                      <strong>{activeLibrary.name}</strong>
                      <small>{activeLibrary.path}</small>
                    </span>
                    <strong>{bookCount}</strong>
                  </button>
                </div>
              );
            })()}
        </nav>

        <section
          className="bookshelf"
          ref={bookshelfRef}
          onContextMenu={(event) => {
            event.preventDefault();
            setShelfMenu({
              x: Math.min(event.clientX, window.innerWidth - 200),
              y: Math.min(event.clientY, window.innerHeight - 60),
            });
          }}
        >
          {filteredBooks.length > 0 && (
            <div className="shelf-rows">
              {bookShelfRows.map((row, rowIndex) => (
                <div
                  className="shelf-level"
                  key={row.find((book) => book !== null)?.id ?? rowIndex}
                  data-shelf-index={rowIndex}
                >
                  <div className="shelf-row">
                    {row.map((book, bookIndex) => book === null ? (
                      <div
                        className="book-placeholder"
                        key={`placeholder-${rowIndex}-${bookIndex}`}
                        data-book-id={dragOverBookId ?? undefined}
                        aria-hidden="true"
                      />
                    ) : (
                  <button
                    key={`${book.id}-${dragOverBookId ?? "rest"}`}
                    type="button"
                    data-book-id={book.id}
                    className={`book ${
                      selectedBookId === book.id
                        ? "selected"
                        : ""
                    } ${draggedBookId ? "shifting" : ""}`}
                    style={
                      {
                        "--book-color": book.color,
                      } as CSSProperties
                    }
                    onClick={(event) => {
                      if (suppressBookClickRef.current) {
                        event.preventDefault();
                        suppressBookClickRef.current = false;
                        return;
                      }

                      setSelectedBookId(book.id);
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setShelfMenu(null);
                      setBookMenu({
                        x: Math.min(event.clientX, window.innerWidth - 210),
                        y: Math.min(event.clientY, window.innerHeight - 60),
                        bookId: book.id,
                      });
                    }}
                    onPointerDown={(event) => {
                      if (event.button !== 0) {
                        return;
                      }

                      event.currentTarget.setPointerCapture(event.pointerId);
                      bookDragRef.current = {
                        id: book.id,
                        x: event.clientX,
                        y: event.clientY,
                        dragging: false,
                      };
                    }}
                    onPointerMove={handleBookPointerMove}
                    onPointerUp={finishBookPointerDrag}
                    onPointerCancel={finishBookPointerDrag}
                  >
                    <span className="book-type">
                      {book.type}
                    </span>

                    <span
                      className={`book-title ${
                        Array.from(book.title).length <= 14
                          ? "short-title"
                          : ""
                      }`}
                    >
                      {book.title}
                    </span>

                    <span className="book-progress">
                      <span
                        style={{
                          width: `${book.progress}%`,
                        }}
                      />
                    </span>

                    <span className="book-tooltip">
                      <strong>{book.title}</strong>
                      <span>{book.libraryName}</span>
                      <span>{book.type}</span>
                      <small>{book.path}</small>
                    </span>
                  </button>
                    ))}
                  </div>

                  <div className="wood-shelf" />
                </div>
              ))}

              {draggedBookId && (
                <div
                  className="shelf-level shelf-drop-target"
                  data-shelf-index={bookShelfRows.length}
                >
                  <div className="shelf-row">
                    <span>여기에 놓아 새 선반으로 이동</span>
                  </div>
                  <div className="wood-shelf" />
                </div>
              )}
            </div>
          )}

          {filteredBooks.length === 0 && (
            <div className="empty-search">
              <strong>
                {libraries.length === 0
                  ? "등록된 책장이 없습니다."
                  : "표시할 문서가 없습니다."}
              </strong>

              <span>
                {libraries.length === 0
                  ? "+ 폴더를 눌러 책장 폴더를 등록하세요."
                  : "선택한 폴더에 PDF, TXT 또는 MD 파일이 있는지 확인하세요."}
              </span>

              {error && (
                <span className="error-message">
                  {error}
                </span>
              )}
            </div>
          )}

          <MiniCalendar />
        </section>
      </aside>

      <div
        className="panel-resizer"
        role="separator"
        aria-label="책장 너비 조절"
        aria-orientation="vertical"
        aria-valuemin={250}
        aria-valuemax={330}
        aria-valuenow={libraryWidth}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          setIsResizingLibrary(true);
        }}
      />

      <section
        className={`reader-panel ${highlightLevel ? "highlighter-active" : ""}`}
      >
        <header className="reader-toolbar">
          <div className="document-heading">
            <span className="document-icon">
              {selectedBook?.type === "PDF" ? "P" : "T"}
            </span>

            <div>
              <strong>
                {selectedBook?.title ??
                  "책장에서 문서를 선택하세요"}
              </strong>

              <span>
                {selectedBook
                  ? `${selectedBook.libraryName} · ${selectedBook.type}`
                  : "PDF, TXT와 MD를 이곳에서 읽을 수 있습니다."}
              </span>
            </div>

            {selectedBook && (
              <span className="reading-stats">
                <span>{formatReadingTime(selectedReadingStats.seconds)}</span>
                <span>읽은 횟수: {selectedReadingStats.count}회</span>
              </span>
            )}
          </div>

          <div className="reader-actions">
  <div className="page-view-toggle" aria-label="페이지 보기 방식">
    {([1, 2] as const).map((mode) => (
      <button
        key={mode}
        type="button"
        className={`page-view-button ${pageViewMode === mode ? "active" : ""}`}
        onClick={() => {
          setPageViewMode(mode);
          localStorage.setItem(PAGE_VIEW_STORAGE_KEY, String(mode));
          if (mode === 2) {
            setPageNumber((current) =>
              current > 1 && current % 2 === 0 ? current - 1 : current,
            );
            setTextPageNumber((current) =>
              current > 1 && current % 2 === 0 ? current - 1 : current,
            );
          }
        }}
        disabled={!selectedBook}
        title={mode === 1 ? "한 페이지 보기" : "두 페이지 보기"}
        aria-label={mode === 1 ? "한 페이지 보기" : "두 페이지 보기"}
        aria-pressed={pageViewMode === mode}
      >
        <span className={`page-view-icon pages-${mode}`} aria-hidden="true">
          <i />
          {mode === 2 && <i />}
        </span>
      </button>
    ))}
  </div>

  <div className="highlighter-palette" aria-label="목차 형광펜">
    {([1, 2, 3] as const).map((level) => (
      <button
        key={level}
        type="button"
        className={`highlighter-color level-${level} ${
          highlightLevel === level ? "active" : ""
        }`}
        onClick={() =>
          setHighlightLevel((current) => current === level ? null : level)
        }
        disabled={!selectedBook}
        title={`H${level} 목차 형광펜`}
        aria-label={`H${level} 목차 형광펜`}
      >
        {level === 1 ? "R" : level === 2 ? "G" : "B"}
      </button>
    ))}
  </div>

  <button
    type="button"
    disabled={!selectedBook || scale <= 0.6}
    onClick={() =>
      setScale((current) =>
        Math.max(0.6, current - 0.1),
      )
    }
    title="축소"
  >
    −
  </button>

  <span>
    {selectedBook
      ? `${Math.round(scale * 100)}%`
      : "—"}
  </span>

  <button
    type="button"
    disabled={!selectedBook || scale >= 2}
    onClick={() =>
      setScale((current) =>
        Math.min(2, current + 0.1),
      )
    }
    title="확대"
  >
    +
  </button>
</div>
        </header>

        <div
  className={`reader-content highlight-level-${highlightLevel ?? 0}`}
  ref={readerContentRef}
  onMouseUp={handleHighlightSelection}
>
  {!selectedBook && (
    <div className="welcome">
      <div className="welcome-symbol">▥</div>
      <h2>읽을 책을 선택하세요</h2>
      <p>
        왼쪽 책장에서 책을 클릭하면
        <br />
        이곳에 실제 문서가 열립니다.
      </p>
    </div>
  )}

  {selectedBook && isDocumentLoading && (
    <div className="document-loading">
      <div className="loading-spinner" />
      <strong>문서를 불러오는 중입니다.</strong>
      <span>{selectedBook.title}</span>
    </div>
  )}

  {selectedBook &&
    !isDocumentLoading &&
    documentError && (
      <div className="document-error">
        <strong>문서를 열지 못했습니다.</strong>
        <span>{documentError}</span>
        <code>{selectedBook.path}</code>
      </div>
    )}

  {selectedBook &&
    !isDocumentLoading &&
    !documentError &&
    selectedBook.type !== "PDF" && (
      <article
        className={`text-document ${isTextSaving ? "saving" : ""}`}
        style={{
          fontSize: `${16 * scale}px`,
        }}
      >
        <div
          className={`text-page-body text-spread ${
            isSinglePageMode ? "single-page" : ""
          }`}
          ref={textPageBodyRef}
        >
          <div className="text-sheet">
            {textPageNumber === 1 ? (
              <div className="generated-cover">
                <span>{selectedBook.type}</span>
                <h2>{selectedBook.title}</h2>
                <small>{selectedBook.libraryName}</small>
              </div>
            ) : (
              renderTextPage(
                textPageNumber - 2,
                `${selectedBook.title} 왼쪽 페이지 편집`,
              )
            )}
          </div>

          {!isSinglePageMode && (
          <div className="text-sheet">
            {textPageNumber + 1 === 1 ? (
              <div className="generated-cover">
              <span>{selectedBook.type}</span>
              <h2>{selectedBook.title}</h2>
              <small>{selectedBook.libraryName}</small>
              </div>
            ) : (
              renderTextPage(
                textPageNumber - 1,
                `${selectedBook.title} 오른쪽 페이지 편집`,
              )
            )}
          </div>
          )}
        </div>

        {textSaveError && (
          <p className="text-save-error">{textSaveError}</p>
        )}

        <pre
          className="text-page-measure"
          ref={textMeasureRef}
          aria-hidden="true"
        />

      </article>
    )}

  {selectedBook &&
    !isDocumentLoading &&
    !documentError &&
    selectedBook.type === "PDF" &&
    pdfSource && (
      <div className="pdf-document">
        <Document
          file={pdfSource}
          options={PDF_DOCUMENT_OPTIONS}
          onLoadSuccess={async (pdf) => {
            const loadedPages = pdf.numPages;

            setNumPages(loadedPages);
            setPageNumber((current) =>
              Math.min(current, loadedPages + 1),
            );

            const firstPage = await pdf.getPage(1);
            const viewport = firstPage.getViewport({ scale: 1 });

            if (viewport.height > 0) {
              setPdfAspectRatio(viewport.width / viewport.height);
            }
          }}
          onLoadError={(loadError) => {
            console.error(loadError);
            setDocumentError(
              "PDF 파일을 해석하지 못했습니다.",
            );
          }}
          loading={
            <div className="document-loading">
              PDF 페이지를 준비하는 중입니다.
            </div>
          }
        >
          {pageNumber === 1 && (
            <>
              <div
                className="generated-cover pdf-cover"
                style={{
                  width: pdfPageWidth * scale,
                  aspectRatio: pdfAspectRatio,
                }}
              >
                <span>{selectedBook.type}</span>
                <h2>{selectedBook.title}</h2>
                <small>{selectedBook.libraryName}</small>
              </div>
              {usePdfSpread && numPages > 0 && (
                <Page
                  pageNumber={1}
                  width={pdfPageWidth}
                  scale={scale}
                  renderTextLayer
                  renderAnnotationLayer
                />
              )}
            </>
          )}

          {pageNumber > 1 && (
            <>
              <Page
                pageNumber={pageNumber - 1}
                width={pdfPageWidth}
                scale={scale}
                renderTextLayer
                renderAnnotationLayer
              />
              {usePdfSpread && pageNumber <= numPages && (
                <Page
                  pageNumber={pageNumber}
                  width={pdfPageWidth}
                  scale={scale}
                  renderTextLayer
                  renderAnnotationLayer
                />
              )}
            </>
          )}
        </Document>

      </div>
    )}
</div>

        {highlightLevel && selectedBook && (
          <aside className="toc-sidebar">
            <header>
              <strong>목차</strong>
              <small>Tab: R → G → B</small>
            </header>

            {numberedTocEntries.length === 0 ? (
              <p>본문을 드래그해 첫 목차를 만드세요.</p>
            ) : (
              <ol>
                {numberedTocEntries.map((entry) => (
                  <li key={entry.id} className={`toc-level-${entry.level}`}>
                    <button
                      type="button"
                      onClick={() => navigateToTocEntry(entry)}
                      title={`${entry.page}페이지로 이동`}
                    >
                      <span>{entry.number}</span>
                      <strong>{entry.text}</strong>
                      <small>{entry.page}p</small>
                    </button>
                    <button
                      type="button"
                      className="toc-remove"
                      onClick={() => removeTocEntry(entry.id)}
                      title="목차 삭제"
                      aria-label={`${entry.text} 목차 삭제`}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </aside>
        )}

        <footer className="reader-status">
          <span>
            {selectedBook?.path ?? "선택된 파일 없음"}
          </span>

          <span>
  {selectedBook?.type === "PDF" && numPages > 0
    ? `${pageNumber} / ${numPages + 1} 페이지`
    : selectedBook && selectedBook.type !== "PDF"
      ? `${textPageNumber} / ${textPages.length + 1} 페이지`
    : isLoading
      ? "책장 검색 중…"
      : ""}
</span>
        </footer>
      </section>

      {libraryMenu && (
        <>
          <button
            type="button"
            className="context-menu-backdrop"
            onClick={() => setLibraryMenu(null)}
            aria-label="메뉴 닫기"
          />
          <div
            className="shelf-context-menu"
            role="menu"
            style={{ left: libraryMenu.x, top: libraryMenu.y }}
          >
            <button
              type="button"
              role="menuitem"
              className="destructive-menu-item"
              onClick={() => {
                const library = libraries.find(
                  (item) => item.id === libraryMenu.libraryId,
                );
                setLibraryMenu(null);
                if (library) handleRemoveLibrary(library);
              }}
            >
              <span>×</span>
              책장 삭제
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const library = libraries.find(
                  (item) => item.id === libraryMenu.libraryId,
                );
                if (library) openEditLibraryDialog(library);
              }}
            >
              <span>✎</span>
              책장 수정
            </button>
          </div>
        </>
      )}

      {shelfMenu && (
        <>
          <button
            type="button"
            className="context-menu-backdrop"
            onClick={() => setShelfMenu(null)}
            aria-label="메뉴 닫기"
          />
          <div
            className="shelf-context-menu"
            role="menu"
            style={{ left: shelfMenu.x, top: shelfMenu.y }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={openCreateTextDialog}
              disabled={libraries.length === 0}
            >
              <span>＋</span>
              새 TXT 파일
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={openCreateFolderDialog}
              disabled={libraries.length === 0}
            >
              <span>▣</span>
              새 폴더
            </button>
          </div>
        </>
      )}

      {bookMenu && (
        <>
          <button
            type="button"
            className="context-menu-backdrop"
            onClick={() => setBookMenu(null)}
            aria-label="메뉴 닫기"
          />
          <div
            className="shelf-context-menu"
            role="menu"
            style={{ left: bookMenu.x, top: bookMenu.y }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetBook = books.find(
                  (book) => book.id === bookMenu.bookId,
                );
                if (targetBook) {
                  void openMoveBookDialog(targetBook);
                }
              }}
            >
              <span>→</span>
              폴더로 이동
            </button>
          </div>
        </>
      )}

      {isCreateTextOpen && (
        <div
          className="dialog-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isCreatingText) {
              setIsCreateTextOpen(false);
            }
          }}
        >
          <form
            className="create-text-dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateTextDocument();
            }}
          >
            <header>
              <span>NEW TEXT DOCUMENT</span>
              <h2>새 TXT 파일</h2>
              <p>파일을 저장할 책장과 파일명을 선택하세요.</p>
            </header>

            <label>
              <span>저장할 책장</span>
              <select
                autoFocus
                value={createTextLibraryId}
                onChange={(event) =>
                  setCreateTextLibraryId(event.target.value)
                }
                disabled={isCreatingText}
              >
                {libraries.map((library) => (
                  <option key={library.id} value={library.id}>
                    {library.name} — {library.path}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>파일명</span>
              <div className="file-name-field">
                <input
                  value={createTextName}
                  onChange={(event) =>
                    setCreateTextName(
                      event.target.value.replace(/\.txt$/i, ""),
                    )
                  }
                  onFocus={(event) => event.currentTarget.select()}
                  disabled={isCreatingText}
                  aria-label="새 TXT 파일명"
                />
                <span>.txt</span>
              </div>
            </label>

            {createTextError && (
              <p className="create-text-error">{createTextError}</p>
            )}

            <footer>
              <button
                type="button"
                onClick={() => setIsCreateTextOpen(false)}
                disabled={isCreatingText}
              >
                취소
              </button>
              <button
                type="submit"
                className="primary"
                disabled={isCreatingText}
              >
                {isCreatingText ? "생성 중…" : "만들기"}
              </button>
            </footer>
          </form>
        </div>
      )}

      {editingLibrary && (
        <div className="dialog-backdrop" role="presentation">
          <form
            className="create-text-dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void handleEditLibrary();
            }}
          >
            <header>
              <span>EDIT LIBRARY</span>
              <h2>책장 수정</h2>
              <p>실제 폴더명과 앱에 표시되는 책장 이름을 수정합니다.</p>
            </header>
            <label>
              <span>폴더명</span>
              <input
                value={editFolderName}
                onChange={(event) => setEditFolderName(event.target.value)}
                disabled={isEditingLibrary}
              />
            </label>
            <p className="dialog-hint">
              폴더명을 변경하면 디스크의 실제 폴더 이름도 변경됩니다.
            </p>
            <label>
              <span>책장 이름</span>
              <input
                autoFocus
                value={editLibraryName}
                onChange={(event) => setEditLibraryName(event.target.value)}
                disabled={isEditingLibrary}
              />
            </label>
            {editLibraryError && (
              <p className="create-text-error">{editLibraryError}</p>
            )}
            <footer>
              <button
                type="button"
                onClick={() => setEditingLibrary(null)}
                disabled={isEditingLibrary}
              >
                취소
              </button>
              <button
                type="submit"
                className="primary"
                disabled={isEditingLibrary}
              >
                {isEditingLibrary ? "수정 중…" : "저장"}
              </button>
            </footer>
          </form>
        </div>
      )}

      {isCreateFolderOpen && (
        <div className="dialog-backdrop" role="presentation">
          <form
            className="create-text-dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateFolder();
            }}
          >
            <header>
              <span>NEW FOLDER</span>
              <h2>새 폴더 만들기</h2>
              <p>폴더를 만들 책장과 폴더명을 선택하세요.</p>
            </header>
            <label>
              <span>책장</span>
              <select
                value={createFolderLibraryId}
                onChange={(event) =>
                  setCreateFolderLibraryId(event.target.value)
                }
                disabled={isCreatingFolder}
              >
                {libraries.map((library) => (
                  <option key={library.id} value={library.id}>
                    {library.name} — {library.path}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>폴더명</span>
              <input
                autoFocus
                value={createFolderName}
                onChange={(event) => setCreateFolderName(event.target.value)}
                onFocus={(event) => event.currentTarget.select()}
                disabled={isCreatingFolder}
              />
            </label>
            {createFolderError && (
              <p className="create-text-error">{createFolderError}</p>
            )}
            <footer>
              <button
                type="button"
                onClick={() => setIsCreateFolderOpen(false)}
                disabled={isCreatingFolder}
              >
                취소
              </button>
              <button
                type="submit"
                className="primary"
                disabled={isCreatingFolder}
              >
                {isCreatingFolder ? "생성 중…" : "만들기"}
              </button>
            </footer>
          </form>
        </div>
      )}

      {isMoveBookOpen && moveBook && (
        <div className="dialog-backdrop" role="presentation">
          <form
            className="create-text-dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void handleMoveBook();
            }}
          >
            <header>
              <span>MOVE DOCUMENT</span>
              <h2>폴더로 이동</h2>
              <p>“{moveBook.title}”을 이동할 폴더를 선택하세요.</p>
            </header>
            <label>
              <span>이동할 폴더</span>
              <select
                autoFocus
                value={moveTargetPath}
                onChange={(event) => setMoveTargetPath(event.target.value)}
                disabled={isMovingBook || moveFolders.length === 0}
              >
                {moveFolders.map((folder) => (
                  <option key={folder.path} value={folder.path}>
                    {folder.libraryName} / {folder.name}
                  </option>
                ))}
              </select>
            </label>
            {moveFolders.length === 0 && !moveBookError && (
              <p className="dialog-hint">
                등록된 책장에 이동할 폴더가 없습니다. 먼저 새 폴더를 만드세요.
              </p>
            )}
            {moveBookError && (
              <p className="create-text-error">{moveBookError}</p>
            )}
            <footer>
              <button
                type="button"
                onClick={() => setIsMoveBookOpen(false)}
                disabled={isMovingBook}
              >
                취소
              </button>
              <button
                type="submit"
                className="primary"
                disabled={isMovingBook || !moveTargetPath}
              >
                {isMovingBook ? "이동 중…" : "이동"}
              </button>
            </footer>
          </form>
        </div>
      )}
    </main>
  );
}

export default App;
