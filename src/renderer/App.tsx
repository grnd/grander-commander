// src/renderer/App.tsx
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from './state/store';
import { Cheatsheet } from './components/Cheatsheet';
import { FavoritesBar } from './components/FavoritesBar';
import { BookmarkBar } from './components/BookmarkBar';
import { FavoritePicker } from './components/FavoritePicker';
import { CommandLine } from './components/CommandLine';
import { FKeyBar } from './components/FKeyBar';
import { Terminal } from './components/Terminal';
import { Viewer } from './components/Viewer';
import { Editor } from './components/Editor';
import type { PanelSide } from './state/panelSlice';
import {
  cursorPath, entryKey, entryPath, joinPath, targetNames, targetPaths, workingDir,
} from './state/panelSlice';
import { applyRenamePlan, type RenamePreviewRow } from './commands/multirename';
import { applyTextEditing } from './commands/textEditing';
import { parseCdCommand } from './commands/cd';
import { SYNC_LABELS, isDestructive, type SyncAction, type SyncPlan } from './commands/sync';
import { archiveDragMembers, archiveTargets } from './commands/archive';
import {
  GC_ARCHIVE, decodeArchiveDrag, dragPaths, dropTarget, droppedPaths, encodeArchiveDrag,
  externalPaths, locationPath, resolveDrop,
} from './commands/dnd';

import { activeContext, createKeyRouter } from '@renderer/keys/router';
import { bindingsFor, buildKeyTable } from '@shared/keymap/lookup';
import { keyIdFromEvent, keyIdParts } from '@shared/keys/identity';
import type { KeymapSnapshot } from '@shared/keymap/types';
import { canRun, type AvailabilitySnapshot } from '@shared/commands/availability';
import { surfaceHandler, mountedSurfaces } from '@renderer/keys/surfaces';
import type { CommandName } from './commands';
import { sortEntries } from './commands/sort';
import {
  cursorMove, cursorTo, navigateInto, navigateUp, navigateTo, openArchive, refreshPanel,
  revealPath, showSearchResults,
} from './commands/navigation';
import { silentRefresh } from './commands/refresh';
import {
  toggleMark, selectAll, clearSelection, rangeSelect,
} from './commands/selection';
import {
  swapPanels, switchActive, sameDirToOther,
} from './commands/panels';
import { DriveBar } from './components/DriveBar';
import { UpdateBanner } from './components/UpdateBanner';
import { Panel } from './components/Panel';
import { Splitter } from './components/Splitter';
import type { SortCol } from '@shared/types';
import type { PanelState } from './state/panelSlice';
import { openEditor, openEditorAt, saveEditor } from './commands/editor';
import {
  openMkdirDialog, openNewFileDialog, openRenameDialog, openCopyDialog, openMoveDialog,
  requestTrash, requestDeleteConfirm, selectionForContextTarget,
} from './commands/mutations';
import { Dialogs } from './components/dialogs';
import { opItemCount } from '@shared/types';
import type {
  ArchiveFormat, ArchiveOp, FileEntry, FileOp, OpEvent, OpId, ConflictAnswer, OpError, MenuCommand,
} from '@shared/types';

/** fs:trash validates at most 1024 paths per call; a mirror can plan more. */
const TRASH_CHUNK = 1000;

/**
 * Put text into the command line from outside React. Writing `value` would
 * be invisible to the controlled input, so this goes through the native
 * setter and fires the event React actually listens for.
 */
function writeCmdline(el: HTMLInputElement, next: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, next);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.focus();
  el.setSelectionRange(next.length, next.length);
}

/** Indices of the rows whose full name starts with a quick-search prefix. */
function searchMatches(entries: FileEntry[], buffer: string): number[] {
  const hits: number[] = [];
  entries.forEach((ent, i) => {
    const full = (ent.ext ? `${ent.name}.${ent.ext}` : ent.name).toLowerCase();
    if (full.startsWith(buffer)) hits.push(i);
  });
  return hits;
}

function applySort(
  panel: PanelState,
  col: SortCol,
  setPanel: (patch: Partial<PanelState>) => void,
) {
  const dir = panel.sort.col === col && panel.sort.dir === 'asc' ? 'desc' : 'asc';
  const dotDot = panel.entries.find((e) => e.name === '..');
  const body = panel.entries.filter((e) => e.name !== '..');
  const sorted = sortEntries(body, { col, dir });
  const entries = dotDot ? [dotDot, ...sorted] : sorted;
  setPanel({ sort: { col, dir }, entries });
}

const OP_LABEL: Record<FileOp['kind'], string> = {
  copy: 'Copy',
  move: 'Move',
  syncCopy: 'Sync',
};

function describeOpError(error: unknown): string {
  if (!error || typeof error !== 'object' || !('kind' in error)) return 'Unknown error';
  const opError = error as OpError;
  switch (opError.kind) {
    case 'permission': return `Permission denied: ${opError.path}`;
    case 'not-found': return `Not found: ${opError.path}`;
    case 'disk-full': return 'Disk full';
    case 'cross-device': return `Cross-device move: ${opError.src} -> ${opError.dst}`;
    case 'exists': return `Already exists: ${opError.path}`;
    case 'name-invalid': return `Invalid name: ${opError.reason}`;
    case 'unknown': return opError.message;
    default: return 'Unknown error';
  }
}

export function App() {
  const state = useStore();
  const api = window.gc;
  const leftPathRef = useRef<HTMLInputElement>(null);
  const rightPathRef = useRef<HTMLInputElement>(null);
  const lastClickRef = useRef<{ side: PanelSide; index: number; time: number } | null>(null);
  // Set when a plain click landed on an already-marked row; the selection is
  // cleared on mouseup instead, so a drag starting from that row keeps it.
  const pendingClearRef = useRef<PanelSide | null>(null);
  const terminalEverOpened = useRef(false);
  const DBL_CLICK_MS = 450;
  const cmdRef = useRef<HTMLInputElement>(null);
  const [cheatVisible, setCheatVisible] = useState(false);
  // Finder's own icon for the path bar chip. Null until it arrives, and on
  // any system where it cannot be read — the chip falls back to a glyph.
  const [finderIcon, setFinderIcon] = useState<string | null>(null);
  // Which panel, and which folder row inside it, a drag in flight is over.
  const [dropHint, setDropHint] = useState<{ side: PanelSide; index: number | null } | null>(null);
  const [cmdOutput, setCmdOutput] = useState<{ cmd: string; stdout: string; stderr: string; exitCode: number } | null>(null);
  // Mirrors cmdOutput for the global key router, which is registered once and
  // can't see this component state directly.
  const cmdOutputRef = useRef(cmdOutput);
  cmdOutputRef.current = cmdOutput;

  useEffect(() => {
    let alive = true;
    void api.shell.finderIcon().then((icon) => { if (alive) setFinderIcon(icon); });
    return () => { alive = false; };
  }, [api]);

  const setPanel = useCallback((side: PanelSide, patch: Partial<typeof state.panels.left>) => {
    useStore.setState((s) => ({ panels: { ...s.panels, [side]: { ...s.panels[side], ...patch } } }));
    // state is referenced only at the type level (typeof state.panels.left); no runtime dep
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Must be referentially stable: Terminal's effect depends on onClose, so a
  // fresh arrow on every App render would kill and respawn the pty session.
  const closeTerminal = useCallback(() => useStore.getState().setTerminalOpen(false), []);

  /**
   * Re-list a panel in place. Virtual panels are skipped: their `path` is a
   * label, and listing it would replace search results or an archive listing
   * with a "not found" error.
   */
  const refreshSide = useCallback(async (side: PanelSide) => {
    const panel = useStore.getState().panels[side];
    if (panel.source.kind !== 'fs') return false;
    return refreshPanel({
      panel, setPanel: (patch) => setPanel(side, patch), api, requestKey: side,
    });
  }, [api, setPanel]);

  /**
   * Run a pack/unpack. These are one external process with no progress to
   * report, so the dialog is an honest indeterminate bar with a Cancel that
   * kills the child.
   */
  const runArchive = useCallback(async (op: ArchiveOp, title: string, detail: string) => {
    const token = `arc-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const setDialog = useStore.getState().setDialog;
    setDialog({ kind: 'busy', title, detail, token });
    const r = await api.archive.run(token, op);
    // Only clear the dialog if this op still owns it.
    const current = useStore.getState().dialog;
    if (current?.kind === 'busy' && current.token === token) setDialog(null);
    await Promise.all([refreshSide('left'), refreshSide('right')]);
    if (!r.ok) alert(`${title} failed: ${describeOpError(r.error)}`);
  }, [api, refreshSide]);

  // Initial volumes + initial paths
  useEffect(() => {
    (async () => {
      const vols = await api.volumes.list();
      useStore.setState({ volumes: vols });
      const home = vols.find((v) => v.kind === 'home')?.path ?? '/';
      // Load both panels
      await navigateTo({ panel: state.panels.left, setPanel: (p) => setPanel('left', p), api, path: home, requestKey: 'left' });
      const docs = `${home}/Documents`;
      await navigateTo({ panel: state.panels.right, setPanel: (p) => setPanel('right', p), api, path: docs, requestKey: 'right' });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** What `canRun` needs to know, read fresh for every command. */
  const snapshot = useCallback((): AvailabilitySnapshot => {
    const s = useStore.getState();
    const kind = s.panels[s.activeSide].source.kind;
    return {
      dialogOpen: s.dialog !== null,
      favoritePickerOpen: s.favoritePickerOpen,
      viewerOpen: s.viewer !== null,
      editorOpen: s.editor !== null,
      commandOutputOpen: cmdOutputRef.current !== null,
      activeSource: kind === 'fs' ? 'fs' : kind === 'archive' ? 'archive' : 'search',
      mountedSurfaces: mountedSurfaces(),
    };
  }, []);

  // The keymap belongs to main. Hydrate once, then follow every broadcast: an
  // edit can come from the settings window or from a hand-edited file.
  useEffect(() => {
    // The first read and the first broadcast race. Keeping the newer revision
    // stops a late reply from routing keys by a stale table.
    const adopt = (snapshot: KeymapSnapshot) => {
      const held = useStore.getState().keymap;
      if (held.revision > snapshot.revision) return;
      useStore.getState().setKeymap(snapshot);
    };
    void api.keymap.get().then(adopt);
    return api.keymap.onChanged(adopt);
  }, [api]);

  const bindings = state.keymap.bindings;
  const keyTable = useMemo(() => buildKeyTable(bindings), [bindings]);

  const dispatch = useCallback(async (cmd: CommandName) => {
    // Commands arrive from the native menu, the F-key bar and the context menu
    // as well as the key router, and those paths never consulted the modal
    // state — so one gate answers for all of them. `trash` calls fs.trash with
    // no confirmation step, which is what made that gap worth closing.
    if (!canRun(cmd, snapshot())) return;

    // A mounted surface owns its own actions; its state is not in the store.
    const ownHandler = surfaceHandler(cmd);
    if (ownHandler) { ownHandler(); return; }

    const s = useStore.getState();
    const active = s.panels[s.activeSide];
    const setActive = (patch: Partial<typeof active>) => setPanel(s.activeSide, patch);

    const navCtx = { panel: active, setPanel: setActive, api, requestKey: s.activeSide };
    const selCtx = { panel: active, setPanel: setActive };

    // A virtual panel's `path` is a label, so folder-level tools have nothing
    // real to work with.
    if (cmd === 'syncFolders'
      && (s.panels.left.source.kind !== 'fs' || s.panels.right.source.kind !== 'fs')) return;

    // Bookmark commands are generated per slot (gotoBookmark1..9 /
    // setBookmark1..9), so they are matched rather than listed in the switch.
    // Switching or closing a tab swaps a whole panel view in; the incoming one
    // may have been loaded minutes ago, so it is re-listed on arrival.
    const reloadActiveTab = async (side: PanelSide) => {
      const panel = useStore.getState().panels[side];
      await navigateTo({
        panel,
        setPanel: (patch) => setPanel(side, patch),
        api,
        path: panel.path,
        requestKey: side,
      });
    };

    const tabSelect = /^selectTab([1-9])$/.exec(cmd);
    if (tabSelect) {
      const index = Number(tabSelect[1]) - 1;
      if (index >= useStore.getState().tabs[s.activeSide].length) return;
      useStore.getState().selectTab(s.activeSide, index);
      return reloadActiveTab(s.activeSide);
    }

    const bookmark = /^(goto|set)Bookmark([1-9])$/.exec(cmd);
    if (bookmark) {
      const slot = Number(bookmark[2]);
      if (bookmark[1] === 'set') {
        useStore.getState().setBookmark(slot, active.path);
        return;
      }
      const target = useStore.getState().bookmarks[slot - 1];
      if (!target) return;
      return navigateTo({ panel: active, setPanel: setActive, api, path: target, requestKey: s.activeSide });
    }

    // A running quick search narrows the pane: every row walk steps from match
    // to match, so it cannot wander off the set the typed prefix named. The
    // ends are walls rather than wrap-arounds, as in any other row walk.
    const searchHits = (): number[] | null => {
      const qs = s.quickSearch;
      if (!qs || qs.side !== s.activeSide) return null;
      return searchMatches(active.entries, qs.buffer);
    };

    const searchStep = (delta: number): number | null => {
      const hits = searchHits();
      if (!hits) return null;
      // A prefix that matches nothing leaves nothing to walk, so the cursor
      // stays put rather than falling back to the unfiltered list.
      if (hits.length === 0) return active.cursor;
      const at = hits.indexOf(active.cursor);
      // A click or a range select can park the cursor off the match set; from
      // there the first step lands on the nearest match in that direction.
      if (at < 0) {
        const ahead = delta > 0
          ? hits.find((i) => i > active.cursor)
          : hits.filter((i) => i < active.cursor).pop();
        return ahead ?? active.cursor;
      }
      return hits[Math.max(0, Math.min(hits.length - 1, at + delta))];
    };

    /** Walk by `delta` rows, or by `delta` matches while a search is up. */
    const walk = (delta: number) => {
      const hit = searchStep(delta);
      return hit !== null
        ? cursorTo({ panel: active, index: hit, setPanel: setActive })
        : cursorMove({ panel: active, delta, setPanel: setActive });
    };

    switch (cmd) {
      case 'cursorUp':        return walk(-1);
      case 'cursorDown':      return walk(1);
      case 'cursorPageUp':    return walk(-20);
      case 'cursorPageDown':  return walk(20);
      case 'cursorHome': {
        const hits = searchHits();
        const index = hits ? (hits[0] ?? active.cursor) : 0;
        return cursorTo({ panel: active, index, setPanel: setActive });
      }
      case 'cursorEnd': {
        const hits = searchHits();
        const index = hits ? (hits[hits.length - 1] ?? active.cursor) : active.entries.length - 1;
        return cursorTo({ panel: active, index, setPanel: setActive });
      }
      case 'navigateInto':    return navigateInto(navCtx);
      case 'navigateUp':      return navigateUp(navCtx);
      case 'toggleMark':      return toggleMark(selCtx);
      case 'selectAll':       return selectAll(selCtx);
      case 'clearSelection': {
        // Escape closes an open quick search before it clears a selection.
        if (useStore.getState().quickSearch) {
          useStore.getState().setQuickSearch(null);
          return;
        }
        return clearSelection(selCtx);
      }
      case 'eraseCommandLineOrParent': {
        // A half-typed shell command outranks navigation: Backspace only means
        // "go up a folder" when there is nothing in the command line to erase.
        const cl = cmdRef.current;
        if (cl?.value) {
          // By code point: slicing UTF-16 units would split an emoji in half.
          writeCmdline(cl, [...cl.value].slice(0, -1).join(''));
          return;
        }
        return navigateUp(navCtx);
      }
      case 'quickSearchBackspace': {
        const qs = s.quickSearch;
        if (!qs) return;
        // By code point, as the command line erases: an emoji is one character.
        const buffer = [...qs.buffer].slice(0, -1).join('');
        // Erasing the last character closes the box and leaves the cursor put.
        if (!buffer) { s.setQuickSearch(null); return; }
        const idx = searchMatches(active.entries, buffer)[0] ?? -1;
        if (idx >= 0) setActive({ cursor: idx });
        s.setQuickSearch({ ...qs, buffer, matched: idx >= 0 });
        return;
      }
      case 'openSettings':
        void api.keymap.openSettings();
        return;
      case 'toggleCheatsheet':
        setCheatVisible(true);
        return;
      case 'switchActive':    return switchActive({
        get: () => useStore.getState(),
        set: (p) => useStore.setState(p as Partial<ReturnType<typeof useStore.getState>>),
      });
      case 'swapPanels':      return swapPanels({
        get: () => useStore.getState(),
        set: (p) => useStore.setState(p as Partial<ReturnType<typeof useStore.getState>>),
      });
      case 'sameDirToOther':  return sameDirToOther({
        get: () => useStore.getState(),
        set: (p) => useStore.setState(p as Partial<ReturnType<typeof useStore.getState>>),
        api,
      });
      case 'sameDirFromOther': {
        const other = s.panels[s.activeSide === 'left' ? 'right' : 'left'];
        return navigateTo({ panel: active, setPanel: setActive, api, path: other.path, requestKey: s.activeSide });
      }
      case 'markAndDown': {
        await toggleMark(selCtx);
        const hit = searchStep(1);
        if (hit !== null) return cursorTo({ panel: active, index: hit, setPanel: setActive });
        const after = useStore.getState().panels[s.activeSide];
        return cursorMove({ panel: after, delta: 1, setPanel: setActive });
      }
      case 'markAndUp': {
        await toggleMark(selCtx);
        const hit = searchStep(-1);
        if (hit !== null) return cursorTo({ panel: active, index: hit, setPanel: setActive });
        const after = useStore.getState().panels[s.activeSide];
        return cursorMove({ panel: after, delta: -1, setPanel: setActive });
      }
      case 'sortByName': return applySort(active, 'name', setActive);
      case 'sortByExt':  return applySort(active, 'ext',  setActive);
      case 'sortBySize': return applySort(active, 'size', setActive);
      case 'sortByDate': return applySort(active, 'date', setActive);
      case 'toggleHidden': {
        const newShow = !active.showHidden;
        setActive({ showHidden: newShow });
        // Only a real listing filters by the flag; a virtual panel just records
        // it for whatever it lists next.
        if (active.source.kind !== 'fs') return;
        return navigateTo({
          panel: { ...active, showHidden: newShow }, setPanel: setActive, api, path: active.path, requestKey: s.activeSide,
        });
      }
      case 'refresh': {
        // Re-listing a virtual panel by its `path` would replace it with a
        // "not found" error, since that path is a label.
        if (active.source.kind === 'archive') {
          return openArchive(navCtx, active.source.archivePath, active.source.innerPath).then(() => {});
        }
        if (active.source.kind !== 'fs') return;
        return refreshSide(s.activeSide).then(() => {});
      }
      case 'focusPathBar': {
        const el = (s.activeSide === 'left' ? leftPathRef : rightPathRef).current;
        if (el) { el.focus(); el.select(); }
        return;
      }
      case 'focusPathBarRoot': {
        const el = (s.activeSide === 'left' ? leftPathRef : rightPathRef).current;
        if (el) {
          // Controlled input: use the native setter + input event so React picks up the change.
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          setter?.call(el, '/');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.focus();
          el.setSelectionRange(1, 1);
        }
        return;
      }
      case 'mkdir':
        openMkdirDialog({ side: s.activeSide, setDialog: useStore.getState().setDialog });
        return;
      case 'newFile':
        openNewFileDialog({ side: s.activeSide, setDialog: useStore.getState().setDialog });
        return;
      case 'editFile':
        void openEditor({
          active,
          read: api.fs.readTextFile,
          setEditor: useStore.getState().setEditor,
          onError: (m) => alert(m),
        });
        return;
      case 'rename':
        openRenameDialog({ side: s.activeSide, panel: active, setDialog: useStore.getState().setDialog });
        return;
      case 'copy':
        // Inside an archive, "copy to the other panel" is an extraction.
        if (active.source.kind === 'archive') {
          const members = archiveTargets(active);
          if (members.length === 0) return;
          const dest = s.panels[s.activeSide === 'left' ? 'right' : 'left'];
          if (dest.source.kind !== 'fs') return;
          void runArchive(
            {
              kind: 'extract',
              archivePath: active.source.archivePath,
              members,
              dest: dest.path,
              // Lift the members out of the folder being browsed, so what lands
              // in the other panel is what the user can see selected.
              stripPrefix: active.source.innerPath,
            },
            'Extracting',
            `${members.length} item(s) → ${dest.path}`,
          );
          return;
        }
        openCopyDialog({
          activePath: active.path, active,
          inactive: s.panels[s.activeSide === 'left' ? 'right' : 'left'],
          setDialog: useStore.getState().setDialog,
        });
        return;
      case 'move':
        openMoveDialog({
          active,
          inactive: s.panels[s.activeSide === 'left' ? 'right' : 'left'],
          setDialog: useStore.getState().setDialog,
        });
        return;
      case 'trash':
        void requestTrash({
          panel: active, api,
          afterDone: () => { void refreshSide(s.activeSide); },
        }).then((result) => {
          if (result && !result.ok) alert(`Move to Trash failed: ${describeOpError(result.error)}`);
        });
        return;
      case 'deleteConfirm':
        requestDeleteConfirm({ panel: active, setDialog: useStore.getState().setDialog });
        return;
      case 'deleteCursorConfirm': {
        const full = cursorPath(active);
        if (!full) return;
        useStore.getState().setDialog({ kind: 'deleteConfirm', paths: [full] });
        return;
      }
      case 'duplicate': {
        const full = cursorPath(active);
        if (!full) return;
        void (async () => {
          const r = await api.fs.duplicate(full);
          if (!r.ok) { alert(`Duplicate failed: ${r.error.kind}`); return; }
          await refreshSide(useStore.getState().activeSide);
        })();
        return;
      }
      case 'copyPath': {
        const full = cursorPath(active);
        if (!full) return;
        void navigator.clipboard.writeText(full);
        return;
      }
      case 'addToFavorites': {
        useStore.getState().addFavorite(workingDir(active));
        return;
      }
      case 'pickFavorite':
        useStore.getState().setFavoritePickerOpen(true);
        return;
      case 'quickLook': {
        const full = cursorPath(active);
        if (!full) return;
        void api.shell.quickLook(full);
        return;
      }
      case 'viewFile': {
        const cur = active.entries[active.cursor];
        const full = cursorPath(active);
        // Directories have nothing to view; Enter is the gesture for those.
        if (!full || !cur || cur.isDir) return;
        useStore.getState().setViewer({ path: full });
        return;
      }
      case 'toggleQuickView':
        useStore.getState().setQuickView(!useStore.getState().quickView);
        return;
      case 'newTab':
        useStore.getState().newTab(s.activeSide);
        return reloadActiveTab(s.activeSide);
      case 'closeTab': {
        const st = useStore.getState();
        // Cmd+W on the last tab closes the window, as it does everywhere else
        // on macOS — otherwise binding it here would quietly take the shortcut
        // away from the user.
        if (st.tabs[s.activeSide].length <= 1) { window.close(); return; }
        st.closeTab(s.activeSide, st.activeTab[s.activeSide]);
        return reloadActiveTab(s.activeSide);
      }
      case 'packArchive': {
        const sources = targetPaths(active);
        if (sources.length === 0 || active.source.kind !== 'fs') return;
        const other = s.panels[s.activeSide === 'left' ? 'right' : 'left'];
        const destDir = other.source.kind === 'fs' ? other.path : active.path;
        const leaf = active.path.slice(active.path.lastIndexOf('/') + 1) || 'archive';
        const defaultName = sources.length === 1
          ? sources[0].slice(sources[0].lastIndexOf('/') + 1)
          : leaf;
        useStore.getState().setDialog({ kind: 'pack', sources, destDir, defaultName });
        return;
      }
      case 'openSearch':
        useStore.getState().setDialog({
          kind: 'search',
          side: s.activeSide,
          root: workingDir(active),
          otherRoot: workingDir(s.panels[s.activeSide === 'left' ? 'right' : 'left']),
        });
        return;
      case 'revealInPanel': {
        // The way out of a search listing: jump to the row's real folder with
        // the cursor already on it.
        const full = cursorPath(active);
        if (!full) return;
        return revealPath({ panel: active, setPanel: setActive, api, requestKey: s.activeSide }, full);
      }
      case 'syncFolders':
        useStore.getState().setDialog({
          kind: 'sync', leftRoot: s.panels.left.path, rightRoot: s.panels.right.path,
        });
        return;
      case 'compareFiles': {
        // Two marked files in one panel is the explicit gesture; otherwise fall
        // back to "the file under each panel's cursor", which is the dual-pane
        // way to line two versions up.
        const marked = targetPaths(active);
        const pair: [string, string] | null =
          marked.length === 2
            ? [marked[0], marked[1]]
            : (() => {
                const l = cursorPath(s.panels.left);
                const r = cursorPath(s.panels.right);
                return l && r ? [l, r] : null;
              })();
        if (!pair) return;
        useStore.getState().setDialog({ kind: 'compare', left: pair[0], right: pair[1] });
        return;
      }
      case 'multiRename': {
        const names = targetNames(active);
        if (names.length === 0) return;
        useStore.getState().setDialog({
          kind: 'multiRename',
          side: s.activeSide,
          dir: active.path,
          names,
          // Everything in the folder, so a new name that lands on an untouched
          // neighbour is caught in the preview instead of at rename time.
          existingNames: active.entries.filter((e) => e.name !== '..').map(entryKey),
        });
        return;
      }
      case 'openTerminal':
        void api.shell.openTerminal(workingDir(active));
        return;
      case 'toggleTerminal':
        useStore.getState().setTerminalOpen(!useStore.getState().terminalOpen);
        return;
      case 'quitApp':
        void api.shell.quit();
        return;
      case 'runShellCommand':
        // Invoked inline with command string from CommandLine; no-op from key dispatch.
        return;
    }
  }, [api, setPanel, runArchive, refreshSide, snapshot]);

  /**
   * Grow the quick-search prefix by one character and park the cursor on the
   * first row that starts with it.
   */
  const extendSearch = useCallback((ch: string) => {
    const s = useStore.getState();
    const prev = s.quickSearch;
    const side = s.activeSide;
    const active = s.panels[side];
    // A fresh search starts whenever the last one was in the other pane or in a
    // folder this one has since left.
    const continues = prev && prev.side === side && prev.path === active.path;
    const buffer = continues ? prev.buffer + ch : ch;
    const idx = searchMatches(active.entries, buffer)[0] ?? -1;
    if (idx >= 0) setPanel(side, { cursor: idx });
    s.setQuickSearch({ buffer, side, path: active.path, matched: idx >= 0 });
  }, [setPanel]);

  // Global keyboard router. Every key in the app arrives here, is named by
  // physical position, resolved against the focused surface's keymap and then
  // dispatched — so nothing can shadow a binding by sitting in front of the
  // lookup, which is what the quick-search and Backspace branches used to do.
  useEffect(() => {
    const router = createKeyRouter({
      table: () => keyTable,
      context: (target) => {
        const s = useStore.getState();
        const el = target instanceof HTMLElement ? target : null;
        const tag = el?.tagName;
        return activeContext({
          dialogOpen: s.dialog !== null,
          favoritePickerOpen: s.favoritePickerOpen,
          viewerOpen: s.viewer !== null,
          editorOpen: s.editor !== null,
          quickSearchOpen: s.quickSearch !== null && s.quickSearch.side === s.activeSide,
          inTerminal: !!el?.closest('.gc-terminal'),
          inTextField: tag === 'INPUT' || tag === 'TEXTAREA',
        });
      },
      snapshot,
      dispatch: (cmd) => { void dispatch(cmd); },
      startSearch: extendSearch,
      extendSearch,
      toCommandLine: (ch) => { const cl = cmdRef.current; if (cl) writeCmdline(cl, ch); },
      applyTextEditing,
    });

    const onKey = (e: KeyboardEvent) => {
      // The command-output overlay owns the keyboard while it is open: swallow
      // every key, so nothing reaches the panels and focus cannot escape the
      // modal by tabbing to a control behind the backdrop.
      if (cmdOutputRef.current) {
        e.preventDefault();
        if (e.key === 'Escape' || e.key === 'Enter') setCmdOutput(null);
        return;
      }
      // A focused field owns typing, so the box cannot close itself from the
      // keymap while the caret is in one. Escape still closes it, and is left
      // unconsumed so the field clears itself too.
      if (e.key === 'Escape' && useStore.getState().quickSearch) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          useStore.getState().setQuickSearch(null);
          return;
        }
      }
      // Erasing the command line hands it the focus, and an empty one has
      // nothing left to erase — so Backspace goes back to meaning "parent
      // folder" even from inside the field. This is focus state rather than a
      // binding, which is why it sits in front of the router.
      const cl = cmdRef.current;
      // `!e.isComposing`: a controlled field's value stays empty until an IME
      // commits, so a Backspace deleting a composing character would otherwise
      // read as "nothing to erase" and walk up a folder. `!e.repeat`: holding
      // it would then climb the tree as fast as the OS repeats.
      if (e.key === 'Backspace' && cl && e.target === cl && !cl.value
        && !e.isComposing && !e.repeat
        && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        cl.blur();
        void dispatch('navigateUp');
        return;
      }
      router.onKeyDown(e);
    };
    // Capture: a key bound in `terminal` has to be taken before xterm writes it
    // to the pty, and a consumed key must not reach a listener a dispatched
    // command registers while the event is still in flight.
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [dispatch, extendSearch, snapshot, keyTable]);

  // The quick-search box stays up until Escape, so it has to retire itself when
  // its claim stops holding: the buffer names a row in one folder of one panel.
  const quickSearch = state.quickSearch;
  useEffect(() => {
    if (!quickSearch) return;
    const stale = quickSearch.side !== state.activeSide
      || quickSearch.path !== state.panels[quickSearch.side].path;
    if (stale) useStore.getState().setQuickSearch(null);
  }, [quickSearch, state.activeSide, state.panels]);

  useEffect(() => {
    const unsub = api.menu.onCommand((message: MenuCommand) => {
      if (typeof message !== 'string') {
        if (message.command === 'addToFavorites' && message.targetPath) {
          // Carries its own target, so it cannot go through dispatch — but it
          // still has to ask the same question dispatch asks, or it is the one
          // command source that answers to nobody.
          if (!canRun('addToFavorites', snapshot())) return;
          useStore.getState().addFavorite(message.targetPath);
          return;
        }
        void dispatch(message.command as import('./commands').CommandName);
        return;
      }
      void dispatch(message as import('./commands').CommandName);
    });
    return unsub;
  }, [dispatch, api, snapshot]);

  // Watch the current directory of each panel; re-watch when the path changes.
  useEffect(() => {
    void api.fs.watchDir('left', state.panels.left.path);
    return () => { void api.fs.unwatchDir('left'); };
  }, [api, state.panels.left.path]);
  useEffect(() => {
    void api.fs.watchDir('right', state.panels.right.path);
    return () => { void api.fs.unwatchDir('right'); };
  }, [api, state.panels.right.path]);

  // On external filesystem change, silently reload the affected panel.
  useEffect(() => {
    const off = api.fs.onDirChanged(({ side, path }) => {
      const panel = useStore.getState().panels[side];
      if (panel.path !== path) return; // stale
      void silentRefresh({
        panel,
        setPanel: (patch) => setPanel(side, patch),
        api,
        getPanel: () => useStore.getState().panels[side],
      });
    });
    return off;
  }, [api, setPanel]);

  // Cheatsheet: shown by the toggleCheatsheet command, hidden when the key
  // that raised it comes back up. Only this half is physical; the keydown half
  // goes through the keymap like every other shortcut.
  useEffect(() => {
    const up = (e: KeyboardEvent) => {
      // The token of whatever key is bound to the cheatsheet, so a rebind
      // closes it on the new key rather than on '?' for ever.
      const tokens = [
        ...bindingsFor(bindings, 'panel', 'toggleCheatsheet'),
        ...bindingsFor(bindings, 'global', 'toggleCheatsheet'),
      ].map((key) => keyIdParts(key)?.token);
      const token = keyIdFromEvent(e) ? keyIdParts(keyIdFromEvent(e)!)?.token : null;
      if (e.key === 'Shift' || (token && tokens.includes(token))) setCheatVisible(false);
    };
    const blur = () => setCheatVisible(false);
    document.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      document.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [bindings]);

  const left = state.panels.left;
  const right = state.panels.right;
  const active = state.panels[state.activeSide];
  const leftWidth = left.width;

  const onRowMouseDown = (side: PanelSide) => (index: number, ev: React.MouseEvent) => {
    useStore.setState({ activeSide: side });
    const panel = useStore.getState().panels[side];
    const setSide = (p: Partial<typeof panel>) => setPanel(side, p);

    const now = Date.now();
    const prev = lastClickRef.current;
    const isDouble =
      !ev.shiftKey && !ev.metaKey &&
      prev !== null && prev.side === side && prev.index === index && now - prev.time < DBL_CLICK_MS;

    if (isDouble) {
      lastClickRef.current = null;
      navigateInto({ panel: { ...panel, cursor: index }, setPanel: setSide, api, requestKey: side });
      return;
    }
    lastClickRef.current = { side, index, time: now };

    if (ev.shiftKey) {
      rangeSelect({ panel, setPanel: setSide, toIndex: index });
      return;
    }
    if (ev.metaKey) {
      setSide({ cursor: index });
      toggleMark({ panel: { ...panel, cursor: index }, setPanel: setSide });
      return;
    }

    const entry = panel.entries[index];
    const grabbedMarked = Boolean(entry) && panel.selection.has(entryKey(entry));
    if (!grabbedMarked) {
      setSide({ cursor: index, selection: new Set() });
      return;
    }

    // Pressing on a row that is already marked must not clear the selection
    // yet: mousedown fires before dragstart, so clearing here is what made a
    // multi-file drag carry a single file. Defer the clear to mouseup, and
    // cancel it if a drag actually starts.
    setSide({ cursor: index });
    pendingClearRef.current = side;
    const onUp = () => {
      const pendingSide = pendingClearRef.current;
      pendingClearRef.current = null;
      if (pendingSide) setPanel(pendingSide, { selection: new Set() });
    };
    document.addEventListener('mouseup', onUp, { once: true });
  };

  // Double-click navigation is handled via onRowMouseDown timing above, so
  // onRowDouble is a no-op — prevents duplicate navigate on browsers that do
  // fire the native dblclick.
  const onRowDouble = (_side: PanelSide) => (_index: number, _e: React.MouseEvent) => {};

  const onRowContextMenu = (side: PanelSide) => (index: number, ev: React.MouseEvent) => {
    ev.preventDefault();
    useStore.setState({ activeSide: side });
    const panel = useStore.getState().panels[side];
    const entry = panel.entries[index];
    if (!entry) return;
    const isDotDot = entry.name === '..';
    const nextSelection = selectionForContextTarget(panel, entry);
    setPanel(side, { cursor: index, selection: nextSelection });
    const fullPath = entryPath(panel, entry);
    void api.menu.popupFileContext({
      x: ev.clientX,
      y: ev.clientY,
      fullPath,
      isDir: !!entry.isDir,
      isDotDot,
      isAppBundle: !!entry.isAppBundle,
    });
  };

  /**
   * Start a drag. A plain drag is an ordinary HTML5 one, which is what makes a
   * drop on the other panel work. Alt hands the files to the OS instead so they
   * can land in Finder — Electron's native drag takes the gesture over
   * completely, so the two cannot share one drag.
   */
  const onRowDragStart = (side: PanelSide) => (index: number, ev: React.DragEvent) => {
    // The click that began this drag was on a marked row; keep the marks.
    pendingClearRef.current = null;
    const panel = useStore.getState().panels[side];

    // Archive members have no path on disk, so they travel as an extraction
    // request. Alt-dragging one out to Finder is not possible for the same
    // reason — there is nothing yet for the OS to hand over.
    if (panel.source.kind === 'archive') {
      const members = archiveDragMembers(panel, index);
      if (members.length === 0 || ev.altKey) { ev.preventDefault(); return; }
      ev.dataTransfer.setData(GC_ARCHIVE, encodeArchiveDrag({
        archivePath: panel.source.archivePath,
        stripPrefix: panel.source.innerPath,
        members,
      }));
      ev.dataTransfer.effectAllowed = 'copy';
      return;
    }

    const paths = dragPaths(panel, index);
    if (paths.length === 0) { ev.preventDefault(); return; }

    // Every drag of real files is a native OS drag, so it can land in Finder
    // without a modifier. Electron's startDrag takes the gesture over
    // completely — an HTML5 drag cannot coexist with it — so panel-to-panel
    // drops arrive back through the same door a Finder drop uses, as files on
    // the drop event.
    ev.preventDefault();
    void api.shell.startDrag(paths);
  };

  const onDragOverTarget = (side: PanelSide) => (index: number | null, ev: React.DragEvent) => {
    const panel = useStore.getState().panels[side];
    if (panel.source.kind !== 'fs') return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = ev.shiftKey ? 'move' : 'copy';
    const overFolder = index !== null
      && panel.entries[index]?.isDir
      && panel.entries[index]?.name !== '..';
    setDropHint({ side, index: overFolder ? index : null });
  };

  const onDropOnTarget = (side: PanelSide) => (index: number | null, ev: React.DragEvent) => {
    ev.preventDefault();
    setDropHint(null);
    const panel = useStore.getState().panels[side];

    // Dropped out of an archive: same work F5 does, aimed at wherever it landed.
    const fromArchive = decodeArchiveDrag(ev.dataTransfer.getData(GC_ARCHIVE));
    if (fromArchive) {
      const dest = dropTarget(panel, index);
      if (!dest) return;
      void runArchive(
        { kind: 'extract', ...fromArchive, dest },
        'Extracting',
        `${fromArchive.members.length} item(s) → ${dest}`,
      );
      return;
    }

    // Our own drags and Finder's now look identical on arrival, so Shift means
    // move for both. A drag out of this app that the user explicitly modified
    // is a request, not a guess.
    const sources = externalPaths(ev.dataTransfer.files);
    const dest = dropTarget(panel, index);
    const intent = resolveDrop(sources, dest, { shiftKey: ev.shiftKey });
    if (!intent) return;

    const other: PanelSide = side === 'left' ? 'right' : 'left';
    void runOp(
      { kind: intent.kind, sources: intent.sources, dst: intent.dest },
      `${intent.kind === 'copy' ? 'Copying' : 'Moving'} ${intent.sources.length} item(s)…`,
      side, other,
    );
  };

  /**
   * A drop on the path bar or a tab is a *location*: the panel goes there
   * instead of copying anything in. A folder is the destination itself; a
   * file lands the cursor on it inside its own folder, which is how Finder's
   * "Reveal" reads from the other direction.
   *
   * Nothing is written to disk here, which is the whole distinction from a
   * drop on the listing — so Shift has no meaning and no op is started.
   */
  const goToDropped = async (side: PanelSide, ev: React.DragEvent) => {
    const target = locationPath(droppedPaths(ev.dataTransfer));
    if (!target) return;
    useStore.setState({ activeSide: side });
    const panel = useStore.getState().panels[side];
    const ctx = {
      panel,
      setPanel: (patch: Partial<PanelState>) => setPanel(side, patch),
      api,
      requestKey: side,
    };
    // An app bundle stats as a file on purpose, so dropping one reveals it
    // rather than walking into Contents/.
    const st = await api.fs.stat(target);
    if (st.ok && !st.value.isDir) await revealPath(ctx, target);
    else await navigateTo({ ...ctx, path: target });
  };

  const onLocationDrop = (side: PanelSide) => (ev: React.DragEvent) => {
    void goToDropped(side, ev);
  };

  /**
   * Same thing aimed at one tab: the tab is selected first so the drop lands
   * in it, and the "+" button (index null) opens a fresh one at the dropped
   * folder rather than at the current one.
   */
  const onTabLocationDrop = (side: PanelSide) => (index: number | null, ev: React.DragEvent) => {
    if (locationPath(droppedPaths(ev.dataTransfer)) === null) return;
    useStore.setState({ activeSide: side });
    if (index === null) useStore.getState().newTab(side);
    else useStore.getState().selectTab(side, index);
    void goToDropped(side, ev);
  };

  /**
   * Open the panel's own folder in Finder.
   *
   * This chip used to drag the folder out as a native OS drag, which Finder
   * could only read as a file: dropping it in a window *copied* the whole
   * folder. Showing the folder is what "the folder, over there" actually
   * means, and it cannot duplicate anything by accident.
   */
  const onOpenInFinder = (side: PanelSide) => () => {
    const panel = useStore.getState().panels[side];
    // An archive or a search listing has a label where a path would be.
    if (panel.source.kind !== 'fs') return;
    void api.shell.openInFinder(panel.path);
  };

  const onPathCommit = (side: PanelSide) => async (p: string): Promise<boolean> => {
    const panel = useStore.getState().panels[side];
    const setSide = (patch: Partial<typeof panel>) => setPanel(side, patch);
    return navigateTo({ panel, setPanel: setSide, api, path: p, requestKey: side });
  };

  const onSort = (side: PanelSide) => (col: SortCol) => {
    const panel = useStore.getState().panels[side];
    applySort(panel, col, (patch) => setPanel(side, patch));
  };

  /** Navigate whichever panel is active to `path`. Shared by every place that
   *  offers a destination: drive bar, bookmarks, favorites bar and picker. */
  const goTo = (path: string) => {
    const side = useStore.getState().activeSide;
    const panel = useStore.getState().panels[side];
    const setSide = (patch: Partial<typeof panel>) => setPanel(side, patch);
    void navigateTo({ panel, setPanel: setSide, api, path, requestKey: side });
  };

  const runOp = async (op: FileOp, title: string, side: PanelSide, otherSide: PanelSide) => {
    const setDialog = useStore.getState().setDialog;
    const id: OpId = await api.ops.start(op);
    setDialog({
      kind: 'progress', opId: id, title,
      filesDone: 0, filesTotal: opItemCount(op), bytesDone: 0, bytesTotal: 0, currentFile: '',
    });
    let settled = false;
    const subscription: { unsubscribe: null | (() => void) } = { unsubscribe: null };
    const closeAndRefresh = async () => {
      if (settled) return;
      settled = true;
      setDialog(null);
      const unsubscribe = subscription.unsubscribe;
      subscription.unsubscribe = null;
      unsubscribe?.();
      await Promise.all([refreshSide(side), refreshSide(otherSide)]);
    };
    subscription.unsubscribe = api.ops.subscribe(id, async (ev: OpEvent) => {
      if (ev.kind === 'progress') {
        setDialog({
          kind: 'progress', opId: id, title,
          filesDone: ev.filesDone, filesTotal: ev.filesTotal,
          bytesDone: ev.bytesDone, bytesTotal: ev.bytesTotal, currentFile: ev.currentFile,
        });
      } else if (ev.kind === 'conflict') {
        setDialog({ kind: 'overwrite', opId: id, srcPath: ev.srcPath, dstPath: ev.dstPath });
      } else if (ev.kind === 'error') {
        await closeAndRefresh();
        alert(`${OP_LABEL[op.kind]} failed: ${describeOpError(ev.error)}`);
      } else if (ev.kind === 'complete' || ev.kind === 'cancelled') {
        await closeAndRefresh();
      }
    });
    if (settled) {
      const unsubscribe = subscription.unsubscribe;
      subscription.unsubscribe = null;
      unsubscribe?.();
    }
  };

  const dialogHandlers = {
    onMkdir: async (side: PanelSide, name: string) => {
      const panel = useStore.getState().panels[side];
      const r = await api.fs.mkdir(panel.path, name);
      if (!r.ok) { alert(`Could not create folder: ${r.error.kind}`); return; }
      await refreshSide(side);
      const refreshed = useStore.getState().panels[side];
      const idx = refreshed.entries.findIndex((e) => e.name === name && e.isDir);
      if (idx >= 0) setPanel(side, { cursor: idx });
    },
    onNewFile: async (side: PanelSide, name: string) => {
      const panel = useStore.getState().panels[side];
      const r = await api.fs.createFile(panel.path, name);
      if (!r.ok) { alert(`Could not create file: ${r.error.kind}`); return; }
      await refreshSide(side);
      const refreshed = useStore.getState().panels[side];
      const idx = refreshed.entries.findIndex((e) => entryKey(e) === name);
      if (idx >= 0) setPanel(side, { cursor: idx });
      await openEditorAt(
        joinPath(panel.path, name),
        api.fs.readTextFile,
        useStore.getState().setEditor,
        (m) => alert(m),
      );
    },
    onRename: async (side: PanelSide, oldName: string, newName: string) => {
      const panel = useStore.getState().panels[side];
      const from = panel.path === '/' ? `/${oldName}` : `${panel.path}/${oldName}`;
      const to = panel.path === '/' ? `/${newName}` : `${panel.path}/${newName}`;
      const r = await api.fs.rename(from, to);
      if (!r.ok) { alert(`Could not rename: ${r.error.kind}`); return; }
      await refreshSide(side);
      // A rename usually moves the row, so follow it to its new position
      // rather than leaving the cursor on whatever took its old slot.
      const refreshed = useStore.getState().panels[side];
      const idx = refreshed.entries.findIndex((e) => entryKey(e) === newName);
      if (idx >= 0) setPanel(side, { cursor: idx });
    },
    onDeleteConfirmed: async (paths: string[]) => {
      const r = await api.fs.delete(paths);
      if (!r.ok) alert(`Delete failed: ${r.error.kind}`);
      await Promise.all([refreshSide('left'), refreshSide('right')]);
    },
    onCopyConfirmed: (sources: string[], dst: string) => {
      const side = useStore.getState().activeSide;
      const other: PanelSide = side === 'left' ? 'right' : 'left';
      void runOp({ kind: 'copy', sources, dst }, `Copying ${sources.length} item(s)…`, side, other);
    },
    onMoveConfirmed: (sources: string[], dst: string) => {
      const side = useStore.getState().activeSide;
      const other: PanelSide = side === 'left' ? 'right' : 'left';
      void runOp({ kind: 'move', sources, dst }, `Moving ${sources.length} item(s)…`, side, other);
    },
    onOverwriteAnswer: (opId: string, a: ConflictAnswer) => {
      void api.ops.answerConflict(opId, a);
    },
    onCancelOp: (opId: string) => {
      void api.ops.cancel(opId);
    },
    onFavoriteSaved: (path: string, label: string) => {
      useStore.getState().renameFavorite(path, label);
    },
    onFavoriteRemoved: (path: string) => {
      useStore.getState().removeFavorite(path);
    },
    onPack: (sources: string[], destDir: string, name: string, format: ArchiveFormat) => {
      void runArchive(
        { kind: 'create', format, archivePath: `${destDir === '/' ? '' : destDir}/${name}`, sources },
        'Packing',
        `${sources.length} item(s) → ${name}`,
      );
    },
    onEditorSave: () => {
      const ed = useStore.getState().editor;
      if (!ed) return;
      void saveEditor(ed, api.fs.writeTextFile, useStore.getState().setEditor, (m) => alert(m))
        .then((saved) => { if (saved) useStore.getState().setEditor(null); });
    },
    onEditorDiscard: () => { useStore.getState().setEditor(null); },
    onCancelArchive: (token: string) => {
      void api.archive.cancel(token);
    },
    onSearchResults: (side: PanelSide, label: string, roots: string[], entries: FileEntry[]) => {
      // Results open in their own tab so the folder you searched from is still
      // one Cmd+1 away.
      useStore.getState().newTab(side);
      const panel = useStore.getState().panels[side];
      showSearchResults(
        { panel, setPanel: (patch) => setPanel(side, patch) },
        { label, roots, entries },
      );
      useStore.setState({ activeSide: side });
    },
    onSyncRun: async (action: SyncAction, plan: SyncPlan) => {
      // Deletions first: mirroring a folder over a file needs the file gone
      // before the copy can land.
      for (let i = 0; i < plan.deletes.length; i += TRASH_CHUNK) {
        const r = await api.fs.trash(plan.deletes.slice(i, i + TRASH_CHUNK));
        if (!r.ok) {
          alert(`${SYNC_LABELS[action]} failed while deleting: ${describeOpError(r.error)}`);
          await Promise.all([refreshSide('left'), refreshSide('right')]);
          return;
        }
      }
      if (plan.copies.length === 0) {
        await Promise.all([refreshSide('left'), refreshSide('right')]);
        return;
      }
      await runOp(
        {
          kind: 'syncCopy',
          pairs: plan.copies.map(({ src, dst }) => ({ src, dst })),
          // Only a mirror is allowed to overwrite. Copy-missing promises to add
          // what is absent, and the scan it was planned from may be stale — so
          // anything that turned up in between raises the conflict prompt
          // instead of being silently replaced.
          overwrite: isDestructive(action),
        },
        `${SYNC_LABELS[action]} — ${plan.copies.length} item(s)…`,
        'left', 'right',
      );
    },
    onMultiRename: async (side: PanelSide, dir: string, rows: RenamePreviewRow[]) => {
      const outcome = await applyRenamePlan(api, dir, rows);
      await refreshSide(side);
      if (outcome.failures.length > 0) {
        const detail = outcome.failures
          .slice(0, 8)
          .map((f) => `${f.name}: ${f.reason}`)
          .join('\n');
        const more = outcome.failures.length > 8 ? `\n…and ${outcome.failures.length - 8} more` : '';
        alert(`Renamed ${outcome.renamed}, failed ${outcome.failures.length}:\n${detail}${more}`);
      }
    },
  };

  // Ctrl+Q turns the *other* pane into a live preview of the active cursor, so
  // one side keeps browsing while the other renders whatever it lands on.
  // Shell, terminal and drive bar all need a real folder; in a virtual panel
  // `path` is a label.
  const activeDir = workingDir(active);
  const homeDir = state.volumes.find((v) => v.kind === 'home')?.path ?? '/';

  // Once opened, the terminal stays mounted for the rest of the session.
  const terminalMounted = state.terminalOpen || terminalEverOpened.current;
  if (state.terminalOpen) terminalEverOpened.current = true;

  // Archive rows have no path on disk, so there is nothing for the viewer to
  // read; search hits carry their real location and preview normally.
  const quickViewTarget = state.quickView && active.source.kind !== 'archive'
    ? cursorPath(active)
    : null;
  const quickViewIsDir = active.entries[active.cursor]?.isDir ?? false;

  const renderPane = (side: PanelSide) => {
    if (state.quickView && side !== state.activeSide) {
      if (!quickViewTarget || quickViewIsDir) {
        return (
          <div className="gc-viewer gc-viewer-embedded" data-testid="gc-quickview-empty">
            <div className="gc-viewer-head">
              <span className="gc-viewer-name">Quick view</span>
              <button type="button" className="gc-viewer-close" onClick={() => useStore.getState().setQuickView(false)} aria-label="Close viewer">✕</button>
            </div>
            <div className="gc-viewer-body">
              <div className="gc-viewer-empty">
                {quickViewIsDir ? 'Folder selected — nothing to preview.' : 'Nothing selected.'}
              </div>
            </div>
          </div>
        );
      }
      return (
        <Viewer
          path={quickViewTarget}
          variant="embedded"
          onClose={() => useStore.getState().setQuickView(false)}
        />
      );
    }
    const panel = side === 'left' ? left : right;
    return (
      <Panel
        side={side} panel={panel} isActive={state.activeSide === side}
        onActivate={() => useStore.setState({ activeSide: side })}
        onRowMouseDown={onRowMouseDown(side)}
        onRowDouble={onRowDouble(side)}
        onRowContextMenu={onRowContextMenu(side)}
        onPathCommit={onPathCommit(side)}
        onSort={onSort(side)}
        pathBarRef={side === 'left' ? leftPathRef : rightPathRef}
        searchBuffer={state.quickSearch && state.quickSearch.side === side ? state.quickSearch.buffer : null}
        searchMatched={state.quickSearch?.side === side ? state.quickSearch.matched : true}
        tabs={state.tabs[side].map((t, i) => ({
          id: t.id,
          // The active tab's stored copy is stale by design — its live path
          // lives in `panels`.
          path: i === state.activeTab[side] ? panel.path : t.path,
        }))}
        activeTab={state.activeTab[side]}
        onSelectTab={(i) => {
          useStore.setState({ activeSide: side });
          useStore.getState().selectTab(side, i);
          void refreshSide(side);
        }}
        onCloseTab={(i) => {
          useStore.getState().closeTab(side, i);
          void refreshSide(side);
        }}
        onNewTab={() => {
          useStore.setState({ activeSide: side });
          useStore.getState().newTab(side);
          void refreshSide(side);
        }}
        onRowDragStart={onRowDragStart(side)}
        onDragOverTarget={onDragOverTarget(side)}
        onDropOnTarget={onDropOnTarget(side)}
        onDragLeavePanel={() => setDropHint((h) => (h?.side === side ? null : h))}
        onLocationDrop={onLocationDrop(side)}
        onTabLocationDrop={onTabLocationDrop(side)}
        onOpenInFinder={onOpenInFinder(side)}
        finderIcon={finderIcon}
        dropTargetIndex={dropHint?.side === side ? dropHint.index : null}
        isDropActive={dropHint?.side === side}
      />
    );
  };

  const cw = state.columnWidths;
  const paneVars = (side: PanelSide, width: string): import('react').CSSProperties => ({
    width,
    ['--gc-col-name-width' as never]: `${cw[side].name}px`,
    ['--gc-col-ext-width' as never]: `${cw[side].ext}px`,
    ['--gc-col-size-width' as never]: `${cw[side].size}px`,
    ['--gc-col-date-width' as never]: `${cw[side].date}px`,
  });

  return (
    <div className="gc-app">
      <UpdateBanner />
      <DriveBar volumes={state.volumes} currentPath={activeDir} onPick={goTo} />
      <BookmarkBar
        bindings={bindings}
        bookmarks={state.bookmarks}
        onPick={goTo}
        onClear={(slot) => useStore.getState().setBookmark(slot, null)}
      />
      <FavoritesBar
        favorites={state.favorites}
        onPick={goTo}
        onEdit={(f) => useStore.getState().setDialog({
          kind: 'favoriteEdit', path: f.path, label: f.label ?? '',
        })}
        onReorder={(from, to) => useStore.getState().moveFavorite(from, to)}
      />
      <div className="gc-panel-row">
        <div style={paneVars('left', `${leftWidth}%`)}>{renderPane('left')}</div>
        <Splitter
          onDrag={(pct) => {
            setPanel('left', { width: pct });
            setPanel('right', { width: 100 - pct });
          }}
          onReset={() => {
            setPanel('left', { width: 50 });
            setPanel('right', { width: 50 });
          }}
        />
        <div style={paneVars('right', `${100 - leftWidth}%`)}>{renderPane('right')}</div>
      </div>
      {/*
        Mounted from the first time it is opened and then only hidden, so
        Ctrl+` keeps the shell and whatever is running in it. `cwd` is the
        folder it starts in and is read once; the shell owns its directory
        after that.
      */}
      {terminalMounted && (
        <Terminal
          cwd={activeDir}
          onClose={closeTerminal}
          hidden={!state.terminalOpen}
        />
      )}
      <CommandLine
        cwd={activeDir}
        label={
          activeDir === homeDir || activeDir.startsWith(`${homeDir}/`)
            ? `~${activeDir.slice(homeDir.length)}`
            : activeDir
        }
        inputRef={cmdRef}
        onCursorUp={() => void dispatch('cursorUp')}
        onCursorDown={() => void dispatch('cursorDown')}
        onRun={async (cmd) => {
          // `cd` moves the panel. Running it in a subshell would change that
          // process's directory and then exit, leaving the panel put and
          // showing an empty output box.
          const target = parseCdCommand(cmd, activeDir, homeDir);
          if (target !== null) { goTo(target); return; }

          const r = await api.shell.runCommand(cmd, activeDir);
          setCmdOutput({ cmd, ...r });
          // Refresh both panels in case the command changed files.
          await Promise.all([refreshSide('left'), refreshSide('right')]);
        }}
      />
      <FKeyBar bindings={bindings} onInvoke={(cmd) => void dispatch(cmd)} />
      {cmdOutput && (
        <div className="gc-modal-backdrop" onMouseDown={() => setCmdOutput(null)}>
          <div className="gc-modal gc-cmdresult" onMouseDown={(e) => e.stopPropagation()}>
            <div className="gc-modal-title">{cmdOutput.exitCode === 0 ? '✓' : '✗'} {cmdOutput.cmd}</div>
            <div className="gc-modal-body">
              {cmdOutput.stdout && <pre className="gc-cmd-stdout">{cmdOutput.stdout}</pre>}
              {cmdOutput.stderr && <pre className="gc-cmd-stderr">{cmdOutput.stderr}</pre>}
              {!cmdOutput.stdout && !cmdOutput.stderr && <p>(no output)</p>}
              <div className="gc-modal-actions">
                <button autoFocus onClick={() => setCmdOutput(null)}>Close</button>
              </div>
            </div>
          </div>
        </div>
      )}
      <Dialogs {...dialogHandlers} />
      {state.editor && (
        <div className="gc-editor-backdrop">
          <Editor />
        </div>
      )}
      {state.viewer && (
        <div className="gc-viewer-backdrop">
          <Viewer
            path={state.viewer.path}
            variant="overlay"
            onClose={() => useStore.getState().setViewer(null)}
          />
        </div>
      )}
      {cheatVisible && <Cheatsheet bindings={bindings} />}
      {state.favoritePickerOpen && (
        <FavoritePicker
          favorites={state.favorites}
          onPick={(p) => {
            useStore.getState().setFavoritePickerOpen(false);
            goTo(p);
          }}
          onCancel={() => useStore.getState().setFavoritePickerOpen(false)}
        />
      )}
    </div>
  );
}
