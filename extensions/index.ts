import { installSelectionCopy, selectableRow, selectionMetadataActive } from "./selection-ranges.js";
import { isNativeImageRow } from "./ansi-style.js";
import { cardMargin, cardBackground, frameNativeRows, nativeFrameWidth } from "./full-frame.js";
import {
  themedInlineContext,
  withNativeEmphasis,
  type InlineStyleContext,
  type InlineToken,
} from "./markdown-emphasis.js";
import { gapRowsAfterBlock, renderSpacedList } from "./markdown-spacing.js";
import { editDiffLayout } from "./edit-diff.js";
import { ThoughtPresentation } from "./thought-presentation.js";
import { isThirdPartyTool, renderToolProjection, THIRD_PARTY_TOOL, toolLabel, type ToolProjection } from "./tool-presentation.js";
import { NestedTools, NESTED_SNAPSHOT_ENTRY } from "./nested-tools.js";
import {
  AssistantMessageComponent,
  CustomEditor,
  CustomMessageComponent,
  CompactionSummaryMessageComponent,
  InteractiveMode,
  ToolExecutionComponent,
  UserMessageComponent,
  createBashTool,
  createBashToolDefinition,
  createEditTool,
  createEditToolDefinition,
  createFindTool,
  createFindToolDefinition,
  createGrepTool,
  createGrepToolDefinition,
  createLsTool,
  createLsToolDefinition,
  createReadTool,
  createReadToolDefinition,
  createWriteTool,
  createWriteToolDefinition,
  copyToClipboard,
  getAgentDir,
  getMarkdownTheme,
  getLanguageFromPath,
  highlightCode,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  stripTerminalSequences,
  sliceByColumn,
  truncateToWidth,
  TuiAltScreen,
  type TuiMouseEvent,
  visibleWidth,
  wrapTextWithAnsi,
  getOsc8LinkAtColumn,
} from "@earendil-works/pi-tui";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import { join } from "node:path";
import {
  ActivityTimeline,
  assistantMessageKey,
  assistantTerminalState,
  thinkingText,
  visibleAssistantText,
  type ActivityGroup,
  type ActivityMember,
  type ActivitySeverity,
} from "./activity-timeline.js";

type PrettyTuiMode = "full" | "compact" | "clean";
const CLEAN_TOOL_ACTIVITY_MIN_MS = 1000;
const TRANSIENT_UI_STATUS_MS = 10_000;
const RESPONSE_FOOTER_ENTRY_TYPE = "pretty-tui-response-footer";

type PrettyTuiConfig = {
  enabled?: boolean;
  mode?: PrettyTuiMode;
  cardBackground?: boolean;
  messageCopy?: boolean;
  codeBlockCopy?: boolean;
  /** Exclude plugin decoration from fullscreen selections. Opt-in. */
  selectionCopy?: boolean;
  /** "native" keeps Pi's flags-only strong and emphasis. Read when the extension loads. */
  markdownEmphasis?: "themed" | "native";
  /** Legacy location used by the first mode implementation. */
  bash?: {
    mode?: "full" | "compact";
  };
};

const loadConfig = (path: string, forSave = false): PrettyTuiConfig => {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    throw new Error(`Expected a JSON object in ${path}`);
  } catch (error) {
    // Startup can use defaults, but never replace unreadable settings on save.
    if (forSave && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {};
  }
};

/** Stable text affixes around opaque IDs, without fuzzy similarity chaining. */
const errorAffixKey = (text: string): string => {
  const parts: (string | ["hex" | "uuid"])[] = [];
  let cursor = 0;
  // Whole tokens only: keep semantic identifiers such as msg_<hex> and
  // rs_<hex>, short codes, ordinary words, and numeric quantities exact.
  const opaqueId = /(?<![\w-])(?:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|[\da-f]{16,128})(?![\w-])/giu;
  for (const match of text.matchAll(opaqueId)) {
    const kind = match[0].includes("-") ? "uuid" : "hex";
    if (kind === "hex" && !/[a-f]/iu.test(match[0])) continue;
    parts.push(text.slice(cursor, match.index), [kind]);
    cursor = match.index + match[0].length;
  }
  parts.push(text.slice(cursor));
  // Typed slots cannot collide with a literal placeholder in an error.
  return JSON.stringify(parts);
};

/** Polished user messages, tool calls, and list rendering for Pi's TUI. */
export default function prettyTui(pi: ExtensionAPI) {
  const cwd = process.cwd();
  const configPath = join(getAgentDir(), "pretty-tui.json");
  let config = loadConfig(configPath);
  const activeForSession = config.enabled !== false;
  const fillCards = config.cardBackground !== false;
  const messageCopyEnabled = config.messageCopy !== false;
  const codeBlockCopyEnabled = config.codeBlockCopy !== false;
  const configuredMode = config.mode ?? config.bash?.mode;
  let renderMode: PrettyTuiMode = configuredMode === "full" || configuredMode === "compact" || configuredMode === "clean"
    ? configuredMode
    : "clean";
  let cleanToolsExpanded = false;
  // Full starts with thoughts open; an intentional Ctrl+T overrides that
  // default for this runtime, independently of compact's initial setting.
  let fullThinkingHidden = false;
  let compactThinkingHidden = true;
  let cleanContextCompacted = false;
  let fullscreenTui = false;
  const mouseClickHitTests = new WeakMap<object, (event: any) => boolean>();
  let currentTui: any;
  let currentPromptEditor: any;
  let errorChatContainer: any;
  const runtimeErrorDescriptors = new WeakMap<object, { source: string; title: string; content: string }>();
  const expandedErrorRuns = new WeakSet<object>();
  const errorDisclosureRows = new WeakMap<object, { start: number; end: number }>();
  const errorDisclosureHit = (component: object, event: any) => {
    const rows = errorDisclosureRows.get(component);
    return renderMode !== "full" && Boolean(rows && event.y >= rows.start && event.y < rows.end);
  };
  const handleErrorDisclosureMouse = (component: object, event: any) => {
    if (event.button !== "left" || !errorDisclosureHit(component, event)) return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type !== "click") return undefined;
    if (expandedErrorRuns.has(component)) expandedErrorRuns.delete(component);
    else expandedErrorRuns.add(component);
    currentTui?.requestRender?.();
    return { handled: true };
  };
  const errorDescriptor = (component: any) => {
    const runtime = runtimeErrorDescriptors.get(component);
    if (runtime) return runtime;
    if (!(component instanceof AssistantMessageComponent)) return undefined;
    const message = (component as any).lastMessage;
    if (message?.stopReason !== "error" || (message.content ?? []).some((item: any) =>
      item.type === "toolCall" || item.type === "thinking" || item.type === "text" && item.text?.length)) return undefined;
    return { source: "assistant:error", title: "Error", content: String(message.errorMessage ?? "") };
  };
  const errorRun = (component: any) => {
    const children: any[] = errorChatContainer?.children ?? [];
    const index = children.indexOf(component);
    const descriptor = errorDescriptor(component);
    const key = descriptor && errorAffixKey(descriptor.content);
    const same = (other: any) => {
      const value = errorDescriptor(other);
      return descriptor && value && value.source === descriptor.source &&
        value.title === descriptor.title && errorAffixKey(value.content) === key;
    };
    if (index < 0 || !descriptor) return { hidden: false, count: 1, compact: false };
    // Only the visible run head needs a count; hidden retries must not rescan
    // the whole suffix and repeatedly fingerprint every later error.
    const hidden = index > 0 && Boolean(same(children[index - 1]));
    let count = 1;
    if (!hidden) {
      while (index + count < children.length && same(children[index + count])) count++;
    }
    return { hidden, count,
      compact: index > 0 && Boolean(errorDescriptor(children[index - 1])) };
  };
  const runningColor = (theme: any, text: string): string =>
    typeof currentPromptEditor?.borderColor === "function"
      ? currentPromptEditor.borderColor(text)
      : theme.fg("border", text);
  let currentExtensionUi: any;
  let changingAllToolsExpansion = false;
  const latestActivityWidgetKey = "pretty-tui-latest-activity";
  type LatestActivityStatus = {
    title: string;
    detail?: string;
    severity?: TransientStatusSeverity;
  };
  // The editor-adjacent flash reports Pi UI state ("status") and pretty-tui's
  // own UI outcomes, so it has its own severities. Activity members only ever
  // carry info, warning, or error.
  type TransientStatusSeverity = "status" | "success" | "error";
  let latestActivityStatus: LatestActivityStatus | undefined;
  let latestActivityWidgetInstalled = false;
  let latestActivityStatusTimer: ReturnType<typeof setTimeout> | undefined;
  let latestActivityStatusGeneration = 0;
  const renderLatestActivityStatus = (status: LatestActivityStatus, width: number, theme: any): string => {
    const severity = status.severity ?? "status";
    const icon = severity === "error" ? "✕ " : severity === "success" ? "✓ " : "";
    const color = severity === "error"
      ? "error"
      : severity === "success"
        ? "success"
        : "dim";
    const detail = status.detail?.trim() ? ` — ${status.detail.trim()}` : "";
    return truncateToWidth(` ${theme.fg(color, `${icon}${status.title}`)}${theme.fg("dim", detail)}`, Math.max(1, width), "…");
  };
  const refreshLatestActivityWidget = () => {
    if (!currentExtensionUi?.setWidget) return;
    if (!latestActivityStatus) {
      if (latestActivityWidgetInstalled) {
        currentExtensionUi.setWidget(latestActivityWidgetKey, undefined);
        latestActivityWidgetInstalled = false;
      }
      return;
    }
    if (latestActivityWidgetInstalled) {
      currentTui?.requestRender?.();
      return;
    }
    currentExtensionUi.setWidget(
      latestActivityWidgetKey,
      (_tui: any, theme: any) => ({
        render: (width: number) => latestActivityStatus
          ? [renderLatestActivityStatus(latestActivityStatus, width, theme)]
          : [],
        invalidate() {},
      }),
      { placement: "aboveEditor" },
    );
    latestActivityWidgetInstalled = true;
  };
  const clearLatestActivityStatus = () => {
    latestActivityStatusGeneration++;
    if (latestActivityStatusTimer) clearTimeout(latestActivityStatusTimer);
    latestActivityStatusTimer = undefined;
    latestActivityStatus = undefined;
    if (latestActivityWidgetInstalled) {
      currentExtensionUi?.setWidget?.(latestActivityWidgetKey, undefined);
      latestActivityWidgetInstalled = false;
    }
  };
  const setLatestActivityStatus = (status: LatestActivityStatus) => {
    const generation = ++latestActivityStatusGeneration;
    if (latestActivityStatusTimer) clearTimeout(latestActivityStatusTimer);
    latestActivityStatus = status;
    refreshLatestActivityWidget();
    latestActivityStatusTimer = setTimeout(() => {
      if (generation !== latestActivityStatusGeneration) return;
      clearLatestActivityStatus();
      currentTui?.requestRender?.();
    }, TRANSIENT_UI_STATUS_MS);
  };
  const copyTranscriptText = (text: string) => {
    // Code-block copy must preserve leading/trailing whitespace and indentation.
    // Answers are normalized separately by assistantAnswerText().
    if (!text.trim()) return;
    const copyText = text;
    if (typeof currentTui?.copyTextToClipboard === "function") {
      // Fullscreen uses Pi's native clipboard path and native flash feedback.
      void Promise.resolve(currentTui.copyTextToClipboard(copyText)).catch(() => {
        currentTui?.flash?.("Copy failed");
      });
      return;
    }
    void copyToClipboard(copyText)
      .then(() => setLatestActivityStatus({ title: "Copied!", severity: "success" }))
      .catch(() => setLatestActivityStatus({ title: "Copy failed", severity: "error" }));
  };
  type ResponseFooterData = {
    answerEntryId?: string;
    durationMs: number;
    outcome: "completed" | "stopped";
  };
  const responseAnswerTexts = new Map<string, string>();
  let responseRunStartedAt: number | undefined;
  const RUNNING_DOT_INTERVAL_MS = 800;
  let workingElapsedTimer: ReturnType<typeof setInterval> | undefined;
  const stopWorkingElapsedTimer = () => {
    if (workingElapsedTimer) clearInterval(workingElapsedTimer);
    workingElapsedTimer = undefined;
  };
  const startWorkingElapsedTimer = () => {
    if (workingElapsedTimer) return;
    // Share one redraw clock between the elapsed label and Running-dot pulse.
    workingElapsedTimer = setInterval(() => currentTui?.requestRender?.(), RUNNING_DOT_INTERVAL_MS);
    workingElapsedTimer.unref?.();
  };
  let responseHasAssistantMessage = false;
  const assistantAnswerText = (message: any): string => {
    if (typeof message?.content === "string") return message.content.trim();
    if (!Array.isArray(message?.content)) return "";
    return message.content
      .filter((item: any) => item?.type === "text" && typeof item.text === "string" && item.text.trim())
      .map((item: any) => item.text.trim())
      .join("\n\n")
      .trim();
  };
  const formatResponseDuration = (durationMs: number): string => {
    const totalSeconds = Math.floor(Math.max(0, durationMs) / 1000);
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const totalMinutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  };
  const activityTimeline = new ActivityTimeline();
  const nestedTools = new NestedTools();
  const refreshNestedTools = (id: string) => {
    const owner = toolComponents.get(nestedTools.root(id));
    owner?.updateDisplay?.();
    owner?.ui?.requestRender?.();
    currentTui?.requestRender?.();
  };
  const revealedActivityGroups = new Set<string>();
  // A local collapse must still work when Ctrl+O has expanded every group.
  const collapsedActivityGroups = new Set<string>();
  const expandedThinkingMembers = new Set<string>();
  const thinkingComponents = new Map<string, any>();
  const activityFallbackThemes = new Map<string, any>();
  const activityUpdateComponents = new Map<string, Component>();
  const activityUpdateMarkdownComponents = new Map<string, {
    content: string;
    theme: any;
    component: Markdown;
  }>();
  let activityUpdateSequence = 0;
  const pendingProviderNotices = new Map<string, {
    mode: any; title: string; content: string; toolCallIds: string[];
  }>();
  // Assigned by the interactive-mode patch below; tool events carry no `this`.
  let flushDeferredProviderNotices: ((toolCallId?: string) => void) | undefined;
  const isProviderNotice = (key: string | undefined): boolean =>
    /^(?:runtime:)?(?:cache-miss|reasoning-drop):/.test(key ?? "");
  const assistantBoundaryKeys = new Set<string>();
  const cleanCompactToolCallIds = new Set<string>();
  const cleanGroupToolCallIds = new Map<string, string[]>();
  const cleanToolCallGroupOwners = new Map<string, string>();
  const toolComponents = new Map<string, any>();
  const cleanToolThemes = new Map<string, any>();
  const cleanToolNames = new Map<string, string>();
  let renderCleanGroupSummary = (_lastToolCallId: string, _width: number): string[] => [];

  // Markdown enhancements are active only while pi-pretty-tui renders the main
  // conversation transcript. Plugin overlays also use Pi's Markdown class, so
  // a global always-on prototype patch would leak transcript styling into them.
  let transcriptMarkdownDepth = 0;
  const withTranscriptMarkdown = <T>(callback: () => T): T => {
    transcriptMarkdownDepth++;
    try {
      return callback();
    } finally {
      transcriptMarkdownDepth--;
    }
  };
  const transcriptMarkdownActive = () => transcriptMarkdownDepth > 0;
  // Assistant answers only. The transcript scope also covers user messages,
  // thinking and activity updates, which keep Pi's strong and emphasis styling.
  const assistantBodyMarkdown = new WeakSet<object>();
  const markAssistantBodyMarkdown = (component: any) => {
    // Pi adds answer text directly; a thought block is wrapped in a MouseRegion.
    // A component built before this runtime is covered too: the rendered-mode
    // symbols are per runtime, so its first render here re-runs updateContent.
    for (const child of component.contentContainer?.children ?? []) {
      if (child instanceof Markdown && !(child as any).defaultTextStyle) assistantBodyMarkdown.add(child);
    }
  };

  const setCleanGroupMembers = (lastToolCallId: string, toolCallIds: string[]) => {
    cleanGroupToolCallIds.set(lastToolCallId, toolCallIds);
    for (const toolCallId of toolCallIds) cleanToolCallGroupOwners.set(toolCallId, lastToolCallId);
  };

  const isCleanGroupRevealed = (toolCallId: string): boolean => {
    if (cleanCompactToolCallIds.has(toolCallId)) return true;
    const activityGroup = activityTimeline.groupForTool(toolCallId);
    if (activityGroup && activityGroupRevealed(activityGroup)) return true;
    const legacyOwner = cleanToolCallGroupOwners.get(toolCallId);
    const legacyIds = legacyOwner ? cleanGroupToolCallIds.get(legacyOwner) : undefined;
    return legacyIds?.some((id) => cleanCompactToolCallIds.has(id)) ?? false;
  };

  const cleanThemeForToolCall = (toolCallId: string): any => {
    const directTheme = cleanToolThemes.get(toolCallId);
    if (directTheme) return directTheme;
    const activityGroup = activityTimeline.groupForTool(toolCallId);
    // Prefer a real tool renderer theme over the Markdown-derived fallback.
    // A group that starts with Thought installs the fallback first; returning
    // it here made later third-party success dots use the heading color.
    if (activityGroup) {
      for (const id of activityGroup.toolCallIds) {
        const activityTheme = cleanToolThemes.get(id);
        if (activityTheme) {
          activityFallbackThemes.set(activityGroup.id, activityTheme);
          return activityTheme;
        }
      }
    }
    const cachedActivityTheme = activityGroup
      ? activityFallbackThemes.get(activityGroup.id)
      : undefined;
    if (cachedActivityTheme) return cachedActivityTheme;
    const legacyOwner = cleanToolCallGroupOwners.get(toolCallId);
    const legacyIds = legacyOwner ? cleanGroupToolCallIds.get(legacyOwner) : undefined;
    return legacyIds?.map((id) => cleanToolThemes.get(id)).find(Boolean);
  };

  const activityGroupOwner = (group: ActivityGroup): string | undefined => {
    for (let index = group.toolCallIds.length - 1; index >= 0; index--) {
      const toolCallId = group.toolCallIds[index];
      if (settledSummaries.has(toolCallId)) return toolCallId;
    }
    if (cleanRun.activeToolCallId && group.toolCallIds.includes(cleanRun.activeToolCallId)) {
      return cleanRun.activeToolCallId;
    }
    if (cleanRun.lastCompletedToolCallId && group.toolCallIds.includes(cleanRun.lastCompletedToolCallId)) {
      return cleanRun.lastCompletedToolCallId;
    }
    return group.toolCallIds[group.toolCallIds.length - 1];
  };

  let fallbackActivityTheme: any;
  const defaultActivityTheme = () => {
    if (currentExtensionUi?.theme?.fg) return currentExtensionUi.theme;
    const markdownTheme = getMarkdownTheme();
    return fallbackActivityTheme ??= {
      fg: (color: string, text: string) => {
        if (color === "accent") return markdownTheme.listBullet(text);
        if (color === "mdHeading") return markdownTheme.heading(text);
        // Session UI normally supplies Pi's active Theme above. Keep portable
        // semantic fallbacks for early startup and isolated renderer tests.
        if (color === "warning") return `\x1b[33m${text}\x1b[39m`;
        if (color === "error") return `\x1b[31m${text}\x1b[39m`;
        if (color === "success") return `\x1b[32m${text}\x1b[39m`;
        if (color === "syntaxComment") return markdownTheme.codeBlock(text);
        if (color === "thinkingLow" || color === "mdLink") return markdownTheme.link(text);
        if (color === "dim" || color === "muted" || color === "thinkingText") {
          return markdownTheme.quote(text);
        }
        return text;
      },
      bold: markdownTheme.bold,
      italic: markdownTheme.italic,
    };
  };

  const activityGroupTheme = (group: ActivityGroup): any => {
    // A Thought can render before its tools are constructed and install a
    // Markdown fallback. Always promote a real tool theme once available so
    // light mode receives explicit, high-contrast text colors.
    for (const toolCallId of group.toolCallIds) {
      const toolTheme = cleanToolThemes.get(toolCallId);
      if (toolTheme) {
        activityFallbackThemes.set(group.id, toolTheme);
        return toolTheme;
      }
    }
    const cached = activityFallbackThemes.get(group.id);
    if (cached) return cached;
    const fallback = defaultActivityTheme();
    activityFallbackThemes.set(group.id, fallback);
    return fallback;
  };

  const activityGroupRevealed = (group: ActivityGroup): boolean =>
    !collapsedActivityGroups.has(group.id) &&
    (cleanToolsExpanded || revealedActivityGroups.has(group.id));

  // A group is revealable once it owns anything renderable beneath its parent
  // row. Thinking counts on its own: a tool-free turn still gets a parent row
  // with its Thought as the child member.
  const activityGroupCollapsible = (group: ActivityGroup): boolean =>
    activityTimeline.hasWork(group);

  const activityMemberPosition = (group: ActivityGroup, member: ActivityMember) => ({
    first: group.members[0]?.id === member.id,
    last: group.members[group.members.length - 1]?.id === member.id,
  });

  const collapseLabel = "[↑ Collapse]";
  const collapsePrefix = "  └─ ";
  const renderActivityCollapse = (group: ActivityGroup, width: number): string => {
    const theme = activityGroupTheme(group);
    return truncateToWidth(
      theme.fg("dim", collapsePrefix) + theme.fg("mdLink", collapseLabel),
      Math.max(1, width),
      "",
    );
  };
  const withActivityCollapse = (
    group: ActivityGroup,
    member: ActivityMember,
    width: number,
    lines: string[],
  ): string[] => activityMemberPosition(group, member).last && activityGroupRevealed(group)
    ? [...lines, renderActivityCollapse(group, width)]
    : lines;
  const activityCollapseClicked = (
    group: ActivityGroup,
    member: ActivityMember,
    event: any,
    row: number,
  ): boolean => activityGroupRevealed(group) &&
    activityMemberPosition(group, member).last &&
    event.type === "click" && event.button === "left" && event.y === row &&
    event.x >= visibleWidth(collapsePrefix) &&
    event.x < Math.min(event.width, visibleWidth(collapsePrefix + collapseLabel));

  const refreshActivityGroup = (group: ActivityGroup): void => {
    for (const child of group.members) {
      if (child.kind === "tool" && child.toolCallId) {
        toolComponents.get(child.toolCallId)?.updateDisplay?.();
      } else if (child.kind === "thinking" && child.messageKey) {
        thinkingComponents.get(child.messageKey)?.invalidate?.();
      } else if (child.kind === "update") {
        activityUpdateComponents.get(child.id)?.invalidate?.();
      }
    }
  };
  const requestActivityRender = (group?: ActivityGroup): void => {
    if (group) refreshActivityGroup(group);
    currentTui?.requestRender?.();
  };
  const revealActivityGroup = (group: ActivityGroup, ui?: any): void => {
    collapsedActivityGroups.delete(group.id);
    revealedActivityGroups.add(group.id);
    for (const toolCallId of group.toolCallIds) cleanCompactToolCallIds.add(toolCallId);
    refreshActivityGroup(group);
    (ui ?? currentTui)?.requestRender?.();
  };
  const collapseActivityGroup = (group: ActivityGroup, ui?: any): void => {
    revealedActivityGroups.delete(group.id);
    if (cleanToolsExpanded) collapsedActivityGroups.add(group.id);
    else collapsedActivityGroups.delete(group.id);
    for (const toolCallId of group.toolCallIds) {
      cleanCompactToolCallIds.delete(toolCallId);
      const component = toolComponents.get(toolCallId);
      if (component?.expanded) component.setExpanded(false);
    }
    for (const child of group.members) expandedThinkingMembers.delete(child.id);
    refreshActivityGroup(group);
    (ui ?? currentTui)?.requestRender?.();
  };

  const activityTreeStyle = (
    group: ActivityGroup,
    member: ActivityMember,
    width: number,
    memberTheme?: any,
  ) => {
    const { last } = activityMemberPosition(group, member);
    // While expanded, the collapse action is the final sibling in the tree.
    const hasFollowingCollapse = last && activityGroupRevealed(group);
    const rawPrefix = last && !hasFollowingCollapse ? "  └─ " : "  ├─ ";
    const rawContinuation = last && !hasFollowingCollapse ? "     " : "  │  ";
    const prefixWidth = visibleWidth(rawPrefix);
    if (width <= prefixWidth) {
      return { prefix: "", continuation: "", childWidth: Math.max(1, width), prefixWidth: 0 };
    }
    const resolvedTheme = memberTheme ?? activityGroupTheme(group);
    return {
      prefix: resolvedTheme ? resolvedTheme.fg("dim", rawPrefix) : rawPrefix,
      continuation: resolvedTheme ? resolvedTheme.fg("dim", rawContinuation) : rawContinuation,
      childWidth: Math.max(1, width - prefixWidth),
      prefixWidth,
    };
  };

  const humanizeCustomType = (value: string): string =>
    value
      .split(/[-_\s]+/u)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ") || "Update";

  const renderActivityUpdateMarkdown = (
    member: ActivityMember,
    width: number,
    theme: any,
  ): readonly string[] => {
    const content = member.updateContent ?? "";
    if (!content) return [];
    let cached = activityUpdateMarkdownComponents.get(member.id);
    if (!cached || cached.content !== content || cached.theme !== theme) {
      cached = {
        content,
        theme,
        component: new Markdown(
          content,
          0,
          0,
          getMarkdownTheme(),
          { color: (text: string) => theme.fg("muted", text) },
        ),
      };
      activityUpdateMarkdownComponents.set(member.id, cached);
    }
    const lines = withTranscriptMarkdown(() => cached.component.render(Math.max(1, width)));
    let end = lines.length;
    while (end > 0 && stripTerminalSequences(lines[end - 1]).trim() === "") end--;
    return end === lines.length ? lines : lines.slice(0, end);
  };

  const activityUpdateStyle = (member: ActivityMember, theme: any) => {
    const severity = member.updateSeverity ?? "info";
    const styles: Record<ActivitySeverity, { icon: string; color: string }> = {
      info: { icon: "◇", color: "accent" },
      warning: { icon: "⚠", color: "warning" },
      error: { icon: "✕", color: "error" },
    };
    const style = styles[severity];
    return {
      severity,
      icon: theme.fg(style.color, `${style.icon} `),
      title: (text: string) => theme.fg(style.color, theme.bold(text)),
    };
  };

  const renderActivityUpdate = (
    group: ActivityGroup,
    member: ActivityMember,
    width: number,
    theme = activityGroupTheme(group),
  ): string[] => {
    if (renderMode !== "clean" || !activityGroupRevealed(group)) return [];
    const { prefix, continuation, childWidth } = activityTreeStyle(group, member, width, theme);
    const style = activityUpdateStyle(member, theme);
    const title = member.updateTitle ?? "Update";
    const lines = isProviderNotice(member.updateKey)
      ? wrapTextWithAnsi(style.icon + style.title(title), childWidth)
      : [style.icon + style.title(truncateToWidth(title, Math.max(1, childWidth - 2), "…"))];
    if (member.updateContent) {
      const detailWidth = Math.max(1, childWidth - visibleWidth("  │ "));
      const detailLines = renderActivityUpdateMarkdown(member, detailWidth, theme);
      lines.push(...detailLines.map((line, index) =>
        theme.fg("dim", index === detailLines.length - 1 ? "  └ " : "  │ ") + line
      ));
    }
    const decorated = lines.map((line, index) =>
      truncateToWidth((index === 0 ? prefix : continuation) + line, Math.max(1, width), "")
    );
    const position = activityMemberPosition(group, member);
    return withActivityCollapse(
      group, member, width,
      position.first ? ["", ...renderActivityGroupSummary(group, width), ...decorated] : decorated,
    );
  };

  const renderStandaloneAlert = (member: ActivityMember, width: number, component?: any): string[] => {
    const run = component && renderMode !== "full" ? errorRun(component) : { hidden: false, count: 1, compact: false };
    if (component) errorDisclosureRows.delete(component);
    if (run.hidden) return [];
    const theme = defaultActivityTheme();
    const style = activityUpdateStyle(member, theme);
    const original = component ? errorDescriptor(component) : undefined;
    const renderError = (titleText: string, contentText: string, count = 1): string[] => {
      const title = stripTerminalSequences(titleText);
      const content = stripTerminalSequences(contentText);
      const heading = style.icon + style.title(title);
      const prefix = heading + (content ? theme.fg("dim", " · ") : "");
      const text = prefix + theme.fg("muted", content) + (count > 1 ? theme.fg("dim", component && expandedErrorRuns.has(component) ? " [Collapse]" : ` [×${count}]`) : "");
      // Wrap rather than truncate; all original detail lines remain accessible.
      // A single-line notification can be entirely its title. Indenting by
      // that title's length wastes most of the viewport on every continuation.
      const continuation = " ".repeat(Math.min(2, Math.max(0, width - 1)));
      const rows: string[] = [];
      for (const line of text.split("\n")) {
        const wrapped = wrapTextWithAnsi(line, Math.max(1, width - visibleWidth(continuation)));
        rows.push(...wrapped.map((row, index) => (rows.length || index ? continuation : "") + row));
      }
      return rows.map((line) => truncateToWidth(line, Math.max(1, width), ""));
    };
    const rows = [
      ...(run.compact ? [] : [""]),
      ...renderError(original?.title ?? member.updateTitle ?? "Error", original?.content || member.updateContent || "", run.count),
    ];
    if (component && run.count > 1) {
      errorDisclosureRows.set(component, { start: run.compact ? 0 : 1, end: rows.length });
      mouseClickHitTests.set(component, (event) => errorDisclosureHit(component, event));
      if (expandedErrorRuns.has(component)) {
        // The visible head owns the expanded projection. Original retry
        // components stay untouched and hidden, and only the head counts them.
        const children = errorChatContainer?.children ?? [];
        const index = children.indexOf(component);
        for (const retry of children.slice(index + 1, index + run.count)) {
          const descriptor = errorDescriptor(retry);
          if (descriptor) rows.push(...renderError(descriptor.title, descriptor.content));
        }
      }
    }
    return rows;
  };

  const renderPendingActivityUpdate = (member: ActivityMember, width: number, component?: any): string[] => {
    if (member.updateSeverity === "error" || member.updateSeverity === "warning") {
      return renderStandaloneAlert(member, width, component);
    }
    const theme = defaultActivityTheme();
    const title = truncateToWidth(member.updateTitle ?? "Update", Math.max(1, width - 2), "…");
    const style = activityUpdateStyle(member, theme);
    const lines = [style.icon + style.title(title)];
    if (member.updateContent) {
      const detailWidth = Math.max(1, width - visibleWidth("  │ "));
      const details = renderActivityUpdateMarkdown(member, detailWidth, theme);
      lines.push(...details.map((line, index) =>
        theme.fg("dim", index === details.length - 1 ? "  └ " : "  │ ") + line
      ));
    }
    return ["", ...lines.map((line) => truncateToWidth(line, Math.max(1, width), ""))];
  };

  const renderActivityUpdateProjection = (
    group: ActivityGroup,
    member: ActivityMember,
    width: number,
    component?: any,
  ): string[] => {
    if (renderMode !== "clean" || !activityGroupCollapsible(group)) return renderPendingActivityUpdate(member, width, component);
    const position = activityMemberPosition(group, member);
    if (!activityGroupRevealed(group)) {
      return position.first
        ? ["", ...renderActivityGroupSummary(group, width, true)]
        : [];
    }
    return renderActivityUpdate(group, member, width);
  };

  const handleActivityUpdateMouse = (
    group: ActivityGroup,
    member: ActivityMember,
    event: any,
  ) => {
    const isLeftClick = event.type === "click" && event.button === "left";
    if (renderMode !== "clean" || !isLeftClick || !activityGroupCollapsible(group)) return undefined;
    const position = activityMemberPosition(group, member);
    if (!activityGroupRevealed(group)) {
      if (!position.first) return undefined;
      revealActivityGroup(group);
      return { handled: true };
    }
    const summaryHeight = position.first ? renderActivityGroupSummary(group, event.width).length : 0;
    const onSummary = position.first && event.y > 0 && event.y <= summaryHeight;
    const onCollapse = position.last && activityCollapseClicked(
      group, member, event, renderActivityUpdate(group, member, event.width).length - 1,
    );
    if (!onSummary && !onCollapse) return undefined;
    collapseActivityGroup(group);
    return { handled: true };
  };

  const saveConfig = async (patch: PrettyTuiConfig) => {
    mkdirSync(getAgentDir(), { recursive: true });
    // Serialize the entire read/merge/write across Pi windows, including first use.
    const release = await lock(configPath, { realpath: false, retries: { retries: 10, minTimeout: 10, maxTimeout: 100 } });
    try {
      const next = { ...loadConfig(configPath, true), ...patch };
      const target = lstatSync(configPath, { throwIfNoEntry: false })?.isSymbolicLink()
        ? realpathSync(configPath) : configPath;
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        renameSync(temporary, target);
      } finally {
        rmSync(temporary, { force: true });
      }
      // Other windows' options take effect here only when this instance reloads.
      config = { ...config, ...patch };
    } finally {
      await release();
    }
  };

  // A failed enable reload can leave the saved setting ahead of this session.
  const canConfigure = () => activeForSession && config.enabled !== false;
  const commandAvailable = (value: string) => canConfigure() || value === "enable" || value === "status";

  pi.registerCommand("pretty-tui", {
    description: "Configure pi-pretty-tui",
    getArgumentCompletions: (prefix: string) => {
      const items = [
        { value: "enable", label: "enable", description: "Enable the extension and reload automatically" },
        { value: "disable", label: "disable", description: "Disable the extension and reload automatically" },
        { value: "full", label: "full", description: "Full tool details and output" },
        { value: "compact", label: "compact", description: "Concise summaries for all built-in tools" },
        { value: "clean", label: "clean", description: "Group supported tools into Running/Done status" },
        { value: "background on", label: "background on", description: "Fill compact and full cards and reload" },
        { value: "background off", label: "background off", description: "Use the terminal background for compact and full cards and reload" },
        { value: "message-copy on", label: "message-copy on", description: "Enable user-message and final-answer copying and reload" },
        { value: "message-copy off", label: "message-copy off", description: "Disable user-message and final-answer copying and reload" },
        { value: "code-block-copy on", label: "code-block-copy on", description: "Show code-block Copy controls and reload" },
        { value: "code-block-copy off", label: "code-block-copy off", description: "Hide code-block Copy controls and reload" },
        { value: "selection-copy on", label: "selection-copy on", description: "Copy selected text without UI borders in fullscreen mode; enable and reload" },
        { value: "selection-copy off", label: "selection-copy off", description: "Restore native selection copying and reload" },
        { value: "status", label: "status", description: "Show the current settings" },
      ];
      const query = prefix.trim().toLowerCase();
      const filtered = items.filter((item) => commandAvailable(item.value) && item.value.startsWith(query));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      let requested = args.trim().toLowerCase();
      if (!requested && !ctx.hasUI) requested = "status";

      while (!requested) {
        const enabled = `Enabled — ${canConfigure() ? "on" : "off"}`;
        const full = `Full — full tool details and output${renderMode === "full" ? " (current)" : ""}`;
        const compact = `Compact — concise tool summaries and nested calls${renderMode === "compact" ? " (current)" : ""}`;
        const clean = `Clean — group supported tools into Running/Done status${renderMode === "clean" ? " (current)" : ""}`;
        const selectionCopy = `Selection copy — ${config.selectionCopy === true ? "on" : "off"} · copy text without UI borders (fullscreen, experimental)`;
        const messageCopy = `Message copy — ${config.messageCopy !== false ? "on" : "off"} · user messages and final answers`;
        const codeBlockCopy = `Code block copy — ${config.codeBlockCopy !== false ? "on" : "off"} · code-block Copy controls`;
        const background = `Card background — ${config.cardBackground !== false ? "on" : "off"} · compact and full modes`;
        const copySettings = "Copy settings — message, code block and selection copying";
        const selected = await ctx.ui.select("pi-pretty-tui settings", canConfigure()
          ? [enabled, full, compact, clean, background, copySettings] : [enabled]);
        if (!selected) return;
        if (selected === background) {
          requested = config.cardBackground !== false ? "background off" : "background on";
          continue;
        }
        if (selected === copySettings) {
          const back = "Back";
          const copy = await ctx.ui.select("Copy settings", [messageCopy, codeBlockCopy, selectionCopy, back]);
          if (!copy) return;
          if (copy === back) continue;
          requested = copy === messageCopy
            ? config.messageCopy !== false ? "message-copy off" : "message-copy on"
            : copy === codeBlockCopy
              ? config.codeBlockCopy !== false ? "code-block-copy off" : "code-block-copy on"
              : config.selectionCopy === true ? "selection-copy off" : "selection-copy on";
          continue;
        }
        requested = selected === enabled
          ? canConfigure() ? "disable" : "enable"
          : selected === full
            ? "full"
            : selected === compact
              ? "compact"
              : "clean";
      }

      if (!commandAvailable(requested)) {
        ctx.ui.notify("pi-pretty-tui is disabled. Run /pretty-tui enable before changing settings.", "warning");
        return;
      }
      if (requested === "status") {
        ctx.ui.notify(
          `pi-pretty-tui: ${canConfigure() ? "enabled" : "disabled"} · mode: ${renderMode} · card background: ${config.cardBackground !== false ? "on" : "off"} · message copy: ${config.messageCopy !== false ? "on" : "off"} · code block copy: ${config.codeBlockCopy !== false ? "on" : "off"} · selection copy: ${config.selectionCopy === true ? "on" : "off"}`,
          "info",
        );
        return;
      }
      const toggle = /^(background|message-copy|code-block-copy|selection-copy) (on|off)$/.exec(requested);
      if (toggle) {
        const key = toggle[1] === "background" ? "cardBackground"
          : toggle[1] === "message-copy" ? "messageCopy"
          : toggle[1] === "code-block-copy" ? "codeBlockCopy" : "selectionCopy";
        const enabled = toggle[2] === "on";
        try {
          await saveConfig({ [key]: enabled });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Could not save ${toggle[1]} setting: ${message}`, "error");
          return;
        }
        const label = key === "cardBackground" ? "Card background"
          : key === "messageCopy" ? "Message copying"
          : key === "codeBlockCopy" ? "Code-block copying" : "Border-free selection copying";
        ctx.ui.notify(`${label} ${enabled ? "enabled" : "disabled"}; reloading…`, "info");
        try { await ctx.reload(); }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Setting saved, but automatic reload failed: ${message}`, "warning");
        }
        return;
      }
      if (requested === "enable" || requested === "disable") {
        const enabled = requested === "enable";
        try {
          await saveConfig({ enabled });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Could not save pi-pretty-tui setting: ${message}`, "error");
          return;
        }
        ctx.ui.notify(
          `pi-pretty-tui ${enabled ? "enabled" : "disabled"}; reloading…`,
          "info",
        );
        try {
          await ctx.reload();
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Setting saved, but automatic reload failed: ${message}`, "warning");
          return;
        }
      }
      if (requested !== "full" && requested !== "compact" && requested !== "clean") {
        ctx.ui.notify("Usage: /pretty-tui [enable|disable|full|compact|clean|status|background on|background off|message-copy on|message-copy off|code-block-copy on|code-block-copy off|selection-copy on|selection-copy off]", "error");
        return;
      }

      cleanCompactToolCallIds.clear();
      revealedActivityGroups.clear();
      collapsedActivityGroups.clear();
      expandedThinkingMembers.clear();
      renderMode = requested;
      if (cleanRun.active && !cleanRun.settled) startWorkingElapsedTimer();
      refreshLatestActivityWidget();
      for (const component of toolComponents.values()) component.updateDisplay?.();
      for (const component of thinkingComponents.values()) component.invalidate?.();
      try {
        await saveConfig({ mode: renderMode });
        ctx.ui.notify(`pi-pretty-tui mode set to: ${renderMode}`, "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Mode changed for this session, but could not save settings: ${message}`, "warning");
      }
    },
  });

  // Keep the settings command available while disabled, but do not install
  // render patches or override built-in tools until the next enabled reload.
  if (!activeForSession) return;
  pi.on("session_shutdown", stopWorkingElapsedTimer);
  if (config.selectionCopy === true) pi.on("session_shutdown", installSelectionCopy());

  // Give Pi's main prompt editor a complete rounded frame. Render the native
  // editor at a two-column narrower width so cursor layout, wrapping, IME, and
  // autocomplete remain native, then add one themed border column per side.
  const customEditorPrototype = CustomEditor.prototype as any;
  const editorFramePatchKey = Symbol.for("pretty-tui.rounded-editor-frame");
  if (!customEditorPrototype[editorFramePatchKey]) {
    const hadOwnRender = Object.prototype.hasOwnProperty.call(customEditorPrototype, "render");
    const hadOwnHandleMouse = Object.prototype.hasOwnProperty.call(customEditorPrototype, "handleMouse");
    const originalEditorRender = customEditorPrototype.render;
    const originalEditorTopBorder = customEditorPrototype.renderTopBorder;
    const originalEditorHandleMouse = customEditorPrototype.handleMouse;
    const patchedEditorTopBorder = function (this: any, width: number, hiddenLineCount: number): string {
      if (this.tui) currentTui = this.tui;
      currentPromptEditor = this;
      const indicator = this.workingStatusIndicator;
      if (indicator?.kind !== "working" || responseRunStartedAt === undefined) {
        return originalEditorTopBorder.call(this, width, hiddenLineCount);
      }
      const elapsed = formatResponseDuration(Date.now() - responseRunStartedAt);
      const indicatorColor = (text: string) => this.borderColor(text);
      const originalRenderInBorder = indicator.renderInBorder;
      indicator.renderInBorder = function (availableWidth: number): string {
        const status = originalRenderInBorder.call(this, availableWidth);
        const suffix = ` ${elapsed}`;
        return visibleWidth(status) + visibleWidth(suffix) <= availableWidth
          ? status + indicatorColor(suffix)
          : status;
      };
      try {
        return originalEditorTopBorder.call(this, width, hiddenLineCount);
      } finally {
        indicator.renderInBorder = originalRenderInBorder;
      }
    };
    const patchedEditorRender = function (this: any, width: number): readonly string[] {
      currentPromptEditor = this;
      if (width < 3) return originalEditorRender.call(this, width);

      const innerWidth = width - 2;
      const lines: readonly string[] = originalEditorRender.call(this, innerWidth);
      const visibleLineCount = Math.max(0, Number(this.renderedVisibleLineCount) || 0);
      const bottomBorderIndex = visibleLineCount + 1;
      const fitInnerWidth = (line: string) =>
        line + " ".repeat(Math.max(0, innerWidth - visibleWidth(line)));

      return lines.map((line, index) => {
        const fitted = fitInnerWidth(line);
        if (index === 0) return selectableRow(this.borderColor("╭") + fitted + this.borderColor("╮"), width, []);
        if (index === bottomBorderIndex) return selectableRow(this.borderColor("╰") + fitted + this.borderColor("╯"), width, []);
        if (index < bottomBorderIndex) return selectableRow(this.borderColor("│") + fitted + this.borderColor("│"), width, [[1, width - 1]]);
        // Autocomplete remains outside the input frame, aligned to its content.
        return " " + fitted + " ";
      });
    };
    const patchedEditorHandleMouse = function (this: any, event: any) {
      if (event.width < 3) return originalEditorHandleMouse.call(this, event);
      const innerWidth = event.width - 2;
      return originalEditorHandleMouse.call(this, {
        ...event,
        x: Math.max(0, Math.min(innerWidth - 1, event.x - 1)),
        width: innerWidth,
      });
    };

    customEditorPrototype[editorFramePatchKey] = {
      hadOwnRender,
      hadOwnHandleMouse,
      originalRender: originalEditorRender,
      originalTopBorder: originalEditorTopBorder,
      originalHandleMouse: originalEditorHandleMouse,
      patchedRender: patchedEditorRender,
      patchedTopBorder: patchedEditorTopBorder,
      patchedHandleMouse: patchedEditorHandleMouse,
    };
    customEditorPrototype.render = patchedEditorRender;
    customEditorPrototype.renderTopBorder = patchedEditorTopBorder;
    customEditorPrototype.handleMouse = patchedEditorHandleMouse;

    pi.on("session_shutdown", () => {
      currentPromptEditor = undefined;
      const patch = customEditorPrototype[editorFramePatchKey];
      if (!patch) return;
      if (patch.patchedRender === customEditorPrototype.render) {
        if (patch.hadOwnRender) customEditorPrototype.render = patch.originalRender;
        else delete customEditorPrototype.render;
      }
      if (patch.patchedTopBorder === customEditorPrototype.renderTopBorder) {
        customEditorPrototype.renderTopBorder = patch.originalTopBorder;
      }
      if (patch.patchedHandleMouse === customEditorPrototype.handleMouse) {
        if (patch.hadOwnHandleMouse) customEditorPrototype.handleMouse = patch.originalHandleMouse;
        else delete customEditorPrototype.handleMouse;
      }
      if (
        customEditorPrototype.render === patch.originalRender &&
        customEditorPrototype.renderTopBorder === patch.originalTopBorder &&
        customEditorPrototype.handleMouse === patch.originalHandleMouse
      ) {
        delete customEditorPrototype[editorFramePatchKey];
      }
    });
  }

  // Clean uses content-sized bubbles; compact/full share full-width panels.
  // Keep Pi's Markdown, mouse handling and OSC 133 zones in every mode.
  const userMessagePrototype = UserMessageComponent.prototype as any;
  const userMessagePatchKey = Symbol.for("pretty-tui.user-message-frame");
  if (!userMessagePrototype[userMessagePatchKey]) {
    const originalUserMessageRebuild = userMessagePrototype.rebuild;
    const patchedUserMessageRebuild = function (this: any) {
      originalUserMessageRebuild.call(this);
      const content = this.children?.[0] as any;
      if (!content) return;

      // Remove Pi's full-width user-message background. The Markdown keeps its
      // native foreground styling, while the surrounding bubble stays transparent.
      content.paddingX = 0;
      content.paddingY = 0;
      content.setBgFn?.(undefined);
      content.invalidate?.();
      // Older Pi wraps Markdown in a Box; Pi 1.0 renders Markdown directly
      // with its own background and padding. Normalize both layouts before
      // measuring, preserving the native foreground and Markdown options.
      const markdown = content.children?.[0] ?? content;
      markdown.paddingX = 0;
      markdown.paddingY = 0;
      if (markdown.defaultTextStyle) {
        markdown.defaultTextStyle = { ...markdown.defaultTextStyle, bgColor: undefined };
      }
      markdown.invalidate?.();

      const outputPad = Math.max(0, Number(this.outputPad) || 0);
      const markdownTheme = this.markdownTheme;
      // Markdown deliberately pads every rendered line to the requested width.
      // Remove only that trailing layout padding before measuring or framing;
      // ANSI styling and the visible content remain untouched.
      const renderMarkdown = (width: number): string[] =>
        withTranscriptMarkdown(() => markdown.render(width))
          .map((line: string) => line.replace(/ +$/u, ""));
      const layout = (width: number) => {
        const terminalWidth = Math.max(1, width);
        const rightPad = renderMode !== "clean" ? 0 : Math.min(outputPad, Math.max(0, terminalWidth - 1));
        const availableWidth = Math.max(1, terminalWidth - rightPad);
        if (availableWidth < (renderMode !== "clean" ? 8 : 4)) {
          return {
            framed: false,
            rightPad,
            leftPad: 0,
            frameWidth: availableWidth,
            contentWidth: availableWidth,
            body: renderMarkdown(availableWidth),
          };
        }

        if (renderMode !== "clean") {
          const margin = cardMargin(terminalWidth);
          const contentWidth = nativeFrameWidth(terminalWidth);
          return {
            framed: true, rightPad: margin, leftPad: margin,
            frameWidth: terminalWidth - margin * 2, contentWidth,
            body: renderMarkdown(contentWidth),
          };
        }

        const preferredMaximum = Math.max(4, Math.floor(terminalWidth * 0.75));
        // Keep at least one blank column on the left whenever a framed bubble
        // fits, even after a narrow terminal relaxes the usual 75% maximum.
        const bubbleAvailable = availableWidth >= 5 ? availableWidth - 1 : availableWidth;
        const narrowReadableMinimum = Math.min(bubbleAvailable, 24);
        const frameMaximum = Math.min(
          bubbleAvailable,
          Math.max(preferredMaximum, narrowReadableMinimum),
        );
        const measuringWidth = Math.max(1, frameMaximum - 4);
        const measuredBody = renderMarkdown(measuringWidth);
        const naturalContentWidth = Math.max(
          1,
          ...measuredBody.map((line: string) => visibleWidth(line)),
        );
        const frameWidth = Math.min(frameMaximum, naturalContentWidth + 4);
        const contentWidth = Math.max(1, frameWidth - 4);
        const body = contentWidth === measuringWidth
          ? measuredBody
          : renderMarkdown(contentWidth);
        return {
          framed: true,
          rightPad,
          leftPad: Math.max(0, terminalWidth - rightPad - frameWidth),
          frameWidth,
          contentWidth,
          body,
        };
      };
      const border = (text: string) => currentExtensionUi?.theme?.fg
        ? currentExtensionUi.theme.fg("mdHeading", text)
        : markdownTheme.heading(text);
      const userText = typeof this.text === "string" ? this.text : "";
      const frame: Component = {
        render(width: number): string[] {
          const measured = layout(width);
          const left = " ".repeat(measured.leftPad);
          const right = " ".repeat(measured.rightPad);
          if (!measured.framed) {
            return measured.body.map((line: string) => renderMode !== "clean"
              ? cardBackground(line, width, defaultActivityTheme(), fillCards && "toolPendingBg", "mdHeading") : left + line + right);
          }
          if (renderMode !== "clean") {
            return frameNativeRows("User", measured.body, width, defaultActivityTheme(), undefined,
              frame, "mdHeading", "", "mdHeading", fillCards && "toolPendingBg").lines;
          }

          const top = border("╭" + "─".repeat(Math.max(0, measured.frameWidth - 2)) + "╮");
          const bottom = border("╰" + "─".repeat(Math.max(0, measured.frameWidth - 2)) + "╯");
          const body = measured.body.map((line: string) => {
            const padding = " ".repeat(Math.max(0, measured.contentWidth - visibleWidth(line)));
            return selectableRow(border("│ ") + line + padding + border(" │"), measured.frameWidth, [[2, 2 + Math.max(1, Math.min(measured.contentWidth, visibleWidth(line)))]]);
          });
          return [selectableRow(top, measured.frameWidth, []), ...body, selectableRow(bottom, measured.frameWidth, [])]
            .map((line: string) => selectableRow(left + line + right, width, [[measured.leftPad, width - measured.rightPad]]));
        },
        handleMouse(event: any) {
          const measured = layout(event.width);
          const height = measured.body.length + (measured.framed ? 2 : 0);
          if (
            event.x < measured.leftPad ||
            event.x >= measured.leftPad + measured.frameWidth ||
            event.y < 0 || event.y >= height
          ) return undefined;

          // Preserve code-block Copy controls before the enclosing bubble action.
          const contentX = measured.leftPad + (measured.framed ? 2 : 0);
          const contentY = measured.framed ? 1 : 0;
          let result;
          if (
            markdown.handleMouse &&
            event.x >= contentX && event.x < contentX + measured.contentWidth &&
            event.y >= contentY && event.y < contentY + measured.body.length
          ) {
            result = withTranscriptMarkdown(() => markdown.handleMouse({
              ...event,
              x: event.x - contentX,
              y: event.y - contentY,
              width: measured.contentWidth,
              height: measured.body.length,
            }));
            if (result?.handled) return result;
          }
          if (messageCopyEnabled && fullscreenTui && event.type === "click" && event.button === "left" && userText.trim()) {
            copyTranscriptText(userText);
            return { handled: true };
          }
          return result;
        },
        invalidate() {
          markdown.invalidate?.();
        },
      };

      const bubbleClickHitTest = (event: any) => {
        if (!fullscreenTui) return false;
        const measured = layout(event.width);
        if (!messageCopyEnabled || !userText.trim()) {
          return mouseClickHitTests.get(markdown)?.({
            ...event,
            x: event.x - measured.leftPad - (measured.framed ? 2 : 0),
            y: event.y - (measured.framed ? 1 : 0),
            width: measured.contentWidth,
            height: measured.body.length,
          }) ?? false;
        }
        return event.x >= measured.leftPad && event.x < measured.leftPad + measured.frameWidth &&
          event.y >= 0 && event.y < measured.body.length + (measured.framed ? 2 : 0);
      };
      mouseClickHitTests.set(frame, bubbleClickHitTest);
      mouseClickHitTests.set(this, bubbleClickHitTest);
      this.clear();
      this.addChild(frame);
    };

    userMessagePrototype[userMessagePatchKey] = {
      originalRebuild: originalUserMessageRebuild,
      patchedRebuild: patchedUserMessageRebuild,
    };
    userMessagePrototype.rebuild = patchedUserMessageRebuild;

    pi.on("session_shutdown", () => {
      const patch = userMessagePrototype[userMessagePatchKey];
      if (!patch) return;
      if (patch.patchedRebuild === userMessagePrototype.rebuild) {
        userMessagePrototype.rebuild = patch.originalRebuild;
      }
      if (userMessagePrototype.rebuild === patch.originalRebuild) {
        delete userMessagePrototype[userMessagePatchKey];
      }
    });
  }

  const customMessageKey = (message: any): string => {
    if (message?.timestamp !== undefined) {
      const parsed = typeof message.timestamp === "string"
        ? Date.parse(message.timestamp)
        : Number(message.timestamp);
      return Number.isFinite(parsed) ? String(parsed) : String(message.timestamp);
    }
    return `${message?.customType ?? "custom"}:${JSON.stringify(message?.content ?? "")}`;
  };

  const customMessageText = (message: any): string =>
    typeof message?.content === "string"
      ? message.content
      : Array.isArray(message?.content)
        ? message.content
          .filter((item: any) => item?.type === "text" && typeof item.text === "string")
          .map((item: any) => item.text)
          .join("\n")
        : "";

  // Delegates to the timeline so the precondition is stated once. The `??` is
  // deliberate: the callee may still decline, and a dropped notification must
  // never throw inside a third-party extension's ctx.ui.notify() call.
  const hasWorkActivity = (group: ActivityGroup | undefined): boolean =>
    activityTimeline.hasWork(group);

  const addPersistentActivityUpdate = (message: any): ActivityMember => {
    const key = customMessageKey(message);
    const title = humanizeCustomType(message?.customType ?? "update");
    const content = customMessageText(message);
    const existingGroup = activityTimeline.currentGroup();
    const joinsWork = hasWorkActivity(existingGroup);
    const member = joinsWork
      ? activityTimeline.addUpdate(key, title, content, true, "info") ??
        activityTimeline.addPendingUpdate(key, title, content, true, "info")
      : activityTimeline.addPendingUpdate(key, title, content, true, "info");
    // A displayed custom message without current model/tool work is an
    // independent durable update, never a pending member of the next run.
    if (!hasWorkActivity(existingGroup)) activityTimeline.boundary();
    return member;
  };

  const nativeCustomBoundaryKeys = new Set<string>();
  let closeCleanAtNativeCustomBoundary = () => activityTimeline.boundary();
  let closeCleanAtStandaloneAlert = () => activityTimeline.boundary();
  const customMessagePrototype = CustomMessageComponent.prototype as any;
  const customMessagePatchKey = Symbol.for("pretty-tui.clean-custom-message");
  if (!customMessagePrototype[customMessagePatchKey]) {
    const originalCustomRender = customMessagePrototype.render;
    const originalCustomHandleMouse = customMessagePrototype.handleMouse;
    const releaseSemanticCustomMessage = (component: any): boolean => {
      if (!component.customRenderer) return false;
      const key = customMessageKey(component.message);
      if (!nativeCustomBoundaryKeys.has(key)) {
        nativeCustomBoundaryKeys.add(key);
        const member = activityTimeline.memberForUpdate(key);
        if (member) activityUpdateComponents.delete(member.id);
        activityTimeline.removeUpdate(key);
        closeCleanAtNativeCustomBoundary();
      }
      return true;
    };
    const patchedCustomRender = function (this: any, width: number): string[] {
      if (renderMode === "full") return originalCustomRender.call(this, width);
      if (releaseSemanticCustomMessage(this)) {
        return originalCustomRender.call(this, width);
      }
      const message = this.message;
      const key = customMessageKey(message);
      let member = activityTimeline.memberForUpdate(key);
      // Extension-injected custom messages do not always emit Pi's model
      // message_start event. Claim them at the component boundary so live
      // rendering matches transcript restoration instead of failing open to
      // the purple native box until the next reload.
      if (!member) {
        member = addPersistentActivityUpdate(message);
      }
      const group = member ? activityTimeline.groupForMember(member.id) : undefined;
      if (!member || !group) {
        return originalCustomRender.call(this, width);
      }
      activityUpdateComponents.set(member.id, this);
      return renderActivityUpdateProjection(group, member, width);
    };
    const patchedCustomHandleMouse = function (this: any, event: any) {
      if (renderMode === "full") return originalCustomHandleMouse?.call(this, event);
      if (releaseSemanticCustomMessage(this)) {
        return originalCustomHandleMouse?.call(this, event);
      }
      const member = activityTimeline.memberForUpdate(customMessageKey(this.message));
      const group = member ? activityTimeline.groupForMember(member.id) : undefined;
      if (!member || !group) {
        return originalCustomHandleMouse?.call(this, event);
      }
      return handleActivityUpdateMouse(group, member, event);
    };
    customMessagePrototype[customMessagePatchKey] = {
      originalRender: originalCustomRender,
      patchedRender: patchedCustomRender,
      originalHandleMouse: originalCustomHandleMouse,
      patchedHandleMouse: patchedCustomHandleMouse,
    };
    customMessagePrototype.render = patchedCustomRender;
    customMessagePrototype.handleMouse = patchedCustomHandleMouse;
    pi.on("session_shutdown", () => {
      const patch = customMessagePrototype[customMessagePatchKey];
      if (!patch) return;
      if (patch.patchedRender === customMessagePrototype.render) {
        customMessagePrototype.render = patch.originalRender;
      }
      if (patch.patchedHandleMouse === customMessagePrototype.handleMouse) {
        customMessagePrototype.handleMouse = patch.originalHandleMouse;
      }
      if (
        customMessagePrototype.render === patch.originalRender &&
        customMessagePrototype.handleMouse === patch.originalHandleMouse
      ) {
        delete customMessagePrototype[customMessagePatchKey];
      }
    });
  }

  // Keep Pi's compaction content and expansion state inside the shared panel.
  const compactionPrototype = CompactionSummaryMessageComponent.prototype as any;
  const compactionPatchKey = Symbol.for("pretty-tui.compaction-panel");
  if (!compactionPrototype[compactionPatchKey]) {
    const originalRender = compactionPrototype.render;
    const originalHandleMouse = compactionPrototype.handleMouse;
    const views = new WeakMap<object, { width: number; sourceOffset: number; frame: ReturnType<typeof frameNativeRows> }>();
    const render = function (this: any, width: number): string[] {
      if (renderMode === "clean") {
        views.delete(this);
        mouseClickHitTests.delete(this);
        return originalRender.call(this, width);
      }
      const innerWidth = nativeFrameWidth(width);
      const region = this.children[0];
      // Native content begins with its [compaction] label and a spacer. The
      // panel title replaces those two rows; the summary itself is untouched.
      const content = region.child.children;
      const sourceOffset = content.slice(0, 2).reduce((height: number, child: any) => height + child.render(innerWidth).length, 0);
      const source = content.slice(2).flatMap((child: any) => child.render(innerWidth));
      const theme = defaultActivityTheme();
      const frame = frameNativeRows(`compaction ${this.expanded ? "▾" : "▸"}`, source, width, theme,
        undefined, this, "customMessageLabel", "", "customMessageLabel", fillCards && "customMessageBg");
      views.set(this, { width: innerWidth, sourceOffset, frame });
      mouseClickHitTests.set(this, (event) => event.y === 0 || frame.sourceRows.has(event.y));
      return frame.lines.map((line) => isNativeImageRow(line) ? line : truncateToWidth(line, Math.max(1, width), ""));
    };
    const handleMouse = function (this: any, event: any) {
      if (renderMode === "clean") return originalHandleMouse?.call(this, event);
      render.call(this, event.width);
      const view = views.get(this);
      if (!view) return undefined;
      if (event.y === 0 && event.type === "click" && event.button === "left") {
        this.setExpanded(!this.expanded);
        currentTui?.requestRender?.();
        return { handled: true };
      }
      const sourceY = view.frame.sourceRows.get(event.y);
      if (sourceY === undefined) return undefined;
      const result = this.children[0].handleMouse?.({ ...event,
        x: Math.max(0, event.x - view.frame.inset), y: sourceY + view.sourceOffset,
        width: view.width, height: view.frame.sourceRows.size + view.sourceOffset,
      });
      if (result?.handled) currentTui?.requestRender?.();
      return result;
    };
    compactionPrototype[compactionPatchKey] = { originalRender, originalHandleMouse };
    compactionPrototype.render = render;
    compactionPrototype.handleMouse = handleMouse;
    pi.on("session_shutdown", () => {
      if (compactionPrototype.render === render) compactionPrototype.render = originalRender;
      if (compactionPrototype.handleMouse === handleMouse) compactionPrototype.handleMouse = originalHandleMouse;
      if (compactionPrototype.render === originalRender && compactionPrototype.handleMouse === originalHandleMouse) {
        delete compactionPrototype[compactionPatchKey];
      }
    });
  }

  // Thinking and tools are peers in the transcript-first activity timeline.
  // Assistant components keep Pi's native visible-answer Markdown renderer.
  // All modes share thought content; only clean adds activity-group framing.
  const assistantPrototype = AssistantMessageComponent.prototype as any;
  const thinkingPatchKey = Symbol.for("pretty-tui.clean-thinking");
  if (!assistantPrototype[thinkingPatchKey]) {
    const originalUpdateContent = assistantPrototype.updateContent;
    const originalRender = assistantPrototype.render;
    const originalHandleMouse = assistantPrototype.handleMouse;
    const originalSetHideThinkingBlock = assistantPrototype.setHideThinkingBlock;
    const explicitThinkingVisibility = new WeakMap<object, boolean>();
    const originalMessageKey = Symbol("pretty-tui.original-assistant-message");
    const renderedModeKey = Symbol("pretty-tui.rendered-assistant-mode");
    const renderedExpansionKey = Symbol("pretty-tui.rendered-assistant-expansion");
    const cleanThinkingRenderCacheKey = Symbol("pretty-tui.clean-thinking-render-cache");

    const assistantTerminalUpdate = (message: any): ActivityMember | undefined => {
      if (!assistantTerminalState(message)) return undefined;
      const hasToolCalls = Array.isArray(message?.content) &&
        message.content.some((item: any) => item?.type === "toolCall");
      // Failed tools already preserve the error in their native result details;
      // avoid duplicating that payload as a second durable member.
      if (hasToolCalls) return undefined;
      const key = `assistant-terminal:${assistantMessageKey(message)}`;
      const existing = activityTimeline.memberForUpdate(key);
      if (existing) return existing;
      const stopReason = message?.stopReason;
      const severity: ActivitySeverity = stopReason === "aborted" ? "warning" : "error";
      const title = stopReason === "length"
        ? "Response truncated"
        : stopReason === "aborted"
          ? "Operation aborted"
          : "Error";
      const content = String(message?.errorMessage ?? "").trim() ||
        (stopReason === "length" ? "Response was truncated before completion." : "Unknown error");
      activityTimeline.boundary();
      const member = activityTimeline.addPendingUpdate(key, title, content, true, severity);
      activityTimeline.boundary();
      return member;
    };

    const eligibleThinking = (message: any) =>
      Array.isArray(message?.content) &&
      message.content.some(
        (item: any) => item?.type === "thinking" &&
          typeof item.thinking === "string" &&
          item.thinking.length > 0,
      );

    const refreshGroup = (group: ActivityGroup) => {
      refreshActivityGroup(group);
      currentTui?.requestRender?.();
    };

    const thoughtPresentation = new ThoughtPresentation();
    const fullThinkingVisibility = new WeakMap<object, boolean>();
    const patchedSetHideThinkingBlock = function (this: any, hide: boolean) {
      if (renderMode !== "clean") explicitThinkingVisibility.set(this, !hide);
      if (renderMode === "full") fullThinkingVisibility.set(this, !hide);
      return originalSetHideThinkingBlock.call(this, hide);
    };
    const panelAssistantViews = new WeakMap<object, { rows: Map<number, { sourceY: number; inset: number }>; width: number; height: number }>();
    const renderPanelAssistant = function (this: any, width: number): string[] {
      const innerWidth = nativeFrameWidth(width);
      const nativeLines = originalRender.call(this, innerWidth);
      const rows = new Map<number, { sourceY: number; inset: number }>();
      const thoughtRows = new Set<number>();
      const output: string[] = [];
      const children = this.contentContainer.children;
      let sourceY = 0;
      let thoughtRun = 0;
      const previews: string[] = [];
      if (renderMode === "compact") {
        const message = this[originalMessageKey] ?? this.lastMessage;
        let run: string[] = [];
        const finishRun = () => {
          if (run.length) previews.push(run.join("\n\n").split(/\r\n|\r|\n/).find((line) => line.trim())?.trim() ?? "");
          run = [];
        };
        for (const item of message?.content ?? []) {
          if (item.type === "thinking") {
            if (item.thinking?.trim()) run.push(item.thinking.trim());
          } else finishRun();
        }
        finishRun();
      }
      for (let index = 0; index < children.length; index++) {
        const child = children[index];
        const childLines = child.render(innerWidth);
        const isThought = Boolean(child.onMouse && child.child);
        if (isThought || child instanceof Markdown && childLines.length) {
          let height = childLines.length;
          // Adjacent native text blocks belong to the same answer card. Keep
          // native paragraph order and source coordinates, not copied text.
          if (!isThought) {
            while (children[index + 1] instanceof Markdown) {
              height += children[++index].render(innerWidth).length;
            }
          }
          const runIndex = thoughtRun;
          const hidden = isThought && (this.thinkingVisibilityOverrides.get(thoughtRun++) ?? this.hideThinkingBlock);
          const source = renderMode === "compact" && hidden
            ? [defaultActivityTheme().fg("thinkingText", truncateToWidth(previews[runIndex] ?? "", innerWidth, "…"))]
            : nativeLines.slice(sourceY, sourceY + height);
          const role = isThought ? "mdLink" : "text";
          const baseLabel = isThought ? this.isStreaming ? "thinking" : "thought" : "Assistant";
          const label = isThought && renderMode === "compact" ? `${baseLabel} ${hidden ? "▸" : "▾"}` : baseLabel;
          const frame = frameNativeRows(label, source, width, defaultActivityTheme(), undefined, child, role, "", role, fillCards && "toolPendingBg");
          for (const [y, nativeY] of frame.sourceRows) {
            rows.set(output.length + y, { sourceY: sourceY + nativeY, inset: frame.inset });
            if (isThought) thoughtRows.add(output.length + y);
          }
          if (isThought && height) {
            rows.set(output.length, { sourceY, inset: frame.inset });
            thoughtRows.add(output.length);
          }
          output.push(...frame.lines);
          sourceY += height;
        } else {
          for (let y = 0; y < childLines.length; y++) rows.set(output.length + y, { sourceY: sourceY + y, inset: 0 });
          output.push(...nativeLines.slice(sourceY, sourceY + childLines.length));
          sourceY += childLines.length;
        }
      }
      if (renderMode === "compact") {
        const terminal = assistantTerminalUpdate(this[originalMessageKey] ?? this.lastMessage);
        if (terminal) {
          const offset = output.length;
          output.push(...renderPendingActivityUpdate(terminal, width, this));
          const disclosure = errorDisclosureRows.get(this);
          if (disclosure) errorDisclosureRows.set(this, { start: disclosure.start + offset, end: disclosure.end + offset });
        }
      }
      panelAssistantViews.set(this, { rows, width: innerWidth, height: nativeLines.length });
      mouseClickHitTests.set(this, (event) => thoughtRows.has(event.y) || errorDisclosureHit(this, event));
      return renderMode === "compact" && width < 8
        ? output.map((line) => isNativeImageRow(line) ? line : truncateToWidth(line, Math.max(1, width), "")) : output;
    };

    const patchedUpdateContent = function (this: any, message: any, isStreaming = this.isStreaming) {
      this[originalMessageKey] = message;
      this[renderedModeKey] = renderMode;
      this[renderedExpansionKey] = cleanToolsExpanded;
      this.lastMessage = message;
      if (renderMode !== "clean") {
        this.hideThinkingBlock = renderMode === "full"
          ? !(fullThinkingVisibility.get(this) ?? !fullThinkingHidden)
          : !(explicitThinkingVisibility.get(this) ?? !compactThinkingHidden);
        originalUpdateContent.call(this, renderMode === "compact" && assistantTerminalState(message)
          ? { ...message, errorMessage: undefined, stopReason: "stop" } : message, isStreaming);
        this.lastMessage = message;
        markAssistantBodyMarkdown(this);
        if (eligibleThinking(message)) thinkingComponents.set(assistantMessageKey(message), this);
        return;
      }
      const groupedThinking = eligibleThinking(message);
      if (groupedThinking) {
        const key = assistantMessageKey(message);
        activityTimeline.addThinking(key, thinkingText(message));
        thinkingComponents.set(key, this);
      }

      const previousHideThinkingBlock = this.hideThinkingBlock;
      this.hideThinkingBlock = false;
      // Shared thought presentation owns thinking completely. Removing it from
      // Pi's native content tree also removes the native MouseRegion that would
      // otherwise toggle a second, unrelated `Thinking...` block.
      const displayMessage =
        groupedThinking && Array.isArray(message?.content)
          ? { ...message, content: message.content.filter((item: any) => item.type !== "thinking") }
          : message;
      try {
        originalUpdateContent.call(this, assistantTerminalState(message)
          ? { ...displayMessage, errorMessage: undefined, stopReason: "stop" }
          : displayMessage, isStreaming);
      } finally {
        this.hideThinkingBlock = previousHideThinkingBlock;
      }
      this.lastMessage = message;
      markAssistantBodyMarkdown(this);
    };

    const renderAssistantTranscript = function (this: any, width: number): string[] {
      errorDisclosureRows.delete(this);
      const message = this[originalMessageKey] ?? this.lastMessage;
      if (
        message &&
        (this[renderedModeKey] !== renderMode || this[renderedExpansionKey] !== cleanToolsExpanded)
      ) {
        patchedUpdateContent.call(this, message, this.isStreaming);
      }
      if (renderMode !== "clean") return renderPanelAssistant.call(this, width);
      const terminalMember = assistantTerminalUpdate(message);
      if (!eligibleThinking(message)) {
        if (!terminalMember) return originalRender.call(this, width);
        const terminalGroup = activityTimeline.groupForMember(terminalMember.id);
        if (!terminalGroup) return originalRender.call(this, width);
        activityUpdateComponents.set(terminalMember.id, this);
        return [
          ...renderActivityUpdateProjection(terminalGroup, terminalMember, width, this),
          ...(visibleAssistantText(message) ? originalRender.call(this, width) : []),
        ];
      }

      const key = assistantMessageKey(message);
      const member = activityTimeline.memberForThinking(key);
      const group = member ? activityTimeline.groupForMember(member.id) : undefined;
      if (!member || !group) {
        // Timeline ownership can be briefly unavailable during transcript
        // rebuilds. Fail open to Pi's filtered native renderer so visible
        // assistant text is never lost.
        return originalRender.call(this, width);
      }
      thinkingComponents.set(key, this);
      if (!activityFallbackThemes.has(group.id)) {
        activityFallbackThemes.set(group.id, defaultActivityTheme());
      }
      const position = activityMemberPosition(group, member);
      const visibleLines = visibleAssistantText(message) ? originalRender.call(this, width) : [];
      // Native errors are filtered above; append the shared alert exactly once
      // while preserving any partial visible answer outside the thought block.
      const terminalLines = terminalMember
        ? renderPendingActivityUpdate(terminalMember, width)
        : [];
      const appendTail = (activityLines: string[]) => {
        mouseClickHitTests.set(this, (event) => renderMode === "clean" &&
          event.y >= (position.first ? 1 : 0) && event.y < activityLines.length);
        return [
          ...activityLines,
          ...terminalLines,
          ...visibleLines,
        ];
      };
      const revealed = activityGroupRevealed(group);
      if (!revealed) {
        const activityLines = position.first
          ? ["", ...renderActivityGroupSummary(group, width, true)]
          : [];
        return appendTail(activityLines);
      }

      const groupTheme = activityGroupTheme(group);
      const { prefix, continuation, childWidth } = activityTreeStyle(
        group,
        member,
        width,
        groupTheme,
      );
      // Clean mode owns thought disclosure: revealing a group shows the thought
      // member, while only a member click (or Ctrl+O) reveals its full text.
      const expanded = expandedThinkingMembers.has(member.id) || (explicitThinkingVisibility.get(this) ?? cleanToolsExpanded);
      const settledOwner = position.first ? activityGroupOwner(group) : undefined;
      // A group without tools has no durable summary, so its own boundary is
      // the signal that it finished.
      const stableSummary = !position.first || (
        settledOwner
          ? Boolean(settledSummaries.has(settledOwner) && !toolActivityHolds.has(settledOwner))
          : activityTimeline.isSettled(group.id)
      );
      const cacheable = !expanded && !this.isStreaming && stableSummary;
      const cached = cacheable ? this[cleanThinkingRenderCacheKey] : undefined;
      if (
        cached?.width === width &&
        cached?.message === message &&
        cached?.theme === groupTheme &&
        cached?.memberCount === group.members.length &&
        cached?.last === position.last
      ) {
        // Only the stable activity projection is cached. Visible assistant
        // text belongs outside the collapsible group and must be appended on
        // every render, including cache hits.
        return appendTail(cached.lines);
      }
      const stateLabel = this.isStreaming ? "thinking" : "thought";
      const header = thoughtPresentation.header(stateLabel, childWidth, groupTheme);
      let contentLines: string[] = [header];
      if (expanded) {
        contentLines.push(...thoughtPresentation.details(
          this,
          member.thinking ?? thinkingText(message),
          groupTheme,
          Math.max(1, childWidth - visibleWidth("  │ ")),
        ));
      }
      const decorated = contentLines.map((line, index) =>
        truncateToWidth((index === 0 ? prefix : continuation) + line, Math.max(1, width), "")
      );
      const output = withActivityCollapse(
        group, member, width,
        position.first ? ["", ...renderActivityGroupSummary(group, width), ...decorated] : decorated,
      );
      if (cacheable) {
        this[cleanThinkingRenderCacheKey] = {
          width,
          message,
          theme: groupTheme,
          memberCount: group.members.length,
          last: position.last,
          lines: output,
        };
      }
      return appendTail(output);
    };

    const patchedRender = function (this: any, width: number): string[] {
      return withTranscriptMarkdown(() => renderAssistantTranscript.call(this, width));
    };

    const handleAssistantTranscriptMouse = function (this: any, event: any) {
      if (errorDescriptor(this)) {
        patchedRender.call(this, event.width);
        const disclosure = handleErrorDisclosureMouse(this, event);
        if (disclosure) return disclosure;
      }
      const message = this[originalMessageKey] ?? this.lastMessage;
      if (renderMode !== "clean") {
        patchedRender.call(this, event.width);
        const view = panelAssistantViews.get(this);
        const row = view?.rows.get(event.y);
        if (!view || !row) return undefined;
        return originalHandleMouse.call(this, { ...event,
          x: Math.max(0, event.x - row.inset), y: row.sourceY, width: view.width, height: view.height,
        });
      }
      if (!eligibleThinking(message)) {
        const terminalMember = assistantTerminalUpdate(message);
        const terminalGroup = terminalMember
          ? activityTimeline.groupForMember(terminalMember.id)
          : undefined;
        return terminalMember && terminalGroup && activityGroupCollapsible(terminalGroup)
          ? handleActivityUpdateMouse(terminalGroup, terminalMember, event)
          : originalHandleMouse.call(this, event);
      }
      const key = assistantMessageKey(message);
      const member = activityTimeline.memberForThinking(key);
      const group = member ? activityTimeline.groupForMember(member.id) : undefined;
      if (!member || !group) return originalHandleMouse.call(this, event);
      const position = activityMemberPosition(group, member);
      const isLeftClick = event.type === "click" && event.button === "left";

      // A completed assistant message can contain both the final Thought and
      // visible Markdown. The Markdown is rendered after the activity rows;
      // route clicks in that suffix back to Pi's native component so links,
      // text selection, and code-block Copy controls keep working.
      let activityHeight: number | undefined;
      if (visibleAssistantText(message)) {
        const visibleLines = originalRender.call(this, event.width);
        const renderedLines = patchedRender.call(this, event.width);
        activityHeight = Math.max(0, renderedLines.length - visibleLines.length);
        if (event.y >= activityHeight) {
          return originalHandleMouse.call(this, {
            ...event,
            y: event.y - activityHeight,
            height: visibleLines.length,
          });
        }
      }

      if (!activityGroupRevealed(group)) {
        if (!isLeftClick) return undefined;
        if (position.first) revealActivityGroup(group);
        return { handled: true };
      }
      const summaryHeight = position.first ? renderActivityGroupSummary(group, event.width).length : 0;
      const collapseRow = position.last
        ? (activityHeight ?? patchedRender.call(this, event.width).length) - 1
        : -1;
      if (
        (position.first && event.y > 0 && event.y <= summaryHeight && isLeftClick) ||
        activityCollapseClicked(group, member, event, collapseRow)
      ) {
        collapseActivityGroup(group);
        return { handled: true };
      }
      if (position.last && event.y === collapseRow) return undefined;
      if (isLeftClick) {
        if (expandedThinkingMembers.has(member.id)) expandedThinkingMembers.delete(member.id);
        else expandedThinkingMembers.add(member.id);
        refreshGroup(group);
        return { handled: true };
      }
      return undefined;
    };

    const patchedHandleMouse = function (this: any, event: any) {
      return withTranscriptMarkdown(() => handleAssistantTranscriptMouse.call(this, event));
    };

    assistantPrototype[thinkingPatchKey] = {
      originalUpdateContent,
      patchedUpdateContent,
      originalRender,
      patchedRender,
      originalHandleMouse,
      patchedHandleMouse,
    };
    assistantPrototype.setHideThinkingBlock = patchedSetHideThinkingBlock;
    assistantPrototype.updateContent = patchedUpdateContent;
    assistantPrototype.render = patchedRender;
    assistantPrototype.handleMouse = patchedHandleMouse;

    pi.on("session_shutdown", () => {
      const patch = assistantPrototype[thinkingPatchKey];
      if (!patch) return;
      if (assistantPrototype.setHideThinkingBlock === patchedSetHideThinkingBlock) {
        assistantPrototype.setHideThinkingBlock = originalSetHideThinkingBlock;
      }
      if (patch.patchedUpdateContent === assistantPrototype.updateContent) {
        assistantPrototype.updateContent = patch.originalUpdateContent;
      }
      if (patch.patchedRender === assistantPrototype.render) {
        assistantPrototype.render = patch.originalRender;
      }
      if (patch.patchedHandleMouse === assistantPrototype.handleMouse) {
        assistantPrototype.handleMouse = patch.originalHandleMouse;
      }
      if (
        assistantPrototype.updateContent === patch.originalUpdateContent &&
        assistantPrototype.render === patch.originalRender &&
        assistantPrototype.handleMouse === patch.originalHandleMouse
      ) {
        delete assistantPrototype[thinkingPatchKey];
      }
    });
  }

  // Extension shortcuts cannot replace Pi's built-in Ctrl+O binding. Wrap
  // the exported state transition instead, so both Ctrl+O and UI callers keep
  // their normal behavior while clean thinking follows the same state.
  const orderContextEntriesForTranscript = (entries: any[]): any[] => {
    if (!Array.isArray(entries) || entries[0]?.type !== "compaction") return entries;
    const [compaction, ...contextEntries] = entries;
    const parentIndex = contextEntries.findIndex((entry: any) => entry?.id === compaction.parentId);
    const compactionTime = Date.parse(compaction.timestamp ?? "");
    const firstNewerIndex = Number.isFinite(compactionTime)
      ? contextEntries.findIndex((entry: any) => {
          const entryTime = Date.parse(entry?.timestamp ?? "");
          return Number.isFinite(entryTime) && entryTime >= compactionTime;
        })
      : -1;
    const insertionIndex = parentIndex >= 0
      ? parentIndex + 1
      : firstNewerIndex >= 0
        ? firstNewerIndex
        : contextEntries.length;
    return [
      ...contextEntries.slice(0, insertionIndex),
      compaction,
      ...contextEntries.slice(insertionIndex),
    ];
  };

  const appendRuntimeActivityUpdate = (
    mode: any,
    message: string,
    severity: ActivitySeverity,
  ): boolean => {
    const [firstLine, ...remainingLines] = String(message).split("\n");
    const fallbackTitle = severity === "warning"
      ? "Warning"
      : severity === "error"
        ? "Error"
        : "Info";
    const title = firstLine || fallbackTitle;
    const content = remainingLines.join("\n");
    // Warnings and errors are standalone hard boundaries; only ordinary notices
    // join the work in progress.
    const standalone = severity === "warning" || severity === "error";
    const updateKey = `runtime:${severity}:${++activityUpdateSequence}`;
    if (standalone) closeCleanAtStandaloneAlert();
    const existingGroup = activityTimeline.currentGroup();
    const joinsWork = !standalone && hasWorkActivity(existingGroup);
    const member = joinsWork
      ? activityTimeline.addUpdate(updateKey, title, content, false, severity) ??
        activityTimeline.addPendingUpdate(updateKey, title, content, false, severity)
      : activityTimeline.addPendingUpdate(updateKey, title, content, false, severity);
    if (!joinsWork) activityTimeline.boundary();
    const group = activityTimeline.groupForMember(member.id);
    if (!group || !mode.chatContainer?.addChild) return false;
    const component: Component = {
      render: (width: number) => renderActivityUpdateProjection(group, member, width, component),
      invalidate() {},
      handleMouse: (event: any) => handleErrorDisclosureMouse(component, event) ?? handleActivityUpdateMouse(group, member, event),
    } as Component;
    if (severity === "error") runtimeErrorDescriptors.set(component, {
      source: "runtime:error", title, content,
    });
    errorChatContainer = mode.chatContainer;
    activityUpdateComponents.set(member.id, component);
    mode.chatContainer.addChild(component);
    mode.ui?.requestRender?.();
    return true;
  };

  const interactiveModePrototype = InteractiveMode.prototype as any;
  const toolsExpansionPatchKey = Symbol.for("pretty-tui.clean-tool-expansion");
  if (!interactiveModePrototype[toolsExpansionPatchKey]) {
    const originalSetToolsExpanded = interactiveModePrototype.setToolsExpanded;
    const originalToggleToolOutputExpansion = interactiveModePrototype.toggleToolOutputExpansion;
    const originalRenderSessionEntries = interactiveModePrototype.renderSessionEntries;
    const originalSwitchTuiMode = interactiveModePrototype.switchTuiMode;
    const originalShowExtensionNotify = interactiveModePrototype.showExtensionNotify;
    const originalToggleThinkingBlockVisibility = interactiveModePrototype.toggleThinkingBlockVisibility;
    const originalShowStatus = interactiveModePrototype.showStatus;
    const originalShowWarning = interactiveModePrototype.showWarning;
    const originalShowError = interactiveModePrototype.showError;
    const originalAddCacheMissNotice = interactiveModePrototype.addCacheMissNotice;
    const originalMaybeShowCacheMissNotice = interactiveModePrototype.maybeShowCacheMissNotice;
    const originalMaybeShowThinkingDropNotice = interactiveModePrototype.maybeShowThinkingDropNotice;
    const originalAddMessageToChat = interactiveModePrototype.addMessageToChat;
    const cacheMessageContexts = new WeakMap<object, any>();
    const cacheNoticeOwners = new WeakMap<object, any>();
    const patchedToggleToolOutputExpansion = function (this: any) {
      if (renderMode !== "clean") {
        return originalToggleToolOutputExpansion.call(this);
      }
      this.showStatus(
        "Activity details expand individually in clean mode\nClick a group, tool, thought, or section to expand/collapse it.",
      );
    };
    const patchedSetToolsExpanded = function (this: any, expanded: boolean) {
      cleanToolsExpanded = expanded;
      nestedTools.clearExpansion();
      collapsedActivityGroups.clear();
      changingAllToolsExpansion = true;
      if (!expanded) {
        cleanCompactToolCallIds.clear();
        revealedActivityGroups.clear();
        expandedThinkingMembers.clear();
      }
      try {
        return originalSetToolsExpanded.call(this, expanded);
      } finally {
        changingAllToolsExpansion = false;
        for (const component of thinkingComponents.values()) component.invalidate?.();
        this.ui?.requestRender?.();
      }
    };

    const patchedRenderSessionEntries = function (this: any, entries: any[], options?: any) {
      currentTui = this.ui;
      errorChatContainer = this.chatContainer;
      fullscreenTui = currentTui?.mode === "fullscreen";
      // buildContextEntries() prepends the latest compaction for model context,
      // while Pi's live compaction UI appends it chronologically. Keep reloads
      // and transcript rebuilds consistent with that live presentation.
      const orderedEntries = orderContextEntriesForTranscript(entries);
      cacheMessageContexts.delete(this);
      // Pi re-derives cache misses on rebuild. Drop old notice projections,
      // including live reasoning notices, while keeping their work groups.
      for (const group of activityTimeline.groups()) {
        for (const member of [...group.members]) {
          if (member.updateKey && isProviderNotice(member.updateKey)) {
            activityTimeline.discardUpdate(member.updateKey);
            activityUpdateComponents.delete(member.id);
            activityUpdateMarkdownComponents.delete(member.id);
          }
        }
      }
      return originalRenderSessionEntries.call(this, orderedEntries, options);
    };

    const patchedSwitchTuiMode = function (this: any, ...args: any[]) {
      const result = originalSwitchTuiMode.apply(this, args);
      currentTui = this.ui;
      fullscreenTui = currentTui?.mode === "fullscreen";
      return result;
    };

    // Pi's own showExtensionNotify only dispatches to showStatus/showWarning/
    // showError, and all three are replaced above. Delegating back to it would
    // therefore re-enter these patches instead of restoring native behaviour,
    // which sent info notifications into the transient UI flash. Route straight
    // to the original method that matches the severity instead.
    const nativeExtensionNotify = function (
      this: any,
      text: string,
      severity: ActivitySeverity,
    ): void {
      const direct = severity === "error"
        ? originalShowError
        : severity === "warning"
          ? originalShowWarning
          : originalShowStatus;
      try {
        if (typeof direct === "function") direct.call(this, text);
        else originalShowExtensionNotify.call(this, text, severity === "info" ? undefined : severity);
      } catch {
        // This host has no transcript to write to. The notification is already
        // recorded in the activity timeline, and it does not belong in the
        // transient UI flash, which only carries Pi UI state messages.
      }
    };

    const patchedShowExtensionNotify = function (
      this: any,
      message: string,
      type?: "info" | "warning" | "error",
    ) {
      const severity: ActivitySeverity = type ?? "info";
      if (renderMode === "full") return nativeExtensionNotify.call(this, message, severity);
      if (!appendRuntimeActivityUpdate(this, message, severity)) {
        nativeExtensionNotify.call(this, message, severity);
      }
    };

    const patchedToggleThinkingBlockVisibility = function (this: any) {
      if (renderMode !== "clean") {
        if (renderMode === "full") {
          this.hideThinkingBlock = fullThinkingHidden;
          fullThinkingHidden = !fullThinkingHidden;
        } else {
          this.hideThinkingBlock = compactThinkingHidden;
          compactThinkingHidden = !compactThinkingHidden;
        }
        return originalToggleThinkingBlockVisibility.call(this);
      }
      // Do not change Pi's persisted hideThinkingBlock setting in clean mode.
      // Thought details use the activity hierarchy instead: click one thought,
      // Keyboard visibility toggles only explain these local controls.
      this.showStatus(
        "Thought details expand individually in clean mode\nClick a thought to expand/collapse its details.",
      );
    };

    const patchedShowStatus = function (this: any, message: string) {
      if (renderMode === "full") return originalShowStatus.call(this, message);
      const [firstLine, ...remainingLines] = String(message).split("\n");
      setLatestActivityStatus({
        title: firstLine || "Status",
        detail: remainingLines.join("\n"),
        severity: "status",
      });
      this.ui?.requestRender?.();
    };

    const patchedShowWarning = function (this: any, message: string) {
      if (renderMode === "full") return originalShowWarning.call(this, message);
      if (!appendRuntimeActivityUpdate(this, message, "warning")) {
        return originalShowWarning.call(this, message);
      }
    };

    const patchedShowError = function (this: any, message: string) {
      if (renderMode === "full") return originalShowError.call(this, message);
      if (!appendRuntimeActivityUpdate(this, message, "error")) {
        return originalShowError.call(this, message);
      }
    };

    // CacheMiss itself carries no assistant/message ID. Bind it at Pi's
    // calling sites, rather than depend on private chat-container children or
    // instanceof checks (these can be wrapped or come from another module).
    const patchedAddMessageToChat = function (this: any, message: any, ...args: any[]) {
      errorChatContainer = this.chatContainer;
      if (message?.role === "assistant") cacheMessageContexts.set(this, message);
      else cacheMessageContexts.delete(this);
      return originalAddMessageToChat.call(this, message, ...args);
    };
    const patchedMaybeShowCacheMissNotice = function (this: any, message: any, ...args: any[]) {
      const previous = cacheMessageContexts.get(this);
      cacheMessageContexts.set(this, message);
      try {
        return originalMaybeShowCacheMissNotice.call(this, message, ...args);
      } finally {
        if (previous) cacheMessageContexts.set(this, previous);
        else cacheMessageContexts.delete(this);
      }
    };

    // Keep notice projections in the same order as their timeline members.
    const mountActivityUpdate = (
      mode: any,
      group: ActivityGroup,
      member: ActivityMember,
      after?: Component,
    ): void => {
      const container = mode?.chatContainer;
      if (activityUpdateComponents.has(member.id)) return;
      // A mode switch can keep existing components rather than rebuild them.
      const component: Component = {
        render: (width: number) => renderActivityUpdateProjection(group, member, width),
        invalidate() {},
        handleMouse: (event: any) => renderMode === "clean"
          ? handleActivityUpdateMouse(group, member, event)
          : undefined,
      } as Component;
      activityUpdateComponents.set(member.id, component);
      const children: Component[] | undefined = container?.children;
      const preceding = after ? children?.indexOf(after) ?? -1 : -1;
      const nextMember = group.members[group.members.indexOf(member) + 1];
      const next = nextMember && activityUpdateComponents.get(nextMember.id);
      const following = next ? children?.indexOf(next) ?? -1 : -1;
      if (children && preceding >= 0) children.splice(preceding + 1, 0, component);
      else if (children && following >= 0) children.splice(following, 0, component);
      else container?.addChild?.(component);
    };

    const addProviderNotice = (
      mode: any, key: string, title: string, content: string, anchor?: ActivityMember,
    ): Component | undefined => {
      const member = (anchor && activityTimeline.addUpdateAfterMember(anchor.id, key, title, content, "warning")) ??
        activityTimeline.addStandaloneUpdate(key, title, content, "warning");
      const group = activityTimeline.groupForMember(member.id);
      if (!group) return undefined;
      const after = anchor?.toolCallId ? mode.pendingTools?.get(anchor.toolCallId) ?? toolComponents.get(anchor.toolCallId)
        : anchor?.messageKey ? thinkingComponents.get(anchor.messageKey) : undefined;
      mountActivityUpdate(mode, group, member, after);
      refreshActivityGroup(group);
      mode.ui?.requestRender?.();
      return activityUpdateComponents.get(member.id);
    };

    // Pi can emit both diagnostics before the assistant's tools enter the timeline.
    flushDeferredProviderNotices = (toolCallId) => {
      if (!pendingProviderNotices.size) return;
      const anchor = toolCallId ? activityTimeline.memberForTool(toolCallId) : undefined;
      if (toolCallId && !anchor) return;
      for (const [key, pending] of pendingProviderNotices) {
        if (toolCallId && !pending.toolCallIds.includes(toolCallId)) continue;
        pendingProviderNotices.delete(key);
        addProviderNotice(pending.mode, key, pending.title, pending.content, anchor);
      }
    };

    const captureProviderNotice = (mode: any, renderNotice: (host: any) => void): string => {
      const nativeNodes: Component[] = [];
      const host = Object.create(mode);
      host.chatContainer = Object.create(mode.chatContainer);
      host.chatContainer.addChild = (node: Component) => nativeNodes.push(node);
      renderNotice(host);
      return nativeNodes.flatMap((node) => node.render(4096))
        .map((line) => stripTerminalSequences(line).trim()).filter(Boolean).join("\n");
    };

    const projectProviderNotice = (mode: any, kind: "cache-miss" | "reasoning-drop", text: string, message: any) => {
      let anchor: ActivityMember | undefined;
      const calls = messageContentItems(message).filter((item: any) => item.type === "toolCall");
      for (let index = calls.length - 1; index >= 0; index--) {
        anchor = activityTimeline.memberForTool(calls[index].id);
        if (anchor) break;
      }
      if (!anchor && message && !visibleAssistantText(message)) {
        anchor = activityTimeline.memberForThinking(assistantMessageKey(message));
      }
      const key = message
        ? `${kind}:${assistantMessageKey(message)}`
        : `runtime:${kind}:${++activityUpdateSequence}`;
      const [title, ...details] = text.split("\n");
      const content = details.join("\n");
      if (!anchor && calls.length > 0) {
        pendingProviderNotices.set(key, { mode, title, content, toolCallIds: calls.map((call: any) => call.id) });
        return undefined;
      }
      const component = addProviderNotice(mode, key, title, content, anchor);
      if (component && message) cacheNoticeOwners.set(component, message);
      return component;
    };

    const patchedMaybeShowThinkingDropNotice = function (this: any, message: any) {
      if (!this.chatContainer?.addChild) return originalMaybeShowThinkingDropNotice.call(this, message);
      const text = captureProviderNotice(this, (host) => originalMaybeShowThinkingDropNotice.call(host, message));
      if (text) projectProviderNotice(this, "reasoning-drop", text, message);
    };

    const patchedAddCacheMissNotice = function (this: any, miss: any) {
      if (!this.chatContainer?.addChild) return originalAddCacheMissNotice.call(this, miss);
      const text = captureProviderNotice(this, (host) => originalAddCacheMissNotice.call(host, miss));
      if (!text) return;

      // A rebuild may have restored later groups already. Use the assistant
      // that owns this notice and stop at any intervening transcript entry.
      const children: any[] = this.chatContainer.children ?? [];
      let message: any = cacheMessageContexts.get(this);
      for (let index = children.length - 1; !message && index >= 0; index--) {
        const child = children[index];
        if (cacheNoticeOwners.has(child)) { message = cacheNoticeOwners.get(child); break; }
        if (child instanceof ToolExecutionComponent) continue;
        if (child instanceof AssistantMessageComponent) { message = (child as any).lastMessage; break; }
        break;
      }
      if (!message && this.streamingComponent && children.includes(this.streamingComponent)) {
        message = this.streamingMessage;
      }
      projectProviderNotice(this, "cache-miss", text, message);
    };

    interactiveModePrototype[toolsExpansionPatchKey] = {
      originalSetToolsExpanded,
      patchedSetToolsExpanded,
      originalToggleToolOutputExpansion,
      patchedToggleToolOutputExpansion,
      originalRenderSessionEntries,
      patchedRenderSessionEntries,
      originalSwitchTuiMode,
      patchedSwitchTuiMode,
      originalShowExtensionNotify,
      patchedShowExtensionNotify,
      originalToggleThinkingBlockVisibility,
      patchedToggleThinkingBlockVisibility,
      originalShowStatus,
      patchedShowStatus,
      originalShowWarning,
      patchedShowWarning,
      originalShowError,
      patchedShowError,
      originalAddCacheMissNotice,
      patchedAddCacheMissNotice,
      originalMaybeShowCacheMissNotice,
      patchedMaybeShowCacheMissNotice,
      originalMaybeShowThinkingDropNotice,
      patchedMaybeShowThinkingDropNotice,
      originalAddMessageToChat,
      patchedAddMessageToChat,
    };
    interactiveModePrototype.setToolsExpanded = patchedSetToolsExpanded;
    interactiveModePrototype.toggleToolOutputExpansion = patchedToggleToolOutputExpansion;
    interactiveModePrototype.renderSessionEntries = patchedRenderSessionEntries;
    interactiveModePrototype.switchTuiMode = patchedSwitchTuiMode;
    interactiveModePrototype.showExtensionNotify = patchedShowExtensionNotify;
    interactiveModePrototype.toggleThinkingBlockVisibility = patchedToggleThinkingBlockVisibility;
    interactiveModePrototype.showStatus = patchedShowStatus;
    interactiveModePrototype.showWarning = patchedShowWarning;
    interactiveModePrototype.showError = patchedShowError;
    if (typeof originalMaybeShowThinkingDropNotice === "function") {
      interactiveModePrototype.maybeShowThinkingDropNotice = patchedMaybeShowThinkingDropNotice;
    }
    if (typeof originalAddCacheMissNotice === "function") {
      interactiveModePrototype.addCacheMissNotice = patchedAddCacheMissNotice;
      if (typeof originalMaybeShowCacheMissNotice === "function") {
        interactiveModePrototype.maybeShowCacheMissNotice = patchedMaybeShowCacheMissNotice;
      }
      if (typeof originalAddMessageToChat === "function") {
        interactiveModePrototype.addMessageToChat = patchedAddMessageToChat;
      }
    }

    pi.on("session_shutdown", () => {
      pendingProviderNotices.clear();
      fullscreenTui = false;
      errorChatContainer = undefined;
      currentTui = undefined;
      clearLatestActivityStatus();
      currentExtensionUi = undefined;
      const patch = interactiveModePrototype[toolsExpansionPatchKey];
      if (!patch) return;
      if (patch.patchedToggleToolOutputExpansion === interactiveModePrototype.toggleToolOutputExpansion) {
        interactiveModePrototype.toggleToolOutputExpansion = patch.originalToggleToolOutputExpansion;
      }
      if (patch.patchedSetToolsExpanded === interactiveModePrototype.setToolsExpanded) {
        interactiveModePrototype.setToolsExpanded = patch.originalSetToolsExpanded;
      }
      if (patch.patchedRenderSessionEntries === interactiveModePrototype.renderSessionEntries) {
        interactiveModePrototype.renderSessionEntries = patch.originalRenderSessionEntries;
      }
      if (patch.patchedSwitchTuiMode === interactiveModePrototype.switchTuiMode) {
        interactiveModePrototype.switchTuiMode = patch.originalSwitchTuiMode;
      }
      if (patch.patchedShowExtensionNotify === interactiveModePrototype.showExtensionNotify) {
        interactiveModePrototype.showExtensionNotify = patch.originalShowExtensionNotify;
      }
      if (patch.patchedToggleThinkingBlockVisibility === interactiveModePrototype.toggleThinkingBlockVisibility) {
        interactiveModePrototype.toggleThinkingBlockVisibility = patch.originalToggleThinkingBlockVisibility;
      }
      if (patch.patchedShowStatus === interactiveModePrototype.showStatus) {
        interactiveModePrototype.showStatus = patch.originalShowStatus;
      }
      if (patch.patchedShowWarning === interactiveModePrototype.showWarning) {
        interactiveModePrototype.showWarning = patch.originalShowWarning;
      }
      if (patch.patchedShowError === interactiveModePrototype.showError) {
        interactiveModePrototype.showError = patch.originalShowError;
      }
      if (patch.patchedAddCacheMissNotice === interactiveModePrototype.addCacheMissNotice) {
        interactiveModePrototype.addCacheMissNotice = patch.originalAddCacheMissNotice;
      }
      if (patch.patchedMaybeShowCacheMissNotice === interactiveModePrototype.maybeShowCacheMissNotice) {
        interactiveModePrototype.maybeShowCacheMissNotice = patch.originalMaybeShowCacheMissNotice;
      }
      if (patch.patchedMaybeShowThinkingDropNotice === interactiveModePrototype.maybeShowThinkingDropNotice) {
        interactiveModePrototype.maybeShowThinkingDropNotice = patch.originalMaybeShowThinkingDropNotice;
      }
      if (patch.patchedAddMessageToChat === interactiveModePrototype.addMessageToChat) {
        interactiveModePrototype.addMessageToChat = patch.originalAddMessageToChat;
      }
      if (
        interactiveModePrototype.setToolsExpanded === patch.originalSetToolsExpanded &&
        interactiveModePrototype.toggleToolOutputExpansion === patch.originalToggleToolOutputExpansion &&
        interactiveModePrototype.renderSessionEntries === patch.originalRenderSessionEntries &&
        interactiveModePrototype.switchTuiMode === patch.originalSwitchTuiMode &&
        interactiveModePrototype.showExtensionNotify === patch.originalShowExtensionNotify &&
        interactiveModePrototype.toggleThinkingBlockVisibility === patch.originalToggleThinkingBlockVisibility &&
        interactiveModePrototype.showStatus === patch.originalShowStatus &&
        interactiveModePrototype.showWarning === patch.originalShowWarning &&
        interactiveModePrototype.showError === patch.originalShowError &&
        interactiveModePrototype.addCacheMissNotice === patch.originalAddCacheMissNotice &&
        interactiveModePrototype.maybeShowCacheMissNotice === patch.originalMaybeShowCacheMissNotice &&
        interactiveModePrototype.maybeShowThinkingDropNotice === patch.originalMaybeShowThinkingDropNotice &&
        interactiveModePrototype.addMessageToChat === patch.originalAddMessageToChat
      ) {
        delete interactiveModePrototype[toolsExpansionPatchKey];
      }
    });
  }

  // Allow same-row horizontal jitter only on our interactive regions. Keep
  // real drags, links, ordinary transcript selection, and multi-click rules native.
  const altScreenPrototype = TuiAltScreen.prototype as any;
  const cleanSummaryClickPatchKey = Symbol.for("pretty-tui.clean-summary-click");
  const cleanSummaryPressKey = Symbol("pretty-tui.clean-summary-press");
  const cleanControlPressKey = Symbol("pretty-tui.control-press");
  if (!altScreenPrototype[cleanSummaryClickPatchKey]) {
    const originalHandleSelectionMouseEvent = altScreenPrototype.handleSelectionMouseEvent;
    const originalHandleMouseEvent = altScreenPrototype.handleMouseEvent;
    const summaryAtPoint = (screen: any, x: number, y: number): boolean => {
      const line = stripTerminalSequences(screen.previousScreen?.[y] ?? "");
      const match = /●\s+(?:Done|Running)\([^)]*\)/.exec(line);
      if (match) {
        const start = visibleWidth(line.slice(0, match.index));
        if (x >= start && x < start + visibleWidth(match[0])) return true;
      }
      const collapse = line.indexOf(collapseLabel);
      const start = visibleWidth(line.slice(0, collapse));
      return renderMode === "clean" && collapse >= 0 && x >= start && x < start + visibleWidth(collapseLabel);
    };
    const interactiveAtPoint = (screen: any, x: number, y: number): boolean => {
      if (screen.hasOverlay?.()) return false;
      if (getOsc8LinkAtColumn(screen.previousScreen?.[y] ?? "", x)) return false;
      const visit = (box: any): boolean => {
        if (!box?.rect || !box?.clip || x < box.clip.x || y < box.clip.y ||
          x >= box.clip.x + box.clip.width || y >= box.clip.y + box.clip.height) return false;
        if ((box.children ?? []).some(visit)) return true;
        const hitTest = mouseClickHitTests.get(box.component);
        return Boolean(hitTest?.({
          x: x - box.rect.x, y: y - box.rect.y,
          width: box.rect.width, height: box.rect.height,
        }));
      };
      return visit(screen.currentLayout?.root) || summaryAtPoint(screen, x, y);
    };
    const withinTolerance = (press: any, event: any): boolean =>
      event.y === press.y && Math.abs(event.x - press.x) <= 2;
    const isUnmodifiedLeftPress = (event: any): boolean =>
      !event.release && (event.button & (32 | 64 | 4 | 8 | 16)) === 0 && (event.button & 3) === 0;
    // Copy controls can consume press, bypassing the selection handler entirely.
    const patchedHandleMouseEvent = function (this: any, event: any) {
      if (isUnmodifiedLeftPress(event)) {
        if (interactiveAtPoint(this, event.x, event.y)) this[cleanControlPressKey] = { x: event.x, y: event.y };
        else delete this[cleanControlPressKey];
      } else {
        const press = this[cleanControlPressKey];
        if (press && this.mousePressTarget && !this.mouseCapture) {
          if ((event.button & 32) !== 0 && withinTolerance(press, event)) return;
          if (event.release) {
            delete this[cleanControlPressKey];
            if (withinTolerance(press, event)) {
              return originalHandleMouseEvent.call(this, { ...event, x: press.x });
            }
          } else delete this[cleanControlPressKey];
        }
        if (event.release || (event.button & 64) !== 0) delete this[cleanControlPressKey];
      }
      return originalHandleMouseEvent.call(this, event);
    };
    const patchedHandleSelectionMouseEvent = function (this: any, event: any) {
      const isMotion = (event.button & 32) !== 0;
      const isLeftPress = isUnmodifiedLeftPress(event);
      if (isLeftPress) {
        if (interactiveAtPoint(this, event.x, event.y)) {
          this[cleanSummaryPressKey] = { x: event.x, y: event.y };
        } else {
          delete this[cleanSummaryPressKey];
        }
        return originalHandleSelectionMouseEvent.call(this, event);
      }

      const press = this[cleanSummaryPressKey];
      if (press) {
        const withinClickTolerance = withinTolerance(press, event);
        if (isMotion && withinClickTolerance) {
          return;
        }
        if (event.release) {
          delete this[cleanSummaryPressKey];
          if (withinClickTolerance) {
            return originalHandleSelectionMouseEvent.call(this, { ...event, x: press.x });
          }
        } else if (isMotion) {
          delete this[cleanSummaryPressKey];
        }
      }
      return originalHandleSelectionMouseEvent.call(this, event);
    };

    altScreenPrototype[cleanSummaryClickPatchKey] = {
      originalHandleSelectionMouseEvent,
      patchedHandleSelectionMouseEvent,
      originalHandleMouseEvent,
      patchedHandleMouseEvent,
    };
    altScreenPrototype.handleSelectionMouseEvent = patchedHandleSelectionMouseEvent;
    altScreenPrototype.handleMouseEvent = patchedHandleMouseEvent;

    pi.on("session_shutdown", () => {
      const patch = altScreenPrototype[cleanSummaryClickPatchKey];
      if (patch?.patchedHandleMouseEvent === altScreenPrototype.handleMouseEvent) {
        altScreenPrototype.handleMouseEvent = patch.originalHandleMouseEvent;
      }
      if (patch?.patchedHandleSelectionMouseEvent === altScreenPrototype.handleSelectionMouseEvent) {
        altScreenPrototype.handleSelectionMouseEvent = patch.originalHandleSelectionMouseEvent;
      }
      if (
        patch &&
        altScreenPrototype.handleSelectionMouseEvent === patch.originalHandleSelectionMouseEvent &&
        altScreenPrototype.handleMouseEvent === patch.originalHandleMouseEvent
      ) {
        delete altScreenPrototype[cleanSummaryClickPatchKey];
      }
    });
  }

  // Refine Pi's Markdown presentation while preserving its parser and themes.
  const markdownPrototype = Markdown.prototype as any;
  const codeBlockPatchKey = Symbol.for("pretty-tui.code-blocks");
  const codeBlockCollectionKey = Symbol("pretty-tui.code-block-collection");
  const codeBlockRegionsKey = Symbol("pretty-tui.code-block-regions");
  const transcriptMarkdownStateKey = Symbol("pretty-tui.transcript-markdown-state");
  if (!markdownPrototype[codeBlockPatchKey]) {
    // Pi 1.5 reuses rendered top-level blocks while text streams. Keep copy
    // descriptors with each native block's highlighting-cache identity, weakly,
    // so reused pixels retain their hit regions without disabling that cache.
    const blockCopyDescriptors = new WeakMap<object, { generation: number; blocks: any[] }>();
    let copyRenderGeneration = 0;
    const originalInvalidate = markdownPrototype.invalidate;
    const originalRender = markdownPrototype.render;
    const originalRenderToken = markdownPrototype.renderToken;
    const originalHandleMouse = markdownPrototype.handleMouse;
    const stripTerminalStyles = (value: string): string =>
      value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

    const patchedInvalidate = function (this: any) {
      delete this[codeBlockCollectionKey];
      delete this[codeBlockRegionsKey];
      return originalInvalidate.call(this);
    };

    const copyRows = new WeakMap<object, { source: readonly string[]; padding: number; lines: readonly string[] }>();
    const selectableMarkdown = (owner: any, source: readonly string[]) => {
      if (!selectionMetadataActive()) return source;
      const padding = Math.max(0, Number(owner.paddingX) || 0);
      if (!padding) return source;
      const cached = copyRows.get(owner);
      if (cached?.source === source && cached.padding === padding) return cached.lines;
      const lines = source.map(line => {
        const width = visibleWidth(line);
        return selectableRow(line, width, [[Math.min(padding, width), Math.max(Math.min(padding, width), width - padding)]]);
      });
      copyRows.set(owner, { source, padding, lines });
      return lines;
    };

    const patchedRender = function (this: any, width: number): readonly string[] {
      const scoped = transcriptMarkdownActive();
      mouseClickHitTests.set(this, (event) => codeBlockCopyEnabled && fullscreenTui &&
        this[transcriptMarkdownStateKey] === true &&
        (this[codeBlockRegionsKey] ?? []).some((region: any) =>
          event.y === region.y && event.x >= region.xStart && event.x < region.xEnd));
      if (this[transcriptMarkdownStateKey] !== scoped) {
        delete this[codeBlockCollectionKey];
        delete this[codeBlockRegionsKey];
        originalInvalidate.call(this);
        this[transcriptMarkdownStateKey] = scoped;
      }
      if (!scoped) return originalRender.call(this, width);

      const needsRender =
        !this.cachedLines || this.cachedText !== this.text || this.cachedWidth !== width;
      if (needsRender) this[codeBlockCollectionKey] = Object.assign([], { generation: ++copyRenderGeneration });

      const lines = originalRender.call(this, width);
      if (!needsRender) return selectableMarkdown(this, lines);

      const regions: Array<{ xStart: number; xEnd: number; y: number; code: string }> = [];
      let searchFrom = 0;
      const nativeBlocks = this.blocks?.deref();
      const nativeTokens = this.cachedTokens?.deref()?.tokens;
      const copyBlocks = nativeBlocks && nativeTokens
        ? nativeTokens.flatMap((token: any) => {
            const block = nativeBlocks.get(token.raw);
            return block ? blockCopyDescriptors.get(block.highlightedCode)?.blocks ?? [] : [];
          })
        : this[codeBlockCollectionKey] ?? [];
      for (const block of copyBlocks) {
        let headerLine = -1;
        for (let lineIndex = searchFrom; lineIndex < lines.length; lineIndex += 1) {
          const renderedLine = lines[lineIndex] ?? "";
          if (
            renderedLine.includes(block.styledTopRule) ||
            stripTerminalStyles(renderedLine).includes(block.topRule)
          ) {
            headerLine = lineIndex;
            break;
          }
        }
        if (headerLine < 0) continue;

        regions.push({
          xStart: Number(this.paddingX ?? 0) + block.buttonStart,
          xEnd: Number(this.paddingX ?? 0) + block.buttonStart + block.buttonWidth,
          y: headerLine,
          code: block.code,
        });
        searchFrom = headerLine + 1;
      }
      this[codeBlockRegionsKey] = regions;
      delete this[codeBlockCollectionKey];
      return selectableMarkdown(this, lines);
    };

    const patchedRenderToken = function (
      this: any,
      token: any,
      width: number,
      nextTokenType?: string,
      styleContext?: any,
    ): string[] {
      if (!transcriptMarkdownActive()) {
        return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
      }

      if (token?.type === "heading") {
        const level = Math.max(1, Math.min(6, Number(token.depth) || 1));
        const maxWidth = Math.max(1, width);
        const addHeadingSpacing = (lines: string[]) => {
          if (nextTokenType && nextTokenType !== "space") lines.push("");
          return lines;
        };
        const headingStyle = (text: string) => this.theme.heading(text);
        // Descending emphasis: framed H1, underlined H2, bold H3,
        // plain H4, decorative H5, and quote-colored italic H6.
        const titleStyle =
          level === 1 || level === 2
            ? (text: string) => headingStyle(this.theme.bold(this.theme.underline(text)))
            : level === 3
              ? (text: string) => headingStyle(this.theme.bold(text))
              : level === 4 || level === 5
                ? headingStyle
                : (text: string) => this.theme.quote(this.theme.italic(text));
        const titleContext = withNativeEmphasis({
          applyText: titleStyle,
          stylePrefix: this.getStylePrefix(titleStyle),
        });
        const title = this.renderInlineTokens(token.tokens || [], titleContext);

        if (level === 1 && maxWidth >= 6) {
          const maximumInnerWidth = maxWidth - 4;
          const titleLines = wrapTextWithAnsi(title, Math.max(1, maximumInnerWidth));
          const innerWidth = Math.max(
            1,
            ...titleLines.map((line: string) => visibleWidth(line)),
          );
          const frameWidth = Math.min(maxWidth, innerWidth + 4);
          const frameStyle = (text: string) => headingStyle(this.theme.bold(text));
          const lines = [
            frameStyle(`╔${"═".repeat(frameWidth - 2)}╗`),
            ...titleLines.map((line: string) => {
              const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(line)));
              return frameStyle("║ ") + line + frameStyle(`${padding} ║`);
            }),
            frameStyle(`╚${"═".repeat(frameWidth - 2)}╝`),
          ];
          return addHeadingSpacing(lines);
        }

        if (level === 5 && maxWidth >= 8) {
          const prefix = "┄┄ ";
          const suffix = " ┄┄";
          const contentWidth = Math.max(
            1,
            maxWidth - visibleWidth(prefix) - visibleWidth(suffix),
          );
          const wrapped = wrapTextWithAnsi(title, contentWidth);
          const lines = wrapped.map((line: string, index: number) => {
            const left = index === 0 ? this.theme.heading(prefix) : " ".repeat(visibleWidth(prefix));
            const right = index === wrapped.length - 1 ? this.theme.heading(suffix) : "";
            return left + line + right;
          });
          return addHeadingSpacing(lines);
        }

        return addHeadingSpacing(wrapTextWithAnsi(title, maxWidth));
      }

      if (token?.type !== "code") {
        return [
          ...originalRenderToken.call(this, token, width, nextTokenType, styleContext),
          ...gapRowsAfterBlock(token?.type, nextTokenType),
        ];
      }

      const maxWidth = Math.max(1, width);
      const code = String(token.text ?? "");
      const useRoundedFrame = maxWidth >= 8;
      const maximumCodeWidth = useRoundedFrame ? maxWidth - 4 : maxWidth;
      const highlighted = this.theme.highlightCode
        ? this.theme.highlightCode(code, token.lang)
        : code.split("\n").map((line: string) => this.theme.codeBlock(line));
      const codeLines: string[] = [];
      for (const line of highlighted.length > 0 ? highlighted : [""]) {
        const wrapped = wrapTextWithAnsi(line, maximumCodeWidth);
        codeLines.push(...(wrapped.length > 0 ? wrapped : [""]));
      }

      if (!useRoundedFrame) {
        if (nextTokenType && nextTokenType !== "space") codeLines.push("");
        return codeLines;
      }

      const copyLabel = "[Copy]";
      const showCopyButton = codeBlockCopyEnabled && fullscreenTui && maxWidth >= 18;
      const topSuffix = showCopyButton ? ` ${copyLabel} ╮` : "╮";
      const rawLanguage = typeof token.lang === "string" ? token.lang.trim() : "";
      const language = rawLanguage.split(/\s+/, 1)[0] || "code";
      const label = truncateToWidth(
        language,
        Math.max(1, maxWidth - visibleWidth(topSuffix) - 7),
        "…",
      );
      const topPrefix = `╭─ ${label} `;
      const contentWidth = codeLines.reduce(
        (widest, line) => Math.max(widest, visibleWidth(line)),
        0,
      );
      const minimumFrameWidth = visibleWidth(topPrefix) + 3 + visibleWidth(topSuffix);
      const frameWidth = Math.min(maxWidth, Math.max(contentWidth + 4, minimumFrameWidth));
      const fillWidth = Math.max(
        0,
        frameWidth - visibleWidth(topPrefix) - visibleWidth(topSuffix),
      );
      const buttonStart = visibleWidth(topPrefix) + fillWidth + (showCopyButton ? 1 : 0);
      const topRule = topPrefix + "─".repeat(fillWidth) + topSuffix;
      const frameBorder = (text: string) => currentExtensionUi?.theme?.fg
        ? currentExtensionUi.theme.fg("borderMuted", text)
        : this.theme.codeBlockBorder(text);
      // Keep labels and Copy at their original contrast; soften only the frame.
      const styledTopRule = frameBorder("╭─ ") + this.theme.codeBlockBorder(label + " ") +
        frameBorder("─".repeat(fillWidth)) +
        (showCopyButton ? this.theme.codeBlockBorder(` ${copyLabel} `) : "") + frameBorder("╮");
      const framedCodeWidth = Math.max(1, frameWidth - 4);
      const lines = [
        selectableRow(styledTopRule, frameWidth, []),
        ...codeLines.map((line) => selectableRow(
          frameBorder("│ ") + line +
          " ".repeat(Math.max(0, framedCodeWidth - visibleWidth(line))) + frameBorder(" │"),
          frameWidth, [[2, frameWidth - 2]])),
        selectableRow(frameBorder(`╰${"─".repeat(Math.max(0, frameWidth - 2))}╯`), frameWidth, []),
      ];

      if (showCopyButton && Array.isArray(this[codeBlockCollectionKey])) {
        const descriptor = {
          buttonStart,
          buttonWidth: visibleWidth(copyLabel),
          code,
          styledTopRule,
          topRule,
        };
        const collection = this[codeBlockCollectionKey] as any[] & { generation: number };
        collection.push(descriptor);
        if (this.blockHighlightedCode) {
          let cached = blockCopyDescriptors.get(this.blockHighlightedCode);
          if (!cached || cached.generation !== collection.generation) {
            cached = { generation: collection.generation, blocks: [] };
            blockCopyDescriptors.set(this.blockHighlightedCode, cached);
          }
          cached.blocks.push(descriptor);
        }
      }
      if (nextTokenType && nextTokenType !== "space") lines.push("");
      return lines;
    };

    const patchedHandleMouse = function (this: any, event: TuiMouseEvent) {
      // Fullscreen layout hit-testing may dispatch directly to this Markdown
      // leaf instead of traversing AssistantMessageComponent.handleMouse. The
      // most recent render therefore records whether this instance belongs to
      // the main transcript; dynamic render scope alone is not sufficient.
      const transcriptOwned = transcriptMarkdownActive() || this[transcriptMarkdownStateKey] === true;
      if (!transcriptOwned) {
        delete this[codeBlockRegionsKey];
        return originalHandleMouse?.call(this, event);
      }
      if (codeBlockCopyEnabled && fullscreenTui && event.button === "left" && (event.type === "press" || event.type === "click")) {
        const region = (this[codeBlockRegionsKey] ?? []).find(
          (candidate: any) =>
            event.y === candidate.y && event.x >= candidate.xStart && event.x < candidate.xEnd,
        );
        if (region) {
          if (event.type === "click") copyTranscriptText(region.code);
          return { handled: true, render: false };
        }
      }
      return originalHandleMouse?.call(this, event);
    };

    markdownPrototype[codeBlockPatchKey] = {
      originalHandleMouse,
      originalInvalidate,
      originalRender,
      originalRenderToken,
      patchedHandleMouse,
      patchedInvalidate,
      patchedRender,
      patchedRenderToken,
    };
    markdownPrototype.invalidate = patchedInvalidate;
    markdownPrototype.render = patchedRender;
    markdownPrototype.renderToken = patchedRenderToken;
    markdownPrototype.handleMouse = patchedHandleMouse;

    pi.on("session_shutdown", () => {
      const patch = markdownPrototype[codeBlockPatchKey];
      if (patch?.patchedInvalidate === markdownPrototype.invalidate) {
        markdownPrototype.invalidate = patch.originalInvalidate;
      }
      if (patch?.patchedRender === markdownPrototype.render) {
        markdownPrototype.render = patch.originalRender;
      }
      if (patch?.patchedRenderToken === markdownPrototype.renderToken) {
        markdownPrototype.renderToken = patch.originalRenderToken;
      }
      if (patch?.patchedHandleMouse === markdownPrototype.handleMouse) {
        if (patch.originalHandleMouse) markdownPrototype.handleMouse = patch.originalHandleMouse;
        else delete markdownPrototype.handleMouse;
      }
      if (
        patch &&
        markdownPrototype.invalidate === patch.originalInvalidate &&
        markdownPrototype.render === patch.originalRender &&
        markdownPrototype.renderToken === patch.originalRenderToken &&
        markdownPrototype.handleMouse === patch.originalHandleMouse
      ) {
        delete markdownPrototype[codeBlockPatchKey];
      }
    });
  }

  const listPatchKey = Symbol.for("pretty-tui.list-bullets");
  if (!markdownPrototype[listPatchKey]) {
    const originalRenderList = markdownPrototype.renderList;
    const patchedRenderList = function (
      this: any,
      token: any,
      depth: number,
      width: number,
      styleContext?: any,
    ): string[] {
      const originalListBullet = this.theme.listBullet;
      this.theme.listBullet = (marker: string) =>
        originalListBullet(marker.replace(/^- /, "• "));
      try {
        if (!transcriptMarkdownActive()) {
          return originalRenderList.call(this, token, depth, width, styleContext);
        }
        return renderSpacedList(token, (singleItemList) =>
          originalRenderList.call(this, singleItemList, depth, width, styleContext));
      } finally {
        this.theme.listBullet = originalListBullet;
      }
    };

    markdownPrototype[listPatchKey] = { originalRenderList, patchedRenderList };
    markdownPrototype.renderList = patchedRenderList;

    pi.on("session_shutdown", () => {
      const patch = markdownPrototype[listPatchKey];
      if (patch?.patchedRenderList === markdownPrototype.renderList) {
        markdownPrototype.renderList = patch.originalRenderList;
      }
      if (patch) delete markdownPrototype[listPatchKey];
    });
  }

  const inlineEmphasisPatchKey = Symbol.for("pretty-tui.inline-emphasis");
  if (config.markdownEmphasis !== "native" && !markdownPrototype[inlineEmphasisPatchKey]) {
    const originalRenderInlineTokens = markdownPrototype.renderInlineTokens;
    const patchedRenderInlineTokens = function (
      this: any,
      tokens: InlineToken[],
      styleContext?: InlineStyleContext,
    ): string {
      const theme = currentExtensionUi?.theme;
      if (!transcriptMarkdownActive() || !assistantBodyMarkdown.has(this) || !theme?.fg) {
        return originalRenderInlineTokens.call(this, tokens, styleContext);
      }
      return originalRenderInlineTokens.call(
        this,
        tokens,
        themedInlineContext(tokens, styleContext ?? this.getDefaultInlineStyleContext(), theme),
      );
    };

    markdownPrototype[inlineEmphasisPatchKey] = { originalRenderInlineTokens, patchedRenderInlineTokens };
    markdownPrototype.renderInlineTokens = patchedRenderInlineTokens;

    pi.on("session_shutdown", () => {
      const patch = markdownPrototype[inlineEmphasisPatchKey];
      if (patch?.patchedRenderInlineTokens === markdownPrototype.renderInlineTokens) {
        markdownPrototype.renderInlineTokens = patch.originalRenderInlineTokens;
      }
      if (patch) delete markdownPrototype[inlineEmphasisPatchKey];
    });
  }

  const textContent = (result: any): string =>
    result.content
      ?.filter((item: any) => item.type === "text")
      .map((item: any) => item.text)
      .join("\n") ?? "";

  const nonEmptyLines = (value: string): number =>
    value ? value.split("\n").filter((line) => line.length > 0).length : 0;

  // Normalize display values only; null means omitted, as in native Pi labels.
  // Malformed values hide the range rather than inventing line numbers.
  const readLineRange = (offset: unknown, limit: unknown): string => {
    if (offset == null && limit == null) return "";
    const parse = (value: unknown): number | undefined => {
      if (typeof value === "string" && value.trim() !== "") value = Number(value);
      return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    };
    const start = offset == null ? 1 : parse(offset);
    if (start === undefined) return "";
    if (limit == null) return ` · lines ${start}+`;
    const count = parse(limit);
    if (count === undefined) return "";
    return ` · lines ${start}–${start + count - 1}`;
  };

  type DisplayValue = string | (() => string);
  type DisplayRow = {
    prefix: DisplayValue;
    continuation?: DisplayValue;
    content: DisplayValue;
    singleLine?: boolean;
    background?: (text: string) => string;
  };

  /**
   * Wrap content separately from its prefix. Text's normal word wrapping can
   * leave a bullet by itself and drops tree guides on continuation lines.
   */
  const block = (rows: DisplayRow[]) => ({
    render(width: number): string[] {
      const rendered: string[] = [];

      for (const row of rows) {
        const prefix = typeof row.prefix === "function" ? row.prefix() : row.prefix;
        const content = typeof row.content === "function" ? row.content() : row.content;
        if (row.singleLine) {
          const inline = content.replace(/\r\n|\r|\n/g, " ");
          rendered.push(truncateToWidth(prefix + inline, Math.max(1, width), "…"));
          continue;
        }
        const rawContinuation = row.continuation ?? " ".repeat(visibleWidth(prefix));
        const continuation = typeof rawContinuation === "function" ? rawContinuation() : rawContinuation;
        const prefixWidth = Math.max(visibleWidth(prefix), visibleWidth(continuation));
        const contentWidth = Math.max(1, width - prefixWidth);
        const wrapped = wrapTextWithAnsi(content || " ", contentWidth);

        const paint = (line: string) => row.background
          ? row.background(line + " ".repeat(Math.max(0, contentWidth - visibleWidth(line)))) : line;
        const corner = renderMode === "clean" ? stripTerminalSequences(prefix).indexOf("└") : -1;
        if (corner >= 0 && wrapped.length > 1) {
          // Close the branch on the final physical row, not the first row of
          // a logical source line that may wrap or contain explicit newlines.
          const column = visibleWidth(stripTerminalSequences(prefix).slice(0, corner));
          const guide = (symbol: string) => sliceByColumn(continuation, 0, column) +
            defaultActivityTheme().fg("dim", symbol) +
            sliceByColumn(continuation, column + 1, Math.max(0, visibleWidth(continuation) - column - 1));
          rendered.push(prefix.replace("└", "│") + paint(wrapped[0] ?? ""));
          for (let index = 1; index < wrapped.length; index++) {
            rendered.push(guide(index === wrapped.length - 1 ? "└" : "│") + paint(wrapped[index]));
          }
        } else {
          rendered.push(prefix + paint(wrapped[0] ?? ""));
          for (const line of wrapped.slice(1)) rendered.push(continuation + paint(line));
        }
      }

      return rendered;
    },
    invalidate() {},
  } satisfies Component);

  type ToolStatus = "running" | "success" | "error";
  const setStatus = (context: any, status: ToolStatus) => {
    context.state.compactToolStatus = status;
  };

  const callRow = (theme: any, name: string, detail: string, state: any, expanded = false): DisplayRow => ({
    singleLine: renderMode === "clean" && !expanded,
    prefix: () => {
      const status = (state.compactToolStatus ?? "running") as ToolStatus;
      const color = status === "success" ? "success" : status === "error" ? "error" : "dim";
      if (renderMode === "compact") return name === "bash" ? theme.fg("toolTitle", "$ ") : "";
      return theme.fg(color, "● ");
    },
    continuation: renderMode === "clean" && expanded ? theme.fg("dim", "│ ") :
      renderMode === "compact" && name !== "bash" ? "" : "  ",
    content: renderMode === "compact" ? theme.fg("muted", detail) :
      theme.fg("text", theme.bold(name)) +
      theme.fg("dim", "(") +
      theme.fg(renderMode === "clean" && expanded ? "text" : "muted", detail) +
      theme.fg("dim", ")"),
  });

  const call = (theme: any, name: string, detail: string, state: any, expanded = false) =>
    block([callRow(theme, name, detail, state, expanded)]);

  const writeCall = (theme: any, name: string, path: string, content: string, expanded: boolean, state: any) => {
    const lines = content.replace(/\t/g, "    ").split("\n");
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

    const total = lines.length;
    const shown = lines.slice(0, expanded ? total : 10);
    const remaining = total - shown.length;
    const rows: DisplayRow[] = [
      callRow(theme, name, `${path} · ${total} ${total === 1 ? "line" : "lines"}`, state, expanded),
    ];

    for (let index = 0; index < shown.length; index++) {
      const isLast = index === shown.length - 1 && remaining === 0;
      rows.push({
        prefix: theme.fg("dim", isLast ? "   └ " : "   │ "),
        continuation: isLast ? "     " : theme.fg("dim", "   │ "),
        content: theme.fg("toolOutput", shown[index] || " "),
      });
    }

    if (remaining > 0) {
      rows.push({
        prefix: theme.fg("muted", "   └ "),
        continuation: "     ",
        content: theme.fg("muted", `… ${remaining} more ${remaining === 1 ? "line" : "lines"}`),
      });
    }

    return block(rows);
  };

  const result = (
    theme: any,
    summary: string,
    output = "",
    expanded = false,
    error = false,
    summaryIsStyled = false,
    outputStyle: (line: string) => string = (line) => theme.fg("dim", line),
    outputLayout?: (line: string) => DisplayRow,
  ) => {
    const rows: DisplayRow[] = [{
      prefix: theme.fg("dim", "└  "),
      continuation: "   ",
      content: summaryIsStyled ? summary : theme.fg(error ? "error" : "toolOutput", summary),
    }];

    if (expanded && output) {
      const lines = output.split("\n");
      while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
      const shown = lines.slice(0, 40);
      const omitted = lines.length - shown.length;
      for (let index = 0; index < shown.length; index++) {
        const isLast = index === shown.length - 1 && omitted === 0;
        const layout = outputLayout?.(shown[index]);
        rows.push({
          prefix: theme.fg("dim", isLast ? "   └ " : "   │ ") + (layout?.prefix ?? ""),
          continuation: (isLast ? "     " : theme.fg("dim", "   │ ")) + (layout?.continuation ?? ""),
          content: layout?.content ?? outputStyle(shown[index] || " "),
          background: layout?.background,
        });
      }
      if (omitted > 0) {
        rows.push({
          prefix: theme.fg("muted", "   └ "),
          continuation: "     ",
          content: theme.fg("muted", `… ${omitted} more lines`),
        });
      }
    }

    return block(rows);
  };

  // Pi's render context always carries the authoritative failure flag
  // (tool-execution.js builds it from result.isError). A tool's own output text
  // must never decide this: `grep -n Error`, `cat error.log`, or a test runner
  // printing "failed 0" would otherwise mark a successful call as failed.
  const isError = (renderContext: any): boolean => Boolean(renderContext?.isError);

  const partialResult = (context: any, theme: any, label: string): Component => {
    setStatus(context, "running");
    return result(theme, label);
  };

  const terminalOutputLines = (output: string): string[] => {
    const lines: string[] = [];
    let current = "";

    for (let index = 0; index < output.length; index++) {
      const char = output[index];
      if (char === "\r") {
        if (output[index + 1] === "\n") {
          lines.push(current);
          current = "";
          index++;
        } else {
          // A bare carriage return redraws the current terminal line. Progress
          // bars such as tqdm use this to update in place.
          current = "";
        }
      } else if (char === "\n") {
        lines.push(current);
        current = "";
      } else {
        current += char;
      }
    }

    if (current) lines.push(current);
    return lines;
  };

  const bashResult = (
    context: any,
    theme: any,
    summary: string,
    output: string,
    expanded: boolean,
    status: ToolStatus,
  ): Component => {
    setStatus(context, status);
    const lines = terminalOutputLines(output);
    const shown = expanded ? lines : lines.slice(-5);
    const omitted = lines.length - shown.length;
    const rows: DisplayRow[] = [{
      prefix: theme.fg("dim", "└  "),
      continuation: "   ",
      content: theme.fg(status === "error" ? "error" : "toolOutput", summary),
    }];

    if (omitted > 0) {
      rows.push({
        prefix: theme.fg("muted", "   │ "),
        continuation: theme.fg("muted", "   │ "),
        content: theme.fg("muted", `… ${omitted} earlier ${omitted === 1 ? "line" : "lines"}`),
      });
    }

    for (let index = 0; index < shown.length; index++) {
      const isLast = index === shown.length - 1;
      rows.push({
        prefix: theme.fg("dim", isLast ? "   └ " : "   │ "),
        continuation: isLast ? "     " : theme.fg("dim", "   │ "),
        content: theme.fg("toolOutput", shown[index] || " "),
      });
    }

    return block(rows);
  };

  const completeStatus = (context: any): boolean => {
    const failed = isError(context);
    setStatus(context, failed ? "error" : "success");
    return failed;
  };

  type ToolSummaryGroup = {
    count: number;
    failed: number;
    thoughtCount?: number;
    lastToolCallId: string;
    toolCallIds?: string[];
    activity?: string;
  };
  type ToolSummaryData = {
    count?: number;
    failed?: number;
    thoughtCount?: number;
    /** Identifies the last tool component for older single-group entries. */
    lastToolCallId?: string;
    /** All groups from a run, used to restore summaries after reload. */
    groups?: ToolSummaryGroup[];
  };
  type ToolActivityHold = {
    toolCallId: string;
    name: string;
    until: number;
    after: string;
    started: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };
  const settledSummaries = new Map<string, {
    count: number;
    failed: number;
    thoughtCount: number;
    activity: DisplayValue;
  }>();
  const toolActivityHolds = new Map<string, ToolActivityHold>();
  const legacySummaryLastToolCallIds = new Map<string, string>();
  const knownToolCallIds = new Set<string>();
  type CleanRunState = {
    activeToolCallId?: string;
    lastCompletedToolCallId?: string;
    activeToolName?: string;
    activity?: string;
    requestRender?: () => void;
    count: number;
    failed: number;
    currentToolCallIds: string[];
    activeToolCallIds: Set<string>;
    groups: ToolSummaryGroup[];
    active: boolean;
    settled: boolean;
  };
  const cleanRun: CleanRunState = {
    count: 0,
    failed: 0,
    currentToolCallIds: [],
    activeToolCallIds: new Set(),
    groups: [],
    active: false,
    settled: false,
  };

  const clearToolActivityHolds = () => {
    for (const hold of toolActivityHolds.values()) {
      if (hold.timer) clearTimeout(hold.timer);
    }
    toolActivityHolds.clear();
  };

  const heldActivity = (hold: ToolActivityHold): string =>
    Date.now() < hold.until ? hold.name : hold.after;

  const scheduleToolActivityRelease = (hold: ToolActivityHold) => {
    if (hold.timer) clearTimeout(hold.timer);
    const delay = Math.max(0, hold.until - Date.now());
    hold.timer = setTimeout(() => {
      hold.timer = undefined;
      if (Date.now() < hold.until) {
        scheduleToolActivityRelease(hold);
        return;
      }
      if (toolActivityHolds.get(hold.toolCallId) === hold) {
        toolActivityHolds.delete(hold.toolCallId);
      }
      if (cleanRun.lastCompletedToolCallId === hold.toolCallId && !cleanRun.activeToolCallId) {
        cleanRun.activeToolName = undefined;
        cleanRun.activity = hold.after;
      }
      cleanRun.requestRender?.();
    }, delay);
  };

  const beginToolActivity = (toolCallId: string, name: string, started = false) => {
    const previous = toolActivityHolds.get(toolCallId);
    if (previous) {
      if (previous.timer) clearTimeout(previous.timer);
      previous.name = name;
      previous.started ||= started;
      cleanRun.activeToolName = name;
      cleanRun.activity = name;
      return;
    }
    const startedAt = Date.now();
    toolActivityHolds.set(toolCallId, {
      toolCallId,
      name,
      until: startedAt + CLEAN_TOOL_ACTIVITY_MIN_MS,
      after: "thinking",
      started,
    });
    cleanRun.activeToolName = name;
    cleanRun.activity = name;
  };

  const holdToolActivity = (toolCallId: string, name: string) => {
    let hold = toolActivityHolds.get(toolCallId);
    if (!hold) {
      const now = Date.now();
      hold = {
        toolCallId,
        name,
        until: now + CLEAN_TOOL_ACTIVITY_MIN_MS,
        after: "thinking",
        started: true,
      };
      toolActivityHolds.set(toolCallId, hold);
    }
    hold.name = name;
    hold.started = true;
    hold.after = "thinking";
    scheduleToolActivityRelease(hold);
  };

  const activityValueForHold = (toolCallId: string, after: string): DisplayValue => {
    const hold = toolActivityHolds.get(toolCallId);
    if (!hold) return after;
    hold.after = after;
    return () => heldActivity(hold);
  };

  const liveCleanToolCount = (): number =>
    Math.max(cleanRun.count, cleanRun.currentToolCallIds.length);

  const thoughtCountForTool = (toolCallId: string | undefined): number =>
    toolCallId ? activityTimeline.groupForTool(toolCallId)?.thoughtCount ?? 0 : 0;

  const currentCleanActivity = (): string => {
    if (cleanRun.activeToolCallId) {
      return cleanRun.activeToolName ?? cleanRun.activity ?? "thinking";
    }
    if (cleanRun.lastCompletedToolCallId) {
      const hold = toolActivityHolds.get(cleanRun.lastCompletedToolCallId);
      if (hold) return heldActivity(hold);
    }
    return cleanRun.activeToolName ?? cleanRun.activity ?? (cleanRun.active ? "thinking" : "done");
  };

  pi.on("session_shutdown", clearToolActivityHolds);

  // A tool component can be created from the streamed assistant message
  // before Pi dispatches tool_execution_start. Mark its activity at the
  // component's own execution boundary too, so the first clean render names it.
  const toolExecutionPrototype = ToolExecutionComponent.prototype as any;
  const toolExecutionPatchKey = Symbol.for("pretty-tui.clean-tool-execution");
  if (!toolExecutionPrototype[toolExecutionPatchKey]) {
    const originalMarkExecutionStarted = toolExecutionPrototype.markExecutionStarted;
    const originalSetExpanded = toolExecutionPrototype.setExpanded;
    const originalToolRender = toolExecutionPrototype.render;
    const originalToolHandleMouse = toolExecutionPrototype.handleMouse;
    const renderedModeKey = Symbol("pretty-tui.tool-rendered-mode");
    const cleanChildRenderCacheKey = Symbol("pretty-tui.clean-child-render-cache");
    const standaloneViews = new WeakMap<object, { projection: ToolProjection; offset: number; width: number }>();
    const projectTool = (owner: any, width: number, theme: any, mode: "compact" | "full") =>
      renderToolProjection(owner, width, theme, {
        mode, nested: nestedTools, nestedExpanded: Boolean(owner.expanded), panels: renderMode !== "clean",
        cardBackground: fillCards,
        renderNative: (nativeWidth) => originalToolRender.call(owner, nativeWidth),
      });
    const handleProjectionMouse = (owner: any, projection: ToolProjection, event: any) => {
      const isClick = event.type === "click" && event.button === "left";
      const action = projection.actions.get(event.y);
      if (isClick && action) {
        nestedTools.toggle(action, Boolean(owner.expanded));
        owner.updateDisplay?.();
        owner.ui?.requestRender?.();
        return { handled: true };
      }
      if (isClick && projection.toggleRows.has(event.y)) {
        originalSetExpanded.call(owner, !owner.expanded);
        owner.ui?.requestRender?.();
        return { handled: true };
      }
      const native = projection.native;
      const sourceY = projection.sourceRows?.get(event.y);
      if (native && (projection.sourceRows ? sourceY !== undefined : event.y >= native.y && event.y < native.y + native.height)) {
        return originalToolHandleMouse.call(owner, {
          ...event, x: Math.max(0, event.x - native.x),
          y: sourceY ?? event.y - native.y + native.sourceY,
          width: native.width, height: native.height + native.sourceY,
        });
      }
      // Projected rows must never be interpreted as native renderer rows.
      return isClick ? { handled: true } : undefined;
    };
    const revealCleanGroup = revealActivityGroup;
    const collapseCleanGroup = collapseActivityGroup;
    const patchedMarkExecutionStarted = function (this: any) {
      activityTimeline.addTool(this.toolCallId, this.toolName);
      if (!cleanRun.currentToolCallIds.includes(this.toolCallId)) {
        cleanRun.currentToolCallIds.push(this.toolCallId);
      }
      cleanRun.activeToolCallIds.add(this.toolCallId);
      const displayName = toolLabel(this.toolName, this.toolDefinition?.label);
      cleanToolNames.set(this.toolCallId, displayName);
      setCleanGroupMembers(this.toolCallId, cleanRun.currentToolCallIds.slice());
      if (typeof this.ui?.requestRender === "function") {
        cleanRun.requestRender = () => this.ui.requestRender();
      }
      cleanRun.active = true;
      cleanRun.activeToolCallId = this.toolCallId;
      beginToolActivity(this.toolCallId, displayName, true);
      return originalMarkExecutionStarted.call(this);
    };
    const patchedSetExpanded = function (this: any, expanded: boolean) {
      const group = activityTimeline.groupForTool(this.toolCallId);
      if (
        renderMode === "clean" &&
        !changingAllToolsExpansion &&
        expanded &&
        !this.expanded &&
        group &&
        !activityGroupRevealed(group)
      ) {
        revealCleanGroup(group, this.ui);
        return;
      }
      return originalSetExpanded.call(this, expanded);
    };
    const patchedToolRender = function (this: any, width: number): string[] {
      toolComponents.set(this.toolCallId, this);
      knownToolCallIds.add(this.toolCallId);
      const member = activityTimeline.addTool(this.toolCallId, this.toolName);
      cleanToolNames.set(
        this.toolCallId,
        toolLabel(this.toolName, this.toolDefinition?.label),
      );
      if (this[renderedModeKey] !== renderMode) {
        this[renderedModeKey] = renderMode;
        this.updateDisplay();
      }

      const group = activityTimeline.groupForMember(member.id);
      if (renderMode !== "clean" || !group) {
        const projection = renderMode !== "clean"
          ? projectTool(this, width, defaultActivityTheme(), renderMode)
          : undefined;
        if (!projection) {
          standaloneViews.delete(this);
          mouseClickHitTests.delete(this);
          return originalToolRender.call(this, width);
        }
        const offset = renderMode === "full" ? 2 : 1;
        standaloneViews.set(this, { projection, offset, width });
        mouseClickHitTests.set(this, (event) => event.width === width && (
          projection.actions.has(event.y - offset) || projection.toggleRows.has(event.y - offset) ||
          Boolean(projection.sourceRows?.has(event.y - offset))
        ));
        return [...Array<string>(offset).fill(""), ...projection.lines];
      }
      standaloneViews.delete(this);
      const position = activityMemberPosition(group, member);
      let renderedHeight = 0;
      let nestedClickActions: Map<number, string> | undefined;
      const renderedSummaryHeight = position.first ? renderActivityGroupSummary(group, width).length : 0;
      mouseClickHitTests.set(this, (event) => {
        if (renderMode !== "clean") return false;
        if (event.width !== width) return false;
        const summaryHeight = renderedSummaryHeight;
        if (position.first && event.y > 0 && event.y <= summaryHeight) return true;
        if (!activityGroupRevealed(group)) return false;
        const height = renderedHeight;
        if (position.last && event.y === height - 1) {
          return activityCollapseClicked(group, member, { ...event, type: "click", button: "left" }, height - 1);
        }
        const contentY = event.y - (position.first ? summaryHeight + 1 : 0);
        if (nestedClickActions) return nestedClickActions.has(contentY);
        return contentY >= 0 && event.y < height - (position.last ? 1 : 0);
      });
      if (!activityGroupRevealed(group)) {
        const lines = position.first ? ["", ...renderActivityGroupSummary(group, width, true)] : [];
        renderedHeight = lines.length;
        return lines;
      }

      const childTheme = cleanThemeForToolCall(this.toolCallId) ?? activityGroupTheme(group);
      const {
        prefix: childPrefix,
        continuation,
        childWidth,
      } = activityTreeStyle(group, member, width, childTheme);
      // Other extensions (notably FFF in override mode) can register their own
      // grep/find renderers under built-in names. Their default boxed shell is
      // not one of our self-rendering specialized tools.
      const cacheable = nestedTools.count(this.toolCallId) === 0 && !this.expanded && Boolean(this.result) && !this.isPartial;
      const cached = cacheable ? this[cleanChildRenderCacheKey] : undefined;
      let decoratedContent: string[];
      if (
        cached?.width === width &&
        cached?.childWidth === childWidth &&
        cached?.result === this.result &&
        cached?.args === this.args &&
        cached?.callRenderer === this.callRendererComponent &&
        cached?.resultRenderer === this.resultRendererComponent &&
        cached?.theme === childTheme &&
        cached?.last === position.last &&
        cached?.memberCount === group.members.length
      ) {
        decoratedContent = cached.lines;
      } else {
        let contentLines: string[];
        const projection = projectTool(this, childWidth, childTheme, "compact");
        if (projection) {
          contentLines = projection.lines;
          if (nestedTools.count(this.toolCallId) > 0) nestedClickActions = projection.actions;
        } else {
          const lines = originalToolRender.call(this, childWidth);
          if (lines.length === 0) return lines;
          contentLines = lines[0] === "" ? lines.slice(1) : lines;
        }
        decoratedContent = contentLines.map((line: string, index: number) => {
          const prefix = index === 0 ? childPrefix : continuation;
          const rendered = truncateToWidth(prefix + line, Math.max(1, width), "");
          return selectionMetadataActive()
            ? selectableRow(rendered, visibleWidth(rendered), [[visibleWidth(prefix), visibleWidth(rendered)]]) : rendered;
        });
        if (cacheable) {
          this[cleanChildRenderCacheKey] = {
            width,
            childWidth,
            result: this.result,
            args: this.args,
            callRenderer: this.callRendererComponent,
            resultRenderer: this.resultRendererComponent,
            theme: childTheme,
            last: position.last,
            memberCount: group.members.length,
            lines: decoratedContent,
          };
        }
      }
      const lines = withActivityCollapse(
        group, member, width,
        position.first ? ["", ...renderActivityGroupSummary(group, width), ...decoratedContent] : decoratedContent,
      );
      renderedHeight = lines.length;
      return lines;
    };
    const patchedToolHandleMouse = function (this: any, event: any) {
      const member = activityTimeline.memberForTool(this.toolCallId);
      const group = member ? activityTimeline.groupForMember(member.id) : undefined;
      const isLeftClick = event.type === "click" && event.button === "left";
      if (renderMode !== "clean" || !member || !group) {
        patchedToolRender.call(this, event.width);
        const view = standaloneViews.get(this);
        if (view) return handleProjectionMouse(this, view.projection, {
          ...event, y: event.y - view.offset, height: view.projection.lines.length,
        });
        return originalToolHandleMouse.call(this, event);
      }
      const position = activityMemberPosition(group, member);
      const revealed = activityGroupRevealed(group);

      if (!revealed && position.first && isLeftClick) {
        revealCleanGroup(group, this.ui);
        return { handled: true };
      }
      if (!revealed) return isLeftClick ? { handled: true } : undefined;

      const summaryHeight = position.first ? renderActivityGroupSummary(group, event.width).length : 0;
      const onSummary = position.first && event.y > 0 && event.y <= summaryHeight && isLeftClick;
      const onCollapse = position.last && activityCollapseClicked(
        group, member, event, patchedToolRender.call(this, event.width).length - 1,
      );
      if (onSummary || onCollapse) {
        changingAllToolsExpansion = true;
        try {
          collapseCleanGroup(group, this.ui);
        } finally {
          changingAllToolsExpansion = false;
        }
        return { handled: true };
      }

      if (nestedTools.count(this.toolCallId) > 0 || isThirdPartyTool(this)) {
        const theme = cleanThemeForToolCall(this.toolCallId) ?? activityGroupTheme(group);
        const { childWidth, prefixWidth } = activityTreeStyle(group, member, event.width, theme);
        const projection = projectTool(this, childWidth, theme, "compact");
        if (projection) return handleProjectionMouse(this, projection, {
          ...event, x: Math.max(0, event.x - prefixWidth),
          y: event.y - (position.first ? summaryHeight + 1 : 0),
          width: childWidth, height: projection.lines.length,
        });
      }

      if (!this.result && isLeftClick) {
        originalSetExpanded.call(this, !this.expanded);
        this.ui?.requestRender?.();
        return { handled: true };
      }

      const { prefixWidth } = activityTreeStyle(
        group,
        member,
        event.width,
        cleanThemeForToolCall(this.toolCallId),
      );
      return originalToolHandleMouse.call(this, {
        ...event,
        x: Math.max(0, event.x - prefixWidth),
        y: event.y - summaryHeight + (position.first ? 0 : 1),
        width: Math.max(1, event.width - prefixWidth),
      });
    };

    toolExecutionPrototype[toolExecutionPatchKey] = {
      originalMarkExecutionStarted,
      patchedMarkExecutionStarted,
      originalSetExpanded,
      patchedSetExpanded,
      originalRender: originalToolRender,
      patchedRender: patchedToolRender,
      originalHandleMouse: originalToolHandleMouse,
      patchedHandleMouse: patchedToolHandleMouse,
    };
    toolExecutionPrototype.markExecutionStarted = patchedMarkExecutionStarted;
    toolExecutionPrototype.setExpanded = patchedSetExpanded;
    toolExecutionPrototype.render = patchedToolRender;
    toolExecutionPrototype.handleMouse = patchedToolHandleMouse;

    pi.on("session_shutdown", () => {
      const patch = toolExecutionPrototype[toolExecutionPatchKey];
      if (!patch) return;
      if (patch.patchedMarkExecutionStarted === toolExecutionPrototype.markExecutionStarted) {
        toolExecutionPrototype.markExecutionStarted = patch.originalMarkExecutionStarted;
      }
      if (patch.patchedSetExpanded === toolExecutionPrototype.setExpanded) {
        toolExecutionPrototype.setExpanded = patch.originalSetExpanded;
      }
      if (patch.patchedRender === toolExecutionPrototype.render) {
        toolExecutionPrototype.render = patch.originalRender;
      }
      if (patch.patchedHandleMouse === toolExecutionPrototype.handleMouse) {
        toolExecutionPrototype.handleMouse = patch.originalHandleMouse;
      }
      if (
        toolExecutionPrototype.markExecutionStarted === patch.originalMarkExecutionStarted &&
        toolExecutionPrototype.setExpanded === patch.originalSetExpanded &&
        toolExecutionPrototype.render === patch.originalRender &&
        toolExecutionPrototype.handleMouse === patch.originalHandleMouse
      ) {
        delete toolExecutionPrototype[toolExecutionPatchKey];
      }
    });
  }

  const finishCleanGroup = (activity = cleanRun.activity ?? "done") => {
    const activeGroup = activityTimeline.currentGroup();
    if (cleanRun.lastCompletedToolCallId && cleanRun.count > 0) {
      const group: ToolSummaryGroup = {
        count: cleanRun.count,
        failed: cleanRun.failed,
        thoughtCount: thoughtCountForTool(cleanRun.lastCompletedToolCallId),
        lastToolCallId: cleanRun.lastCompletedToolCallId,
        toolCallIds: cleanRun.currentToolCallIds.slice(),
        activity,
      };
      cleanRun.groups.push(group);
      settledSummaries.set(group.lastToolCallId, {
        count: group.count,
        failed: group.failed,
        thoughtCount: group.thoughtCount ?? 0,
        activity: activityValueForHold(group.lastToolCallId, activity),
      });
      setCleanGroupMembers(group.lastToolCallId, group.toolCallIds ?? []);
    }
    cleanRun.count = 0;
    cleanRun.failed = 0;
    cleanRun.currentToolCallIds = [];
    cleanRun.activeToolCallIds.clear();
    cleanRun.lastCompletedToolCallId = undefined;
    cleanRun.activeToolCallId = undefined;
    cleanRun.activeToolName = undefined;
    activityTimeline.boundary();
    requestActivityRender(activeGroup);
  };

  closeCleanAtNativeCustomBoundary = () => {
    finishCleanGroup("done");
    settleLastCleanGroup();
  };
  closeCleanAtStandaloneAlert = () => {
    finishCleanGroup("done");
    settleLastCleanGroup();
  };

  const settleLastCleanGroup = () => {
    const group = cleanRun.groups[cleanRun.groups.length - 1];
    if (!group) return;
    group.activity = "done";
    settledSummaries.set(group.lastToolCallId, {
      count: group.count,
      failed: group.failed,
      thoughtCount: group.thoughtCount ?? 0,
      activity: activityValueForHold(group.lastToolCallId, "done"),
    });
  };

  const summaryText = (
    count: number,
    _failed: number,
    thoughtCount: number,
    activity = "done",
    nestedCount = 0,
  ): string => {
    const rawActivityText = typeof activity === "string" ? activity : "done";
    const normalizedActivityText = rawActivityText.trim();
    const activityText = /^thinking(?:\.\.\.)?$/iu.test(normalizedActivityText)
      ? "thinking"
      : rawActivityText;
    const totalCalls = count + nestedCount;
    const countLabel = totalCalls > 0 ? `${totalCalls} tool ${totalCalls === 1 ? "call" : "calls"}` : "";
    const thoughtLabel = thoughtCount > 0
      ? `${thoughtCount} ${thoughtCount === 1 ? "thought" : "thoughts"}`
      : "";
    // Without tools there is no current tool name to report, and the generic
    // "thinking" placeholder would only repeat the thought count.
    const activityLabel = count > 0 && activityText !== "done" && activityText.trim()
      ? activityText
      : "";
    return [countLabel, thoughtLabel, activityLabel].filter(Boolean).join(" · ");
  };

  const summaryRow = (
    theme: any,
    count: number,
    failed: number,
    thoughtCount: number,
    activity: DisplayValue = "done",
    collapsedDone = false,
    nestedCount = 0,
  ): DisplayRow => ({
    prefix: () => {
      const currentActivity = typeof activity === "function" ? activity() : activity;
      const dimPhase = responseRunStartedAt !== undefined &&
        Math.floor(Math.max(0, Date.now() - responseRunStartedAt) / RUNNING_DOT_INTERVAL_MS) % 2 === 1;
      const color = currentActivity === "done"
        ? collapsedDone ? "dim" : "text"
        : dimPhase ? "dim" : "accent";
      return currentActivity !== "done" && !dimPhase
        ? runningColor(theme, "● ")
        : theme.fg(color, "● ");
    },
    continuation: "  ",
    content: () => {
      const currentActivity = typeof activity === "function" ? activity() : activity;
      const label = currentActivity === "done" ? "Done" : "Running";
      const color = label === "Done"
        ? collapsedDone ? "dim" : "text"
        : "accent";
      const detailColor = label === "Done" && collapsedDone ? "dim" : "text";
      const title = label === "Running"
        ? runningColor(theme, theme.bold(label))
        : theme.fg(color, theme.bold(label));
      return title +
        theme.fg("dim", "(") +
        theme.fg(detailColor, summaryText(count, failed, thoughtCount, currentActivity, nestedCount)) +
        theme.fg("dim", ")");
    },
  });

  renderCleanGroupSummary = (lastToolCallId: string, width: number): string[] => {
    const summaryTheme = cleanThemeForToolCall(lastToolCallId);
    if (!summaryTheme) return [];
    const settled = settledSummaries.get(lastToolCallId);
    if (settled) {
      return block([summaryRow(
        summaryTheme,
        settled.count,
        settled.failed,
        settled.thoughtCount,
        settled.activity,
      )]).render(width);
    }
    if (cleanRun.activeToolCallId === lastToolCallId) {
      return block([summaryRow(
        summaryTheme,
        liveCleanToolCount(),
        cleanRun.failed,
        thoughtCountForTool(lastToolCallId),
        () => cleanRun.activeToolName ?? currentCleanActivity(),
      )]).render(width);
    }
    if (cleanRun.lastCompletedToolCallId === lastToolCallId && cleanRun.count > 0) {
      return block([summaryRow(
        summaryTheme,
        cleanRun.count,
        cleanRun.failed,
        thoughtCountForTool(lastToolCallId),
        currentCleanActivity,
      )]).render(width);
    }
    return [];
  };

  const renderActivityGroupSummary = (
    group: ActivityGroup,
    width: number,
    collapsedDone = false,
  ): string[] => {
    const fit = (lines: string[]) => lines.map((line) => truncateToWidth(line, Math.max(1, width), ""));
    const summaryTheme = activityGroupTheme(group);
    if (!summaryTheme || !activityTimeline.hasWork(group)) return [];
    const owner = activityGroupOwner(group);
    const settled = owner ? settledSummaries.get(owner) : undefined;
    const toolCount = group.toolCallIds.length;
    const nestedCount = group.toolCallIds.reduce((count, id) => count + nestedTools.count(id), 0);
    const live = () => cleanRun.activeToolName ?? currentCleanActivity();
    const currentGroup = activityTimeline.currentGroup();
    const isLiveGroup = currentGroup?.id === group.id &&
      !activityTimeline.isSettled(group.id) &&
      !cleanRun.settled;
    if (settled) {
      return fit(block([summaryRow(
        summaryTheme,
        group.hardBoundarySplit ? toolCount : Math.max(settled.count, toolCount),
        group.hardBoundarySplit ? 0 : settled.failed,
        Math.max(settled.thoughtCount, group.thoughtCount),
        settled.activity,
        collapsedDone,
        nestedCount,
      )]).render(width));
    }
    if (owner && isLiveGroup) {
      // Only the current, unsettled group may consume live run state.
      return fit(block([summaryRow(
        summaryTheme,
        Math.max(toolCount, liveCleanToolCount()),
        cleanRun.failed,
        group.thoughtCount,
        live,
        collapsedDone,
        nestedCount,
      )]).render(width));
    }
    if (!owner && isLiveGroup) {
      // Thought-only current group while the model is still working.
      return fit(block([summaryRow(
        summaryTheme,
        toolCount,
        cleanRun.failed,
        group.thoughtCount,
        "thinking",
        collapsedDone,
        nestedCount,
      )]).render(width));
    }
    // Finished group with no durable summary: a completed Thought-only turn, or
    // a group split apart by a native custom renderer.
    return fit(block([summaryRow(
      summaryTheme,
      toolCount,
      0,
      group.thoughtCount,
      "done",
      collapsedDone,
      nestedCount,
    )]).render(width));
  };

  /**
   * Clean mode keeps Running/Done rows in the existing tool components. This
   * avoids waiting for agent_end (which can be followed by retry/compaction),
   * leaves a visible count between calls, and keeps each row in transcript order.
   */
  const cleanToolCall = (theme: any, name: string, toolCallId: string): Component => {
    knownToolCallIds.add(toolCallId);
    cleanToolThemes.set(toolCallId, theme);
    const activityGroup = activityTimeline.groupForTool(toolCallId);
    if (activityGroup) activityFallbackThemes.set(activityGroup.id, theme);
    const isLiveGroup = !activityGroup || (
      activityTimeline.currentGroup()?.id === activityGroup.id &&
      !activityTimeline.isSettled(activityGroup.id) &&
      !cleanRun.settled
    );
    return {
      render(width: number): string[] {
        if (renderMode !== "clean") return [];

        const settledSummary = settledSummaries.get(toolCallId);
        if (settledSummary) {
          return block([summaryRow(
            theme,
            settledSummary.count,
            settledSummary.failed,
            settledSummary.thoughtCount,
            settledSummary.activity,
            true,
          )]).render(width);
        }
        if (cleanRun.settled) return [];

        if (isLiveGroup && cleanRun.activeToolCallId === toolCallId) {
          return block([summaryRow(
            theme,
            liveCleanToolCount(),
            cleanRun.failed,
            thoughtCountForTool(toolCallId),
            () => cleanRun.activeToolName ?? name,
          )]).render(width);
        }

        // The active tool owns the live Running row. Keep the latest completed
        // portion hidden while that tool's minimum display time is running.
        if (
          isLiveGroup &&
          cleanRun.lastCompletedToolCallId === toolCallId &&
          cleanRun.count > 0 &&
          !cleanRun.activeToolCallId
        ) {
          return block([summaryRow(
            theme,
            cleanRun.count,
            cleanRun.failed,
            thoughtCountForTool(toolCallId),
            currentCleanActivity,
          )]).render(width);
        }

        // Do not fall back to the per-component pending state here: Pi may
        // create several tool-call components before execution starts, and
        // showing that fallback would briefly expose all of them. The active
        // component is selected to render the current Running row at execution start.
        return [];
      },
      invalidate() {},
    };
  };

  const hiddenToolResult = (context: any, options: any, output: string): Component => {
    if (options.isPartial) setStatus(context, "running");
    else completeStatus(context);
    return block([]);
  };

  // Built-ins use specialized compact renderers, while the activity timeline
  // controls grouping for every tool, including third-party definitions.
  const hideCleanTool = (
    toolCallId: string,
    expanded: boolean,
    _executionStarted = false,
  ): boolean => renderMode === "clean" && !expanded && !isCleanGroupRevealed(toolCallId);

  const useCompactToolView = (toolCallId: string, expanded: boolean): boolean =>
    !expanded && (
      renderMode === "compact" ||
      (renderMode === "clean" && isCleanGroupRevealed(toolCallId))
    );

  pi.registerEntryRenderer<ResponseFooterData>(RESPONSE_FOOTER_ENTRY_TYPE, (entry, _options, theme) => {
    let copyStart = -1;
    let copyWidth = 0;
    return {
      render(width: number): string[] {
        const data = entry.data;
        mouseClickHitTests.set(this, (event) => messageCopyEnabled && fullscreenTui && copyStart >= 0 &&
          event.y === 0 && event.x >= copyStart && event.x < copyStart + copyWidth);
        if (!data || width <= 0) return [];
        copyStart = -1;
        copyWidth = 0;
        const answer = data.answerEntryId ? responseAnswerTexts.get(data.answerEntryId) ?? "" : "";
        const copyLabel = "[Copy]";
        const showCopy = messageCopyEnabled && fullscreenTui && Boolean(answer.trim()) && width >= 30;
        const duration = formatResponseDuration(data.durationMs);
        const statusText = data.outcome === "stopped"
          ? `⚠ Stopped after ${duration}`
          : `✓ Completed in ${duration}`;
        const leading = "── ";
        const trailing = showCopy ? ` ${copyLabel} ──` : "──";
        const fixedWidth = visibleWidth(leading) + visibleWidth(trailing) + 1;
        if (width <= fixedWidth) return [theme.fg("dim", "─".repeat(width))];

        const statusWidth = Math.max(1, width - fixedWidth);
        const visibleStatus = truncateToWidth(statusText, statusWidth, "…");
        const prefix = leading + visibleStatus + " ";
        const fill = "─".repeat(Math.max(0, width - visibleWidth(prefix) - visibleWidth(trailing)));
        const line = prefix + fill + trailing;
        if (showCopy) {
          const copyIndex = line.indexOf(copyLabel);
          copyStart = visibleWidth(line.slice(0, copyIndex));
          copyWidth = visibleWidth(copyLabel);
        }
        // The divider, completion text, and Copy control intentionally share
        // one quiet gray treatment; position alone communicates the hierarchy.
        return [theme.fg("dim", line)];
      },
      handleMouse(event: TuiMouseEvent) {
        if (
          !messageCopyEnabled || !fullscreenTui || copyStart < 0 ||
          event.button !== "left" ||
          (event.type !== "press" && event.type !== "click") ||
          event.y !== 0 ||
          event.x < copyStart ||
          event.x >= copyStart + copyWidth
        ) {
          return undefined;
        }
        if (event.type === "click" && entry.data?.answerEntryId) {
          const answer = responseAnswerTexts.get(entry.data.answerEntryId);
          if (answer) copyTranscriptText(answer);
        }
        return { handled: true, render: false };
      },
      invalidate() {},
    };
  });

  pi.registerEntryRenderer<ToolSummaryData>("pretty-tui-tool-summary", (entry, { expanded }, theme) => ({
    render(width: number): string[] {
      if (renderMode !== "clean" || expanded || cleanContextCompacted) return [];
      const data = entry.data;
      const groups = data?.groups?.length
        ? data.groups
        : data?.lastToolCallId
          ? [{
              count: data.count ?? 0,
              failed: data.failed ?? 0,
              thoughtCount: data.thoughtCount ?? 0,
              lastToolCallId: data.lastToolCallId,
            }]
          : (() => {
              const summaryCallId = legacySummaryLastToolCallIds.get(entry.id);
              return summaryCallId
                ? [{
                    count: data?.count ?? 0,
                    failed: data?.failed ?? 0,
                    thoughtCount: data?.thoughtCount ?? 0,
                    lastToolCallId: summaryCallId,
                  }]
                : [];
            })();
      // The live tool components own the visual positions. Keep this durable
      // entry as a fallback only for groups whose components are unexpectedly
      // absent from an uncompacted branch.
      const missingGroups = groups.filter((group) => !knownToolCallIds.has(group.lastToolCallId));
      if (missingGroups.length === 0) return [];
      // Persisted entries represent settled groups, so always normalize their
      // display to Done even when an older entry stored a transient activity.
      return block(missingGroups.map((group) =>
        summaryRow(theme, group.count, group.failed, group.thoughtCount ?? 0, "done", true)
      )).render(width);
    },
    invalidate() {},
  }));

  const messageContentItems = (message: any): any[] =>
    Array.isArray(message?.content) ? message.content : [];

  const messageHasVisibleText = (message: any): boolean =>
    typeof message?.content === "string"
      ? message.content.trim().length > 0
      : messageContentItems(message).some(
          (item: any) => item.type === "text" && typeof item.text === "string" && item.text.trim().length > 0,
        );

  const restoreCleanSession = (ctx: any) => {
    stopWorkingElapsedTimer();
    currentExtensionUi = ctx.ui;
    clearLatestActivityStatus();
    cleanToolsExpanded = ctx.ui.getToolsExpanded();
    settledSummaries.clear();
    legacySummaryLastToolCallIds.clear();
    activityTimeline.clear();
    nestedTools.clear();
    responseAnswerTexts.clear();
    responseRunStartedAt = undefined;
    responseHasAssistantMessage = false;
    nativeCustomBoundaryKeys.clear();
    revealedActivityGroups.clear();
    collapsedActivityGroups.clear();
    expandedThinkingMembers.clear();
    thinkingComponents.clear();
    activityFallbackThemes.clear();
    activityUpdateComponents.clear();
    activityUpdateMarkdownComponents.clear();
    pendingProviderNotices.clear();
    activityUpdateSequence = 0;
    assistantBoundaryKeys.clear();
    knownToolCallIds.clear();
    cleanCompactToolCallIds.clear();
    cleanGroupToolCallIds.clear();
    cleanToolCallGroupOwners.clear();
    toolComponents.clear();
    cleanToolThemes.clear();
    cleanToolNames.clear();
    clearToolActivityHolds();
    cleanRun.requestRender = undefined;
    cleanRun.count = 0;
    cleanRun.failed = 0;
    cleanRun.currentToolCallIds = [];
    cleanRun.activeToolCallIds.clear();
    cleanRun.groups = [];
    cleanRun.activeToolCallId = undefined;
    cleanRun.activeToolName = undefined;
    cleanRun.lastCompletedToolCallId = undefined;
    cleanRun.activity = undefined;
    cleanRun.active = false;
    cleanRun.settled = false;

    let count = 0;
    let failed = 0;
    let lastToolCallId: string | undefined;
    let lastFinishedGroup: ToolSummaryGroup | undefined;
    const inferredGroups: ToolSummaryGroup[] = [];
    const toolCalls = new Set<string>();
    const completedToolCalls = new Set<string>();
    const explicitSummaryIds = new Set<string>();

    const rememberGroup = (group: ToolSummaryGroup, entryId?: string) => {
      const thoughtCount = Math.max(
        group.thoughtCount ?? 0,
        thoughtCountForTool(group.lastToolCallId),
      );
      group.thoughtCount = thoughtCount;
      settledSummaries.set(group.lastToolCallId, {
        count: group.count,
        failed: group.failed,
        thoughtCount,
        activity: "done",
      });
      if (group.toolCallIds?.length) {
        setCleanGroupMembers(group.lastToolCallId, group.toolCallIds.slice());
      }
      if (entryId) legacySummaryLastToolCallIds.set(entryId, group.lastToolCallId);
      explicitSummaryIds.add(group.lastToolCallId);
    };

    const finishGroup = () => {
      if (lastToolCallId && count > 0) {
        lastFinishedGroup = {
          count,
          failed,
          thoughtCount: thoughtCountForTool(lastToolCallId),
          lastToolCallId,
          toolCallIds: [...toolCalls],
        };
        inferredGroups.push(lastFinishedGroup);
        setCleanGroupMembers(lastToolCallId, [...toolCalls]);
        if (!explicitSummaryIds.has(lastToolCallId)) {
          settledSummaries.set(lastToolCallId, {
            count,
            failed,
            thoughtCount: lastFinishedGroup.thoughtCount ?? 0,
            activity: "done",
          });
        }
      }
      count = 0;
      failed = 0;
      lastToolCallId = undefined;
      toolCalls.clear();
      completedToolCalls.clear();
      activityTimeline.boundary();
    };

    const inferredGroupsOverlapping = (group: ToolSummaryGroup): ToolSummaryGroup[] => {
      if (!group.toolCallIds?.length) return [];
      const persistedIds = new Set(group.toolCallIds);
      const currentGroup = lastToolCallId && count > 0
        ? [{
            count,
            failed,
            thoughtCount: thoughtCountForTool(lastToolCallId),
            lastToolCallId,
            toolCallIds: [...toolCalls],
          }]
        : [];
      return [...inferredGroups, ...currentGroup].filter((inferred) =>
        inferred.toolCallIds?.some((toolCallId) => persistedIds.has(toolCallId)),
      );
    };

    const splitSummaryAtTranscriptBoundaries = (group: ToolSummaryGroup): ToolSummaryGroup[] => {
      if (!group.toolCallIds?.length) return [group];
      const persistedIds = new Set(group.toolCallIds);
      const overlappingGroups = inferredGroupsOverlapping(group);
      if (overlappingGroups.length <= 1) return [group];

      // Older clean-mode summaries could span steering or compaction because
      // only visible assistant text ended a live group. Prefer the transcript's
      // hard boundaries so parent rows and expanded children stay chronological.
      return overlappingGroups.map((inferred) => ({
        ...inferred,
        toolCallIds: inferred.toolCallIds?.filter((toolCallId) => persistedIds.has(toolCallId)),
      }));
    };

    const replaceInferredGroupsWithSummary = (
      persistedGroup: ToolSummaryGroup,
      restoredGroups: ToolSummaryGroup[],
    ) => {
      const restoredOwners = new Set(restoredGroups.map((group) => group.lastToolCallId));
      for (const inferred of inferredGroupsOverlapping(persistedGroup)) {
        if (!restoredOwners.has(inferred.lastToolCallId)) {
          settledSummaries.delete(inferred.lastToolCallId);
        }
      }
      for (const group of restoredGroups) rememberGroup(group);
    };

    const consumeGroupCoveredBySummary = (groups: ToolSummaryGroup[]) => {
      if (toolCalls.size === 0) return;
      const coveredToolCallIds = new Set(
        groups.flatMap((group) => [group.lastToolCallId, ...(group.toolCallIds ?? [])]),
      );
      if (![...toolCalls].some((toolCallId) => coveredToolCallIds.has(toolCallId))) return;

      // A durable summary closes the current run even if the session contains
      // an orphaned tool call without a toolResult. Do not infer a second,
      // larger Done row when the following user message closes the transcript group.
      count = 0;
      failed = 0;
      lastToolCallId = undefined;
      lastFinishedGroup = undefined;
      toolCalls.clear();
      completedToolCalls.clear();
    };

    // Use the same compaction-aware branch that Pi renders in the transcript;
    // getEntries() can also contain entries from other branches.
    const modelContextEntries = ctx.sessionManager.buildContextEntries();
    cleanContextCompacted = modelContextEntries[0]?.type === "compaction";
    const contextEntries = orderContextEntriesForTranscript(modelContextEntries);
    for (const entry of contextEntries) {
      if (entry.type === "custom" && entry.customType === NESTED_SNAPSHOT_ENTRY) {
        nestedTools.restore(entry.data);
        continue;
      }
      if (entry.type === "compaction") {
        finishGroup();
        lastFinishedGroup = undefined;
        continue;
      }
      if (entry.type === "custom" && entry.customType === "pretty-tui-tool-summary") {
        const data = entry.data as ToolSummaryData | undefined;
        if (data?.groups?.length) {
          const validGroups = data.groups.filter(
            (group): group is ToolSummaryGroup => Boolean(group?.lastToolCallId && group.count > 0),
          );
          for (const group of validGroups) {
            const restoredGroups = splitSummaryAtTranscriptBoundaries(group);
            replaceInferredGroupsWithSummary(group, restoredGroups);
          }
          consumeGroupCoveredBySummary(validGroups);
        } else if (data?.lastToolCallId) {
          const group = {
            count: data.count ?? 0,
            failed: data.failed ?? 0,
            thoughtCount: data.thoughtCount ?? 0,
            lastToolCallId: data.lastToolCallId,
          };
          rememberGroup(group);
          consumeGroupCoveredBySummary([group]);
        } else if (lastFinishedGroup) {
          // Migrate summaries written by the earlier clean-mode versions,
          // which did not persist the final tool call id. The text message
          // preceding this entry has already closed the group.
          rememberGroup({
            count: data?.count ?? lastFinishedGroup.count,
            failed: data?.failed ?? lastFinishedGroup.failed,
            thoughtCount: data?.thoughtCount ?? lastFinishedGroup.thoughtCount ?? 0,
            lastToolCallId: lastFinishedGroup.lastToolCallId,
          }, entry.id);
        } else if (lastToolCallId && count > 0) {
          // Also handle a legacy entry inserted before the boundary text.
          rememberGroup({
            count: data?.count ?? count,
            failed: data?.failed ?? failed,
            thoughtCount: data?.thoughtCount ?? thoughtCountForTool(lastToolCallId),
            lastToolCallId,
          }, entry.id);
        }
        activityTimeline.boundary();
        continue;
      }

      if (entry.type === "custom_message") {
        if (entry.display !== false) addPersistentActivityUpdate(entry);
        continue;
      }

      if (entry.type !== "message") continue;
      const message = entry.message as any;

      if (message.role === "user") {
        finishGroup();
        lastFinishedGroup = undefined;
        continue;
      }

      if (message.role === "custom") {
        if (message.display !== false) addPersistentActivityUpdate(message);
        continue;
      }

      if (message.role === "assistant") {
        const answerText = assistantAnswerText(message);
        if (answerText) responseAnswerTexts.set(entry.id, answerText);
        const thinking = thinkingText(message);
        if (thinking) {
          activityTimeline.addThinking(assistantMessageKey(message), thinking);
        }
        if (messageHasVisibleText(message)) finishGroup();
        for (const item of messageContentItems(message)) {
          if (item.type !== "toolCall" || !item.id) continue;
          toolCalls.add(item.id);
          activityTimeline.addTool(item.id, item.name ?? "tool");
        }
        if (assistantTerminalState(message)) finishGroup();
        continue;
      }

      if (message.role === "toolResult") {
        nestedTools.absorb(message.toolCallId, message.nestedCalls ?? message.details?.calls, !message.details?.callsTruncated);
      }

      if (
        message.role === "toolResult" &&
        toolCalls.has(message.toolCallId) &&
        !completedToolCalls.has(message.toolCallId)
      ) {
        completedToolCalls.add(message.toolCallId);
        count++;
        lastToolCallId = message.toolCallId;
        if (message.isError) failed++;
      }
    }

    finishGroup();
  };

  pi.on("session_start", (_event, ctx) => {
    fullThinkingHidden = false;
    compactThinkingHidden = true;
    restoreCleanSession(ctx);
  });
  pi.on("session_tree", (_event, ctx) => restoreCleanSession(ctx));
  pi.on("session_before_compact", () => {
    // Pi emits this for manual, threshold, and overflow-recovery compaction.
    // Seal the activity group before the compaction indicator is rendered so
    // completed work never remains labelled Running(... · thinking). A
    // lifecycle boundary overrides the minimum per-tool activity hold.
    clearToolActivityHolds();
    finishCleanGroup("done");
    settleLastCleanGroup();
    cleanRun.activity = "done";
    cleanRun.requestRender?.();
  });
  pi.on("session_compact", () => {
    // Compaction is a hard chronological boundary. Keep tools completed before
    // it in their own group so expanded hierarchy lines never cross the summary.
    finishCleanGroup("done");
    settleLastCleanGroup();
    // Pre-compaction tools have been summarized intentionally. Their durable
    // fallback rows should not be replayed beside the compacted transcript.
    cleanContextCompacted = true;
    cleanRun.requestRender?.();
  });
  pi.on("session_compact_failed", () => {
    // The pre-compaction work is still complete even when compaction is
    // cancelled or fails. Keep it settled and let a retry start a new group.
    settleLastCleanGroup();
    cleanRun.activity = "done";
    cleanRun.requestRender?.();
  });

  const hasVisibleAssistantText = (message: any): boolean =>
    message?.role === "assistant" && messageHasVisibleText(message);

  const closeAtAssistantBoundary = (message: any, activity: string): boolean => {
    const key = assistantMessageKey(message);
    if (assistantBoundaryKeys.has(key)) {
      // A later snapshot can introduce thinking after text already sealed this
      // message. Seal that newly-created thought group too, but do not let
      // repeated text updates close a different, subsequent tool group.
      const thought = activityTimeline.memberForThinking(key);
      const thoughtGroup = thought ? activityTimeline.groupForMember(thought.id) : undefined;
      if (!thoughtGroup || activityTimeline.currentGroup()?.id !== thoughtGroup.id ||
        activityTimeline.isSettled(thoughtGroup.id)) return false;
    }
    assistantBoundaryKeys.add(key);
    cleanRun.activity = activity;
    finishCleanGroup(activity);
    return true;
  };

  const pendingToolCalls = (message: any): any[] =>
    messageContentItems(message).filter(
      (item: any) => item.type === "toolCall" && item.id,
    );

  const conciseActivityText = (value: string): string =>
    value
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean)
      ?.replace(/^#{1,6}\s+/u, "")
      .replace(/^\*\*(.*?)\*\*$/u, "$1") ?? "";

  const trackThinkingActivity = (message: any): void => {
    if (message?.role !== "assistant") return;
    const thinking = thinkingText(message);
    if (thinking) activityTimeline.addThinking(assistantMessageKey(message), thinking);
  };

  const trackPendingToolActivity = (message: any): boolean => {
    const toolCalls = pendingToolCalls(message);
    if (toolCalls.length === 0) return false;
    for (const toolCall of toolCalls) {
      activityTimeline.addTool(toolCall.id, toolCall.name ?? "tool");
      flushDeferredProviderNotices?.(toolCall.id);
      if (!cleanRun.currentToolCallIds.includes(toolCall.id)) {
        cleanRun.currentToolCallIds.push(toolCall.id);
      }
      cleanToolNames.set(toolCall.id, cleanToolNames.get(toolCall.id) ?? toolCall.name);
    }
    const toolCall = toolCalls[toolCalls.length - 1];
    if (cleanRun.lastCompletedToolCallId === toolCall.id) return false;
    setCleanGroupMembers(toolCall.id, cleanRun.currentToolCallIds.slice());
    cleanRun.active = true;
    cleanRun.activeToolCallId = toolCall.id;
    beginToolActivity(toolCall.id, cleanToolNames.get(toolCall.id) ?? toolCall.name);
    return true;
  };

  const clearPendingToolActivities = () => {
    for (const [toolCallId, hold] of toolActivityHolds) {
      if (hold.started) continue;
      if (hold.timer) clearTimeout(hold.timer);
      toolActivityHolds.delete(toolCallId);
      if (cleanRun.activeToolCallId === toolCallId) {
        cleanRun.activeToolCallId = undefined;
        cleanRun.activeToolName = undefined;
      }
    }
  };

  // A delivered steering message is also a chronological group boundary.
  // message_start runs before Pi adds the user component to the transcript,
  // so settling here keeps the previous parent row above that message.
  pi.on("message_start", (event) => {
    if (event.message.role === "custom" && event.message.display !== false) {
      addPersistentActivityUpdate(event.message);
      return;
    }
    if (event.message.role !== "user") return;
    finishCleanGroup("done");
    settleLastCleanGroup();
  });

  // A visible assistant response is the boundary between tool groups. Seal
  // the prior group directly as Done; the response text already communicates
  // current activity and does not need a duplicate response status.
  pi.on("message_update", (event) => {
    if (hasVisibleAssistantText(event.message)) {
      trackThinkingActivity(event.message);
      clearToolActivityHolds();
      closeAtAssistantBoundary(event.message, "done");
      return;
    }
    trackThinkingActivity(event.message);
    trackPendingToolActivity(event.message);
  });
  pi.on("message_end", (event) => {
    if (event.message?.role === "assistant") responseHasAssistantMessage = true;
    if (hasVisibleAssistantText(event.message)) {
      trackThinkingActivity(event.message);
      closeAtAssistantBoundary(event.message, "done");
      cleanRun.activity = "done";
      settleLastCleanGroup();
      return;
    }
    trackThinkingActivity(event.message);
    trackPendingToolActivity(event.message);
    if (assistantTerminalState(event.message)) {
      clearToolActivityHolds();
      finishCleanGroup("done");
      settleLastCleanGroup();
      cleanRun.activity = "done";
    }
  });

  pi.on("agent_start", () => {
    // A retry can start another low-level agent loop. Keep the accumulated
    // count until the whole run reaches agent_settled.
    if (!cleanRun.active) {
      clearToolActivityHolds();
      responseRunStartedAt = Date.now();
      cleanRun.count = 0;
      cleanRun.failed = 0;
      cleanRun.currentToolCallIds = [];
      cleanRun.activeToolCallIds.clear();
      cleanRun.groups = [];
      cleanRun.lastCompletedToolCallId = undefined;
      cleanRun.settled = false;
    }
    // Retries share the original start time but only the newest low-level
    // run may supply a candidate final answer.
    responseHasAssistantMessage = false;
    cleanRun.active = true;
    cleanRun.activeToolCallIds.clear();
    cleanRun.activeToolCallId = undefined;
    cleanRun.activeToolName = undefined;
    cleanRun.activity = "thinking";
    startWorkingElapsedTimer();
  });
  pi.on("tool_execution_start", (event) => {
    if ((event as any).parentToolCallId) {
      nestedTools.start(event);
      refreshNestedTools(event.toolCallId);
      return;
    }
    activityTimeline.addTool(event.toolCallId, event.toolName);
    flushDeferredProviderNotices?.(event.toolCallId);
    if (!cleanRun.currentToolCallIds.includes(event.toolCallId)) {
      cleanRun.currentToolCallIds.push(event.toolCallId);
    }
    cleanRun.activeToolCallIds.add(event.toolCallId);
    const displayName = cleanToolNames.get(event.toolCallId) ?? event.toolName;
    cleanToolNames.set(event.toolCallId, displayName);
    setCleanGroupMembers(event.toolCallId, cleanRun.currentToolCallIds.slice());
    cleanRun.active = true;
    cleanRun.activeToolCallId = event.toolCallId;
    beginToolActivity(event.toolCallId, displayName, true);
    requestActivityRender(activityTimeline.groupForTool(event.toolCallId));
  });
  pi.on("tool_execution_update", (event) => {
    if ((event as any).parentToolCallId) {
      nestedTools.update(event);
      refreshNestedTools(event.toolCallId);
    } else {
      nestedTools.absorb(event.toolCallId, (event.partialResult as any)?.details?.calls, !(event.partialResult as any)?.details?.callsTruncated);
      refreshNestedTools(event.toolCallId);
    }
  });
  pi.on("tool_execution_end", (event) => {
    if ((event as any).parentToolCallId) {
      nestedTools.update(event, true);
      refreshNestedTools(event.toolCallId);
      return;
    }
    nestedTools.absorb(event.toolCallId, (event.result as any)?.details?.calls, !(event.result as any)?.details?.callsTruncated);
    nestedTools.finish(event.toolCallId);
    const snapshot = nestedTools.snapshot(event.toolCallId);
    if (snapshot) pi.appendEntry(NESTED_SNAPSHOT_ENTRY, snapshot);
    const activityName = cleanRun.activeToolCallId === event.toolCallId
      ? cleanRun.activeToolName ?? cleanToolNames.get(event.toolCallId) ?? event.toolName
      : cleanToolNames.get(event.toolCallId) ?? event.toolName;
    // Keep the tool activity visible until at least one second after start;
    // this only delays the status transition, never the tool result itself.
    holdToolActivity(event.toolCallId, activityName);
    cleanRun.count++;
    if (event.isError) cleanRun.failed++;
    cleanRun.lastCompletedToolCallId = event.toolCallId;
    cleanRun.activeToolCallIds.delete(event.toolCallId);
    if (cleanRun.activeToolCallId === event.toolCallId) {
      cleanRun.activeToolCallId = [...cleanRun.currentToolCallIds]
        .reverse()
        .find((toolCallId) => cleanRun.activeToolCallIds.has(toolCallId));
      cleanRun.activeToolName = cleanRun.activeToolCallId
        ? cleanToolNames.get(cleanRun.activeToolCallId)
        : undefined;
      cleanRun.activity = cleanRun.activeToolName ?? "thinking";
    }
    const visibleSummaryToolCallId = cleanRun.activeToolCallId ?? cleanRun.lastCompletedToolCallId;
    setCleanGroupMembers(visibleSummaryToolCallId, cleanRun.currentToolCallIds.slice());
    requestActivityRender(activityTimeline.groupForTool(event.toolCallId));
    // Tool success and failure remain owned by the activity group. The bottom
    // line is reserved for transient UI status messages.
  });
  pi.on("agent_end", () => {
    // No summary is appended here: this event may be followed by an automatic
    // retry or compaction. The live row remains available until settled.
    clearPendingToolActivities();
    cleanRun.activeToolCallIds.clear();
    cleanRun.activeToolCallId = undefined;
    cleanRun.activeToolName = undefined;
    cleanRun.activity = "thinking";
  });
  pi.on("agent_settled", (_event, ctx) => {
    stopWorkingElapsedTimer();
    if (cleanRun.settled) return;
    for (const rootId of nestedTools.finishAll()) {
      const snapshot = nestedTools.snapshot(rootId);
      if (snapshot) pi.appendEntry(NESTED_SNAPSHOT_ENTRY, snapshot);
      refreshNestedTools(rootId);
    }

    clearPendingToolActivities();
    // Keep the notice visible if its planned tool never entered the timeline.
    flushDeferredProviderNotices?.();
    // Finalize the last group after retries/compaction have definitely ended.
    finishCleanGroup("done");
    for (const group of cleanRun.groups) {
      group.activity = "done";
      settledSummaries.set(group.lastToolCallId, {
        count: group.count,
        failed: group.failed,
        thoughtCount: group.thoughtCount ?? 0,
        activity: activityValueForHold(group.lastToolCallId, "done"),
      });
    }
    cleanRun.active = false;
    cleanRun.activeToolCallIds.clear();
    cleanRun.activeToolCallId = undefined;
    cleanRun.activeToolName = undefined;
    cleanRun.activity = "done";
    cleanRun.settled = true;
    for (const group of activityTimeline.groups()) refreshActivityGroup(group);
    currentTui?.requestRender?.();

    if (responseRunStartedAt !== undefined) {
      // message_end runs before later extensions can replace the message and
      // before Pi persists it. Read the committed branch at the final boundary
      // so Copy matches the transcript even when another extension redacts it.
      const finalEntry = responseHasAssistantMessage
        ? ctx.sessionManager.getBranch().reverse().find(
            (entry) => entry.type === "message" && entry.message.role === "assistant",
          )
        : undefined;
      const answer = finalEntry && finalEntry.type === "message"
        ? assistantAnswerText(finalEntry.message)
        : "";
      if (answer && finalEntry) responseAnswerTexts.set(finalEntry.id, answer);
      pi.appendEntry<ResponseFooterData>(RESPONSE_FOOTER_ENTRY_TYPE, {
        answerEntryId: answer ? finalEntry?.id : undefined,
        durationMs: Math.max(0, Date.now() - responseRunStartedAt),
        outcome: finalEntry?.type === "message" && assistantTerminalState(finalEntry.message)
          ? "stopped"
          : "completed",
      });
      responseRunStartedAt = undefined;
      responseHasAssistantMessage = false;
    }

    const groups = cleanRun.groups.slice();
    if (renderMode !== "clean" || groups.length === 0) return;

    const count = groups.reduce((total, group) => total + group.count, 0);
    const failed = groups.reduce((total, group) => total + group.failed, 0);
    const thoughtCount = groups.reduce((total, group) => total + (group.thoughtCount ?? 0), 0);
    const lastToolCallId = groups[groups.length - 1]?.lastToolCallId;
    pi.appendEntry<ToolSummaryData>("pretty-tui-tool-summary", {
      count,
      failed,
      thoughtCount,
      lastToolCallId,
      groups: groups.map(({ count, failed, thoughtCount, lastToolCallId, toolCallIds }) => ({
        count,
        failed,
        thoughtCount,
        lastToolCallId,
        toolCallIds,
      })),
    });
  });

  const nativeDefinitions: Record<string, any> = {
    read: createReadToolDefinition(cwd), bash: createBashToolDefinition(cwd),
    edit: createEditToolDefinition(cwd), write: createWriteToolDefinition(cwd),
    grep: createGrepToolDefinition(cwd), find: createFindToolDefinition(cwd), ls: createLsToolDefinition(cwd),
  };
  const registerStyledTool = (definition: any) => {
    pi.registerToolRenderer((name, next) => {
      const downstream = next();
      if (name !== definition.name) return downstream;
      // A same-named extension/SDK tool owns its own rendering and parameters.
      // In particular, do not apply built-in summaries to an unrelated schema.
      const source = pi.getAllTools().find((tool) => tool.name === name)?.sourceInfo;
      if (source && source.path !== `builtin:${name}`) {
        return downstream ? { ...downstream, [THIRD_PARTY_TOOL]: true } : downstream;
      }
      const native = nativeDefinitions[name];
      const select = (kind: "renderCall" | "renderResult", args: any[]) => {
        const context = args.at(-1);
        const useNative = renderMode === "full" || renderMode === "compact" && context.expanded;
        const namespace = useNative ? "nativeFull" : "pretty";
        const state = context.state[namespace] ??= { state: {} };
        const scoped = { ...context, state: state.state, lastComponent: state[kind] };
        const renderer = useNative ? downstream?.[kind] ?? native[kind] : definition[kind];
        const component = renderer?.(...args.slice(0, -1), scoped);
        state[kind] = component;
        return component;
      };
      return { ...downstream, renderShell: "self",
        renderCall: (...args: any[]) => select("renderCall", args),
        renderResult: (...args: any[]) => select("renderResult", args),
      };
    });
  };

  const read = createReadTool(cwd);
  const readLabel = read.label || read.name;
  registerStyledTool({
    ...read,
    renderShell: "self",
    renderCall(args: any, theme: any, context: any) {
      if (hideCleanTool(context.toolCallId, context.expanded, context.executionStarted)) return cleanToolCall(theme, readLabel, context.toolCallId);
      const range = readLineRange(args.offset, args.limit);
      return call(theme, readLabel, `${args.path}${range}`, context.state, context.expanded);
    },
    renderResult(toolResult: any, options: any, theme: any, context: any) {
      const output = textContent(toolResult);
      if (hideCleanTool(context.toolCallId, options.expanded, context.executionStarted)) return hiddenToolResult(context, options, output);
      if (options.isPartial) return partialResult(context, theme, "Reading…");
      const image = toolResult.content?.find((item: any) => item.type === "image");
      const failed = completeStatus(context);
      if (image) return result(theme, "Read image", "", false, failed);
      const lines = nonEmptyLines(output);
      const truncated = toolResult.details?.truncation?.truncated ? " · truncated" : "";
      return result(
        theme,
        failed ? (output.split("\n")[0] || "Read failed") : `Read ${lines} ${lines === 1 ? "line" : "lines"}${truncated}`,
        output,
        options.expanded,
        failed,
      );
    },
  } as any);

  const bash = createBashTool(cwd);
  const bashLabel = bash.label || bash.name;
  registerStyledTool({
    ...bash,
    renderShell: "self",
    renderCall(args: any, theme: any, context: any) {
      if (hideCleanTool(context.toolCallId, context.expanded, context.executionStarted)) return cleanToolCall(theme, bashLabel, context.toolCallId);
      const command = typeof args.command === "string" ? args.command : "";
      if (useCompactToolView(context.toolCallId, context.expanded)) {
        const commandLines = command.split(/\r\n|\r|\n/);
        const firstLine = commandLines[0] ?? "";
        const omitted = commandLines.length - 1;
        const detail = omitted > 0
          ? `${firstLine} … (${omitted} more ${omitted === 1 ? "line" : "lines"})`
          : firstLine;
        return call(theme, bashLabel, detail, context.state, context.expanded);
      }
      return call(theme, bashLabel, command, context.state, context.expanded);
    },
    renderResult(toolResult: any, options: any, theme: any, context: any) {
      const output = textContent(toolResult);
      if (hideCleanTool(context.toolCallId, options.expanded, context.executionStarted)) return hiddenToolResult(context, options, output);
      if (useCompactToolView(context.toolCallId, options.expanded)) {
        if (options.isPartial) return partialResult(context, theme, "Running…");
        const failed = completeStatus(context);
        return result(theme, failed ? "Command failed" : "Done", "", false, failed);
      }

      if (options.isPartial) {
        return bashResult(context, theme, "Running…", output, options.expanded, "running");
      }

      const failed = isError(context);
      const outputLines = terminalOutputLines(output);
      const lineCount = outputLines.filter((line) => line.length > 0).length;
      const summary = failed
        ? outputLines[0] || "Command failed"
        : outputLines.length > 0
          ? `Done · ${lineCount} output ${lineCount === 1 ? "line" : "lines"}`
          : "Done";
      return bashResult(
        context,
        theme,
        summary,
        output,
        options.expanded,
        failed ? "error" : "success",
      );
    },
  } as any);

  const edit = createEditTool(cwd);
  const editLabel = edit.label || edit.name;
  registerStyledTool({
    ...edit,
    renderShell: "self",
    renderCall(args: any, theme: any, context: any) {
      if (hideCleanTool(context.toolCallId, context.expanded, context.executionStarted)) return cleanToolCall(theme, editLabel, context.toolCallId);
      const count = Array.isArray(args.edits) ? ` · ${args.edits.length} changes` : "";
      return call(theme, editLabel, `${args.path}${count}`, context.state, context.expanded);
    },
    renderResult(toolResult: any, options: any, theme: any, context: any) {
      const output = textContent(toolResult);
      if (hideCleanTool(context.toolCallId, options.expanded, context.executionStarted)) return hiddenToolResult(context, options, output);
      if (options.isPartial) return partialResult(context, theme, "Editing…");
      const failed = completeStatus(context);
      const diff = toolResult.details?.diff ?? "";
      const additions = diff.split("\n").filter((line: string) => line.startsWith("+") && !line.startsWith("+++")).length;
      const removals = diff.split("\n").filter((line: string) => line.startsWith("-") && !line.startsWith("---")).length;
      const summary = failed
        ? output.split("\n")[0] || "Edit failed"
        : diff
          ? theme.fg("toolOutput", "Updated · ") +
            theme.fg("success", `+${additions}`) +
            theme.fg("toolOutput", " ") +
            theme.fg("error", `-${removals}`)
          : "Updated";
      return result(
        theme,
        summary,
        diff || output,
        options.expanded,
        failed,
        !failed && Boolean(diff),
        (line) => {
          if (line.startsWith("+") && !line.startsWith("+++")) return theme.fg("toolDiffAdded", line);
          if (line.startsWith("-") && !line.startsWith("---")) return theme.fg("toolDiffRemoved", line);
          return theme.fg("toolDiffContext", line);
        },
        !failed && diff ? editDiffLayout(theme, diff, context.args?.path) : undefined,
      );
    },
  } as any);

  const write = createWriteTool(cwd);
  const writeLabel = write.label || write.name;
  registerStyledTool({
    ...write,
    renderShell: "self",
    renderCall(args: any, theme: any, context: any) {
      if (hideCleanTool(context.toolCallId, context.expanded, context.executionStarted)) return cleanToolCall(theme, writeLabel, context.toolCallId);
      const content = typeof args.content === "string" ? args.content : "";
      const path = String(args.path ?? "");
      if (renderMode === "clean" || useCompactToolView(context.toolCallId, context.expanded)) {
        const lines = content.replace(/\t/g, "    ").split("\n");
        while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
        const total = lines.length;
        return call(theme, writeLabel, `${path} · ${total} ${total === 1 ? "line" : "lines"}`, context.state, context.expanded);
      }
      return writeCall(theme, writeLabel, path, content, context.expanded, context.state);
    },
    renderResult(toolResult: any, options: any, theme: any, context: any) {
      const output = textContent(toolResult);
      if (hideCleanTool(context.toolCallId, options.expanded, context.executionStarted)) return hiddenToolResult(context, options, output);
      if (options.isPartial) return partialResult(context, theme, "Writing…");
      const failed = completeStatus(context);
      if (renderMode === "clean") {
        if (failed) return result(theme, "Write failed", output, options.expanded, true);
        const status = output ? `Written · ${output}` : "Written";
        const rows: DisplayRow[] = [{
          prefix: theme.fg("dim", "└  "), continuation: "   ",
          content: theme.fg("toolOutput", status),
        }];
        if (options.expanded) {
          const content = typeof context.args?.content === "string" ? context.args.content : "";
          const source = content.replace(/\r\n|\r/g, "\n").replace(/\t/g, "    ").split("\n");
          // A final newline terminates the last line; additional blank lines
          // are actual file content and retain their own line numbers.
          if (source.at(-1) === "") source.pop();
          let highlighted: string[];
          try { highlighted = highlightCode(source.join("\n"), getLanguageFromPath(String(context.args?.path ?? ""))); }
          catch { highlighted = source; }
          const digits = String(source.length).length;
          for (let index = 0; index < source.length; index++) {
            rows.push({
              prefix: theme.fg("dim", index === source.length - 1 ? "   └ " : "   │ ") + theme.fg("dim", `${String(index + 1).padStart(digits)} `),
              continuation: (index === source.length - 1 ? "     " : theme.fg("dim", "   │ ")) + " ".repeat(digits + 1),
              content: highlighted[index] ?? source[index],
            });
          }
        }
        return block(rows);
      }
      return result(
        theme,
        failed ? output.split("\n")[0] || "Write failed" : "Written",
        output,
        options.expanded,
        failed,
      );
    },
  } as any);

  const grep = createGrepTool(cwd);
  const grepLabel = grep.label || grep.name;
  registerStyledTool({
    ...grep,
    renderShell: "self",
    renderCall(args: any, theme: any, context: any) {
      if (hideCleanTool(context.toolCallId, context.expanded, context.executionStarted)) return cleanToolCall(theme, grepLabel, context.toolCallId);
      const where = args.path ? ` · ${args.path}` : "";
      const glob = args.glob ? ` · ${args.glob}` : "";
      return call(theme, grepLabel, `${args.pattern}${where}${glob}`, context.state, context.expanded);
    },
    renderResult(toolResult: any, options: any, theme: any, context: any) {
      const output = textContent(toolResult);
      if (hideCleanTool(context.toolCallId, options.expanded, context.executionStarted)) return hiddenToolResult(context, options, output);
      if (options.isPartial) return partialResult(context, theme, "Searching…");
      const failed = completeStatus(context);
      const matches = nonEmptyLines(output);
      return result(theme, failed ? output.split("\n")[0] : `Found ${matches} matches`, output, options.expanded, failed);
    },
  } as any);

  const find = createFindTool(cwd);
  const findLabel = find.label || find.name;
  registerStyledTool({
    ...find,
    renderShell: "self",
    renderCall(args: any, theme: any, context: any) {
      if (hideCleanTool(context.toolCallId, context.expanded, context.executionStarted)) return cleanToolCall(theme, findLabel, context.toolCallId);
      return call(theme, findLabel, `${args.pattern}${args.path ? ` · ${args.path}` : ""}`, context.state, context.expanded);
    },
    renderResult(toolResult: any, options: any, theme: any, context: any) {
      const output = textContent(toolResult);
      if (hideCleanTool(context.toolCallId, options.expanded, context.executionStarted)) return hiddenToolResult(context, options, output);
      if (options.isPartial) return partialResult(context, theme, "Searching…");
      const failed = completeStatus(context);
      const matches = nonEmptyLines(output);
      return result(theme, failed ? output.split("\n")[0] : `Found ${matches} paths`, output, options.expanded, failed);
    },
  } as any);

  const ls = createLsTool(cwd);
  const lsLabel = ls.label || ls.name;
  registerStyledTool({
    ...ls,
    renderShell: "self",
    renderCall(args: any, theme: any, context: any) {
      if (hideCleanTool(context.toolCallId, context.expanded, context.executionStarted)) return cleanToolCall(theme, lsLabel, context.toolCallId);
      return call(theme, lsLabel, args.path ?? ".", context.state, context.expanded);
    },
    renderResult(toolResult: any, options: any, theme: any, context: any) {
      const output = textContent(toolResult);
      if (hideCleanTool(context.toolCallId, options.expanded, context.executionStarted)) return hiddenToolResult(context, options, output);
      if (options.isPartial) return partialResult(context, theme, "Listing…");
      const failed = completeStatus(context);
      const entries = nonEmptyLines(output);
      return result(theme, failed ? output.split("\n")[0] : `Listed ${entries} entries`, output, options.expanded, failed);
    },
  } as any);
}
