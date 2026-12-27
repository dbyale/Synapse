import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type UIEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRight,
  Check,
  Download,
  Hammer,
  Loader2,
  RefreshCw,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  GPU_FLAG_CHOICES,
  cmakeBuildArgs,
  compiledBackendLabel,
  defaultConfigureFlags,
  parseFlagText,
  type ToolId,
  type ToolchainPlatform,
} from '../../shared/toolchain';
import type {
  CompileFolderResult,
  CompileLogEvent,
  CompileStage,
  CompileState,
  ToolProbe,
  ToolProgressEvent,
} from '../preload.d';
import '../onboarding/onboarding.css';
import './styles/CompileBackendModal.css';

/**
 * The from-source llama.cpp build (Developer ▸ Compile llama.cpp), built to
 * read like the onboarding wizard: a title, one short paragraph of what is
 * about to happen, a note only when something deserves attention, and one
 * big Continue to click. Technical detail — tool paths, the exact cmake
 * command, the version override, the edited -D flags — lives in a collapsed
 * block, so a technical user can audit and tune the run without it crowding
 * the click-through.
 *
 * Screens: overview (what will happen + what the machine has) → options (GPU
 * backends and their extra flags, with the exact configure command previewed
 * and editable) → tools (only when the choices still need installs; one
 * Continue installs every missing row — GPU toolkits included, Synapse
 * downloads them itself — and then starts the compile) → the running build.
 * The main process owns the pipelines; this component drives them over IPC
 * and can be closed mid-build: compile state and the log tail replay on
 * reopen (compile:state carries both).
 */

type Screen = 'overview' | 'options' | 'tools' | 'done';

// A log pane renders at most this many lines; the full log state is capped
// higher so scrolling up a page is not capped short.
const LOG_WINDOW = 200;
const LOG_STATE_CAP = 1200;

// A log line plus its arrival number — the stable React key, and the
// position the scrolled-up window freezes on (see the stick logic).
type LoggedLine = CompileLogEvent & { seq: number };

interface ToolRowState {
  phase?: ToolProgressEvent['phase'];
  message?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  error?: string;
}

// The install row's status chip, in the same phases PythonSetupPage's
// DownloadIcon uses: pending shows the blue Download, work in flight spins,
// done checks, failure crosses.
function ToolPhaseIcon({ phase }: { phase: ToolRowState['phase'] }) {
  if (phase === 'done') return <Check size={20} strokeWidth={2.2} />;
  if (phase === 'failed') return <X size={20} strokeWidth={2.2} />;
  if (phase) {
    return (
      <Loader2 size={20} strokeWidth={2} className="onb-backend-spinner" />
    );
  }
  return <Download size={20} strokeWidth={2} />;
}

function toolStatusText(tool: ToolProbe): string {
  if (tool.found) return 'Found — Synapse uses it as it is.';
  if (tool.elevationRequired)
    return 'Continue starts its official installer — your system will ask for permission once.';
  return 'Continue downloads Synapse’s own copy — no administrator access.';
}

function sizeLabel(mb?: number): string | null {
  if (!mb) return null;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}

// Stages where a compile run is actively working — the modal's build screen
// and the top bar's hammer icon read the same pulse.
export const ACTIVE_STAGES: CompileStage[] = [
  'source',
  'configure',
  'build',
  'install',
];

const STAGE_LABELS: Record<string, string> = {
  source: 'Downloading the llama.cpp source…',
  configure: 'Configuring the build…',
  build: 'Compiling — this is the slow part.',
  install: 'Installing the compiled backend…',
};

export default function CompileBackendModal({
  onClose,
  onOpenSettings,
}: {
  onClose: () => void;
  /** Provided by a component inside the Router; lands on Settings ▸ Backend. */
  onOpenSettings: () => void;
}) {
  const [screen, setScreen] = useState<Screen>('overview');
  const [probing, setProbing] = useState(true);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [tools, setTools] = useState<ToolProbe[]>([]);
  const [platform, setPlatform] = useState('');
  const [rowStates, setRowStates] = useState<Record<string, ToolRowState>>({});
  const [installing, setInstalling] = useState(false);

  const [pinned, setPinned] = useState('');
  const [ref, setRef] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [vulkan, setVulkan] = useState(false);
  const [cuda, setCuda] = useState(false);
  const [cudaFaQuants, setCudaFaQuants] = useState(false);
  const [cudaAllGpus, setCudaAllGpus] = useState(false);
  // Off by default: a finished compile's source checkout and build tree
  // dwarf the installed backend, so they get removed unless the user asks
  // to keep them for incremental rebuilds.
  const [keepSource, setKeepSource] = useState(false);
  // The edited -D line. null = the generated defaults; the textarea shows
  // the defaults when editing starts, so the edit is always visible.
  const [editingFlags, setEditingFlags] = useState(false);
  const [flagsText, setFlagsText] = useState('');
  const [flagError, setFlagError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [compile, setCompile] = useState<CompileState | null>(null);
  // Log lines are stamped with an arrival number (the compile output repeats
  // — empty lines, ninja progress — and text-keyed rows make React shuffle
  // the DOM when the window slides, which reads as jumps).
  const [logs, setLogs] = useState<LoggedLine[]>([]);
  const logSeqRef = useRef(0);
  const logRef = useRef<HTMLPreElement | null>(null);

  // Set the moment the user closes the modal. It cancels the install→compile
  // chain (see requestClose), so a modal walked away from never starts a
  // build behind the user's back.
  const abandonedRef = useRef(false);

  // The done screen's binary name. It starts as the generated name — which
  // already carries the compiled GPU type — and any edit sticks: the run
  // auto-fills exactly once, so replayed state events never clobber typing.
  const [binaryName, setBinaryName] = useState('');
  // …and its install folder, editable for the same reason: the generated name
  // is only the next free slot, and typing over it moves the install once,
  // when Finish is pressed.
  const [binaryFolder, setBinaryFolder] = useState('');
  // A folder the main process refused — name already in use, or the backend
  // is the one running. The screen stays up and says why rather than quietly
  // keeping the generated folder.
  const [folderError, setFolderError] = useState<string | null>(null);
  const autoNamedRun = useRef<number | null>(null);

  const refreshProbe = useCallback(async () => {
    setProbing(true);
    setProbeError(null);
    try {
      const probe = await window.electronAPI.toolchainProbe();
      setTools(probe.tools);
      setPlatform(probe.platform);
      // Neither GPU backend is ever checked by default — both can drag a
      // gigabyte toolkit along, so compiling one in is always the user's
      // explicit call, even when the toolkit is already installed. (The
      // probe only feeds the rows' found/missing state.)
      return probe;
    } catch (error) {
      setProbeError(
        error instanceof Error ? error.message : 'Could not check this system',
      );
      return null;
    } finally {
      setProbing(false);
    }
  }, []);

  // Initial state: what tools exist, what the pinned llama.cpp version is, and
  // whether a compile is already running (re-opened modal mid-build).
  useEffect(() => {
    refreshProbe().catch(() => undefined);
    window.electronAPI
      .compileState()
      .then((state) => {
        if (state) {
          setCompile(state);
          if (state.log)
            setLogs(
              state.log.map((entry) => {
                logSeqRef.current += 1;
                return { ...entry, seq: logSeqRef.current };
              }),
            );
          setRef(state.ref);
          setVulkan(state.vulkan);
          setCuda(state.cuda);
          // Reopening a settled run lands where its story lives: the done
          // screen for a success, the options screen otherwise — a failed
          // run shows its error and log there (the building view is the
          // same screen), and a cancelled one restarts from it.
          if (state.stage === 'done') setScreen('done');
          else setScreen('options');
        }
        return null;
      })
      .catch(() => undefined);
    window.electronAPI
      .getBackendInfo()
      .then((info) => {
        setPinned(info.pinnedLlamaVersion);
        return null;
      })
      .catch(() => undefined);
  }, [refreshProbe]);

  // Live compile events.
  useEffect(() => {
    const offState = window.electronAPI.onCompileState((state) => {
      setCompile(state);
      if (state.stage === 'done') setScreen('done');
    });
    const offLog = window.electronAPI.onCompileLog((event) => {
      setLogs((prev) => {
        const next = [...prev, { ...event, seq: (logSeqRef.current += 1) }];
        return next.length > LOG_STATE_CAP
          ? next.slice(next.length - LOG_STATE_CAP)
          : next;
      });
    });
    return () => {
      offState();
      offLog();
    };
  }, []);

  // Tool install progress events, keyed by tool id.
  useEffect(() => {
    const off = window.electronAPI.onToolchainProgress((event) => {
      setRowStates((prev) => ({
        ...prev,
        [event.id]: {
          ...prev[event.id],
          phase: event.phase,
          message: event.message ?? prev[event.id]?.message,
          downloadedBytes:
            event.downloadedBytes ?? prev[event.id]?.downloadedBytes,
          totalBytes: event.totalBytes ?? prev[event.id]?.totalBytes,
          error:
            event.phase === 'failed' ? event.message : prev[event.id]?.error,
        },
      }));
    });
    return off;
  }, []);

  // The log pane rides the bottom of the newest output, like the server logs
  // — but only while the user is down there with it. Scrolling up to read a
  // line pins the view: new output arrives above the fold instead of yanking
  // the scrollbar back down mid-sentence. Scrolling back to the bottom (or
  // changing screens) picks the ride back up.
  //
  // The ride itself must never read as a scroll: a burst of log lines grows
  // the pane faster than scroll events land, and a scroll event fired by our
  // own scrollTop assignment would otherwise be judged against the *new*
  // content — "not at bottom" — and silently end the ride mid-build.
  // Programmatic positions are remembered and skipped.
  // A sliding tail window is only honest while the pane rides the bottom.
  // Every line it drops from the top shifts the whole document up, so a
  // reader who scrolled up (stick off, scrollTop left alone — correctly)
  // watches their passage run backward ~1 line per new line. While scrolled
  // up, the window freezes at the first seq it was showing: output keeps
  // arriving below the fold, but nothing above the reader moves. The frozen
  // window is bounded by the state cap, and thaws on scroll-back or screen
  // change.
  const frozenSeqRef = useRef<number | null>(null);
  // The scroll handler needs the current rows without re-subscribing.
  const logsRef = useRef<LoggedLine[]>(logs);
  logsRef.current = logs;
  const stickToBottomRef = useRef(true);
  const pinnedTopRef = useRef(-1);
  useEffect(() => {
    stickToBottomRef.current = true;
    frozenSeqRef.current = null;
    pinnedTopRef.current = -1;
  }, [screen]);
  const onLogScroll = useCallback((e: UIEvent<HTMLPreElement>) => {
    const el = e.currentTarget;
    if (el.scrollTop === pinnedTopRef.current) return; // our own ride
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    stickToBottomRef.current = atBottom;
    if (atBottom) {
      frozenSeqRef.current = null;
    } else if (frozenSeqRef.current === null) {
      const { current } = logsRef;
      const firstShown = current[Math.max(0, current.length - LOG_WINDOW)];
      if (firstShown) frozenSeqRef.current = firstShown.seq;
    }
  }, []);
  useEffect(() => {
    const el = logRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      pinnedTopRef.current = el.scrollTop;
    }
  }, [logs, screen]);

  // What the log panes render: the last LOG_WINDOW lines while riding the
  // bottom; from the frozen line onward (everything the reader had, plus
  // the new arrivals under it) while scrolled up.
  const visibleLogs = (() => {
    const frozen = frozenSeqRef.current;
    if (frozen === null) return logs.slice(-LOG_WINDOW);
    const start = logs.findIndex((entry) => entry.seq >= frozen);
    return start === -1 ? logs : logs.slice(start);
  })();

  const effectiveRef = ref.trim() || pinned;
  const toolOptions = useMemo(
    () => ({
      ref: effectiveRef,
      vulkan,
      cuda,
      cudaFaQuants,
      cudaAllGpus,
      keepSource,
      flagsText: editingFlags ? flagsText.trim() || null : null,
    }),
    [
      effectiveRef,
      vulkan,
      cuda,
      cudaFaQuants,
      cudaAllGpus,
      keepSource,
      editingFlags,
      flagsText,
    ],
  );

  // Rows the current choices actually need: cmake and the compiler always,
  // each GPU toolkit only when its box is ticked.
  const requiredTools = tools.filter(
    (tool) =>
      tool.id === 'cmake' ||
      tool.id === 'compiler' ||
      (tool.id === 'vulkan' && vulkan) ||
      (tool.id === 'cuda' && cuda),
  );
  const missing = requiredTools.filter((tool) => !tool.found);
  const willElevate = missing.some((tool) => tool.elevationRequired);
  const missingMB = missing.reduce(
    (sum, tool) => sum + (tool.installSizeMB ?? 0),
    0,
  );

  const defaultFlagText = defaultConfigureFlags(
    toolOptions,
    (platform || 'win32') as ToolchainPlatform,
  ).join(' ');

  // The exact configure command, straight from the main process — it knows
  // the real folders, toolkit locations and ninja, so the preview is the
  // command, not an approximation of it.
  useEffect(() => {
    if (screen !== 'options') return undefined;
    let live = true;
    window.electronAPI
      .compilePreview(toolOptions)
      .then((args) => {
        if (live) {
          setPreview(args.join(' '));
          setPreviewError(null);
        }
        return null;
      })
      .catch((error: unknown) => {
        if (live) {
          setPreview(null);
          setPreviewError(
            error instanceof Error ? error.message : String(error),
          );
        }
        return null;
      });
    return () => {
      live = false;
    };
  }, [screen, toolOptions]);

  const applyInstallError = useCallback((id: ToolId, message: string) => {
    setRowStates((prev) => ({
      ...prev,
      [id]: { ...prev[id], phase: 'failed', error: message },
    }));
  }, []);

  const reprobe = useCallback(async () => {
    const probe = await window.electronAPI.toolchainProbe().catch(() => null);
    if (!probe) return false;
    setTools(probe.tools);
    return probe.tools.every(
      (tool) =>
        tool.found ||
        (tool.id === 'vulkan' && !vulkan) ||
        (tool.id === 'cuda' && !cuda),
    );
  }, [vulkan, cuda]);

  // The overview's single Continue: nothing to decide before the options
  // screen — it just walks forward.
  const continueFromOverview = useCallback(() => {
    setScreen('options');
  }, []);

  const startBuild = useCallback(async () => {
    setLogs([]);
    frozenSeqRef.current = null;
    setCompile({
      stage: 'source',
      ref: effectiveRef,
      startedAt: Date.now(),
      vulkan,
      cuda,
    });
    try {
      await window.electronAPI.compileStart(toolOptions);
    } catch (error) {
      setCompile((prev) => ({
        stage: 'failed',
        ref: effectiveRef,
        startedAt: prev?.startedAt ?? Date.now(),
        vulkan,
        cuda,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [effectiveRef, vulkan, cuda, toolOptions]);

  const runInstalls = useCallback(async () => {
    setInstalling(true);
    setRowStates({});
    /* eslint-disable no-restricted-syntax, no-await-in-loop -- installs are
       strictly serial on purpose: the compiler row may need the user sitting
       at an elevation prompt before the next one can run. */
    for (const tool of missing) {
      if (abandonedRef.current) break;
      try {
        await window.electronAPI.toolchainInstall(tool.id);
      } catch (error) {
        applyInstallError(
          tool.id,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    /* eslint-enable no-restricted-syntax, no-await-in-loop */
    setInstalling(false);
    // A modal the user closed is not going to compile — the abandoned chain
    // ends here, without re-probing or reporting anything.
    if (abandonedRef.current) return false;
    return reprobe();
  }, [missing, applyInstallError, reprobe]);

  // The options screen's Continue. Edited flags are checked here — an error
  // message that says "remove -B" is worth more before a 60 MB download than
  // inside one. Then: anything still missing moves to the tools screen and
  // installs there (its rows and progress live there); otherwise straight in.
  const continueFromOptions = useCallback(async () => {
    if (editingFlags) {
      try {
        parseFlagText(flagsText.trim() || defaultFlagText);
      } catch (error) {
        setFlagError(
          error instanceof Error ? error.message : 'The flags do not parse',
        );
        return;
      }
    }
    setFlagError(null);
    if (missing.length > 0) {
      setScreen('tools');
      const allFound = await runInstalls();
      if (abandonedRef.current) return;
      if (allFound) {
        setScreen('options');
        startBuild();
      }
      return;
    }
    await startBuild();
  }, [
    editingFlags,
    flagsText,
    defaultFlagText,
    missing.length,
    runInstalls,
    startBuild,
  ]);

  // Recovery Continue on the tools screen (an install failed and was retried,
  // or the retry lived inside a previous visit).
  const finishTools = useCallback(async () => {
    const allFound = await runInstalls();
    if (abandonedRef.current) return;
    if (allFound) {
      setScreen('options');
      startBuild();
    }
  }, [runInstalls, startBuild]);

  const retryTool = useCallback(
    async (id: ToolId) => {
      setInstalling(true);
      setRowStates((prev) => ({ ...prev, [id]: {} }));
      try {
        await window.electronAPI.toolchainInstall(id);
      } catch (error) {
        applyInstallError(
          id,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        setInstalling(false);
      }
      await reprobe();
    },
    [applyInstallError, reprobe],
  );

  const cancelBuild = useCallback(() => {
    window.electronAPI.compileCancel().catch(() => undefined);
  }, []);

  // Closing the modal means different things depending on how far the run
  // got. While a build is Underway, closing only steps aside: the run keeps
  // going (compileReset is a no-op for it in main) and the top bar's hammer
  // is the way back in. Before the compilation actually started, closing
  // discards the half-started attempt outright — an in-flight toolchain
  // install is cancelled, any terminal run is dropped, and the unmounting
  // modal resets its own view, so the next open begins on a blank overview.
  // The abandoned flag also stops the install→compile chain below from
  // starting a build the user just walked away from.
  const requestClose = useCallback(() => {
    abandonedRef.current = true;
    window.electronAPI.toolchainCancel().catch(() => undefined);
    window.electronAPI.compileReset().catch(() => undefined);
    onClose();
  }, [onClose]);

  // The name the backend got installed under — version plus whichever GPU
  // backends were compiled in (plus the folder slot when the ref was
  // compiled more than once), the same string the main process wrote into
  // the settings record and the marker.
  const defaultBinaryName = compile
    ? compiledBackendLabel(
        compile.ref,
        compile,
        (platform || 'win32') as ToolchainPlatform,
        compile.folder,
      )
    : '';

  // The folder this compile installed into — main picked it (source-<ref>,
  // or source-<ref>-2 beside an earlier build of the same ref).
  const installedFolder = compile?.folder ?? '';

  // Once per finished run: fill the name box with that default, and the
  // folder box with the folder main actually installed into.
  useEffect(() => {
    if (
      compile?.stage === 'done' &&
      autoNamedRun.current !== compile.startedAt
    ) {
      autoNamedRun.current = compile.startedAt;
      setBinaryName(
        compiledBackendLabel(
          compile.ref,
          compile,
          (platform || 'win32') as ToolchainPlatform,
          compile.folder,
        ),
      );
      setBinaryFolder(compile.folder ?? '');
      setFolderError(null);
    }
  }, [compile, platform]);

  // The done screen's final button. It moves the install folder if a new one
  // was typed, saves a name typed here, drops the finished state in the main
  // process (so the next open starts on a blank overview, not this screen),
  // and simply closes the modal — it does not switch screens underneath.
  // Closing unmounts the modal, which resets every bit of view state on this
  // side too. A folder main refused keeps the screen open: the edit was
  // rejected, not silently dropped.
  const finishDone = useCallback(async () => {
    const typedFolder = binaryFolder.trim();
    if (typedFolder && typedFolder !== installedFolder) {
      let result: CompileFolderResult = {
        folder: installedFolder,
        renamed: false,
      };
      try {
        result = await window.electronAPI.compileSetFolder(typedFolder);
      } catch {
        // An unreachable main process means nothing moved: report it the same
        // way a refused name is reported.
      }
      if (!result.renamed) {
        setBinaryFolder(result.folder);
        setFolderError(result.error ?? 'That folder name could not be used.');
        return;
      }
      setBinaryFolder(result.folder);
    }
    const typed = binaryName.trim();
    if (typed && typed !== defaultBinaryName) {
      try {
        await window.electronAPI.compileSetName(typed);
      } catch {
        // A failed rename only means the generated name stays; finishing
        // is never held hostage by a label write.
      }
    }
    try {
      await window.electronAPI.compileReset();
    } catch {
      // Same for the run reset: worst case the next open replays this
      // screen once, and the modal's own state resets anyway — closing
      // the modal unmounts it, and that is the complete renderer-side
      // reset.
    }
    onClose();
  }, [binaryFolder, binaryName, defaultBinaryName, installedFolder, onClose]);

  const building = !!compile && ACTIVE_STAGES.includes(compile.stage);
  const buildFailed = !!compile && compile.stage === 'failed';
  const buildCancelled = !!compile && compile.stage === 'cancelled';

  // The dialog is draggable by its header — a long build can be parked
  // beside whatever else needs watching. The offset is measured from the
  // centered position and clamped so the dialog keeps an edge inside the
  // window; pointer capture keeps the drag alive even when the cursor
  // outruns the header.
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const onDragStart = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest('button')) return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const rect = dialog.getBoundingClientRect();
      dragRef.current = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: drag.x,
        originY: drag.y,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      };
      // Pointer capture keeps the drag alive when the cursor outruns the
      // header; environments without it (tests) just lose that courtesy.
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore
      }
    },
    [drag.x, drag.y],
  );
  const onDragMove = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const s = dragRef.current;
    if (!s || e.pointerId !== s.id) return;
    const margin = 8;
    // If the window is smaller than the dialog, the max collapses onto the
    // margin — Math.max below keeps the min/max order sane.
    const maxLeft = Math.max(margin, window.innerWidth - s.width - margin);
    const maxTop = Math.max(margin, window.innerHeight - s.height - margin);
    const left = Math.min(
      Math.max(s.left + e.clientX - s.startX, margin),
      maxLeft,
    );
    const top = Math.min(
      Math.max(s.top + e.clientY - s.startY, margin),
      maxTop,
    );
    setDrag({ x: s.originX + (left - s.left), y: s.originY + (top - s.top) });
  }, []);
  const onDragEnd = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.id === e.pointerId) dragRef.current = null;
  }, []);

  const toolById = (id: ToolProbe['id']) =>
    tools.find((tool) => tool.id === id);
  const vulkanRow = toolById('vulkan');
  const cudaRow = toolById('cuda');

  const buildCommand = `cmake ${cmakeBuildArgs(
    { buildDir: `<backends>/.source-build/build-${effectiveRef}` },
    (platform || 'win32') as ToolchainPlatform,
    8,
    toolOptions,
  ).join(' ')}`;

  // The overlay always renders through a portal into document.body.
  //
  // In place, it inherits its opener's neighborhood: the onboarding wizard
  // animates its pages and cards (transform), and any transformed ancestor
  // becomes the containing block for `position: fixed` — so an overlay opened
  // from a backend card sized itself to that card (a black box over the
  // button), and the dialog was clipped and stacked inside the column instead
  // of centered above the app. A portal has no such ancestors: the dim layer
  // covers the window, the dialog centers in it, and the header drag can move
  // it freely.
  return createPortal(
    <div
      className="cbm-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
      role="presentation"
    >
      <div
        className="cbm-dialog"
        ref={dialogRef}
        style={{ transform: `translate(${drag.x}px, ${drag.y}px)` }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cbm-title"
      >
        <div
          className="cbm-header"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragEnd}
        >
          <div className="cbm-header-icon">
            <Hammer size={20} />
          </div>
          <div className="cbm-header-heading">
            <h2 className="cbm-title" id="cbm-title">
              Compile llama.cpp from Source
            </h2>
            <span className="cbm-subtitle">
              Builds Synapse’s backend on this machine — for systems without
              prebuilt binaries
            </span>
          </div>
          <button
            type="button"
            className="cbm-close"
            onClick={requestClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <div className="cbm-body">
          {screen === 'overview' && (
            <>
              <h1 className="onb-professions-title onb-rise onb-delay-1">
                Build it for this machine
              </h1>
              <p className="onb-professions-text onb-rise onb-delay-2">
                Synapse downloads the llama.cpp source
                {pinned ? ` (${pinned})` : ''}, compiles the three programs it
                runs, and installs the result as a backend — removable and
                updatable like a downloaded one. Anything the build still needs
                — the build tools below, and a GPU toolkit only once you enable
                that backend — Synapse downloads itself, next to its other
                downloads.
              </p>

              <div className="onb-backend-cards onb-rise onb-delay-3">
                {probing && (
                  <div className="onb-professions-hint">
                    Checking this system…
                  </div>
                )}
                {!probing &&
                  // Only the always-needed core rows here: the GPU toolkits
                  // appear after their backend is enabled on the next
                  // screen, so nothing hints at downloading a gigabyte
                  // that the user never asked for.
                  tools
                    .filter(
                      (tool) => tool.id === 'cmake' || tool.id === 'compiler',
                    )
                    .map((tool) => (
                      <div
                        key={tool.id}
                        className={`onb-backend-card${
                          tool.found ? ' onb-backend-card--completed' : ''
                        }`}
                      >
                        <span className="onb-backend-card-icon">
                          {tool.found ? (
                            <Check size={20} strokeWidth={2.2} />
                          ) : (
                            <Download size={20} strokeWidth={2.2} />
                          )}
                        </span>
                        <div className="onb-backend-card-body">
                          <div className="onb-backend-card-title-row">
                            <span className="onb-backend-card-title">
                              {tool.name}
                            </span>
                            {tool.version ? (
                              <span className="cbm-tool-version">
                                {tool.version}
                              </span>
                            ) : null}
                            {!tool.found && sizeLabel(tool.installSizeMB) ? (
                              <span className="onb-download-badge">
                                {sizeLabel(tool.installSizeMB)}
                              </span>
                            ) : null}
                          </div>
                          <span className="onb-backend-card-sublabel">
                            {toolStatusText(tool)}
                          </span>
                        </div>
                      </div>
                    ))}
              </div>

              {!probing && willElevate && (
                <p className="onb-professions-note onb-rise onb-delay-3">
                  Only the C++ compiler asks for permission — it is the one
                  piece that installs with the operating system. Everything else
                  Synapse downloads privately, next to its other downloads.
                </p>
              )}
              {!probing && probeError && (
                <p className="onb-backend-error" role="alert">
                  <TriangleAlert size={14} strokeWidth={2.2} />
                  {probeError}
                  <button
                    type="button"
                    className="onb-backend-error-dismiss"
                    aria-label="Dismiss"
                    onClick={() => setProbeError(null)}
                  >
                    <X size={13} strokeWidth={2} />
                  </button>
                </p>
              )}

              {!probing && (
                <div className="cbm-footer onb-rise onb-delay-4">
                  <p className="onb-continue-reason">
                    Continue chooses which GPU backends to compile in.
                  </p>
                  <button
                    type="button"
                    className="onb-continue"
                    onClick={continueFromOverview}
                  >
                    Continue
                    <ArrowRight size={20} strokeWidth={2} />
                  </button>
                </div>
              )}
            </>
          )}

          {screen === 'options' &&
            (building ? (
              <>
                <h1 className="onb-professions-title onb-rise onb-delay-1">
                  Compiling llama.cpp <code>{compile?.ref}</code>
                </h1>
                <p className="onb-professions-text onb-rise onb-delay-2">
                  {STAGE_LABELS[compile?.stage ?? ''] ??
                    'The build is running.'}{' '}
                  Closing this window does not stop the build — reopen it from
                  the Developer menu to check on it.
                </p>
                <pre className="cbm-log" ref={logRef} onScroll={onLogScroll}>
                  {visibleLogs.map((entry) => (
                    <div
                      key={entry.seq}
                      className={
                        entry.stream === 'err' ? 'cbm-log-err' : undefined
                      }
                    >
                      {entry.line}
                    </div>
                  ))}
                </pre>
                <div className="cbm-footer">
                  <button
                    type="button"
                    className="onb-continue-reason cbm-cancel-link"
                    onClick={cancelBuild}
                  >
                    Cancel the compile
                  </button>
                </div>
              </>
            ) : (
              <>
                <h1 className="onb-professions-title onb-rise onb-delay-1">
                  Compile llama.cpp
                </h1>
                <p className="onb-professions-text onb-rise onb-delay-2">
                  Synapse builds exactly the programs it launches —{' '}
                  <code>llama-server</code>, <code>llama-fit-params</code> and{' '}
                  <code>llama-gguf-split</code> — and skips everything else,
                  which is most of the compile time. Expect ten minutes to an
                  hour depending on your machine.
                </p>

                {buildFailed && compile?.error && (
                  <p className="onb-backend-error" role="alert">
                    <TriangleAlert size={14} strokeWidth={2.2} />
                    {compile.error}
                  </p>
                )}
                {buildCancelled && (
                  <p className="onb-professions-note">
                    The previous compile was cancelled. Continue starts a new
                    one; the source download is kept.
                  </p>
                )}

                {platform === 'darwin' ? (
                  <p className="onb-professions-note onb-rise onb-delay-3">
                    Apple silicon gets its GPU acceleration (Metal) from the
                    system compiler — nothing to choose.
                  </p>
                ) : (
                  <div className="cbm-checks onb-rise onb-delay-3">
                    <label className="cbm-check" htmlFor="cbm-vulkan">
                      <input
                        id="cbm-vulkan"
                        type="checkbox"
                        checked={vulkan}
                        onChange={(e) => setVulkan(e.target.checked)}
                      />
                      <span>
                        <strong>Vulkan (GPU acceleration)</strong> — runs on
                        NVIDIA, AMD and Intel cards.{' '}
                        {vulkanRow?.found
                          ? 'The Vulkan SDK this build needs was found on your system and gets used as it is.'
                          : 'llama.cpp compiles this backend from the Vulkan SDK, not just the graphics driver — Synapse downloads the official SDK (about 1.2 GB) for it and unpacks it privately. Your graphics driver stays untouched.'}
                      </span>
                    </label>
                    <label className="cbm-check" htmlFor="cbm-cuda">
                      <input
                        id="cbm-cuda"
                        type="checkbox"
                        checked={cuda}
                        onChange={(e) => setCuda(e.target.checked)}
                      />
                      <span>
                        <strong>CUDA</strong> — NVIDIA’s own GPU backend.{' '}
                        {cudaRow?.found
                          ? 'The CUDA compiler (nvcc) was found and gets used as it is.'
                          : 'Synapse assembles NVIDIA’s compiler and libraries (about 500 MB) from NVIDIA’s own official archives — no installer, no administrator prompt, no driver update.'}{' '}
                        Vulkan performs close enough on NVIDIA cards that CUDA
                        is rarely worth the extra download.
                      </span>
                    </label>
                    {cuda &&
                      GPU_FLAG_CHOICES.map((choice) => (
                        <label
                          key={choice.id}
                          className="cbm-check cbm-check--sub"
                          htmlFor={`cbm-${choice.id}`}
                        >
                          <input
                            id={`cbm-${choice.id}`}
                            type="checkbox"
                            checked={
                              choice.id === 'cudaFaQuants'
                                ? cudaFaQuants
                                : cudaAllGpus
                            }
                            onChange={(e) =>
                              choice.id === 'cudaFaQuants'
                                ? setCudaFaQuants(e.target.checked)
                                : setCudaAllGpus(e.target.checked)
                            }
                          />
                          <span>
                            <strong>{choice.title}</strong> — {choice.text}
                          </span>
                        </label>
                      ))}
                  </div>
                )}

                {/* Source housekeeping is every platform's business — the
                    checkout and build tree live under the backend folder
                    whatever the GPU story is. */}
                <div className="cbm-checks onb-rise onb-delay-3">
                  <label className="cbm-check" htmlFor="cbm-keep-source">
                    <input
                      id="cbm-keep-source"
                      type="checkbox"
                      checked={keepSource}
                      onChange={(e) => setKeepSource(e.target.checked)}
                    />
                    <span>
                      <strong>Keep the source afterwards</strong> — by default
                      Synapse deletes the llama.cpp source and its build files
                      once the binaries are installed; together they grow to
                      gigabytes beside the backend itself. Keep them and a
                      recompile of this version is incremental — no re-download,
                      and only changed files rebuild.
                    </span>
                  </label>
                </div>

                <button
                  type="button"
                  className="cbm-disclose onb-rise onb-delay-3"
                  onClick={() => setShowAdvanced((v) => !v)}
                >
                  {showAdvanced ? '▾' : '▸'} Advanced: source version and the
                  exact commands
                </button>
                {showAdvanced && (
                  <div className="cbm-advanced">
                    <label className="cbm-field" htmlFor="cbm-ref">
                      <span>llama.cpp version (git tag or branch)</span>
                      <input
                        id="cbm-ref"
                        type="text"
                        value={ref}
                        placeholder={pinned}
                        onChange={(e) => setRef(e.target.value)}
                      />
                      <em>
                        Empty builds {pinned}, the version this Synapse is built
                        against. Anything newer is on you — the backend picker
                        will say so.
                      </em>
                    </label>

                    <div className="cbm-flags">
                      <div className="cbm-flags-head">
                        <span>CMake configure command</span>
                        <button
                          type="button"
                          className="cbm-flags-edit"
                          onClick={() => {
                            if (editingFlags) {
                              setEditingFlags(false);
                              setFlagsText('');
                              setFlagError(null);
                            } else {
                              setFlagsText(defaultFlagText);
                              setEditingFlags(true);
                            }
                          }}
                        >
                          {editingFlags ? 'Reset to defaults' : 'Edit options'}
                        </button>
                      </div>
                      <div className="cbm-command">
                        {preview ?? previewError ?? 'Checking the command…'}
                      </div>
                      {editingFlags && (
                        <>
                          <textarea
                            className="cbm-flags-text"
                            value={flagsText}
                            rows={5}
                            spellCheck={false}
                            aria-label="CMake -D options"
                            onChange={(e) => setFlagsText(e.target.value)}
                          />
                          <em className="cbm-flags-hint">
                            The options only — the folders and the build
                            generator are chosen by Synapse. Empty restores the
                            defaults.
                          </em>
                        </>
                      )}
                      {flagError && (
                        <p className="onb-backend-error" role="alert">
                          <TriangleAlert size={14} strokeWidth={2.2} />
                          {flagError}
                        </p>
                      )}
                    </div>

                    <div className="cbm-command">{buildCommand}</div>
                  </div>
                )}

                {(logs.length > 0 || buildFailed) && (
                  <pre
                    className="cbm-log cbm-log--tail"
                    ref={logRef}
                    onScroll={onLogScroll}
                  >
                    {visibleLogs.map((entry) => (
                      <div
                        key={entry.seq}
                        className={
                          entry.stream === 'err' ? 'cbm-log-err' : undefined
                        }
                      >
                        {entry.line}
                      </div>
                    ))}
                  </pre>
                )}

                <div className="cbm-footer onb-rise onb-delay-4">
                  {missing.length > 0 && !buildFailed && !buildCancelled && (
                    <p className="onb-continue-reason">
                      Continue first installs{' '}
                      {missing.map((tool) => tool.name).join(', ')}
                      {missingMB > 0
                        ? ` (about ${sizeLabel(missingMB)} of downloads)`
                        : ''}
                      , then compiles.
                    </p>
                  )}
                  <button
                    type="button"
                    className="onb-continue"
                    onClick={continueFromOptions}
                  >
                    {buildFailed || buildCancelled
                      ? 'Compile again'
                      : 'Compile'}
                    <Hammer size={18} strokeWidth={2} />
                  </button>
                </div>
              </>
            ))}

          {screen === 'tools' && (
            <>
              <h1 className="onb-professions-title onb-rise onb-delay-1">
                Installing the build tools
              </h1>
              <p className="onb-professions-text onb-rise onb-delay-2">
                One at a time. If your system shows a password or permission
                prompt, it belongs to the compiler’s installer — keep this
                window open through it. When everything is in place the compile
                starts by itself.
              </p>

              <div className="onb-backend-cards onb-rise onb-delay-3">
                {tools
                  .filter(
                    (tool) =>
                      requiredTools.includes(tool) &&
                      (!tool.found || rowStates[tool.id]),
                  )
                  .map((tool) => {
                    const state = rowStates[tool.id] ?? {};
                    const pct =
                      state.totalBytes && state.downloadedBytes
                        ? Math.min(
                            100,
                            Math.round(
                              (state.downloadedBytes / state.totalBytes) * 100,
                            ),
                          )
                        : null;
                    return (
                      <div
                        key={tool.id}
                        className={`onb-backend-card cbm-install-card${
                          state.phase === 'done'
                            ? ' onb-backend-card--completed'
                            : ''
                        }`}
                      >
                        <span className="onb-backend-card-icon cbm-install-icon">
                          <ToolPhaseIcon phase={state.phase} />
                        </span>
                        <div className="onb-backend-card-body">
                          <div className="onb-backend-card-title-row">
                            <span className="onb-backend-card-title">
                              {tool.name}
                            </span>
                            {pct !== null && state.phase === 'downloading' && (
                              <span className="onb-download-badge">{pct}%</span>
                            )}
                            {state.phase === 'done' && (
                              <span className="onb-download-badge">done</span>
                            )}
                            {state.error && (
                              <button
                                type="button"
                                className="cbm-install-retry"
                                aria-label="Try again"
                                title="Try again"
                                disabled={installing}
                                onClick={() => retryTool(tool.id)}
                              >
                                <RefreshCw size={13} strokeWidth={2.25} />
                              </button>
                            )}
                          </div>
                          {state.totalBytes ? (
                            <div className="onb-download-bar">
                              <div
                                className={`onb-download-fill${
                                  state.error
                                    ? ' onb-download-fill--failed'
                                    : ''
                                }`}
                                style={{ width: `${pct ?? 0}%` }}
                              />
                            </div>
                          ) : null}
                          {state.message && !state.error && (
                            <span className="onb-backend-card-sublabel">
                              {state.message}
                            </span>
                          )}
                          {state.error && (
                            <p className="onb-backend-error" role="alert">
                              <TriangleAlert size={14} strokeWidth={2.2} />
                              {state.error}
                              {tool.fallbackCommand ? (
                                <span className="cbm-fallback">
                                  Or run it yourself:{' '}
                                  <code>{tool.fallbackCommand}</code>
                                </span>
                              ) : null}
                            </p>
                          )}
                        </div>
                      </div>
                    );
                  })}
              </div>

              {!installing && (
                <div className="cbm-footer">
                  <button
                    type="button"
                    className="onb-continue"
                    onClick={finishTools}
                  >
                    Install{missing.length === 0 ? ' again' : ''} &amp; compile
                    <ArrowRight size={20} strokeWidth={2} />
                  </button>
                  {/* Builds from past compiles are not listed here — they live
                      with the other backends, where they can be renamed or
                      removed. This is the screen a returning user reads as
                      "manage the toolchain", so the way out is here. */}
                  <button
                    type="button"
                    className="onb-continue-reason cbm-cancel-link"
                    onClick={onOpenSettings}
                  >
                    Rename or remove a compiled build under Settings ▸ Backend
                  </button>
                </div>
              )}
            </>
          )}

          {screen === 'done' && (
            <>
              <h1 className="onb-professions-title onb-rise onb-delay-1">
                Compiled and installed
              </h1>
              <p className="onb-professions-text onb-rise onb-delay-2">
                It joins the backends Synapse can run, under the name below —
                the GPU backends built into it are part of the name, so it
                stands apart from the downloaded builds in the picker. Both
                boxes are editable: the name is what the picker shows, the
                folder is where the binaries sit. Either can be changed later
                under Settings ▸ Backend.
              </p>

              <label
                className="cbm-field cbm-field--done onb-rise onb-delay-2"
                htmlFor="cbm-binary-name"
              >
                <span>Binary name</span>
                <input
                  id="cbm-binary-name"
                  type="text"
                  value={binaryName}
                  onChange={(e) => setBinaryName(e.target.value)}
                />
                <em>
                  Built from llama.cpp <code>{compile?.ref}</code>. Clearing the
                  box keeps this generated name.
                </em>
              </label>

              <label
                className="cbm-field cbm-field--folder onb-rise onb-delay-2"
                htmlFor="cbm-binary-folder"
              >
                <span>Install folder</span>
                <input
                  id="cbm-binary-folder"
                  type="text"
                  value={binaryFolder}
                  onChange={(e) => {
                    setBinaryFolder(e.target.value);
                    setFolderError(null);
                  }}
                  spellCheck={false}
                />
                <em>
                  Inside the backend folder, and one per compiled build —
                  recompiling this ref later installs beside it, never over it.
                  Synapse keeps the <code>source-</code> prefix, which is what
                  marks the folder as one it built here.
                </em>
              </label>

              {folderError && (
                <p className="onb-backend-error" role="alert">
                  <TriangleAlert size={14} strokeWidth={2.2} />
                  {folderError}
                </p>
              )}

              <div className="cbm-footer onb-rise onb-delay-3">
                <button
                  type="button"
                  className="onb-continue"
                  onClick={finishDone}
                >
                  Finish
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
