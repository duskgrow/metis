import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { AnchoredPopover } from "./AnchoredPopover";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function scrollElementIntoViewSafe(el: HTMLElement | null | undefined): void {
  if (el && typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ block: "nearest" });
  }
}

function findNextEnabledIndex<T extends { readonly disabled?: boolean }>(
  items: readonly T[],
  startIndex: number,
  delta: 1 | -1,
): number {
  const len = items.length;
  if (len === 0) return -1;
  for (let step = 0; step < len; step += 1) {
    const idx = (startIndex + delta * step + len) % len;
    if (!items[idx]?.disabled) return idx;
  }
  return -1;
}

function findFirstEnabledIndex<T extends { readonly disabled?: boolean }>(
  items: readonly T[],
): number {
  for (let i = 0; i < items.length; i += 1) {
    if (!items[i]?.disabled) return i;
  }
  return -1;
}

function findLastEnabledIndex<T extends { readonly disabled?: boolean }>(
  items: readonly T[],
): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!items[i]?.disabled) return i;
  }
  return -1;
}

interface GroupedBucket<T> {
  readonly group?: string;
  readonly entries: Array<{ readonly item: T; readonly flatIndex: number }>;
}

function buildGroupedDisplay<T extends { readonly group?: string }>(
  items: readonly T[],
): {
  readonly ordered: readonly T[];
  readonly buckets: readonly GroupedBucket<T>[];
} {
  const buckets: GroupedBucket<T>[] = [];
  const namedIndex = new Map<string, number>();

  for (const item of items) {
    const groupName = item.group?.trim() || undefined;
    if (!groupName) {
      const last = buckets[buckets.length - 1];
      if (last && last.group === undefined) {
        last.entries.push({ item, flatIndex: -1 });
      } else {
        buckets.push({ entries: [{ item, flatIndex: -1 }] });
      }
    } else {
      const existingIdx = namedIndex.get(groupName);
      if (existingIdx !== undefined) {
        buckets[existingIdx]!.entries.push({ item, flatIndex: -1 });
      } else {
        namedIndex.set(groupName, buckets.length);
        buckets.push({
          group: groupName,
          entries: [{ item, flatIndex: -1 }],
        });
      }
    }
  }

  const ordered: T[] = [];
  const indexedBuckets: GroupedBucket<T>[] = buckets.map((bucket) => ({
    ...(bucket.group !== undefined ? { group: bucket.group } : {}),
    entries: bucket.entries.map((entry) => {
      const flatIndex = ordered.length;
      ordered.push(entry.item);
      return { item: entry.item, flatIndex };
    }),
  }));

  return { ordered, buckets: indexedBuckets };
}

export interface SearchablePickerItem {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly group?: string;
  readonly icon?: ReactNode;
  readonly badge?: ReactNode;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly tone?: "default" | "accent" | "danger" | "muted";
  readonly keywords?: string;
  readonly title?: string;
  readonly testId?: string;
}

export interface SearchablePickerPopoverProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly anchorEl?: HTMLElement | null;
  readonly items: readonly SearchablePickerItem[];
  readonly onSelect: (item: SearchablePickerItem) => void;
  readonly placement?: "down" | "up";
  readonly align?: "start" | "end";
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly matchAnchorWidth?: boolean;
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly emptyText?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly testId?: string;
  readonly listboxId?: string;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly header?: ReactNode;
  readonly footer?: ReactNode;
  readonly closeOnSelect?: boolean;
}

export function SearchablePickerPopover({
  open,
  onClose,
  anchorRef,
  anchorEl,
  items,
  onSelect,
  placement = "down",
  align = "start",
  minWidth = 220,
  maxWidth = 340,
  matchAnchorWidth = false,
  searchable,
  searchPlaceholder = "搜索…",
  emptyText = "无匹配项",
  ariaLabel,
  className,
  testId,
  listboxId,
  returnFocusRef,
  header,
  footer,
  closeOnSelect = true,
}: SearchablePickerPopoverProps) {
  const baseId = useId();
  const resolvedListboxId = listboxId ?? `${baseId}-listbox`;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const typeaheadRef = useRef<{ buffer: string; lastMs: number }>({
    buffer: "",
    lastMs: 0,
  });

  const showSearch = searchable ?? items.length > 6;

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      if (item.label.toLowerCase().includes(q)) return true;
      if (item.subtitle && item.subtitle.toLowerCase().includes(q)) return true;
      if (item.group && item.group.toLowerCase().includes(q)) return true;
      if (item.keywords && item.keywords.toLowerCase().includes(q)) return true;
      if (item.id.toLowerCase().includes(q)) return true;
      return false;
    });
  }, [items, query]);

  const { ordered, buckets } = useMemo(
    () => buildGroupedDisplay(filteredItems),
    [filteredItems],
  );

  useEffect(() => {
    if (!open) {
      setQuery("");
      typeaheadRef.current = { buffer: "", lastMs: 0 };
      return;
    }
    const selectedIdx = ordered.findIndex(
      (item) => item.selected && !item.disabled,
    );
    setActiveIndex(
      selectedIdx >= 0 ? selectedIdx : findFirstEnabledIndex(ordered),
    );
  }, [open, ordered]);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    if (showSearch) {
      searchInputRef.current?.focus();
    } else {
      listRef.current?.focus();
    }
  }, [open, showSearch]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    scrollElementIntoViewSafe(itemRefs.current[activeIndex]);
  }, [open, activeIndex]);

  const handleSelectItem = useCallback(
    (item: SearchablePickerItem) => {
      if (item.disabled) return;
      onSelect(item);
      if (closeOnSelect) {
        onClose();
      }
    },
    [closeOnSelect, onClose, onSelect],
  );

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent) => {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) =>
          findNextEnabledIndex(ordered, prev < 0 ? 0 : prev + 1, 1),
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) =>
          findNextEnabledIndex(
            ordered,
            prev < 0 ? ordered.length - 1 : prev - 1,
            -1,
          ),
        );
        return;
      }
      if (e.key === "Home") {
        if (showSearch && e.target === searchInputRef.current) return;
        e.preventDefault();
        setActiveIndex(findFirstEnabledIndex(ordered));
        return;
      }
      if (e.key === "End") {
        if (showSearch && e.target === searchInputRef.current) return;
        e.preventDefault();
        setActiveIndex(findLastEnabledIndex(ordered));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const target = ordered[activeIndex];
        if (target && !target.disabled) {
          handleSelectItem(target);
        }
        return;
      }
      if (e.key === " " && !showSearch) {
        e.preventDefault();
        const target = ordered[activeIndex];
        if (target && !target.disabled) {
          handleSelectItem(target);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        returnFocusRef?.current?.focus();
        return;
      }
      if (
        !showSearch &&
        e.key.length === 1 &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        const now = Date.now();
        const nextBuf =
          now - typeaheadRef.current.lastMs < 550
            ? typeaheadRef.current.buffer + e.key.toLowerCase()
            : e.key.toLowerCase();
        typeaheadRef.current = { buffer: nextBuf, lastMs: now };
        const start = activeIndex >= 0 ? activeIndex : 0;
        let matchIdx = -1;
        for (let step = 0; step < ordered.length; step += 1) {
          const idx = (start + step) % ordered.length;
          const candidate = ordered[idx];
          if (
            candidate &&
            !candidate.disabled &&
            candidate.label.toLowerCase().startsWith(nextBuf)
          ) {
            matchIdx = idx;
            break;
          }
        }
        if (matchIdx < 0) {
          matchIdx = ordered.findIndex(
            (item) =>
              !item.disabled && item.label.toLowerCase().includes(nextBuf),
          );
        }
        if (matchIdx >= 0) {
          setActiveIndex(matchIdx);
        }
      }
    },
    [activeIndex, handleSelectItem, onClose, ordered, returnFocusRef, showSearch],
  );

  const activeDescendantId =
    activeIndex >= 0 && ordered[activeIndex]
      ? `${baseId}-opt-${activeIndex}`
      : undefined;

  return (
    <AnchoredPopover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      anchorEl={anchorEl}
      returnFocusRef={returnFocusRef}
      placement={placement}
      align={align}
      minWidth={minWidth}
      maxWidth={maxWidth}
      matchAnchorWidth={matchAnchorWidth}
      className={`metis-picker-popover${className ? ` ${className}` : ""}`}
      testId={testId}
      ariaLabel={ariaLabel}
    >
      {header && <div className="metis-picker-header">{header}</div>}
      {showSearch && (
        <div className="metis-picker-search-bar">
          <Search
            size={12}
            className="metis-picker-search-icon"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="text"
            className="metis-picker-search-input"
            value={query}
            placeholder={searchPlaceholder}
            aria-label={ariaLabel ? `搜索 ${ariaLabel}` : "搜索选项"}
            aria-activedescendant={activeDescendantId}
            data-testid={testId ? `${testId}-search` : undefined}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          {query && (
            <button
              type="button"
              className="metis-picker-search-clear"
              aria-label="清除搜索"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <div
        ref={listRef}
        id={resolvedListboxId}
        role="listbox"
        tabIndex={showSearch ? -1 : 0}
        aria-label={ariaLabel}
        aria-activedescendant={activeDescendantId}
        className="metis-picker-list"
        onKeyDown={showSearch ? undefined : handleKeyDown}
      >
        {ordered.length === 0 ? (
          <div className="metis-picker-empty">{emptyText}</div>
        ) : (
          buckets.map((bucket, bucketIdx) => (
            <div
              key={bucket.group ?? `ungrouped-${bucketIdx}`}
              className="metis-picker-group"
              role={bucket.group ? "group" : undefined}
              aria-label={bucket.group}
            >
              {bucket.group && (
                <div className="metis-picker-group-label">{bucket.group}</div>
              )}
              {bucket.entries.map(({ item, flatIndex }) => {
                const isActive = flatIndex === activeIndex;
                const toneClass =
                  item.tone && item.tone !== "default"
                    ? ` is-tone-${item.tone}`
                    : "";
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      itemRefs.current[flatIndex] = el;
                    }}
                    id={`${baseId}-opt-${flatIndex}`}
                    type="button"
                    role="option"
                    aria-selected={Boolean(item.selected)}
                    disabled={item.disabled}
                    data-value={item.id}
                    data-testid={item.testId}
                    title={item.title}
                    className={`metis-picker-item${isActive ? " is-active" : ""}${
                      item.selected ? " is-selected" : ""
                    }${toneClass}`}
                    onMouseEnter={() => {
                      if (!item.disabled) setActiveIndex(flatIndex);
                    }}
                    onClick={() => handleSelectItem(item)}
                  >
                    {item.icon && (
                      <span className="metis-picker-item-icon" aria-hidden="true">
                        {item.icon}
                      </span>
                    )}
                    <span className="metis-picker-item-body">
                      <span className="metis-picker-item-label is-truncate">
                        {item.label}
                      </span>
                      {item.subtitle && (
                        <span className="metis-picker-item-sub is-truncate">
                          {item.subtitle}
                        </span>
                      )}
                    </span>
                    {item.badge !== undefined && (
                      <span className="metis-picker-item-badge">
                        {item.badge}
                      </span>
                    )}
                    <span className="metis-picker-item-check" aria-hidden="true">
                      {item.selected ? <Check size={13} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
      {footer && <div className="metis-picker-footer">{footer}</div>}
    </AnchoredPopover>
  );
}

export interface MetisSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly group?: string;
  readonly icon?: ReactNode;
  readonly description?: string;
  readonly badge?: ReactNode;
  readonly disabled?: boolean;
  readonly keywords?: string;
  readonly title?: string;
}

export interface MetisSelectProps<T extends string = string> {
  readonly value: T;
  readonly options: readonly MetisSelectOption<T>[];
  readonly onChange: (value: T) => void;
  readonly size?: "xs" | "sm" | "md";
  readonly variant?: "default" | "ghost" | "inline";
  readonly placeholder?: string;
  readonly leadingIcon?: ReactNode;
  readonly statusDot?:
    | "online"
    | "working"
    | "approval"
    | "degraded"
    | "offline"
    | "danger";
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly emptyText?: string;
  readonly placement?: "down" | "up";
  readonly align?: "start" | "end";
  readonly minMenuWidth?: number;
  readonly maxMenuWidth?: number;
  readonly matchTriggerWidth?: boolean;
  readonly disabled?: boolean;
  readonly id?: string;
  readonly name?: string;
  readonly className?: string;
  readonly menuClassName?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly title?: string;
  readonly testId?: string;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
  readonly "data-testid"?: string;
}

export function MetisSelect<T extends string = string>({
  value,
  options,
  onChange,
  size = "md",
  variant = "default",
  placeholder = "请选择…",
  leadingIcon,
  statusDot,
  searchable,
  searchPlaceholder = "筛选选项…",
  emptyText = "无匹配选项",
  placement = "down",
  align = "start",
  minMenuWidth = 180,
  maxMenuWidth = 360,
  matchTriggerWidth = true,
  disabled = false,
  id,
  name,
  className,
  menuClassName,
  ariaLabel,
  ariaLabelledBy,
  title,
  testId,
  "aria-label": ariaLabelProp,
  "aria-labelledby": ariaLabelledByProp,
  "data-testid": dataTestIdProp,
}: MetisSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const resolvedAriaLabel = ariaLabelProp ?? ariaLabel;
  const resolvedAriaLabelledBy = ariaLabelledByProp ?? ariaLabelledBy;
  const resolvedTestId = dataTestIdProp ?? testId;
  const listboxId = useId();

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value],
  );

  const pickerItems = useMemo<readonly SearchablePickerItem[]>(
    () =>
      options.map((opt) => ({
        id: opt.value,
        label: opt.label,
        ...(opt.description !== undefined ? { subtitle: opt.description } : {}),
        ...(opt.group !== undefined ? { group: opt.group } : {}),
        ...(opt.icon !== undefined ? { icon: opt.icon } : {}),
        ...(opt.badge !== undefined ? { badge: opt.badge } : {}),
        ...(opt.disabled !== undefined ? { disabled: opt.disabled } : {}),
        ...(opt.keywords !== undefined ? { keywords: opt.keywords } : {}),
        ...(opt.title !== undefined ? { title: opt.title } : {}),
        selected: opt.value === value,
      })),
    [options, value],
  );

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, []);

  const handleSelect = useCallback(
    (item: SearchablePickerItem) => {
      onChange(item.id as T);
      setOpen(false);
      triggerRef.current?.focus();
    },
    [onChange],
  );

  const handleTriggerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (disabled) return;
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
      if (
        e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        e.key === "Enter" ||
        e.key === " "
      ) {
        e.preventDefault();
        setOpen(true);
      }
    },
    [disabled],
  );

  const displayLabel = selectedOption ? selectedOption.label : placeholder;
  const displayIcon = leadingIcon ?? selectedOption?.icon;
  const isPlaceholder = !selectedOption;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        name={name}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        title={title ?? selectedOption?.title ?? selectedOption?.label}
        disabled={disabled}
        value={value}
        data-value={value}
        data-open={open ? "true" : "false"}
        data-testid={resolvedTestId}
        className={`metis-select-trigger metis-select-${size} metis-select-variant-${variant}${
          open ? " is-open" : ""
        }${isPlaceholder ? " is-placeholder" : ""}${
          className ? ` ${className}` : ""
        }`}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {statusDot && (
          <span
            className={`status-dot dot-${statusDot} metis-select-dot`}
            aria-hidden="true"
          />
        )}
        {displayIcon && (
          <span className="metis-select-leading-icon" aria-hidden="true">
            {displayIcon}
          </span>
        )}
        <span className="metis-select-label is-truncate">{displayLabel}</span>
        <ChevronDown
          size={12}
          className={`metis-select-chevron${open ? " is-open" : ""}`}
          aria-hidden="true"
        />
      </button>

      <SearchablePickerPopover
        open={open}
        onClose={handleClose}
        anchorRef={triggerRef}
        items={pickerItems}
        onSelect={handleSelect}
        placement={placement}
        align={align}
        minWidth={minMenuWidth}
        maxWidth={maxMenuWidth}
        matchAnchorWidth={matchTriggerWidth}
        searchable={searchable}
        searchPlaceholder={searchPlaceholder}
        emptyText={emptyText}
        ariaLabel={resolvedAriaLabel}
        listboxId={listboxId}
        returnFocusRef={triggerRef}
        className={`metis-select-menu${menuClassName ? ` ${menuClassName}` : ""}`}
        testId={resolvedTestId ? `${resolvedTestId}-menu` : undefined}
      />
    </>
  );
}
